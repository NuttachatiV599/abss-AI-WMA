// Receiving: goods are at the door, the system says which cells to put them in.

import { SPACE_COLUMNS, SPACE_JOINS, factorSql, hasSize, spaceLeft, suggested, weightLeft } from './capacity.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, date } from './fields.ts';
import { readGoods, requireTrace, round, type Goods, type GoodsInput } from './goods.ts';

export interface PutawayInput extends GoodsInput { expiryDate?: string; avoid?: unknown; save?: boolean; plan?: string }
/** What the goods are when they come in. Only good stock is ever picked. */
export type Condition = 'good' | 'qc_pending' | 'damaged';
export interface PutawayPlan {
  /** Names this exact plan: saving puts the goods where the person saw, or nowhere. */
  key: string;
  /** The unit of `lines[].qty`: the one received in when it stays whole, else the base unit. */
  uom: string;
  /** `after`, `capacity`: how full the cell will be, in its own capacity unit. `bySize`: worked out from the product's size, in its base unit. */
  lines: { locationId: string; code: string; qty: number; reason: 'same-lot' | 'empty'; after: number; capacity: number; capacityUom: string; bySize: boolean }[];
  /** The expiry date has already passed: FIFO will never pick these goods. */
  expired: boolean;
}
/** A cell that may take the goods. `room` is in the plan's unit, which is the base unit unless the quantity is whole. */
interface Candidate { id: string; code: string; room: number; topUp: boolean; home: boolean; bySize: boolean; used: number; capacity: number; capacityUom: string; perCapacityUnit: number }

const MAX_AVOID = 500;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * One arrival at a time per warehouse, until the transaction ends: two people are never promised the same space.
 * Everything that brings goods from outside into a cell takes it before it looks at the cells.
 */
export async function lockArrivals(tx: Tx, warehouseId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.arrivals:' || $1::text, 0))", [warehouseId]);
}

export async function putAway(tx: Tx, warehouseId: string, input: PutawayInput, actor: string): Promise<PutawayPlan> {
  if (input.save) await lockArrivals(tx, warehouseId);
  const { plan, store } = await planPutaway(tx, warehouseId, input);
  if (!input.save) return plan;

  if (input.plan !== plan.key) throw httpError(409, 'ช่องว่างเปลี่ยนไปหลังจากดูแผน ตรวจช่องใหม่แล้วยืนยันอีกครั้ง', plan);
  await store(actor);
  return plan;
}

/** The cells for one kind of goods, and `store`, which posts them there and gives the ledger rows. The caller holds lockArrivals() when it will store. */
export async function planPutaway(tx: Tx, warehouseId: string, input: PutawayInput, condition: Condition = 'good'): Promise<{ plan: PutawayPlan; store: (actor: string) => Promise<string[]> }> {
  const goods = await readGoods(tx, input);
  requireTrace(goods.product, input.lotNo, input.expiryDate);
  const expiryDate = date(input.expiryDate, 'วันหมดอายุ');
  const avoid = readAvoid(input.avoid);

  // Whole pallets stay whole: a cell with room for half of one is no place for it.
  const whole = Number.isInteger(goods.qty);
  const [uom, factor, qty] = whole ? [goods.uom, goods.factor, goods.qty] : [goods.product.base_uom, 1, goods.baseQty];
  const find = (perUnit: number, whole: boolean) => findCells(tx, warehouseId, goods, expiryDate, avoid, perUnit, whole, condition);
  const candidates = await find(factor, Number.isInteger(qty));
  const chosen = choose(candidates, qty);
  const placed = total(chosen);
  if (placed < qty) {
    const looseFits = factor !== 1 && total(choose(await find(1, true), goods.baseQty)) >= goods.baseQty;
    throw httpError(409, await whyNot(tx, warehouseId, goods, `วางได้ ${placed.toLocaleString('en')} จาก ${qty.toLocaleString('en')} ${uom}`, avoid.length, looseFits));
  }

  const { expired } = (await tx.query(
    'SELECT coalesce($2::date < (now() AT TIME ZONE timezone)::date, false) AS expired FROM warehouses WHERE id = $1', [warehouseId, expiryDate])).rows[0];
  const plan: PutawayPlan = {
    key: chosen.map((c) => `${c.cell.id}:${c.qty}`).join(','), uom, expired,
    lines: chosen.map(({ cell, qty }) => ({
      locationId: cell.id, code: cell.code, qty, reason: cell.topUp ? 'same-lot' : 'empty',
      after: round(cell.used + (qty * factor) / cell.perCapacityUnit), capacity: cell.capacity, capacityUom: cell.capacityUom, bySize: cell.bySize,
    })),
  };

  const store = async (actor: string) => {
    // KEY SHARE: the cells cannot be retired by a layout publish or template edit until this commits.
    await tx.query('SELECT 1 FROM locations WHERE id = ANY($1) ORDER BY id FOR KEY SHARE', [chosen.map((c) => c.cell.id)]);
    const movements: string[] = [];
    for (const { cell, qty } of chosen) {
      movements.push((await tx.query("SELECT post_stock_movement($1, 'receive', $2, $3, $4, NULL, $5, $6, '', $7, NULL, 'good', $10, $8, $9) AS id",
        [warehouseId, goods.product.id, qty, uom, cell.id, goods.lotNo ?? '', expiryDate, goods.refDoc, actor, condition])).rows[0].id);
    }
    return movements;
  };
  return { plan, store };
}

/**
 * Cells with measurable room, by the capacity set for them or by the size of the goods: empty, or already holding these very goods. One balance (cell + SKU + Lot) keeps one
 * received and one expiry date, so joining it is only right for the same Lot and expiry, and without a Lot only on the
 * day it arrived. Another Lot is never put on top: it would bury the goods FIFO wants first.
 * Goods that are not good go to a zone for inspection first; good ones never do.
 */
async function findCells(tx: Tx, warehouseId: string, goods: Goods, expiryDate: string | null, avoid: string[], factor: number, whole: boolean, condition: Condition): Promise<Candidate[]> {
  const { rows } = await tx.query(
    `SELECT ${SPACE_COLUMNS}, conv.factor, o.qty_in_capacity_uom AS used,
            o.occupancy = 'empty' AS empty,
            CASE WHEN $8 = 'good' THEN EXISTS (SELECT 1 FROM inventory h JOIN locations hl ON hl.id = h.location_id
                     WHERE h.warehouse_id = $1 AND h.product_id = $2 AND hl.zone_code = l.zone_code) ELSE z.zone_type = 'qc_hold' END AS home
       FROM locations l ${SPACE_JOINS}
       JOIN warehouses w ON w.id = l.warehouse_id
       JOIN zones z ON z.warehouse_id = l.warehouse_id AND z.code = l.zone_code
       JOIN v_location_occupancy o ON o.location_id = l.id
       JOIN LATERAL (SELECT ${factorSql('$2', '$3')} AS factor) conv ON conv.factor IS NOT NULL OR $7
      WHERE l.warehouse_id = $1 AND l.status = 'active' AND l.capacity_qty IS NOT NULL AND l.id <> ALL($6::uuid[])
        AND l.location_type NOT IN ('staging', 'dock') AND z.zone_type NOT IN ('staging', 'dock', 'returns') AND ($8 <> 'good' OR z.zone_type <> 'qc_hold')
        AND NOT EXISTS (SELECT 1 FROM opening_count_lines n JOIN opening_counts c ON c.id = n.count_id AND c.status = 'open' WHERE n.location_id = l.id)
        AND (o.occupancy = 'empty' OR (o.occupancy = 'partial' OR conv.factor IS NULL AND o.occupancy = 'unknown' AND o.sku_count = 1) AND EXISTS (
              SELECT 1 FROM inventory i
               WHERE i.location_id = l.id AND i.product_id = $2 AND i.lot_no = $4 AND i.expiry_date IS NOT DISTINCT FROM $5::date
                 AND i.stock_status = $8 AND i.serial_no = '' AND i.handling_unit_id IS NULL
                 AND ($4 <> '' OR (i.received_at AT TIME ZONE w.timezone)::date = (now() AT TIME ZONE w.timezone)::date)))
      ORDER BY l.pick_sequence NULLS LAST, l.code`,
    [warehouseId, goods.product.id, goods.product.base_uom, goods.lotNo ?? '', expiryDate, avoid, hasSize(goods.product), condition]);
  return rows.flatMap((r): Candidate[] => {
    const holds = suggested(r, goods.product, r.factor);
    if (!holds) return [];
    const base = Math.min(spaceLeft(r, goods.product.id, holds.limit), weightLeft(r, goods.product));
    const cell = { id: r.id, code: r.code, room: whole ? Math.floor(base / factor + 1e-9) : base, topUp: !r.empty, home: r.home, bySize: holds.bySize };
    if (!holds.bySize) return [{ ...cell, used: r.used, capacity: r.capacity_qty, capacityUom: r.capacity_uom, perCapacityUnit: r.factor }];
    // the goods are alone in a cell that is offered by size, or fill it before its set capacity does: count them themselves
    return [{ ...cell, used: round(holds.limit - spaceLeft(r, goods.product.id, holds.limit)), capacity: holds.limit, capacityUom: goods.product.base_uom, perCapacityUnit: 1 }];
  }).filter((c) => c.room > 0);
}

/**
 * Fills up cells of the same Lot first, then empty cells in the zones that already store this product, then the rest:
 * those with a capacity set for such goods before those where only the size says that they fit.
 * Within each, the smallest cell that takes all that is left; if none does, the biggest, so goods end up in few places.
 */
export function choose<C extends { room: number; topUp: boolean; home: boolean; bySize?: boolean }>(cells: C[], qty: number): { cell: C; qty: number }[] {
  const rank = (c: C) => (c.topUp ? 0 : c.home ? 1 : c.bySize ? 3 : 2);
  const chosen: { cell: C; qty: number }[] = [];
  let left = qty;
  for (const r of [0, 1, 2, 3]) {
    const pool = cells.filter((c) => rank(c) === r).sort((a, b) => b.room - a.room); // stable: equal cells keep the walking order
    while (left > 0 && pool.length > 0) {
      const enough = pool.filter((c) => c.room >= left);
      const smallest = Math.min(...enough.map((c) => c.room));
      const cell = enough.find((c) => c.room === smallest) ?? pool[0];
      pool.splice(pool.indexOf(cell), 1);
      const take = Math.min(left, cell.room);
      chosen.push({ cell, qty: take });
      left = round(left - take);
    }
  }
  return chosen;
}

const total = (chosen: { qty: number }[]) => round(chosen.reduce((sum, c) => sum + c.qty, 0));

/** Why the goods do not fit, and what the person can do about it. */
async function whyNot(tx: Tx, warehouseId: string, goods: Goods, placed: string, avoided: number, looseFits: boolean): Promise<string> {
  const { product } = goods;
  const units = (await tx.query(
    `SELECT l.capacity_uom AS uom, l.capacity_uom = $3 OR EXISTS (SELECT 1 FROM product_uoms u WHERE u.product_id = $2 AND u.uom = l.capacity_uom) AS known
       FROM locations l WHERE l.warehouse_id = $1 AND l.status = 'active' AND l.capacity_qty IS NOT NULL AND l.capacity_uom IS NOT NULL
      GROUP BY l.capacity_uom ORDER BY 1`, [warehouseId, product.id, product.base_uom])).rows;
  if (units.length === 0) return 'คลังนี้ยังไม่มีช่องที่กำหนดความจุ ใส่ Location เองได้';
  if (!units.some((u) => u.known) && !hasSize(product)) {
    return `ช่องในคลังนับความจุเป็น ${units.map((u) => u.uom).join(', ')} แต่ ${product.sku} ไม่มีหน่วยนี้ เพิ่มหน่วยแพ็กหรือขนาดสินค้าในหน้าสินค้า หรือใส่ Location เอง`;
  }
  const loose = looseFits ? ` แต่ถ้าแยก ${goods.uom} จะวางได้ครบ ใส่จำนวนเป็น ${product.base_uom}` : '';
  return `ช่องว่างไม่พอ ${placed}${avoided ? ` (ไม่นับ ${avoided} ช่องที่ข้าม)` : ''}${loose}`;
}

function readAvoid(v: unknown): string[] {
  if (blank(v)) return [];
  if (!Array.isArray(v) || v.length > MAX_AVOID || !v.every((id) => UUID_RE.test(String(id)))) throw httpError(400, 'รายการช่องที่ข้ามไม่ถูกต้อง');
  return v;
}
