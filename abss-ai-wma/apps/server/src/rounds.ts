// Pick rounds: several pick orders walked together. The goods of all of them are chosen at once by FIFO and split by zone,
// one walk per zone, so several people pick at the same time and each cell is visited once. The zones finish one by one,
// so the choice is made when the round starts and the goods are reserved until then.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { readCount } from './adjust.ts';
import { text } from './fields.ts';
import { round } from './goods.ts';
import { reachCells, type Reach } from './in-front.ts';
import { allot, closeOrder, groupBy, insertOrder, recordWalk, type NewLine, type Short, type Skipped, type Take } from './orders.ts';
import { freeStock, lockStock, takeFifo, type Balance } from './pick.ts';
import { lockArrivals } from './putaway.ts';
import { audit } from './rows.ts';

const MAX_ORDERS = 50;

export interface RoundPlan {
  /** Names this exact plan: starting the round reserves what the person saw, or nothing. */
  key: string;
  orders: { id: string; no: number; refDoc: string | null }[];
  zones: { zone: string; cells: number; orders: number[]; goods: { sku: string; qty: number; uom: string }[] }[];
  /** Cells to go to if every order were walked by itself; the zones' `cells` together are what the round comes to. */
  visits: number;
  /** What the warehouse cannot give, per order. With anything here the round cannot start. */
  short: (Short & { no: number })[];
  skipped: Skipped[];
}

/** One zone still to be walked, in the shape of an order's walk (OrderPlan). Quantities are in base units. */
export interface ZoneWalk {
  key: string;
  round: { id: string; no: number; note: string | null };
  zone: string;
  picker: string | null;
  /** The picker is the person asking. */
  mine: boolean;
  stops: ({ locationId: string; code: string; closed: boolean; picks: ZonePick[] } & Reach)[];
}
interface ZonePick {
  balanceId: string; sku: string; name: string; lotNo: string; receivedDate: string; expiryDate: string | null; qty: number; uom: string;
  /** The unit all its orders ask for, or the base unit when they differ. */
  orderUom: string; perOrderUom: number; available: number;
  /** What to put with which order. */
  orders: { no: number; qty: number }[];
}

/** What became of the round's orders when some of them had nothing left to wait for. */
export interface Settled {
  picked: number[];
  /** Nothing was found for them: they wait as before. */
  returned: number[];
  /** Partly picked: `no` is closed, and what is missing waits as order `restNo`. */
  split: { no: number; restNo: number }[];
  roundClosed: boolean;
}

// ───────────────────────────── starting ─────────────────────────────

export async function createRound(tx: Tx, warehouseId: string, input: { orderIds?: unknown; note?: unknown; save?: boolean; plan?: string }, actor: string): Promise<RoundPlan & { id?: string; no?: number }> {
  const ids = [...new Set(Array.isArray(input.orderIds) ? input.orderIds.map(String) : [])];
  if (ids.length < 1 || ids.length > MAX_ORDERS) throw httpError(400, `เลือกใบเบิก 1-${MAX_ORDERS} ใบต่อรอบ`);
  const note = text(input.note, 'หมายเหตุ', 200, false);
  // Orders first, stock second, like a single order's confirmation.
  const orders = (await tx.query(
    `SELECT id, no, status, revision, ref_doc AS "refDoc", round_id FROM pick_orders WHERE warehouse_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ${input.save ? 'FOR UPDATE' : ''}`, [warehouseId, ids])).rows;
  if (orders.length < ids.length) throw httpError(404, 'ไม่พบใบเบิกบางใบ โหลดหน้าใหม่');
  const gone = orders.filter((o) => o.status !== 'open' || o.round_id).map((o) => `PICK-${o.no}`);
  if (gone.length > 0) throw httpError(409, `${gone.join(', ')} ปิดไปแล้วหรืออยู่ในรอบอื่น โหลดหน้าใหม่`);
  orders.sort((a, b) => a.no - b.no);

  const { lines, taken, short, skipped } = await allot(tx, warehouseId, ids, Boolean(input.save));
  const plan: RoundPlan = {
    key: `${orders.map((o) => `${o.id}:${o.revision}`).join(',')}|${taken.map((t) => `${t.line.id}:${t.row.id}:${t.qty}`).join(',')}`,
    orders: orders.map(({ id, no, refDoc }) => ({ id, no, refDoc })), zones: summarize(taken),
    visits: new Set(taken.map((t) => `${t.line.no} ${t.row.location_id}`)).size, short, skipped,
  };
  if (!input.save) return plan;

  if (short.length > 0) throw httpError(409, `สต็อกไม่พอ ${short.length} รายการ ยังไม่ได้เปิดรอบ`, plan);
  if (input.plan !== plan.key) throw httpError(409, 'ใบเบิกหรือสต็อกเปลี่ยนไปหลังจากดูแผน ตรวจแผนใหม่แล้วยืนยันอีกครั้ง', plan);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.pick_rounds:' || $1::text, 0))", [warehouseId]);
  const { id, no } = (await tx.query(
    `INSERT INTO pick_rounds (warehouse_id, no, note, created_by) SELECT $1, coalesce(max(no), 0) + 1, $2, $3 FROM pick_rounds WHERE warehouse_id = $1 RETURNING id, no`, [warehouseId, note, actor])).rows[0];
  await tx.query('UPDATE pick_orders SET round_id = $1 WHERE id = ANY($2::uuid[])', [id, ids]);
  await tx.query(
    `UPDATE pick_order_lines n SET qty_base = x.qty FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, qty numeric) WHERE n.id = x.id`,
    [JSON.stringify(lines.map((l) => ({ id: l.id, qty: round(l.qty * l.factor) })))]);
  await reserve(tx, id, taken.map((t) => ({ lineId: t.line.id, row: t.row, qty: t.qty })));
  await audit(tx, 'pick_round', id, 'create', null, { no, orders: orders.map((o) => o.no) }, actor);
  return { ...plan, id, no };
}

function summarize(taken: Take[]): RoundPlan['zones'] {
  return [...groupBy(taken, (t) => t.row.zone_code)].map(([zone, takes]) => ({
    zone, cells: new Set(takes.map((t) => t.row.location_id)).size, orders: [...new Set(takes.map((t) => t.line.no))].sort((a, b) => a - b),
    goods: [...groupBy(takes, (t) => t.line.sku)].map(([sku, of]) => ({ sku, qty: sum(of), uom: of[0].line.base_uom })),
  }));
}
const sum = (items: { qty: number }[]) => round(items.reduce((total, i) => total + i.qty, 0));

/** The caller has locked the balances. */
async function reserve(tx: Tx, roundId: string, takes: { lineId: string; row: Balance; qty: number }[]): Promise<void> {
  if (takes.length === 0) return;
  await tx.query(
    'INSERT INTO pick_round_zones (round_id, zone_code) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [roundId, [...new Set(takes.map((t) => t.row.zone_code))]]);
  await tx.query(
    `INSERT INTO pick_round_picks (round_id, zone_code, line_id, balance_id, location_id, product_id, handling_unit_id, lot_no, serial_no, qty)
     SELECT $1, x.zone, x.line, x.balance, i.location_id, i.product_id, i.handling_unit_id, i.lot_no, i.serial_no, x.qty
       FROM jsonb_to_recordset($2::jsonb) AS x(zone text, line uuid, balance uuid, qty numeric) JOIN inventory i ON i.id = x.balance`,
    [roundId, JSON.stringify(takes.map((t) => ({ zone: t.row.zone_code, line: t.lineId, balance: t.row.id, qty: t.qty })))]);
  await changeReserved(tx, takes.map((t) => ({ balanceId: t.row.id, qty: t.qty })));
}

/** `qty` above zero reserves, below zero lets go. */
const changeReserved = (tx: Tx, changes: { balanceId: string; qty: number }[]) => tx.query(
  `UPDATE inventory i SET qty_reserved = i.qty_reserved + x.qty
     FROM (SELECT id, sum(qty) AS qty FROM jsonb_to_recordset($1::jsonb) AS c(id uuid, qty numeric) GROUP BY id) x WHERE i.id = x.id`,
  [JSON.stringify(changes.map((c) => ({ id: c.balanceId, qty: c.qty })))]);

// ───────────────────────────── looking ─────────────────────────────

/** Open rounds, oldest first: how far each zone and each order is. */
export async function listRounds(tx: Tx, warehouseId: string) {
  return (await tx.query(
    `SELECT r.id, r.no, r.note, r.created_by AS "createdBy", r.created_at AS "createdAt",
            (SELECT json_agg(json_build_object('zone', z.zone_code, 'picker', z.picker, 'cells', k.cells, 'left', k.waiting) ORDER BY z.zone_code)
               FROM pick_round_zones z CROSS JOIN LATERAL (
                 SELECT count(DISTINCT location_id) AS cells, count(DISTINCT location_id) FILTER (WHERE movement_id IS NULL) AS waiting
                   FROM pick_round_picks WHERE round_id = r.id AND zone_code = z.zone_code) k
              WHERE z.round_id = r.id AND k.cells > 0) AS zones,
            (SELECT json_agg(json_build_object('id', o.id, 'no', o.no, 'refDoc', o.ref_doc, 'zonesLeft',
                      ARRAY(SELECT DISTINCT k.zone_code FROM pick_round_picks k JOIN pick_order_lines n ON n.id = k.line_id
                             WHERE k.round_id = r.id AND n.order_id = o.id AND k.movement_id IS NULL ORDER BY 1)) ORDER BY o.no)
               FROM pick_orders o WHERE o.round_id = r.id) AS orders
       FROM pick_rounds r WHERE r.warehouse_id = $1 AND r.status = 'open' ORDER BY r.no`, [warehouseId])).rows;
}

interface Waiting {
  id: string; line_id: string; no: number; order_uom: string; factor: number; balance_id: string; location_id: string; code: string; status: string;
  product_id: string; sku: string; name: string; base_uom: string; lot_no: string; received: string; expiry_date: string | null; in_cell: number; qty: number;
}
/** What is left of a zone, in walking order. */
const loadWaiting = async (tx: Tx, roundId: string, zone: string): Promise<Waiting[]> => (await tx.query(
  `SELECT k.id, k.line_id, o.no, n.uom AS order_uom, n.qty_base / n.qty AS factor, k.balance_id, k.location_id, l.code, l.status,
          k.product_id, p.sku, p.name, p.base_uom, k.lot_no, (i.received_at AT TIME ZONE w.timezone)::date AS received, i.expiry_date, i.qty AS in_cell, k.qty
     FROM pick_round_picks k JOIN pick_order_lines n ON n.id = k.line_id JOIN pick_orders o ON o.id = n.order_id
     JOIN locations l ON l.id = k.location_id JOIN products p ON p.id = k.product_id JOIN inventory i ON i.id = k.balance_id JOIN warehouses w ON w.id = i.warehouse_id
    WHERE k.round_id = $1 AND k.zone_code = $2 AND k.movement_id IS NULL
    ORDER BY l.pick_sequence NULLS LAST, l.code, p.sku, i.received_at, k.balance_id, o.no, n.line_no`, [roundId, zone])).rows;
const keyOf = (waiting: Waiting[]) => waiting.map((k) => `${k.id}:${k.qty}`).join(',');

export async function getZoneWalk(tx: Tx, warehouseId: string, roundId: string, zone: string, actor: string): Promise<ZoneWalk> {
  const { no, note } = await findRound(tx, warehouseId, roundId, false);
  const state = (await tx.query('SELECT picker FROM pick_round_zones WHERE round_id = $1 AND zone_code = $2', [roundId, zone])).rows[0];
  if (!state) throw httpError(404, `ROUND-${no} ไม่มีโซน ${zone}`);
  const waiting = await loadWaiting(tx, roundId, zone);
  const byCell = groupBy(waiting, (k) => k.location_id);
  const reach = await reachCells(tx, warehouseId, [...byCell.keys()], waiting.map((k) => ({ id: k.balance_id, location_id: k.location_id, qty: k.qty })));
  return {
    key: keyOf(waiting), round: { id: roundId, no, note }, zone, picker: state.picker, mine: state.picker === actor,
    stops: [...reach].map(([locationId, inTheWay]) => {
      const here = byCell.get(locationId)!;
      return { locationId, code: here[0].code, closed: here[0].status !== 'active', ...inTheWay, picks: [...groupBy(here, (k) => k.balance_id).values()].map(toPick) };
    }),
  };
}

/** The same goods for several orders are taken out once. */
function toPick(of: Waiting[]): ZonePick {
  const [k] = of;
  const sameUnit = of.every((o) => o.order_uom === k.order_uom && o.factor === k.factor);
  return {
    balanceId: k.balance_id, sku: k.sku, name: k.name, lotNo: k.lot_no, receivedDate: k.received, expiryDate: k.expiry_date, qty: sum(of), uom: k.base_uom,
    orderUom: sameUnit ? k.order_uom : k.base_uom, perOrderUom: sameUnit ? k.factor : 1, available: k.in_cell,
    orders: [...groupBy(of, (o) => String(o.no)).values()].map((mine) => ({ no: mine[0].no, qty: sum(mine) })),
  };
}

// ───────────────────────────── picking ─────────────────────────────

/** Tells the others who walks this zone. Someone else may take it over. */
export async function takeZone(tx: Tx, warehouseId: string, roundId: string, zone: string, actor: string): Promise<ZoneWalk> {
  await findRound(tx, warehouseId, roundId, true);
  await tx.query('UPDATE pick_round_zones SET picker = $3 WHERE round_id = $1 AND zone_code = $2', [roundId, zone, actor]);
  return getZoneWalk(tx, warehouseId, roundId, zone, actor);
}

/** Takes everything that is left of the zone out of stock at once, or nothing. Each order keeps its own reference in the ledger. */
export async function pickZone(tx: Tx, warehouseId: string, roundId: string, zone: string, input: { plan?: string; seconds?: unknown }, actor: string): Promise<Settled> {
  await findRound(tx, warehouseId, roundId, true);
  const waiting = await seenByPicker(tx, warehouseId, roundId, zone, input.plan, actor);
  const closed = [...new Set(waiting.filter((k) => k.status !== 'active').map((k) => k.code))];
  if (closed.length > 0) throw httpError(409, `ช่อง ${closed.join(', ')} ปิดอยู่ แจ้งของไม่ครบที่ช่องนั้น ระบบจะหาช่องอื่นให้`);
  await lockStock(tx, warehouseId, [...new Set(waiting.map((k) => k.product_id))]);
  await changeReserved(tx, waiting.map((k) => ({ balanceId: k.balance_id, qty: -k.qty })));
  await tx.query(
    `UPDATE pick_round_picks k SET movement_id = post_stock_movement($1, 'pick', k.product_id, k.qty, p.base_uom, k.location_id, NULL, k.lot_no, k.serial_no, NULL,
                                                                     k.handling_unit_id, 'good', 'good', 'PICK-' || o.no, $3)
       FROM pick_order_lines n, pick_orders o, products p
      WHERE k.id = ANY($2::uuid[]) AND n.id = k.line_id AND o.id = n.order_id AND p.id = k.product_id`, [warehouseId, waiting.map((k) => k.id), actor]);
  await tx.query('INSERT INTO pick_order_picks (line_id, movement_id) SELECT line_id, movement_id FROM pick_round_picks WHERE id = ANY($1::uuid[])', [waiting.map((k) => k.id)]);
  await tx.query('UPDATE pick_round_zones SET picker = $3 WHERE round_id = $1 AND zone_code = $2', [roundId, zone, actor]);
  await recordWalk(tx, warehouseId, { roundId }, new Set(waiting.map((k) => k.balance_id)).size, input.seconds, actor);
  return settle(tx, warehouseId, roundId, actor);
}

/**
 * The picker found only `found` of what the round wants from one balance. The rest of that balance is not there, so it is put
 * on hold for the manager to look into, and FIFO finds the missing goods elsewhere, in whatever zone they are.
 */
export async function reportMissing(tx: Tx, warehouseId: string, roundId: string, zone: string, input: { plan?: string; balanceId?: string; found?: unknown }, actor: string) {
  await lockArrivals(tx, warehouseId);
  const { no } = await findRound(tx, warehouseId, roundId, true);
  const waiting = (await seenByPicker(tx, warehouseId, roundId, zone, input.plan, actor)).filter((k) => k.balance_id === input.balanceId);
  if (waiting.length === 0) throw httpError(404, 'ไม่พบรายการนี้ในโซน');
  const [{ product_id: productId, code, sku, base_uom: uom, status }] = waiting;
  // Nothing is picked out of a closed cell, whatever is in it.
  const found = status === 'active' ? readCount(input.found, 'จำนวนที่มีจริง') : 0;
  const missing = round(sum(waiting) - found);
  if (missing <= 0) throw httpError(400, `จุดนี้ต้องหยิบ ${sum(waiting).toLocaleString('en')} ${uom} ถ้าหยิบได้ครบ ไม่ต้องแจ้ง`);
  await lockStock(tx, warehouseId, [productId]);

  // The orders written first keep what was found.
  let left = found;
  const lacking: { id: string; lineId: string; no: number; keeps: number; qty: number }[] = [];
  for (const k of [...waiting].sort((a, b) => a.no - b.no)) {
    const keeps = Math.min(left, k.qty);
    left = round(left - keeps);
    if (keeps < k.qty) lacking.push({ id: k.id, lineId: k.line_id, no: k.no, keeps, qty: round(k.qty - keeps) });
  }
  await tx.query('DELETE FROM pick_round_picks WHERE id = ANY($1::uuid[])', [lacking.filter((l) => l.keeps === 0).map((l) => l.id)]);
  await tx.query('UPDATE pick_round_picks k SET qty = x.keeps FROM jsonb_to_recordset($1::jsonb) AS x(id uuid, keeps numeric) WHERE k.id = x.id AND x.keeps > 0', [JSON.stringify(lacking)]);
  await changeReserved(tx, [{ balanceId: input.balanceId!, qty: -missing }]);
  if (status === 'active') await holdRest(tx, warehouseId, input.balanceId!, `ROUND-${no}`, actor);

  const lots = new Map((await tx.query('SELECT id, lot_no FROM pick_order_lines WHERE id = ANY($1::uuid[])', [lacking.map((l) => l.lineId)])).rows.map((n) => [n.id, n.lot_no]));
  const stock = await freeStock(tx, warehouseId, [productId]);
  const takes: { lineId: string; row: Balance; qty: number }[] = [];
  let nowhere = 0;
  for (const l of lacking.sort((a, b) => Number(Boolean(lots.get(b.lineId))) - Number(Boolean(lots.get(a.lineId))))) {
    const got = takeFifo(stock, l.qty, lots.get(l.lineId) || null);
    takes.push(...got.taken.map((t) => ({ lineId: l.lineId, row: t.row, qty: t.qty })));
    nowhere = round(nowhere + got.left);
  }
  await reserve(tx, roundId, takes);
  await audit(tx, 'pick_round', roundId, 'missing', { code, sku, wanted: sum(waiting) }, { found, nowhere }, actor);
  const instead = [...groupBy(takes, (t) => t.row.location_id).values()].map((of) => ({ code: of[0].row.code, zone: of[0].row.zone_code, qty: sum(of) }));
  return { sku, uom, code, missing, instead, nowhere, ...await settle(tx, warehouseId, roundId, actor) };
}

/** What nobody has reserved of a balance goes on hold in its own cell: it shows on the QC page, and FIFO no longer offers it. */
async function holdRest(tx: Tx, warehouseId: string, balanceId: string, refDoc: string, actor: string): Promise<void> {
  await tx.query(
    `INSERT INTO quality_decisions (movement_id, note)
     SELECT post_stock_movement($1, 'status', i.product_id, i.qty - i.qty_reserved, p.base_uom, i.location_id, i.location_id, i.lot_no, i.serial_no, NULL,
                                i.handling_unit_id, 'good', 'on_hold', $3, $4), 'หยิบไม่พบใน ' || $3
       FROM inventory i JOIN products p ON p.id = i.product_id WHERE i.id = $2 AND i.qty > i.qty_reserved`, [warehouseId, balanceId, refDoc, actor]);
}

/** Lets go of everything that was not picked yet. */
export async function cancelRound(tx: Tx, warehouseId: string, roundId: string, actor: string): Promise<Settled> {
  const { no } = await findRound(tx, warehouseId, roundId, true);
  const waiting = (await tx.query('SELECT product_id, balance_id AS "balanceId", qty FROM pick_round_picks WHERE round_id = $1 AND movement_id IS NULL', [roundId])).rows;
  await lockStock(tx, warehouseId, [...new Set<string>(waiting.map((k) => k.product_id))]);
  await changeReserved(tx, waiting.map((k) => ({ balanceId: k.balanceId, qty: -k.qty })));
  await tx.query('DELETE FROM pick_round_picks WHERE round_id = $1 AND movement_id IS NULL', [roundId]);
  await audit(tx, 'pick_round', roundId, 'cancel', null, { no }, actor);
  return settle(tx, warehouseId, roundId, actor);
}

// ───────────────────────────── settling ─────────────────────────────

/** Orders of the round with nothing left to wait for are closed, split or sent back; when none is left, so is the round. */
async function settle(tx: Tx, warehouseId: string, roundId: string, actor: string): Promise<Settled> {
  const result: Settled = { picked: [], returned: [], split: [], roundClosed: false };
  const ready = (await tx.query(
    `SELECT o.id, o.no, o.ref_doc, o.note FROM pick_orders o
      WHERE o.round_id = $1 AND o.status = 'open'
        AND NOT EXISTS (SELECT 1 FROM pick_round_picks k JOIN pick_order_lines n ON n.id = k.line_id WHERE n.order_id = o.id AND k.round_id = $1 AND k.movement_id IS NULL)
      ORDER BY o.no`, [roundId])).rows;
  for (const order of ready) {
    const lines = (await tx.query(
      `SELECT n.product_id, n.lot_no, n.uom, n.qty_base / n.qty AS factor, p.base_uom, n.qty_base,
              coalesce((SELECT sum(k.qty) FROM pick_round_picks k WHERE k.line_id = n.id AND k.movement_id IS NOT NULL), 0) AS picked,
              n.uom = p.base_uom OR EXISTS (SELECT 1 FROM product_uoms u WHERE u.product_id = p.id AND u.uom = n.uom AND u.factor_to_base = n.qty_base / n.qty) AS has_unit
         FROM pick_order_lines n JOIN products p ON p.id = n.product_id WHERE n.order_id = $1 ORDER BY n.line_no`, [order.id])).rows;
    if (lines.every((l) => l.picked === 0)) {
      await tx.query('UPDATE pick_orders SET round_id = NULL WHERE id = $1', [order.id]);
      result.returned.push(order.no);
      continue;
    }
    await closeOrder(tx, order.id, 'picked', actor);
    const rest = new Map<string, NewLine>();
    for (const l of lines) {
      const missing = round(l.qty_base - l.picked);
      if (missing <= 0) continue;
      const packs = round(missing / l.factor);
      const inPacks = l.has_unit && round(packs * l.factor) === missing && Number.isInteger(packs);
      const line = { productId: l.product_id, lotNo: l.lot_no, qty: inPacks ? packs : missing, uom: inPacks ? l.uom : l.base_uom };
      const key = JSON.stringify([line.productId, line.lotNo, line.uom]);
      rest.set(key, { ...line, qty: round(line.qty + (rest.get(key)?.qty ?? 0)) });
    }
    if (rest.size === 0) { result.picked.push(order.no); continue; }
    const { no: restNo } = await insertOrder(tx, warehouseId, { refDoc: order.ref_doc, note: order.note, lines: [...rest.values()] }, actor, order.id);
    result.split.push({ no: order.no, restNo });
  }
  const closed = (await tx.query(
    `UPDATE pick_rounds r SET closed_by = $2, closed_at = now(),
            status = CASE WHEN EXISTS (SELECT 1 FROM pick_round_picks WHERE round_id = r.id) THEN 'done' ELSE 'cancelled' END
      WHERE r.id = $1 AND NOT EXISTS (SELECT 1 FROM pick_orders o WHERE o.round_id = r.id AND o.status = 'open') RETURNING id`, [roundId, actor])).rows;
  return { ...result, roundClosed: closed.length > 0 };
}

/** Every writer locks the round first, so its zones settle one after the other. */
async function findRound(tx: Tx, warehouseId: string, id: string, lock: boolean): Promise<{ id: string; no: number; note: string | null }> {
  const r = (await tx.query(`SELECT id, no, note, status FROM pick_rounds WHERE id = $2 AND warehouse_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [warehouseId, id])).rows[0];
  if (!r) throw httpError(404, 'ไม่พบรอบหยิบนี้');
  if (r.status !== 'open') throw httpError(409, `ROUND-${r.no} ${r.status === 'done' ? 'หยิบครบแล้ว' : 'ถูกยกเลิกแล้ว'}`);
  return r;
}

/** What is left of the zone, if that is what the picker was looking at. */
async function seenByPicker(tx: Tx, warehouseId: string, roundId: string, zone: string, key: string | undefined, actor: string): Promise<Waiting[]> {
  const waiting = await loadWaiting(tx, roundId, zone);
  if (waiting.length === 0) throw httpError(409, `โซน ${zone} หยิบครบแล้ว`);
  if (key !== keyOf(waiting)) throw httpError(409, 'งานในโซนนี้เปลี่ยนไปหลังจากที่เปิดดู ตรวจใหม่แล้วยืนยันอีกครั้ง', await getZoneWalk(tx, warehouseId, roundId, zone, actor));
  return waiting;
}
