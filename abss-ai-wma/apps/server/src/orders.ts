// Pick orders: several products that leave together. The plan gives each line its goods by FIFO (pick.ts), then puts
// the cells in walking order, so one walk serves the whole order. Confirming takes everything on it at once, or nothing.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, number, text, unit } from './fields.ts';
import { round } from './goods.ts';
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
  short: { sku: string; lotNo: string; wanted: number; found: number; uom: string }[];
  skipped: (PickPlan['skipped'][number] & { sku: string; uom: string })[];
}

const MAX_LINES = 200;
const MAX_QTY = 10_000_000;
const MAX_BASE_QTY = 1_000_000_000;
const CLOSED_SHOWN = 100;

// ───────────────────────────── reading ─────────────────────────────

const ORDER = `o.id, o.no, o.status, o.ref_doc AS "refDoc", o.note, o.revision, o.created_by AS "createdBy", o.created_at AS "createdAt",
  o.closed_by AS "closedBy", o.closed_at AS "closedAt",
  (SELECT json_agg(json_build_object('sku', p.sku, 'name', p.name, 'qty', n.qty, 'uom', n.uom, 'lotNo', n.lot_no) ORDER BY n.line_no)
     FROM pick_order_lines n JOIN products p ON p.id = n.product_id WHERE n.order_id = o.id) AS lines`;

export const listOpenOrders = async (tx: Tx, warehouseId: string) =>
  (await tx.query(`SELECT ${ORDER} FROM pick_orders o WHERE o.warehouse_id = $1 AND o.status = 'open' ORDER BY o.no`, [warehouseId])).rows;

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
  // One at a time per warehouse, so two people creating at once get two numbers.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.pick_orders:' || $1::text, 0))", [warehouseId]);
  const { id, no } = (await tx.query(
    `INSERT INTO pick_orders (warehouse_id, no, ref_doc, note, created_by)
     SELECT $1, coalesce(max(no), 0) + 1, $2, $3, $4 FROM pick_orders WHERE warehouse_id = $1 RETURNING id, no`, [warehouseId, order.refDoc, order.note, actor])).rows[0];
  await writeLines(tx, id, order.lines);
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
  await close(tx, id, 'cancelled', actor);
  await audit(tx, 'pick_order', id, 'cancel', null, { no }, actor);
  return { id, no };
}

export async function pickOrder(tx: Tx, warehouseId: string, id: string, input: { save?: boolean; plan?: string }, actor: string): Promise<OrderPlan> {
  // The order is locked first and the stock second, by everyone, so two confirmations wait for each other.
  const order = await findOpen(tx, warehouseId, id, Boolean(input.save));
  const lines = (await tx.query(
    `SELECT n.id, n.lot_no, n.qty, n.uom, p.id AS product_id, p.sku, p.name, p.base_uom,
            CASE WHEN p.base_uom = n.uom THEN 1::numeric ELSE u.factor_to_base END AS factor
       FROM pick_order_lines n JOIN products p ON p.id = n.product_id LEFT JOIN product_uoms u ON u.product_id = p.id AND u.uom = n.uom
      WHERE n.order_id = $1 ORDER BY n.line_no`, [id])).rows;
  const lost = lines.find((l) => l.factor === null);
  if (lost) throw httpError(409, `${lost.sku} ไม่มีหน่วย ${lost.uom} แล้ว แก้ใบเบิกก่อน`);

  const productIds = [...new Set<string>(lines.map((l) => l.product_id))];
  if (input.save) await lockStock(tx, warehouseId, productIds);
  const stock = groupBy(await freeStock(tx, warehouseId, productIds), (b) => b.product_id);

  const short: OrderPlan['short'] = [];
  const skipped = new Map<string, OrderPlan['skipped'][number]>();
  const taken: { line: any; row: Balance; qty: number; available: number }[] = [];
  // Lines that name a Lot choose first: a line that takes any Lot must not use up the one another line needs.
  for (const line of [...lines].sort((a, b) => Number(Boolean(b.lot_no)) - Number(Boolean(a.lot_no)))) {
    const wanted = round(line.qty * line.factor);
    const got = takeFifo(stock.get(line.product_id) ?? [], wanted, line.lot_no || null);
    if (got.left > 0) short.push({ sku: line.sku, lotNo: line.lot_no, wanted, found: round(wanted - got.left), uom: line.base_uom });
    for (const s of got.skipped) skipped.set(`${line.sku} ${s.code} ${s.qty}`, { ...s, sku: line.sku, uom: line.base_uom });
    taken.push(...got.taken.map((t) => ({ line, ...t })));
  }
  taken.sort((a, b) => inOrder(a.row.zone_code, b.row.zone_code)
    || inOrder(a.row.pick_sequence ?? Infinity, b.row.pick_sequence ?? Infinity) || inOrder(a.row.code, b.row.code));

  const byCell = groupBy(taken, (t) => t.row.location_id);
  const reach = await reachCells(tx, warehouseId, [...byCell.keys()], taken.map(({ row, qty }) => ({ id: row.id, location_id: row.location_id, qty })));

  const plan: OrderPlan = {
    key: `${order.revision}|${taken.map((t) => `${t.row.id}:${t.qty}`).join(',')}`,
    order: { id, no: order.no, refDoc: order.ref_doc, note: order.note }, short, skipped: [...skipped.values()],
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
  await close(tx, id, 'picked', actor);
  return plan;
}

/** Every zone counts its walk from the start, so a walk finishes one zone before the next. */
const inOrder = <T extends string | number>(a: T, b: T) => (a < b ? -1 : Number(a > b));

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

// ───────────────────────────── the order in the database ─────────────────────────────

async function findOpen(tx: Tx, warehouseId: string, id: string, lock: boolean) {
  const order = (await tx.query(
    `SELECT id, no, status, revision, ref_doc, note FROM pick_orders WHERE id = $2 AND warehouse_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [warehouseId, id])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบเบิกนี้');
  if (order.status !== 'open') throw httpError(409, `PICK-${order.no} ${order.status === 'picked' ? 'เบิกไปแล้ว' : 'ถูกยกเลิกแล้ว'}`);
  return order;
}
const close = (tx: Tx, id: string, status: 'picked' | 'cancelled', actor: string) =>
  tx.query('UPDATE pick_orders SET status = $2, closed_by = $3, closed_at = now() WHERE id = $1', [id, status, actor]);

const writeLines = (tx: Tx, id: string, lines: Line[]) => tx.query(
  `INSERT INTO pick_order_lines (order_id, line_no, product_id, lot_no, qty, uom)
   SELECT $1, x.no, x."productId", x."lotNo", x.qty, x.uom
     FROM jsonb_to_recordset($2::jsonb) AS x(no int, "productId" uuid, "lotNo" text, qty numeric, uom text)`,
  [id, JSON.stringify(lines.map((l, i) => ({ no: i + 1, ...l })))]);

interface Line { productId: string; sku: string; lotNo: string; qty: number; uom: string }

/** The checked order, or an error that names the line. The same product, unit and Lot twice is one line with both quantities. */
async function readOrder(tx: Tx, input: OrderInput): Promise<{ refDoc: string | null; note: string | null; lines: Line[] }> {
  const given = input.lines;
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'ใส่สินค้าอย่างน้อย 1 รายการ');
  if (given.length > MAX_LINES) throw httpError(400, `ใบเบิกหนึ่งใบมีได้ไม่เกิน ${MAX_LINES} รายการ`);
  const skuOf = (l: { sku?: unknown }) => String(l?.sku ?? '').trim().toUpperCase();
  const products = new Map((await tx.query(
    `SELECT p.id, p.sku, p.base_uom, (SELECT coalesce(json_object_agg(u.uom, u.factor_to_base), '{}') FROM product_uoms u WHERE u.product_id = p.id) AS factors
       FROM products p WHERE p.sku = ANY($1)`, [given.map(skuOf)])).rows.map((p) => [p.sku as string, p]));

  const lines = new Map<string, Line>();
  given.forEach((l, i) => {
    const sku = skuOf(l);
    const where = `รายการที่ ${i + 1}${sku ? ` (${sku.slice(0, 40)})` : ''}`;
    try {
      const product = products.get(sku);
      if (!product) throw httpError(400, sku ? 'ไม่พบสินค้านี้' : 'ใส่ SKU');
      const uom = blank(l.uom) ? product.base_uom : unit(l.uom, 'หน่วย');
      const factor = uom === product.base_uom ? 1 : product.factors[uom];
      if (!factor) throw httpError(400, `ไม่มีหน่วย ${uom}`);
      const qty = number(l.qty, 'จำนวน', MAX_QTY, 3);
      if (!qty) throw httpError(400, 'ใส่จำนวน');
      const lotNo = text(l.lotNo, 'Lot', 40, false) ?? '';
      const key = JSON.stringify([sku, uom, lotNo]);
      const line = lines.get(key) ?? { productId: product.id, sku, lotNo, qty: 0, uom };
      line.qty = round(line.qty + qty);
      if (line.qty > MAX_QTY || line.qty * factor > MAX_BASE_QTY) throw httpError(400, 'จำนวนมากเกินไป');
      if (round(line.qty * factor) <= 0) throw httpError(400, 'จำนวนน้อยเกินไป');
      lines.set(key, line);
    } catch (e: any) {
      if (e.statusCode) e.message = `${where}: ${e.message}`;
      throw e;
    }
  });
  return { refDoc: text(input.refDoc, 'เอกสารอ้างอิง', 60, false), note: text(input.note, 'หมายเหตุ', 200, false), lines: [...lines.values()] };
}
