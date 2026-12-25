// Opening stock: a file says what is in each cell, people count it on the floor, a manager confirms.
// Until then nothing is stock. Confirming posts what was COUNTED, never what the file said, through the ledger.
// One warehouse has at most one open count; a cell that already holds stock in the system cannot join it.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, date, number, text, unit } from './fields.ts';
import { audit } from './rows.ts';

/** One row of the file, as text. */
export interface OpeningRow { row?: number; code?: string; sku?: string; qty?: string | number; uom?: string; lotNo?: string; expiryDate?: string; receivedDate?: string }
export interface RowResult {
  row: number; code: string; sku: string; name: string; qty: string; action: 'create' | 'update' | 'same' | 'error'; error?: string; warning?: string;
}

const MAX_ROWS = 5000;
const MAX_QTY = 10_000_000;
const MAX_BASE_QTY = 1_000_000_000;
const CELL_STATUS: Record<string, string> = {
  blocked: 'ปิดอยู่ เปิดใช้ช่องก่อน', damaged: 'ชำรุด', split: 'ถูกแบ่งเป็นช่องย่อยแล้ว ใช้รหัสช่องย่อย', merged: 'ถูกรวมกับช่องอื่นแล้ว', retired: 'ไม่อยู่ในผังแล้ว',
};

// ───────────────────────────── reading ─────────────────────────────

/** The open count with its lines (or null), and the ones confirmed before. */
export async function getOpening(tx: Tx, warehouseId: string) {
  const { rows } = await tx.query(
    `SELECT c.*, (SELECT count(*)::int FROM opening_count_lines n WHERE n.count_id = c.id) AS lines,
            (SELECT count(*)::int FROM opening_count_lines n WHERE n.count_id = c.id AND n.counted_qty IS DISTINCT FROM n.expected_qty) AS different
       FROM opening_counts c WHERE c.warehouse_id = $1 ORDER BY c.no DESC`, [warehouseId]);
  const open = rows.find((c) => c.status === 'open');
  return {
    count: open ? { id: open.id, no: open.no, revision: open.revision, createdBy: open.created_by, createdAt: open.created_at, lines: await loadLines(tx, open.id) } : null,
    confirmed: rows.filter((c) => c.status === 'posted').map((c) => ({ no: c.no, postedBy: c.posted_by, postedAt: c.posted_at, lines: c.lines, different: c.different })),
  };
}

interface Line {
  id: string; code: string; sku: string; name: string; lotNo: string; expiryDate: string | null; receivedDate: string | null; uom: string;
  expected: number; counted: number | null; countedBy: string | null;
  /** Why this line cannot become stock as it is. */
  problem: string | null;
}

async function loadLines(tx: Tx, countId: string, only: string[] | null = null): Promise<Line[]> {
  const { rows } = await tx.query(
    `SELECT n.*, l.code, l.status, p.sku, p.name, p.lot_control, p.expiry_control,
            CASE WHEN p.base_uom = n.uom THEN 1 ELSE u.factor_to_base END AS factor
       FROM opening_count_lines n
       JOIN locations l ON l.id = n.location_id
       JOIN products p ON p.id = n.product_id
       LEFT JOIN product_uoms u ON u.product_id = p.id AND u.uom = n.uom
      WHERE n.count_id = $1 AND ($2::uuid[] IS NULL OR n.id = ANY($2))
      ORDER BY l.pick_sequence NULLS LAST, l.code, p.sku, n.lot_no, n.uom`, [countId, only]);
  return rows.map((r) => ({
    id: r.id, code: r.code, sku: r.sku, name: r.name, lotNo: r.lot_no, expiryDate: r.expiry_date, receivedDate: r.received_date, uom: r.uom,
    expected: r.expected_qty, counted: r.counted_qty, countedBy: r.counted_by, problem: r.counted_qty === 0 ? null : problemOf(r),
  }));
}

/** The world may change while people count: the layout, the product, its units. */
function problemOf(r: Record<string, any>): string | null {
  if (r.status !== 'active') return `ช่อง ${r.code} ${CELL_STATUS[r.status]}`;
  if (r.factor === null) return `${r.sku} ไม่มีหน่วย ${r.uom} แล้ว`;
  if ((r.counted_qty ?? 0) * r.factor > MAX_BASE_QTY) return 'จำนวนมากเกินไป';
  if (r.lot_control && !r.lot_no) return `${r.sku} คุม Lot แต่ยังไม่มี Lot`;
  if (r.expiry_control && !r.expiry_date) return `${r.sku} คุมวันหมดอายุ แต่ยังไม่มีวันหมดอายุ`;
  return null;
}

// ───────────────────────────── writing ─────────────────────────────

/**
 * Puts a file into the warehouse's count, starting one if none is open. A line is a cell + SKU + Lot + unit: rows that
 * agree on all four are added up, and a line already in the count takes the file's new quantity but keeps what was counted.
 * With `save` false it only says what each row would do. Saving is all or nothing.
 */
export async function importOpening(tx: Tx, warehouseId: string, input: { rows?: OpeningRow[]; save?: boolean }, actor: string): Promise<{ rows: RowResult[] }> {
  const { rows, save = false } = input;
  if (!Array.isArray(rows) || rows.length === 0) throw httpError(400, 'ไม่มีรายการสต็อกในไฟล์');
  if (rows.length > MAX_ROWS) throw httpError(400, `นำเข้าได้ครั้งละไม่เกิน ${MAX_ROWS.toLocaleString('en')} แถว`);
  const warehouse = (await tx.query('SELECT id FROM warehouses WHERE id = $1', [warehouseId])).rows[0];
  if (!warehouse) throw httpError(404, 'ไม่พบคลังนี้');

  let count = await findOpen(tx, warehouseId, save);
  const isNew = !count;
  if (!count && save) {
    count = (await tx.query(
      `INSERT INTO opening_counts (warehouse_id, no, created_by)
       SELECT $1, coalesce(max(no), 0) + 1, $2 FROM opening_counts WHERE warehouse_id = $1 RETURNING id, no, revision`, [warehouseId, actor])).rows[0];
  }
  const { results, lines } = await resolve(tx, warehouseId, count?.id ?? null, rows, save);
  if (save) {
    const bad = results.filter((r) => r.action === 'error');
    if (bad.length > 0) throw httpError(409, `มี ${bad.length} แถวที่นำเข้าไม่ได้ ยังไม่ได้บันทึกอะไร`, bad);
    await tx.query(
      `INSERT INTO opening_count_lines (count_id, location_id, product_id, lot_no, expiry_date, received_date, uom, expected_qty)
       SELECT $1, "locationId", "productId", "lotNo", "expiryDate", "receivedDate", "uom", "qty"
         FROM jsonb_to_recordset($2::jsonb) AS x("locationId" uuid, "productId" uuid, "lotNo" text, "expiryDate" date, "receivedDate" date, "uom" text, "qty" numeric)
       ON CONFLICT (count_id, location_id, product_id, lot_no, uom) DO UPDATE
         SET expected_qty = EXCLUDED.expected_qty, received_date = EXCLUDED.received_date`, [count!.id, JSON.stringify(lines)]);
    if (!isNew) await touch(tx, count!.id);
    await audit(tx, 'opening_count', count!.id, 'import', null, { no: count!.no, rows: rows.length, lines: lines.length }, actor);
  }
  return { rows: results };
}

/** Goods that are on the floor but not in the file: a counted line with nothing expected. */
export async function addFoundLine(tx: Tx, warehouseId: string, row: OpeningRow, actor: string) {
  const count = await lockOpen(tx, warehouseId);
  const { results: [result], lines: [line] } = await resolve(tx, warehouseId, count.id, [row], true);
  if (result.action === 'error') throw httpError(400, result.error!);
  if (result.action !== 'create') throw httpError(409, `${result.sku} Lot นี้มีในใบนับช่อง ${result.code} แล้ว ใส่จำนวนที่บรรทัดนั้น`);
  const { id } = (await tx.query(
    `INSERT INTO opening_count_lines (count_id, location_id, product_id, lot_no, expiry_date, received_date, uom, counted_qty, counted_by, counted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) RETURNING id`,
    [count.id, line.locationId, line.productId, line.lotNo, line.expiryDate, line.receivedDate, line.uom, line.qty, actor])).rows[0];
  const lines = await loadLines(tx, count.id, [id]);
  await audit(tx, 'opening_count', count.id, 'add_line', null, lines[0], actor);
  return { revision: await touch(tx, count.id), lines };
}

/** What people counted, line by line; `qty` null takes a count back. */
export async function saveCounts(tx: Tx, warehouseId: string, input: { counts?: { id: string; qty: unknown }[] }, actor: string) {
  const { counts } = input;
  if (!Array.isArray(counts) || counts.length < 1 || counts.length > MAX_ROWS) throw httpError(400, 'ไม่มียอดนับ');
  const wanted = counts.map((c) => ({ id: String(c?.id), qty: countedQty(c?.qty) }));
  const count = await lockOpen(tx, warehouseId);
  const saved = await tx.query(
    `UPDATE opening_count_lines n
        SET counted_qty = x.qty, counted_by = CASE WHEN x.qty IS NOT NULL THEN $3 END, counted_at = CASE WHEN x.qty IS NOT NULL THEN now() END
       FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, qty numeric)
      WHERE n.id = x.id AND n.count_id = $1`, [count.id, JSON.stringify(wanted), actor]);
  if (saved.rowCount !== new Set(wanted.map((w) => w.id)).size) throw httpError(409, 'บางรายการไม่อยู่ในใบนับแล้ว โหลดหน้าใหม่');
  return { revision: await touch(tx, count.id), lines: await loadLines(tx, count.id, wanted.map((w) => w.id)) };
}

export async function removeLine(tx: Tx, warehouseId: string, lineId: string, actor: string) {
  const count = await lockOpen(tx, warehouseId);
  const [line] = await loadLines(tx, count.id, [lineId]);
  if (!line) throw httpError(404, 'ไม่พบรายการนี้ในใบนับ');
  await tx.query('DELETE FROM opening_count_lines WHERE id = $1', [lineId]);
  await audit(tx, 'opening_count', count.id, 'remove_line', line, null, actor);
  return { revision: await touch(tx, count.id) };
}

/** Throws the whole count away. Nothing was stock yet, so nothing else changes. */
export async function cancelOpening(tx: Tx, warehouseId: string, actor: string) {
  const count = await lockOpen(tx, warehouseId);
  await audit(tx, 'opening_count', count.id, 'cancel', { no: count.no, lines: await loadLines(tx, count.id) }, null, actor);
  await tx.query('DELETE FROM opening_counts WHERE id = $1', [count.id]);
  return { ok: true };
}

/** The counted quantities become stock, all in one transaction. `revision` is the one the manager was looking at. */
export async function confirmOpening(tx: Tx, warehouseId: string, input: { revision?: number }, actor: string) {
  const count = await lockOpen(tx, warehouseId);
  if (input.revision !== count.revision) throw httpError(409, 'มีคนแก้ยอดนับหลังจากที่เปิดหน้านี้ ตรวจยอดล่าสุดแล้วยืนยันอีกครั้ง');
  // A cell cannot be retired or blocked between this check and the posting.
  await tx.query(
    `SELECT 1 FROM locations WHERE id IN (SELECT location_id FROM opening_count_lines WHERE count_id = $1) ORDER BY id FOR UPDATE`, [count.id]);
  const lines = await loadLines(tx, count.id);
  if (lines.length === 0) throw httpError(409, 'ใบนับว่างอยู่');
  const left = lines.filter((l) => l.counted === null).length;
  if (left > 0) throw httpError(409, `ยังไม่ได้นับ ${left.toLocaleString('en')} รายการ`);
  const problems = lines.filter((l) => l.problem);
  if (problems.length > 0) throw httpError(409, `มี ${problems.length} รายการที่ต้องแก้ก่อน: ${problems[0].problem}`, problems);

  // Closed first: the cells are free to receive again, starting with these goods.
  await tx.query("UPDATE opening_counts SET status = 'posted', posted_by = $2, posted_at = now() WHERE id = $1", [count.id, actor]);
  const { rows: [{ posted }] } = await tx.query(
    `SELECT count(post_stock_movement($2, 'count', n.product_id, n.counted_qty, n.uom, NULL, n.location_id, n.lot_no, '', n.expiry_date,
                                      NULL, 'good', 'good', $3, $4,
                                      n.received_date::timestamp AT TIME ZONE w.timezone))::int AS posted
       FROM opening_count_lines n JOIN warehouses w ON w.id = $2 WHERE n.count_id = $1 AND n.counted_qty > 0`, [count.id, warehouseId, `OPENING-${count.no}`, actor]);
  const different = lines.filter((l) => l.counted !== l.expected).length;
  await audit(tx, 'opening_count', count.id, 'confirm', null, { no: count.no, lines: lines.length, posted, different }, actor);
  return { no: count.no, lines: lines.length, posted, different };
}

// ───────────────────────────── the open count ─────────────────────────────

interface Count { id: string; no: number; revision: number }

/** Every writer locks the count first and cells second, so two of them wait for each other instead of deadlocking. */
async function findOpen(tx: Tx, warehouseId: string, lock: boolean): Promise<Count | undefined> {
  return (await tx.query(`SELECT id, no, revision FROM opening_counts WHERE warehouse_id = $1 AND status = 'open' ${lock ? 'FOR UPDATE' : ''}`, [warehouseId])).rows[0];
}
async function lockOpen(tx: Tx, warehouseId: string): Promise<Count> {
  const count = await findOpen(tx, warehouseId, true);
  if (!count) throw httpError(409, 'ไม่มีใบนับที่เปิดอยู่ อาจยืนยันหรือยกเลิกไปแล้ว โหลดหน้าใหม่');
  return count;
}
const touch = async (tx: Tx, id: string): Promise<number> =>
  (await tx.query('UPDATE opening_counts SET revision = revision + 1 WHERE id = $1 RETURNING revision', [id])).rows[0].revision;

function countedQty(v: unknown): number | null {
  if (blank(v)) return null;
  return Number(v) === 0 ? 0 : number(v, 'ยอดนับ', MAX_QTY, 3);
}

// ───────────────────────────── file rows → count lines ─────────────────────────────

interface NewLine { locationId: string; productId: string; lotNo: string; expiryDate: string | null; receivedDate: string | null; uom: string; qty: number }
interface Product { id: string; sku: string; name: string; base_uom: string; lot_control: boolean; expiry_control: boolean; factors: Record<string, number> }
const factorOf = (p: Product, uom: string | null): number | undefined => (uom === p.base_uom ? 1 : p.factors[uom ?? '']);

/** What each row means against the layout, the product register and the lines already in the count. */
async function resolve(tx: Tx, warehouseId: string, countId: string | null, rows: OpeningRow[], lock: boolean) {
  const codeOf = (r: OpeningRow) => String(r?.code ?? '').trim().toUpperCase();
  const skuOf = (r: OpeningRow) => String(r?.sku ?? '').trim().toUpperCase();

  // Lock first, look at stock second: a receive we waited for must be seen.
  const cells = new Map((await tx.query(
    `SELECT id, code, status, capacity_qty, capacity_uom FROM locations
      WHERE warehouse_id = $1 AND code = ANY($2) AND status <> 'retired' ORDER BY id ${lock ? 'FOR UPDATE' : ''}`,
    [warehouseId, rows.map(codeOf)])).rows.map((l) => [l.code as string, l]));
  const cellIds = [...cells.values()].map((l) => l.id);
  const stocked = new Set((await tx.query('SELECT DISTINCT location_id FROM inventory WHERE location_id = ANY($1) AND qty > 0', [cellIds])).rows.map((r) => r.location_id));
  const before = (await tx.query('SELECT * FROM opening_count_lines WHERE count_id = $1 AND location_id = ANY($2)', [countId, cellIds])).rows;
  const products: Product[] = (await tx.query(
    `SELECT p.id, p.sku, p.name, p.base_uom, p.lot_control, p.expiry_control,
            (SELECT coalesce(json_object_agg(u.uom, u.factor_to_base), '{}') FROM product_uoms u WHERE u.product_id = p.id) AS factors
       FROM products p WHERE p.sku = ANY($1) OR p.id = ANY($2)`, [rows.map(skuOf), before.map((n) => n.product_id)])).rows;
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const byId = new Map(products.map((p) => [p.id, p]));

  const goodsKey = (n: NewLine) => JSON.stringify([n.locationId, n.productId, n.lotNo]);
  const lineKey = (n: NewLine) => JSON.stringify([n.locationId, n.productId, n.lotNo, n.uom]);
  const old = new Map(before.map((n) => {
    const line: NewLine = { locationId: n.location_id, productId: n.product_id, lotNo: n.lot_no, expiryDate: n.expiry_date, receivedDate: n.received_date, uom: n.uom, qty: n.expected_qty };
    return [lineKey(line), line];
  }));
  // The balance keeps one expiry date per cell + SKU + Lot, so two dates there would silently lose one.
  const expiry = new Map([...old.values()].map((n) => [goodsKey(n), { date: n.expiryDate, where: 'ในใบนับ' }]));
  const lines = new Map<string, NewLine & { row: number }>();
  const placed: { result: RowResult; key: string }[] = [];

  const results = rows.map((r): RowResult => {
    const [code, sku] = [codeOf(r), skuOf(r)];
    const product = bySku.get(sku);
    const result: RowResult = { row: Number(r?.row), code, sku, name: product?.name ?? '', qty: String(r?.qty ?? ''), action: 'create' };
    try {
      const cell = cells.get(code);
      if (!code) throw httpError(400, 'ใส่ Location');
      if (!cell) throw httpError(400, `ไม่พบ Location ${code.slice(0, 30)} ในผังคลังนี้`);
      if (cell.status !== 'active') throw httpError(400, `ช่อง ${code} ${CELL_STATUS[cell.status]}`);
      if (stocked.has(cell.id)) throw httpError(409, `ช่อง ${code} มีสต็อกในระบบแล้ว`);
      if (!sku) throw httpError(400, 'ใส่ SKU');
      if (!product) throw httpError(400, `ไม่พบสินค้า ${sku.slice(0, 40)} เพิ่มในหน้าสินค้าก่อน`);
      const uom = blank(r.uom) ? product.base_uom : unit(r.uom, 'หน่วย');
      const factor = factorOf(product, uom);
      if (!factor) throw httpError(400, `${sku} ไม่มีหน่วย ${uom} (มี ${[product.base_uom, ...Object.keys(product.factors).filter((u) => u !== product.base_uom)].join(', ')})`);
      const qty = number(r.qty, 'จำนวน', MAX_QTY, 3);
      if (qty === null) throw httpError(400, 'ใส่จำนวน');
      const lotNo = text(r.lotNo, 'Lot', 40, false) ?? '';
      const expiryDate = date(r.expiryDate, 'วันหมดอายุ');
      const receivedDate = date(r.receivedDate, 'วันที่รับ');
      if (receivedDate && receivedDate > today()) throw httpError(400, `วันที่รับ ${receivedDate} ยังมาไม่ถึง`);
      if (product.lot_control && !lotNo) throw httpError(400, `${sku} คุม Lot: ใส่ Lot`);
      if (product.expiry_control && !expiryDate) throw httpError(400, `${sku} คุมวันหมดอายุ: ใส่วันหมดอายุ`);

      const line: NewLine = { locationId: cell.id, productId: product.id, lotNo, expiryDate, receivedDate, uom, qty };
      const [key, goods] = [lineKey(line), goodsKey(line)];
      const same = lines.get(key);
      const total = Math.round(((same?.qty ?? 0) + qty) * 1000) / 1000;
      if (total * factor > MAX_BASE_QTY) throw httpError(400, 'จำนวนมากเกินไป');
      const known = expiry.get(goods);
      if (known && known.date !== expiryDate) {
        throw httpError(409, `${sku} ${lotNo ? `Lot ${lotNo}` : 'ที่ไม่มี Lot'} ในช่องเดียวกันมีวันหมดอายุ ${known.date ?? 'ว่าง'} ${known.where}แล้ว ถ้าเป็นคนละล็อตให้ใส่ Lot ต่างกัน`);
      }
      if (!known) expiry.set(goods, { date: expiryDate, where: `ที่แถว ${result.row}` });
      if (same) result.warning = `รวมกับแถว ${same.row}`;
      else if (expiryDate && expiryDate < today()) result.warning = 'หมดอายุแล้ว';
      // one balance has one received date: the oldest, so FIFO never leaves old goods behind
      line.receivedDate = [same?.receivedDate, receivedDate].filter((d) => d != null).sort()[0] ?? null;
      lines.set(key, { ...line, qty: total, row: same?.row ?? result.row });
      placed.push({ result, key });
    } catch (e: any) {
      if (!e.statusCode) throw e;
      Object.assign(result, { action: 'error', error: e.message });
    }
    return result;
  });

  for (const { result, key } of placed) {
    const was = old.get(key);
    if (!was) continue;
    const now = lines.get(key)!;
    now.receivedDate ??= was.receivedDate; // an empty cell in the file does not erase a date
    result.action = was.qty === now.qty && was.receivedDate === now.receivedDate ? 'same' : 'update';
    if (was.qty !== now.qty) result.warning ??= `เดิม ${was.qty.toLocaleString('en')}`;
  }
  const over = overfull([...new Map([...old, ...lines]).values()], byId, [...cells.values()]);
  for (const { result, key } of placed) result.warning = [result.warning, over.get(lines.get(key)!.locationId)].filter(Boolean).join(' · ') || undefined;
  return { results, lines: [...lines.values()] as NewLine[] };
}

/** Cells that would hold more than their capacity: often a typing mistake, sometimes the truth, so only a warning. */
function overfull(lines: NewLine[], products: Map<string, Product>, cells: Record<string, any>[]): Map<string, string> {
  const used = new Map<string, number>();
  const capacity = new Map(cells.map((l) => [l.id, l]));
  for (const n of lines) {
    const product = products.get(n.productId)!;
    const perCapacityUnit = factorOf(product, capacity.get(n.locationId)!.capacity_uom);
    used.set(n.locationId, (used.get(n.locationId) ?? 0) + (n.qty * (factorOf(product, n.uom) ?? NaN)) / (perCapacityUnit ?? NaN));
  }
  const warnings = new Map<string, string>();
  for (const [id, qty] of used) {
    const { capacity_qty: max, capacity_uom: uom } = capacity.get(id)!;
    if (max && qty > max + 1e-6) warnings.set(id, `รวมทั้งช่อง ${Math.round(qty * 100) / 100} เกินความจุ ${max} ${uom}`);
  }
  return warnings;
}

const today = () => new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10); // in Thailand
