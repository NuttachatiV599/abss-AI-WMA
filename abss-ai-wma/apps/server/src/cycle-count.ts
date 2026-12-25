// Cycle counting: a few cells a day, chosen by how often their goods are picked (ABC), while the warehouse keeps working.
// Counters are told what to look for, not how much the system has. A manager sees the differences and closes the count:
// only then does stock change, and only where nothing has moved since the cell was counted.

import { postAdjustments, readCount, readReason, type Adjustment } from './adjust.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { date, text } from './fields.ts';
import { round } from './goods.ts';
import { lockArrivals } from './putaway.ts';
import { audit } from './rows.ts';

/** Days between two counts of a cell. A cell takes the class of its most picked product; empty cells go with C. */
export const EVERY_DAYS = { A: 30, B: 90, C: 180 } as const;
/** Picks of the last days that decide the class: the products behind the first 80% of picks are A, up to 95% B, the rest C. */
const ABC_DAYS = 90;
const MAX_CELLS = 200;
const MAX_FOUND = 100;
const CLOSED_SHOWN = 20;

type Abc = keyof typeof EVERY_DAYS;
interface CellState { id: string; code: string; zone: string; abc: Abc | null; lastCounted: string | null; due: boolean }

// ───────────────────────────── which cells ─────────────────────────────

/** Every cell that can be counted now, the most urgent first. Cells that are equally urgent come in random order. */
async function cellStates(tx: Tx, warehouseId: string, codes: string[] | null = null): Promise<CellState[]> {
  const { rows } = await tx.query(
    `WITH picks AS (
       SELECT product_id, count(*) AS n FROM stock_movements
        WHERE warehouse_id = $1 AND movement_type = 'pick' AND created_at > now() - make_interval(days => $2) GROUP BY product_id
     ), share AS (
       SELECT product_id, (sum(n) OVER (ORDER BY n DESC, product_id) - n) / sum(n) OVER () AS before FROM picks
     ), cells AS (
       SELECT l.id, l.code, l.zone_code, l.pick_sequence,
              (SELECT min(CASE WHEN s.before < 0.8 THEN 'A' WHEN s.before < 0.95 THEN 'B' ELSE 'C' END)
                 FROM inventory i LEFT JOIN share s ON s.product_id = i.product_id WHERE i.location_id = l.id AND i.qty > 0) AS abc,
              greatest((SELECT max(cc.counted_at) FROM cycle_count_cells cc JOIN cycle_counts c ON c.id = cc.count_id AND c.status = 'closed' WHERE cc.location_id = l.id),
                       (SELECT max(o.posted_at) FROM opening_count_lines n JOIN opening_counts o ON o.id = n.count_id WHERE n.location_id = l.id)) AS last_counted
         FROM locations l
        WHERE l.warehouse_id = $1 AND l.status IN ('active', 'blocked') AND ($4::text[] IS NULL OR l.code = ANY($4))
          AND NOT EXISTS (SELECT 1 FROM cycle_count_cells cc WHERE cc.location_id = l.id AND cc.is_open)
          AND NOT EXISTS (SELECT 1 FROM opening_count_lines n JOIN opening_counts o ON o.id = n.count_id AND o.status = 'open' WHERE n.location_id = l.id)
     ), aged AS (
       -- how many times over its interval a cell is; one never counted is as urgent as one missed twice
       SELECT *, coalesce(extract(epoch FROM now() - last_counted) / 86400 / ($3::jsonb ->> coalesce(abc, 'C'))::numeric, 2) AS age FROM cells
     )
     SELECT id, code, zone_code AS zone, abc, last_counted AS "lastCounted", age >= 1 AS due
       FROM aged ORDER BY round(age, 2) DESC, abc NULLS LAST, random()`, [warehouseId, ABC_DAYS, JSON.stringify(EVERY_DAYS), codes]);
  return rows;
}

export async function suggestCells(tx: Tx, warehouseId: string, query: { n?: string; zone?: string; abc?: string }): Promise<CellState[]> {
  const n = Number(query.n ?? 20);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CELLS) throw httpError(400, `เลือกได้ 1-${MAX_CELLS} ช่องต่อใบ`);
  return (await cellStates(tx, warehouseId))
    .filter((c) => (!query.zone || c.zone === query.zone) && (!query.abc || (c.abc ?? 'empty') === query.abc)).slice(0, n);
}

// ───────────────────────────── reading ─────────────────────────────

const TALLY = `(SELECT count(*)::int FROM cycle_count_cells x WHERE x.count_id = c.id) AS cells,
  (SELECT count(*)::int FROM cycle_count_cells x WHERE x.count_id = c.id AND x.counted_at IS NOT NULL) AS counted,
  (SELECT count(DISTINCT x.id)::int FROM cycle_count_cells x JOIN cycle_count_lines n ON n.cell_id = x.id AND n.counted_qty <> n.expected_qty WHERE x.count_id = c.id AND x.counted_at IS NOT NULL) AS different`;

export async function listCounts(tx: Tx, warehouseId: string) {
  const read = async (where: string) => (await tx.query(
    `SELECT c.id, c.no, c.note, c.created_by AS "createdBy", c.created_at AS "createdAt", c.closed_by AS "closedBy", c.closed_at AS "closedAt", ${TALLY}
       FROM cycle_counts c WHERE c.warehouse_id = $1 AND ${where}`, [warehouseId])).rows;
  const states = await cellStates(tx, warehouseId);
  const groups = ([...Object.keys(EVERY_DAYS), null] as (Abc | null)[]).map((abc) => {
    const cells = states.filter((c) => c.abc === abc);
    return { abc, everyDays: EVERY_DAYS[abc ?? 'C'], cells: cells.length, due: cells.filter((c) => c.due).length };
  });
  return {
    open: await read("c.status = 'open' ORDER BY c.no"),
    closed: await read(`c.status = 'closed' ORDER BY c.no DESC LIMIT ${CLOSED_SHOWN}`),
    groups, zones: [...new Set(states.map((c) => c.zone))].sort(),
  };
}

export interface CountLine {
  id: string; code: string; sku: string; name: string; uom: string; lotNo: string; expiryDate: string | null; stockStatus: string;
  expected: number; counted: number; reason: string | null; note: string | null;
  /** Why this difference cannot be posted as it is. */
  problem: 'moved' | 'closed' | 'reserved' | null;
  /** Open pick orders that ask for a product that is short: it may be on a trolley already. */
  orders: number[];
}

/** One count. The quantities are only for those who close it: a counter who knows the answer finds it. */
export async function getCount(tx: Tx, warehouseId: string, id: string, { withLines }: { withLines: boolean }) {
  const count = (await tx.query(
    `SELECT c.id, c.no, c.status, c.note, c.revision, c.created_by AS "createdBy", c.created_at AS "createdAt", c.closed_by AS "closedBy", c.closed_at AS "closedAt"
       FROM cycle_counts c WHERE c.id = $2 AND c.warehouse_id = $1`, [warehouseId, id])).rows[0];
  if (!count) throw httpError(404, 'ไม่พบใบนับนี้');
  const cells = (await tx.query(
    `SELECT cc.location_id AS "locationId", l.code, l.status, cc.abc, cc.times, cc.counted_by AS "countedBy", cc.counted_at AS "countedAt",
            cc.counted_at IS NOT NULL AND EXISTS (SELECT 1 FROM cycle_count_lines n WHERE n.cell_id = cc.id AND n.counted_qty <> n.expected_qty) AS different
       FROM cycle_count_cells cc JOIN locations l ON l.id = cc.location_id
      WHERE cc.count_id = $1 ORDER BY l.zone_code, l.pick_sequence NULLS LAST, l.code`, [id])).rows;
  return { ...count, cells, ...(withLines ? { lines: await loadLines(tx, id) } : {}) };
}

type StoredLine = CountLine & Pick<Adjustment, 'locationId' | 'productId' | 'unitId' | 'serialNo'>;
async function loadLines(tx: Tx, countId: string): Promise<StoredLine[]> {
  const { rows } = await tx.query(
    `SELECT n.id, l.code, p.sku, p.name, p.base_uom AS uom, n.lot_no AS "lotNo", n.expiry_date AS "expiryDate", n.stock_status AS "stockStatus",
            n.expected_qty AS expected, n.counted_qty AS counted, a.reason, a.note,
            cc.location_id AS "locationId", n.product_id AS "productId", n.handling_unit_id AS "unitId", n.serial_no AS "serialNo",
            CASE WHEN a.movement_id IS NOT NULL OR n.counted_qty = n.expected_qty THEN NULL
                 WHEN i.row_version IS DISTINCT FROM n.balance_version THEN 'moved'
                 WHEN l.status <> 'active' AND (n.counted_qty > n.expected_qty OR l.status <> 'blocked') THEN 'closed'
                 WHEN n.counted_qty < i.qty_reserved THEN 'reserved' END AS problem,
            CASE WHEN n.counted_qty < n.expected_qty AND c.status = 'open' THEN
              ARRAY(SELECT DISTINCT o.no FROM pick_orders o JOIN pick_order_lines ol ON ol.order_id = o.id
                     WHERE o.warehouse_id = c.warehouse_id AND o.status = 'open' AND ol.product_id = n.product_id AND ol.lot_no IN ('', n.lot_no) ORDER BY 1)
              ELSE '{}' END AS orders
       FROM cycle_count_lines n
       JOIN cycle_count_cells cc ON cc.id = n.cell_id
       JOIN cycle_counts c ON c.id = cc.count_id
       JOIN locations l ON l.id = cc.location_id
       JOIN products p ON p.id = n.product_id
       LEFT JOIN stock_adjustments a ON a.count_line_id = n.id
       -- the balance that was counted, or for found goods one that has appeared since
       LEFT JOIN inventory i ON CASE WHEN n.balance_id IS NOT NULL THEN i.id = n.balance_id
              ELSE i.location_id = cc.location_id AND i.product_id = n.product_id AND i.lot_no = n.lot_no AND i.serial_no = '' AND i.handling_unit_id IS NULL AND i.stock_status = 'good' END
      WHERE cc.count_id = $1 AND cc.counted_at IS NOT NULL ORDER BY l.zone_code, l.pick_sequence NULLS LAST, l.code, p.sku, n.lot_no, n.id`, [countId]);
  return rows;
}

// ───────────────────────────── writing ─────────────────────────────

export async function createCount(tx: Tx, warehouseId: string, input: { codes?: unknown; note?: unknown }, actor: string) {
  const note = text(input.note, 'หมายเหตุ', 200, false);
  const codes = Array.isArray(input.codes) ? [...new Set(input.codes.map((c) => String(c).trim().toUpperCase()).filter(Boolean))] : [];
  if (codes.length < 1 || codes.length > MAX_CELLS) throw httpError(400, `เลือก 1-${MAX_CELLS} ช่องต่อใบ`);
  // One new count at a time per warehouse; NO KEY: goods may still move meanwhile.
  if (!(await tx.query('SELECT 1 FROM warehouses WHERE id = $1 FOR NO KEY UPDATE', [warehouseId])).rows[0]) throw httpError(404, 'ไม่พบคลังนี้');

  const cells = await cellStates(tx, warehouseId, codes);
  if (cells.length < codes.length) {
    const missing = codes.filter((code) => !cells.some((c) => c.code === code));
    const known = new Set((await tx.query("SELECT code FROM locations WHERE warehouse_id = $1 AND code = ANY($2) AND status IN ('active', 'blocked')", [warehouseId, missing])).rows.map((r) => r.code));
    const [unknown, taken] = [missing.filter((c) => !known.has(c)), missing.filter((c) => known.has(c))];
    throw httpError(409, [unknown.length && `ไม่พบช่อง ${some(unknown)}`, taken.length && `${some(taken)} อยู่ในใบนับอื่นที่ยังเปิดอยู่`].filter(Boolean).join(' · '));
  }
  const count = (await tx.query(
    `INSERT INTO cycle_counts (warehouse_id, no, note, created_by)
     SELECT $1, coalesce(max(no), 0) + 1, $2, $3 FROM cycle_counts WHERE warehouse_id = $1 RETURNING id, no`, [warehouseId, note, actor])).rows[0];
  await tx.query('INSERT INTO cycle_count_cells (count_id, location_id, abc) SELECT $1, x.id, x.abc FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, abc text)',
    [count.id, JSON.stringify(cells)]);
  await audit(tx, 'cycle_count', count.id, 'create', null, { no: count.no, note, cells: cells.length }, actor);
  return count;
}
const some = (codes: string[]) => `${codes.slice(0, 5).join(', ')}${codes.length > 5 ? ` และอีก ${codes.length - 5} ช่อง` : ''}`;

/** What to look for in one cell. `seen` names the balances as they are now: it comes back with the counted quantities. */
export async function openCell(tx: Tx, warehouseId: string, countId: string, locationId: string) {
  await findOpen(tx, warehouseId, countId, false);
  const cell = await findCell(tx, countId, locationId);
  const balances = await loadBalances(tx, locationId);
  const found = (await tx.query(
    `SELECT p.sku, p.name, n.lot_no AS "lotNo", n.expiry_date AS "expiryDate" FROM cycle_count_lines n JOIN products p ON p.id = n.product_id
      WHERE n.cell_id = $1 AND n.balance_id IS NULL ORDER BY p.sku, n.lot_no`, [cell.id])).rows;
  return {
    locationId, code: cell.code, times: cell.times, seen: seenKey(balances),
    goods: balances.map((b) => ({ balanceId: b.id, sku: b.sku, name: b.name, lotNo: b.lot_no, serialNo: b.serial_no, unitCode: b.hu_code, expiryDate: b.expiry_date, stockStatus: b.stock_status })),
    found: found.filter((f) => !balances.some((b) => b.sku === f.sku && b.lot_no === f.lotNo)),
  };
}

export interface CellCount { seen?: string; goods?: { balanceId?: string; qty?: unknown }[]; found?: { sku?: string; lotNo?: unknown; expiryDate?: unknown; qty?: unknown }[] }

/** A whole cell at once. Answers which goods differ, not by how much: the counter looks again without being led. */
export async function countCell(tx: Tx, warehouseId: string, countId: string, locationId: string, input: CellCount, actor: string) {
  const count = await findOpen(tx, warehouseId, countId, true);
  const cell = await findCell(tx, countId, locationId);
  const balances = await loadBalances(tx, locationId);
  if (input.seen !== seenKey(balances)) throw httpError(409, `ของในช่อง ${cell.code} เข้าหรือออกระหว่างที่นับ นับช่องนี้ใหม่`, { recount: true });

  const typed = new Map((input.goods ?? []).map((g) => [g.balanceId, g.qty]));
  const lines = balances.map((b) => ({
    productId: b.product_id, sku: b.sku, unitId: b.handling_unit_id, lotNo: b.lot_no, serialNo: b.serial_no, status: b.stock_status, expiryDate: b.expiry_date,
    balanceId: b.id as string | null, version: b.row_version as number | null, expected: b.qty, counted: readCount(typed.get(b.id), `ยอดนับ ${b.sku}${b.lot_no ? ` Lot ${b.lot_no}` : ''}`),
  }));
  const found = input.found ?? [];
  if (!Array.isArray(found) || found.length > MAX_FOUND) throw httpError(400, 'รายการที่พบเพิ่มไม่ถูกต้อง');
  const skuOf = (f: { sku?: string }) => String(f?.sku ?? '').trim().toUpperCase();
  const products = new Map((await tx.query('SELECT id, sku, lot_control, expiry_control FROM products WHERE sku = ANY($1)', [found.map(skuOf)])).rows.map((p) => [p.sku, p]));
  for (const f of found) {
    const sku = skuOf(f), product = products.get(sku);
    if (!product) throw httpError(400, sku ? `ไม่พบสินค้า ${sku.slice(0, 40)}` : 'ใส่ SKU ของที่พบเพิ่ม');
    const lotNo = text(f.lotNo, 'Lot', 40, false) ?? '';
    const expiryDate = date(f.expiryDate, 'วันหมดอายุ');
    const counted = readCount(f.qty, `ยอดนับ ${sku}`);
    if (counted === 0) continue; // looked again, not there after all
    if (product.lot_control && !lotNo) throw httpError(400, `${sku} คุม Lot: ใส่ Lot`);
    if (product.expiry_control && !expiryDate) throw httpError(400, `${sku} คุมวันหมดอายุ: ใส่วันหมดอายุ`);
    if (lines.some((l) => l.sku === sku && l.lotNo === lotNo && l.status === 'good' && !l.serialNo && !l.unitId)) {
      throw httpError(409, `${sku}${lotNo ? ` Lot ${lotNo}` : ''} อยู่ในรายการของช่องนี้แล้ว ใส่ยอดรวมที่บรรทัดนั้น`);
    }
    lines.push({ productId: product.id, sku, unitId: null, lotNo, serialNo: '', status: 'good', expiryDate, balanceId: null, version: null, expected: 0, counted });
  }

  await tx.query('DELETE FROM cycle_count_lines WHERE cell_id = $1', [cell.id]);
  await tx.query(
    `INSERT INTO cycle_count_lines (cell_id, product_id, handling_unit_id, lot_no, serial_no, stock_status, expiry_date, balance_id, balance_version, expected_qty, counted_qty)
     SELECT $1, "productId", "unitId", "lotNo", "serialNo", status, "expiryDate", "balanceId", version, expected, counted
       FROM jsonb_to_recordset($2::jsonb) AS x("productId" uuid, "unitId" uuid, "lotNo" text, "serialNo" text, status text, "expiryDate" date,
                                               "balanceId" uuid, version int, expected numeric, counted numeric)`, [cell.id, JSON.stringify(lines)]);
  await tx.query('UPDATE cycle_count_cells SET counted_by = $2, counted_at = clock_timestamp(), times = times + 1 WHERE id = $1', [cell.id, actor]);
  await touch(tx, count.id);
  return { code: cell.code, different: lines.filter((l) => l.counted !== l.expected).map((l) => ({ sku: l.sku, lotNo: l.lotNo })) };
}

/** A manager does not trust a number: the cell goes back to the counters. */
export async function askRecount(tx: Tx, warehouseId: string, countId: string, locationId: string, actor: string) {
  const count = await findOpen(tx, warehouseId, countId, true);
  const cell = await findCell(tx, countId, locationId);
  const lines = (await loadLines(tx, countId)).filter((l) => l.code === cell.code).map(({ sku, lotNo, expected, counted }) => ({ sku, lotNo, expected, counted }));
  await tx.query('DELETE FROM cycle_count_lines WHERE cell_id = $1 AND balance_id IS NOT NULL', [cell.id]); // found goods stay on the list to look for
  await tx.query('UPDATE cycle_count_cells SET counted_by = NULL, counted_at = NULL WHERE id = $1', [cell.id]);
  await touch(tx, count.id);
  await audit(tx, 'cycle_count', count.id, 'recount', { code: cell.code, lines }, null, actor);
  return { ok: true };
}

export async function cancelCount(tx: Tx, warehouseId: string, id: string, actor: string) {
  const count = await findOpen(tx, warehouseId, id, true);
  await finish(tx, count.id, 'cancelled', actor);
  await audit(tx, 'cycle_count', count.id, 'cancel', null, { no: count.no }, actor);
  return { ok: true };
}

/**
 * Makes the system agree with the floor, all differences or none. Each needs a reason; `unknown` is an honest one.
 * Cells nobody counted are let go and stay due. `revision` is the one the manager was looking at.
 */
export async function closeCount(tx: Tx, warehouseId: string, id: string, input: { revision?: number; reasons?: { id?: string; reason?: unknown; note?: unknown }[] }, actor: string) {
  const count = await findOpen(tx, warehouseId, id, true);
  if (input.revision !== count.revision) throw httpError(409, 'มีคนนับเพิ่มหลังจากที่เปิดหน้านี้ ตรวจยอดล่าสุดแล้วปิดใบอีกครั้ง');
  // Arrivals, cells, balances: the order everyone locks them in. SHARE lets the ledger's own references to the cells through.
  await lockArrivals(tx, warehouseId);
  await tx.query('SELECT 1 FROM locations WHERE id IN (SELECT location_id FROM cycle_count_cells WHERE count_id = $1) ORDER BY id FOR SHARE', [id]);
  await tx.query(
    `SELECT 1 FROM inventory WHERE id IN (SELECT n.balance_id FROM cycle_count_lines n JOIN cycle_count_cells cc ON cc.id = n.cell_id WHERE cc.count_id = $1) ORDER BY id FOR UPDATE`, [id]);

  const { cells } = await getCount(tx, warehouseId, id, { withLines: false });
  const counted = cells.filter((c: { countedAt: string | null }) => c.countedAt).length;
  if (counted === 0) throw httpError(409, 'ยังไม่ได้นับสักช่อง');
  const different = (await loadLines(tx, id)).filter((l) => l.counted !== l.expected);
  const moved = [...new Set(different.filter((l) => l.problem === 'moved').map((l) => l.code))];
  if (moved.length > 0) throw httpError(409, `${some(moved)} มีของเข้าหรือออกหลังจากที่นับ นับช่องนั้นใหม่ก่อน`);
  const closed = [...new Set(different.filter((l) => l.problem === 'closed').map((l) => l.code))];
  if (closed.length > 0) throw httpError(409, `${some(closed)} ปิดอยู่ เปิดใช้ช่องก่อนจึงเพิ่มยอดได้`);

  const reserved = [...new Set(different.filter((l) => l.problem === 'reserved').map((l) => l.code))];
  if (reserved.length > 0) throw httpError(409, `${some(reserved)} มีของที่จองไว้ให้รอบหยิบมากกว่าที่นับได้ ให้คนหยิบแจ้งของไม่ครบในรอบก่อน แล้วนับช่องนั้นใหม่`);

  const reasons = new Map((input.reasons ?? []).map((r) => [r.id, r]));
  await postAdjustments(tx, warehouseId, different.map((l) => ({
    locationId: l.locationId, productId: l.productId, unitId: l.unitId, lotNo: l.lotNo, serialNo: l.serialNo, status: l.stockStatus, expiryDate: l.expiryDate,
    delta: round(l.counted - l.expected), uom: l.uom, ...readReason(reasons.get(l.id) ?? {}), countLineId: l.id,
  })), `COUNT-${count.no}`, actor);
  await finish(tx, id, 'closed', actor);
  await audit(tx, 'cycle_count', id, 'close', null, { no: count.no, cells: cells.length, counted, adjusted: different.length }, actor);
  return { no: count.no, cells: cells.length, counted, adjusted: different.length };
}

// ───────────────────────────── the count in the database ─────────────────────────────

/** Every writer locks the count first, so a count that is being closed takes no more numbers. */
async function findOpen(tx: Tx, warehouseId: string, id: string, lock: boolean): Promise<{ id: string; no: number; revision: number }> {
  const count = (await tx.query(`SELECT id, no, status, revision FROM cycle_counts WHERE id = $2 AND warehouse_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [warehouseId, id])).rows[0];
  if (!count) throw httpError(404, 'ไม่พบใบนับนี้');
  if (count.status !== 'open') throw httpError(409, `COUNT-${count.no} ${count.status === 'closed' ? 'ปิดไปแล้ว' : 'ถูกยกเลิกแล้ว'}`);
  return count;
}

async function findCell(tx: Tx, countId: string, locationId: string): Promise<{ id: string; code: string; times: number }> {
  const cell = (await tx.query(
    'SELECT cc.id, cc.times, l.code, l.status FROM cycle_count_cells cc JOIN locations l ON l.id = cc.location_id WHERE cc.count_id = $1 AND cc.location_id = $2', [countId, locationId])).rows[0];
  if (!cell) throw httpError(404, 'ช่องนี้ไม่อยู่ในใบนับ');
  if (!['active', 'blocked', 'damaged'].includes(cell.status)) throw httpError(409, `ช่อง ${cell.code} ไม่อยู่ในผังแล้ว ข้ามช่องนี้ได้`);
  return cell;
}

async function loadBalances(tx: Tx, locationId: string): Promise<Record<string, any>[]> {
  return (await tx.query(
    `SELECT i.id, i.row_version, i.product_id, i.handling_unit_id, i.lot_no, i.serial_no, i.stock_status, i.expiry_date, i.qty, p.sku, p.name, h.hu_code
       FROM inventory i JOIN products p ON p.id = i.product_id LEFT JOIN handling_units h ON h.id = i.handling_unit_id
      WHERE i.location_id = $1 AND i.qty > 0 ORDER BY p.sku, i.lot_no, i.id`, [locationId])).rows;
}
const seenKey = (balances: Record<string, any>[]) => balances.map((b) => `${b.id}:${b.row_version}`).join(',');

const touch = (tx: Tx, id: string) => tx.query('UPDATE cycle_counts SET revision = revision + 1 WHERE id = $1', [id]);

async function finish(tx: Tx, id: string, status: 'closed' | 'cancelled', actor: string): Promise<void> {
  await tx.query('UPDATE cycle_counts SET status = $2, closed_by = $3, closed_at = now() WHERE id = $1', [id, status, actor]);
  await tx.query('UPDATE cycle_count_cells SET is_open = false WHERE count_id = $1', [id]);
}
