// Purchase orders: what should arrive, and the deliveries that brought it. One delivery is saved as a whole: every
// product on it, good, waiting for inspection or damaged, into the cells the person saw, or nothing.

import { assertFits } from './capacity.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, date, flag, text } from './fields.ts';
import { assertSameExpiry, readGoods, readLines, requireTrace, round } from './goods.ts';
import { lockArrivals, planPutaway, type Condition, type PutawayPlan } from './putaway.ts';
import { audit } from './rows.ts';

export interface PurchaseInput {
  code?: unknown; supplier?: unknown; expectedDate?: unknown; inspect?: unknown; note?: unknown;
  lines?: { sku?: unknown; qty?: unknown; uom?: unknown }[];
  /** When editing: the revision the person was looking at. */
  revision?: number;
}
export interface ReceiptInput {
  refDoc?: unknown; avoid?: unknown; save?: boolean; plan?: string;
  /** One line of the order may come as several rows: another Lot, or some of it damaged. `toCode` empty = the system chooses the cells. */
  rows?: { lineId?: string; qty?: unknown; uom?: string; lotNo?: string; expiryDate?: string; condition?: Condition; toCode?: string }[];
}
type Placed = Pick<PutawayPlan, 'uom' | 'expired'> & {
  row: number; sku: string; lotNo: string; condition: Condition;
  /** `after`, `capacity`: as in PutawayPlan; absent when the person named the cell. */
  cells: { locationId: string; code: string; qty: number; after?: number; capacity?: number; capacityUom?: string }[];
};
/** `complete`: with this delivery everything on the order has arrived. */
export interface ReceiptPlan { key: string; rows: Placed[]; complete: boolean }

const CONDITIONS: Condition[] = ['good', 'qc_pending', 'damaged'];
const MAX_ROWS = 200;
const CLOSED_SHOWN = 100;
const th = (n: number) => n.toLocaleString('en', { maximumFractionDigits: 3 });

// ───────────────────────────── reading ─────────────────────────────

// `ordered` and the four after it are in base units; damaged goods have arrived too.
const ORDER = `o.id, o.code, o.supplier, o.expected_date AS "expectedDate", o.inspect, o.note, o.status, o.revision,
  o.created_by AS "createdBy", o.created_at AS "createdAt", o.closed_by AS "closedBy", o.closed_at AS "closedAt",
  coalesce(o.status = 'open' AND o.expected_date < (now() AT TIME ZONE w.timezone)::date, false) AS late,
  (SELECT json_agg(json_build_object('id', n.id, 'sku', p.sku, 'name', p.name, 'qty', n.qty, 'uom', n.uom, 'baseUom', p.base_uom, 'ordered', n.qty_base,
            'lotControl', p.lot_control, 'expiryControl', p.expiry_control,
            'arrived', g.arrived, 'good', g.good, 'inspect', g.inspect, 'damaged', g.damaged) ORDER BY n.line_no)
     FROM purchase_order_lines n JOIN products p ON p.id = n.product_id
     CROSS JOIN LATERAL (
       SELECT coalesce(sum(m.qty_base), 0) AS arrived, coalesce(sum(m.qty_base) FILTER (WHERE m.to_status = 'good'), 0) AS good,
              coalesce(sum(m.qty_base) FILTER (WHERE m.to_status = 'qc_pending'), 0) AS inspect, coalesce(sum(m.qty_base) FILTER (WHERE m.to_status = 'damaged'), 0) AS damaged
         FROM purchase_receipt_moves r JOIN stock_movements m ON m.id = r.movement_id WHERE r.line_id = n.id) g
    WHERE n.order_id = o.id) AS lines`;
const FROM = 'FROM purchase_orders o JOIN warehouses w ON w.id = o.warehouse_id';

/** Open orders, the one due first on top; and the latest closed ones. */
export async function listPurchases(tx: Tx, warehouseId: string) {
  const open = (await tx.query(
    `SELECT ${ORDER} ${FROM} WHERE o.warehouse_id = $1 AND o.status = 'open' ORDER BY o.expected_date NULLS LAST, o.created_at`, [warehouseId])).rows;
  const closed = (await tx.query(
    `SELECT ${ORDER} ${FROM} WHERE o.warehouse_id = $1 AND o.status <> 'open' ORDER BY o.closed_at DESC, o.code LIMIT ${CLOSED_SHOWN}`, [warehouseId])).rows;
  return { open, closed };
}

/** One order with its deliveries and where each put its goods. */
export async function getPurchase(tx: Tx, warehouseId: string, id: string) {
  const order = (await tx.query(`SELECT ${ORDER} ${FROM} WHERE o.id = $2 AND o.warehouse_id = $1`, [warehouseId, id])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบสั่งซื้อนี้');
  const receipts = (await tx.query(
    `SELECT r.id, r.ref_doc AS "refDoc", r.received_by AS "receivedBy", r.received_at AS "receivedAt",
            (SELECT json_agg(json_build_object('sku', p.sku, 'code', l.code, 'lotNo', m.lot_no, 'expiryDate', m.expiry_date, 'qty', m.qty, 'uom', m.uom, 'condition', m.to_status)
                             ORDER BY n.line_no, m.lot_no, m.to_status, l.code)
               FROM purchase_receipt_moves v JOIN stock_movements m ON m.id = v.movement_id JOIN purchase_order_lines n ON n.id = v.line_id
               JOIN locations l ON l.id = m.to_location_id JOIN products p ON p.id = m.product_id WHERE v.receipt_id = r.id) AS goods
       FROM purchase_receipts r WHERE r.order_id = $1 ORDER BY r.received_at DESC, r.id`, [id])).rows;
  return { ...order, receipts };
}

// ───────────────────────────── writing ─────────────────────────────

export async function createPurchase(tx: Tx, warehouseId: string, input: PurchaseInput, actor: string) {
  const order = await readPurchase(tx, input);
  if (!(await tx.query('SELECT 1 FROM warehouses WHERE id = $1', [warehouseId])).rows[0]) throw httpError(404, 'ไม่พบคลังนี้');
  const { id } = (await tx.query(
    `INSERT INTO purchase_orders (warehouse_id, code, supplier, expected_date, inspect, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [warehouseId, order.code, order.supplier, order.expectedDate, order.inspect, order.note, actor])).rows[0];
  await writeLines(tx, id, order.lines);
  await audit(tx, 'purchase_order', id, 'create', null, order, actor);
  return { id, code: order.code };
}

/** Replaces the order, but never below what has already arrived. */
export async function updatePurchase(tx: Tx, warehouseId: string, id: string, input: PurchaseInput, actor: string) {
  const after = await readPurchase(tx, input);
  await findOpen(tx, warehouseId, id, input.revision);
  const before = await getPurchase(tx, warehouseId, id);
  for (const old of before.lines.filter((l: any) => l.arrived > 0)) {
    const now = after.lines.find((l) => l.sku === old.sku && l.uom === old.uom);
    if (!now) throw httpError(409, `${old.sku} รับเข้าแล้ว ${th(old.arrived)} ${old.baseUom} เอาออกหรือเปลี่ยนหน่วยไม่ได้`);
    if (now.baseQty < old.arrived) throw httpError(409, `${old.sku} รับเข้าแล้ว ${th(old.arrived)} ${old.baseUom} ลดต่ำกว่านี้ไม่ได้`);
  }
  await tx.query(
    'UPDATE purchase_orders SET code = $2, supplier = $3, expected_date = $4, inspect = $5, note = $6, revision = revision + 1 WHERE id = $1',
    [id, after.code, after.supplier, after.expectedDate, after.inspect, after.note]);
  await writeLines(tx, id, after.lines);
  if (await allArrived(tx, id)) await close(tx, id, 'received', actor);
  const { receipts, ...was } = before;
  await audit(tx, 'purchase_order', id, 'edit', was, after, actor);
  return { id, code: after.code };
}

/** An order nothing came in on. Its number may be used again. */
export async function cancelPurchase(tx: Tx, warehouseId: string, id: string, actor: string) {
  const { code } = await findOpen(tx, warehouseId, id);
  if ((await tx.query('SELECT 1 FROM purchase_receipts WHERE order_id = $1', [id])).rows[0]) throw httpError(409, `${code} รับเข้าไปบางส่วนแล้ว ยกเลิกไม่ได้ ใช้ปิดยอดค้างแทน`);
  await close(tx, id, 'cancelled', actor);
  await audit(tx, 'purchase_order', id, 'cancel', null, { code }, actor);
  return { id, code };
}

/** The rest will not come. */
export async function closePurchase(tx: Tx, warehouseId: string, id: string, input: { revision?: number }, actor: string) {
  const { code } = await findOpen(tx, warehouseId, id, input.revision ?? -1);
  if (!(await tx.query('SELECT 1 FROM purchase_receipts WHERE order_id = $1', [id])).rows[0]) throw httpError(409, `${code} ยังไม่ได้รับของ ใช้ยกเลิกแทน`);
  await close(tx, id, 'closed', actor);
  await audit(tx, 'purchase_order', id, 'close', null, { code }, actor);
  return { id, code };
}

/**
 * One delivery. The rows are really put away one after the other, so that each sees the cells the ones before it filled;
 * a plan is the same work, rolled back.
 */
export async function receivePurchase(tx: Tx, warehouseId: string, id: string, input: ReceiptInput, actor: string): Promise<ReceiptPlan> {
  const given = input.rows;
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'ใส่จำนวนที่รับอย่างน้อย 1 รายการ');
  if (given.length > MAX_ROWS) throw httpError(400, `รับได้ครั้งละไม่เกิน ${MAX_ROWS} รายการ`);
  const refDoc = text(input.refDoc, 'เลขใบส่งของ', 60, false);

  await tx.query('SAVEPOINT receipt');
  const order = await findOpen(tx, warehouseId, id);
  await lockArrivals(tx, warehouseId);
  const { lines }: { lines: any[] } = await getPurchase(tx, warehouseId, id);
  const receipt = (await tx.query('INSERT INTO purchase_receipts (order_id, ref_doc, received_by) VALUES ($1, $2, $3) RETURNING id', [id, refDoc, actor])).rows[0].id;

  const placed: Placed[] = [];
  const moves: { movement: string; line: string }[] = [];
  for (const [i, row] of given.entries()) {
    const line = lines.find((l) => l.id === row?.lineId);
    if (!line) throw httpError(400, `รายการที่ ${i + 1}: ไม่อยู่ในใบสั่งซื้อนี้`);
    try {
      const condition = row.condition ?? (order.inspect ? 'qc_pending' : 'good');
      if (!CONDITIONS.includes(condition)) throw httpError(400, 'เลือกสภาพสินค้า');
      if (order.inspect && condition === 'good') throw httpError(409, 'ใบนี้ต้องตรวจ QC ก่อน รับเป็นของดีไม่ได้');
      const goods = { sku: line.sku, qty: row.qty, uom: row.uom || line.uom, lotNo: row.lotNo, expiryDate: row.expiryDate, refDoc: order.code };
      const { baseQty, lotNo } = await readGoods(tx, goods);
      const due = round(line.ordered - line.arrived);
      if (baseQty > due) throw httpError(409, `เกินใบสั่งซื้อ ค้างรับ ${th(due)} ${line.baseUom} กำลังรับ ${th(baseQty)} ถ้าของมาเกินจริง ให้หัวหน้าคลังแก้จำนวนในใบก่อน`);
      line.arrived = round(line.arrived + baseQty);

      const about = { row: i, sku: line.sku, lotNo: lotNo ?? '', condition };
      if (blank(row.toCode)) {
        const { plan, store } = await planPutaway(tx, warehouseId, { ...goods, avoid: input.avoid }, condition);
        moves.push(...(await store(actor)).map((movement) => ({ movement, line: line.id })));
        placed.push({ ...about, uom: plan.uom, expired: plan.expired, cells: plan.lines });
      } else {
        const put = await putInto(tx, warehouseId, goods, String(row.toCode), condition, actor);
        moves.push({ movement: put.movement, line: line.id });
        placed.push({ ...about, uom: put.uom, expired: put.expired, cells: [put.cell] });
      }
    } catch (e: any) {
      if (e.statusCode && !e.message.startsWith(line.sku)) e.message = `${line.sku}${row.lotNo ? ` Lot ${row.lotNo}` : ''}: ${e.message}`;
      throw e;
    }
  }
  const complete = lines.every((l) => l.arrived >= l.ordered);
  const plan: ReceiptPlan = {
    // the condition and the Lot are in it: what is saved is what was read on the screen, not only where it goes
    key: `${order.revision}|${JSON.stringify(placed.map((p) => [p.sku, p.lotNo, p.condition, p.uom, ...p.cells.map((c) => [c.locationId, c.qty])]))}`, rows: placed, complete,
  };
  if (!input.save) {
    await tx.query('ROLLBACK TO SAVEPOINT receipt');
    return plan;
  }
  if (input.plan !== plan.key) throw httpError(409, 'ใบสั่งซื้อหรือช่องว่างเปลี่ยนไปหลังจากดูแผน ตรวจใหม่แล้วยืนยันอีกครั้ง', plan);
  await tx.query(
    `INSERT INTO purchase_receipt_moves (movement_id, receipt_id, line_id) SELECT x.movement, $1, x.line FROM jsonb_to_recordset($2::jsonb) AS x(movement uuid, line uuid)`,
    [receipt, JSON.stringify(moves)]);
  await tx.query('UPDATE purchase_orders SET revision = revision + 1 WHERE id = $1', [id]);
  if (complete) await close(tx, id, 'received', actor);
  return plan;
}

/** Into the cell the person named, if it fits. */
async function putInto(tx: Tx, warehouseId: string, input: { sku: string; qty: unknown; uom: string; lotNo?: string; expiryDate?: string; refDoc: string }, toCode: string, condition: Condition, actor: string) {
  const goods = await readGoods(tx, input);
  requireTrace(goods.product, input.lotNo, input.expiryDate);
  const expiryDate = date(input.expiryDate, 'วันหมดอายุ');
  const code = toCode.trim().toUpperCase();
  const cell = (await tx.query(
    `SELECT l.id, coalesce($3::date < (now() AT TIME ZONE w.timezone)::date, false) AS expired FROM locations l JOIN warehouses w ON w.id = l.warehouse_id
      WHERE l.warehouse_id = $1 AND l.code = $2 AND l.status <> 'retired' FOR KEY SHARE OF l`, [warehouseId, code, expiryDate])).rows[0];
  if (!cell) throw httpError(400, `ไม่พบ Location ${code}`);
  await assertFits(tx, goods, cell.id);
  await assertSameExpiry(tx, code, { sku: goods.product.sku, productId: goods.product.id, lotNo: goods.lotNo ?? '', condition, expiryDate }, cell.id);
  const movement: string = (await tx.query("SELECT post_stock_movement($1, 'receive', $2, $3, $4, NULL, $5, $6, '', $7, NULL, 'good', $8, $9, $10) AS id",
    [warehouseId, goods.product.id, goods.qty, goods.uom, cell.id, goods.lotNo ?? '', expiryDate, condition, goods.refDoc, actor])).rows[0].id;
  return { movement, uom: goods.uom, expired: cell.expired as boolean, cell: { locationId: cell.id as string, code, qty: goods.qty } };
}

// ───────────────────────────── the order in the database ─────────────────────────────

/** Locks the order; with `revision`, only as the person saw it. */
async function findOpen(tx: Tx, warehouseId: string, id: string, revision?: number): Promise<{ code: string; inspect: boolean; revision: number }> {
  const order = (await tx.query('SELECT code, status, inspect, revision FROM purchase_orders WHERE id = $2 AND warehouse_id = $1 FOR UPDATE', [warehouseId, id])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบสั่งซื้อนี้');
  if (order.status !== 'open') throw httpError(409, `${order.code} ${{ received: 'รับครบแล้ว', closed: 'ปิดยอดค้างไปแล้ว', cancelled: 'ถูกยกเลิกแล้ว' }[order.status as string]}`);
  if (revision !== undefined && revision !== order.revision) throw httpError(409, `${order.code} เปลี่ยนไปหลังจากที่เปิดหน้านี้ โหลดใหม่เพื่อดูล่าสุด`);
  return order;
}
const close = (tx: Tx, id: string, status: 'received' | 'closed' | 'cancelled', actor: string) =>
  tx.query('UPDATE purchase_orders SET status = $2, closed_by = $3, closed_at = now() WHERE id = $1', [id, status, actor]);

const allArrived = async (tx: Tx, id: string): Promise<boolean> => (await tx.query(
  `SELECT NOT EXISTS (SELECT 1 FROM purchase_order_lines n WHERE n.order_id = $1 AND n.qty_base >
     (SELECT coalesce(sum(m.qty_base), 0) FROM purchase_receipt_moves r JOIN stock_movements m ON m.id = r.movement_id WHERE r.line_id = n.id)) AS yes`, [id])).rows[0].yes;

/** Lines that stay keep their id, because receipts point to it. */
async function writeLines(tx: Tx, id: string, lines: Awaited<ReturnType<typeof readLines>>): Promise<void> {
  const list = JSON.stringify(lines.map((l, i) => ({ no: i + 1, ...l })));
  await tx.query(
    `DELETE FROM purchase_order_lines n WHERE n.order_id = $1
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS x("productId" uuid, uom text) WHERE x."productId" = n.product_id AND x.uom = n.uom)`, [id, list]);
  await tx.query(
    `INSERT INTO purchase_order_lines (order_id, line_no, product_id, qty, uom, qty_base)
     SELECT $1, x.no, x."productId", x.qty, x.uom, x."baseQty" FROM jsonb_to_recordset($2::jsonb) AS x(no int, "productId" uuid, qty numeric, uom text, "baseQty" numeric)
     ON CONFLICT (order_id, product_id, uom) DO UPDATE SET line_no = EXCLUDED.line_no, qty = EXCLUDED.qty, qty_base = EXCLUDED.qty_base`, [id, list]);
}

export async function readPurchase(tx: Tx, input: PurchaseInput) {
  const given = Array.isArray(input.lines) ? input.lines.map((l) => ({ sku: l?.sku, qty: l?.qty, uom: l?.uom })) : undefined; // which Lot comes is known at the door
  return {
    code: text(input.code, 'เลขที่ใบสั่งซื้อ', 60)!, supplier: text(input.supplier, 'ผู้ขาย', 120, false), expectedDate: date(input.expectedDate, 'วันที่นัดส่ง'),
    inspect: flag(input.inspect, 'ต้องตรวจ QC '), note: text(input.note, 'หมายเหตุ', 200, false), lines: await readLines(tx, given, 'ใบสั่งซื้อ'),
  };
}
