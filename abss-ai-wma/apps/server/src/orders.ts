// Pick orders: several products that leave together. The plan gives each line its goods by FIFO (pick.ts), then puts
// the cells in walking order, so one walk serves the whole order. Confirming takes everything on it at once, or nothing.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { text } from './fields.ts';
import { readLines, round, type Line } from './goods.ts';
import { reachCells, type Reach } from './in-front.ts';
import { freeStock, lockStock, takeFifo, type Balance, type PickPlan } from './pick.ts';
import { audit } from './rows.ts';

export interface OrderInput {
  refDoc?: unknown; note?: unknown; lines?: { sku?: unknown; qty?: unknown; uom?: unknown; lotNo?: unknown }[];
  /** When editing: the revision the person was looking at. */
  revision?: number;
}
/** `qty` is in the product's base unit; the line asked for it in `orderUom`, `perOrderUom` base units each. */
interface OrderPick { sku: string; name: string; lotNo: string; receivedDate: string; expiryDate: string | null; qty: number; uom: string; orderUom: string; perOrderUom: number; available: number }
export interface OrderPlan {
  /** Names this exact plan of this revision: saving takes what the person saw, or nothing. */
  key: string;
  order: { id: string; no: number; refDoc: string | null; note: string | null };
  /** One stop per cell, in walking order, each with what has to be moved before it. */
  stops: ({ locationId: string; code: string; picks: OrderPick[] } & Reach)[];
  /** What the warehouse cannot give, in base units. With anything here the order cannot be confirmed. */
  short: Short[];
  skipped: Skipped[];
}
export interface Short { sku: string; lotNo: string; wanted: number; found: number; uom: string }
export type Skipped = PickPlan['skipped'][number] & { sku: string; uom: string };
/** An order line that waits to be picked; `factor` is base units in one of its `uom`. */
export interface OpenLine { id: string; no: number; order_id: string; lot_no: string; qty: number; uom: string; product_id: string; sku: string; name: string; base_uom: string; factor: number }

const CLOSED_SHOWN = 100;

// ───────────────────────────── reading ─────────────────────────────

const ORDER = `o.id, o.no, o.status, o.ref_doc AS "refDoc", o.note, o.revision, o.created_by AS "createdBy", o.created_at AS "createdAt",
  o.closed_by AS "closedBy", o.closed_at AS "closedAt",
  (SELECT r.no FROM pick_rounds r WHERE r.id = o.round_id) AS "roundNo", (SELECT f.no FROM pick_orders f WHERE f.id = o.rest_of) AS "restOfNo",
  (SELECT f.no FROM pick_orders f WHERE f.rest_of = o.id) AS "restNo",
  (SELECT json_build_object('kind', x.kind, 'note', x.note, 'by', x.reported_by) FROM pick_errors x WHERE x.order_id = o.id) AS error,
  (SELECT json_agg(json_build_object('sku', p.sku, 'name', p.name, 'qty', n.qty, 'uom', n.uom, 'lotNo', n.lot_no) ORDER BY n.line_no)
     FROM pick_order_lines n JOIN products p ON p.id = n.product_id WHERE n.order_id = o.id) AS lines`;

/** `taken`: what a round has already picked for an order that still waits for the rest. */
export const listOpenOrders = async (tx: Tx, warehouseId: string) =>
  (await tx.query(`SELECT ${ORDER},
      (SELECT coalesce(json_agg(json_build_object('sku', t.sku, 'qty', t.qty, 'uom', t.base_uom) ORDER BY t.sku), '[]') FROM (
         SELECT p.sku, p.base_uom, sum(m.qty_base) AS qty FROM pick_order_picks k JOIN pick_order_lines n ON n.id = k.line_id
           JOIN stock_movements m ON m.id = k.movement_id JOIN products p ON p.id = m.product_id
          WHERE n.order_id = o.id GROUP BY p.sku, p.base_uom) t) AS taken
    FROM pick_orders o WHERE o.warehouse_id = $1 AND o.status = 'open' ORDER BY o.no`, [warehouseId])).rows;

/** Open orders, oldest first; the latest closed ones; and how much of each SKU this warehouse could give right now. */
export async function listOrders(tx: Tx, warehouseId: string) {
  const open = await listOpenOrders(tx, warehouseId);
  const closed = (await tx.query(
    `SELECT ${ORDER} FROM pick_orders o WHERE o.warehouse_id = $1 AND o.status <> 'open' ORDER BY o.closed_at DESC, o.no DESC LIMIT ${CLOSED_SHOWN}`, [warehouseId])).rows;
  const stock = (await tx.query(
    `SELECT p.sku, sum(i.qty - i.qty_reserved) AS free
       FROM inventory i JOIN products p ON p.id = i.product_id JOIN locations l ON l.id = i.location_id JOIN warehouses w ON w.id = i.warehouse_id
      WHERE i.warehouse_id = $1 AND i.stock_status = 'good' AND l.status = 'active'
        AND (i.expiry_date IS NULL OR i.expiry_date >= (now() AT TIME ZONE w.timezone)::date)
      GROUP BY p.sku`, [warehouseId])).rows;
  return { open, closed, free: Object.fromEntries(stock.map((s) => [s.sku, s.free])) };
}

/** One order and, once picked, where its goods came from. */
export async function getOrder(tx: Tx, warehouseId: string, id: string) {
  const order = (await tx.query(`SELECT ${ORDER} FROM pick_orders o WHERE o.id = $2 AND o.warehouse_id = $1`, [warehouseId, id])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบเบิกนี้');
  const picks = (await tx.query(
    `SELECT l.code, p.sku, m.lot_no AS "lotNo", m.qty_base AS qty, p.base_uom AS uom
       FROM pick_order_picks k JOIN pick_order_lines n ON n.id = k.line_id JOIN stock_movements m ON m.id = k.movement_id
       JOIN locations l ON l.id = m.from_location_id JOIN products p ON p.id = m.product_id
      WHERE n.order_id = $1 ORDER BY l.zone_code, l.pick_sequence NULLS LAST, l.code, n.line_no, m.lot_no`, [id])).rows;
  return { ...order, picks };
}

// ───────────────────────────── writing ─────────────────────────────

export async function createOrder(tx: Tx, warehouseId: string, input: OrderInput, actor: string) {
  const order = await readOrder(tx, input);
  if (!(await tx.query('SELECT 1 FROM warehouses WHERE id = $1', [warehouseId])).rows[0]) throw httpError(404, 'ไม่พบคลังนี้');
  return insertOrder(tx, warehouseId, order, actor);
}

/** A new open order. `restOf`: the order whose missing goods it asks for. */
export async function insertOrder(tx: Tx, warehouseId: string, order: { refDoc: string | null; note: string | null; lines: NewLine[] }, actor: string, restOf: string | null = null): Promise<{ id: string; no: number }> {
  // One at a time per warehouse, so two people creating at once get two numbers.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.pick_orders:' || $1::text, 0))", [warehouseId]);
  const { id, no } = (await tx.query(
    `INSERT INTO pick_orders (warehouse_id, no, ref_doc, note, created_by, rest_of)
     SELECT $1, coalesce(max(no), 0) + 1, $2, $3, $4, $5 FROM pick_orders WHERE warehouse_id = $1 RETURNING id, no`, [warehouseId, order.refDoc, order.note, actor, restOf])).rows[0];
  await writeLines(tx, id, order.lines);
  // where an outside system said it goes
  if (restOf) await tx.query('INSERT INTO packings (order_id, recipient, address, phone, updated_by) SELECT $1, recipient, address, phone, $3 FROM packings WHERE order_id = $2', [id, restOf, actor]);
  await audit(tx, 'pick_order', id, 'create', null, { no, ...order }, actor);
  return { id, no };
}

/** Replaces the whole order. */
export async function updateOrder(tx: Tx, warehouseId: string, id: string, input: OrderInput, actor: string) {
  const after = await readOrder(tx, input);
  const open = await findOpen(tx, warehouseId, id, true);
  if (input.revision !== open.revision) throw httpError(409, `มีคนแก้ PICK-${open.no} หลังจากที่เปิดหน้านี้ ปิดแล้วเปิดใหม่เพื่อดูล่าสุด`);
  const before = await getOrder(tx, warehouseId, id);
  await tx.query('UPDATE pick_orders SET ref_doc = $2, note = $3, revision = revision + 1 WHERE id = $1', [id, after.refDoc, after.note]);
  await tx.query('DELETE FROM pick_order_lines WHERE order_id = $1', [id]);
  await writeLines(tx, id, after.lines);
  await audit(tx, 'pick_order', id, 'edit', { refDoc: before.refDoc, note: before.note, lines: before.lines }, after, actor);
  return { id, no: open.no };
}

/** Keeps the order and its number, but it can no longer be picked. */
export async function cancelOrder(tx: Tx, warehouseId: string, id: string, actor: string) {
  const { no } = await findOpen(tx, warehouseId, id, true);
  await closeOrder(tx, id, 'cancelled', actor);
  await audit(tx, 'pick_order', id, 'cancel', null, { no }, actor);
  return { id, no };
}

export async function pickOrder(tx: Tx, warehouseId: string, id: string, input: { save?: boolean; plan?: string; seconds?: unknown }, actor: string): Promise<OrderPlan> {
  // The order is locked first and the stock second, by everyone, so two confirmations wait for each other.
  const order = await findOpen(tx, warehouseId, id, Boolean(input.save));
  const { taken, short, skipped } = await allot(tx, warehouseId, [id], Boolean(input.save));

  const byCell = groupBy(taken, (t) => t.row.location_id);
  const reach = await reachCells(tx, warehouseId, [...byCell.keys()], taken.map(({ row, qty }) => ({ id: row.id, location_id: row.location_id, qty })));

  const plan: OrderPlan = {
    key: `${order.revision}|${taken.map((t) => `${t.row.id}:${t.qty}`).join(',')}`,
    order: { id, no: order.no, refDoc: order.ref_doc, note: order.note }, short: short.map(({ no: _, ...s }) => s), skipped,
    stops: [...reach].map(([locationId, inTheWay]) => ({
      locationId, code: byCell.get(locationId)![0].row.code, ...inTheWay,
      picks: byCell.get(locationId)!.map(({ line, row, qty, available }) => ({
        sku: line.sku, name: line.name, lotNo: row.lot_no, receivedDate: row.received, expiryDate: row.expiry_date,
        qty, uom: line.base_uom, orderUom: line.uom, perOrderUom: line.factor, available,
      })),
    })),
  };
  if (!input.save) return plan;

  if (short.length > 0) throw httpError(409, `สต็อกไม่พอ ${short.length} รายการ ยังไม่ได้ตัดสต็อก`, plan);
  if (input.plan !== plan.key) throw httpError(409, 'ใบเบิกหรือสต็อกเปลี่ยนไปหลังจากดูแผน ตรวจแผนใหม่แล้วยืนยันอีกครั้ง', plan);
  await tx.query(
    `INSERT INTO pick_order_picks (line_id, movement_id)
     SELECT x.line, post_stock_movement($1, 'pick', x.product, x.qty, x.uom, x.cell, NULL, x.lot, x.serial, NULL, x.unit, 'good', 'good', $3, $4)
       FROM jsonb_to_recordset($2::jsonb) AS x(line uuid, product uuid, qty numeric, uom text, cell uuid, lot text, serial text, unit uuid)`,
    [warehouseId, JSON.stringify(taken.map(({ line, row, qty }) => ({
      line: line.id, product: line.product_id, qty, uom: line.base_uom, cell: row.location_id, lot: row.lot_no, serial: row.serial_no, unit: row.handling_unit_id,
    }))), `PICK-${order.no}`, actor]);
  await closeOrder(tx, id, 'picked', actor);
  await recordWalk(tx, warehouseId, { orderId: id }, new Set(taken.map((t) => t.row.id)).size, input.seconds, actor);
  return plan;
}

const WALK_MAX = 7 * 86_400; // seconds
/** How long the picker's device says the walk took, for the KPI page. A device that does not say is no reason to refuse the goods. */
export async function recordWalk(tx: Tx, warehouseId: string, of: { orderId?: string; roundId?: string }, picks: number, seconds: unknown, actor: string): Promise<void> {
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > WALK_MAX) return;
  await tx.query('INSERT INTO pick_walks (warehouse_id, order_id, round_id, picks, seconds, picked_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [warehouseId, of.orderId ?? null, of.roundId ?? null, picks, seconds, actor]);
}

const ERROR_KINDS = ['product', 'quantity', 'lot', 'damaged', 'other'];
/** Says that a picked order turned out wrong, or with `kind` null that it did not. Stock stays as it is: that is corrected by an adjustment or a receipt. */
export async function reportError(tx: Tx, warehouseId: string, id: string, input: { kind?: unknown; note?: unknown }, actor: string) {
  const order = (await tx.query('SELECT no, status FROM pick_orders WHERE id = $2 AND warehouse_id = $1 FOR UPDATE', [warehouseId, id])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบเบิกนี้');
  if (order.status !== 'picked') throw httpError(409, `PICK-${order.no} ยังไม่ได้เบิก แจ้งหยิบผิดได้หลังเบิกแล้ว`);
  const before = (await tx.query('SELECT kind AS "errorKind", note FROM pick_errors WHERE order_id = $1', [id])).rows[0] ?? null;
  if (input.kind === null) {
    if (!before) return { id, no: order.no };
    await tx.query('DELETE FROM pick_errors WHERE order_id = $1', [id]);
    await audit(tx, 'pick_order', id, 'not_wrong', before, null, actor);
    return { id, no: order.no };
  }
  if (!ERROR_KINDS.includes(String(input.kind))) throw httpError(400, 'เลือกว่าผิดเรื่องอะไร');
  const after = { errorKind: String(input.kind), note: text(input.note, 'รายละเอียด', 200, input.kind === 'other') };
  await tx.query(
    `INSERT INTO pick_errors (order_id, kind, note, reported_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_id) DO UPDATE SET kind = $2, note = $3, reported_by = $4, reported_at = now()`, [id, after.errorKind, after.note, actor]);
  await audit(tx, 'pick_order', id, 'wrong', before, after, actor);
  return { id, no: order.no };
}

export interface Take { line: OpenLine; row: Balance; qty: number; available: number }

/** Gives the lines of these orders their goods by FIFO, in walking order. An order written earlier chooses before a later one. */
export async function allot(tx: Tx, warehouseId: string, orderIds: string[], lock: boolean): Promise<{ lines: OpenLine[]; taken: Take[]; short: (Short & { no: number })[]; skipped: Skipped[] }> {
  const lines: OpenLine[] = (await tx.query(
    `SELECT n.id, o.no, n.order_id, n.lot_no, n.qty, n.uom, p.id AS product_id, p.sku, p.name, p.base_uom,
            CASE WHEN p.base_uom = n.uom THEN 1::numeric ELSE u.factor_to_base END AS factor
       FROM pick_order_lines n JOIN pick_orders o ON o.id = n.order_id JOIN products p ON p.id = n.product_id LEFT JOIN product_uoms u ON u.product_id = p.id AND u.uom = n.uom
      WHERE n.order_id = ANY($1) ORDER BY o.no, n.line_no`, [orderIds])).rows;
  const lost = lines.find((l) => l.factor === null);
  if (lost) throw httpError(409, `${lost.sku} ไม่มีหน่วย ${lost.uom} แล้ว แก้ใบเบิก${orderIds.length > 1 ? ` PICK-${lost.no} ` : ''}ก่อน`);

  const productIds = [...new Set(lines.map((l) => l.product_id))];
  if (lock) await lockStock(tx, warehouseId, productIds);
  const stock = groupBy(await freeStock(tx, warehouseId, productIds), (b) => b.product_id);

  const taken: Take[] = [];
  const short: (Short & { no: number })[] = [];
  const skipped = new Map<string, Skipped>();
  // Lines that name a Lot choose first: a line that takes any Lot must not use up the one another line needs.
  for (const line of [...lines].sort((a, b) => Number(Boolean(b.lot_no)) - Number(Boolean(a.lot_no)))) {
    const wanted = round(line.qty * line.factor);
    const got = takeFifo(stock.get(line.product_id) ?? [], wanted, line.lot_no || null);
    if (got.left > 0) short.push({ no: line.no, sku: line.sku, lotNo: line.lot_no, wanted, found: round(wanted - got.left), uom: line.base_uom });
    for (const s of got.skipped) skipped.set(`${line.sku} ${s.code} ${s.qty}`, { ...s, sku: line.sku, uom: line.base_uom });
    taken.push(...got.taken.map((t) => ({ line, ...t })));
  }
  taken.sort((a, b) => inOrder(a.row.zone_code, b.row.zone_code)
    || inOrder(a.row.pick_sequence ?? Infinity, b.row.pick_sequence ?? Infinity) || inOrder(a.row.code, b.row.code));
  return { lines, taken, short, skipped: [...skipped.values()] };
}

/** Every zone counts its walk from the start, so a walk finishes one zone before the next. */
const inOrder = <T extends string | number>(a: T, b: T) => (a < b ? -1 : Number(a > b));

export function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

// ───────────────────────────── the order in the database ─────────────────────────────

async function findOpen(tx: Tx, warehouseId: string, id: string, lock: boolean) {
  const order = (await tx.query(
    `SELECT id, no, status, revision, ref_doc, note, round_id FROM pick_orders WHERE id = $2 AND warehouse_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [warehouseId, id])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบเบิกนี้');
  if (order.status !== 'open') throw httpError(409, `PICK-${order.no} ${order.status === 'picked' ? 'เบิกไปแล้ว' : 'ถูกยกเลิกแล้ว'}`);
  if (order.round_id) throw httpError(409, `PICK-${order.no} อยู่ในรอบหยิบแล้ว หยิบจากรอบ หรือยกเลิกรอบก่อน`);
  return order;
}
export const closeOrder = (tx: Tx, id: string, status: 'picked' | 'cancelled', actor: string) =>
  tx.query('UPDATE pick_orders SET status = $2, closed_by = $3, closed_at = now() WHERE id = $1', [id, status, actor]);

export type NewLine = Pick<Line, 'productId' | 'lotNo' | 'qty' | 'uom'>;
const writeLines = (tx: Tx, id: string, lines: NewLine[]) => tx.query(
  `INSERT INTO pick_order_lines (order_id, line_no, product_id, lot_no, qty, uom)
   SELECT $1, x.no, x."productId", x."lotNo", x.qty, x.uom
     FROM jsonb_to_recordset($2::jsonb) AS x(no int, "productId" uuid, "lotNo" text, qty numeric, uom text)`,
  [id, JSON.stringify(lines.map((l, i) => ({ no: i + 1, ...l })))]);

export async function readOrder(tx: Tx, input: OrderInput): Promise<{ refDoc: string | null; note: string | null; lines: Line[] }> {
  return { lines: await readLines(tx, input.lines, 'ใบเบิก'), refDoc: text(input.refDoc, 'เอกสารอ้างอิง', 60, false), note: text(input.note, 'หมายเหตุ', 200, false) };
}
