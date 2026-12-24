// FIFO picking: someone asks for a quantity, the system says which cells to take it from, oldest received first.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { readGoods, round, type GoodsInput } from './goods.ts';
import { reachCells, type Reach } from './in-front.ts';

export interface PickInput extends GoodsInput { save?: boolean; plan?: string }
/** Quantities are in the product's base unit. */
export interface PickPlan {
  /** Names this exact plan: saving takes what the person saw, or nothing. */
  key: string;
  uom: string;
  lines: { locationId: string; code: string; lotNo: string; receivedDate: string; expiryDate: string | null; qty: number; available: number }[];
  /** What has to be moved before each cell of `lines`, in the same order. */
  reach: ({ locationId: string } & Reach)[];
  /** Older or equal claims to be picked that were passed over. */
  skipped: { code: string; qty: number; reason: 'expired' | 'closed' }[];
}

/** One balance that could be picked from. `free` goes down as takeFifo() promises it. */
export interface Balance {
  id: string; product_id: string; location_id: string; code: string; status: string; zone_code: string; pick_sequence: number | null;
  lot_no: string; serial_no: string; handling_unit_id: string | null; expiry_date: string | null; received: string; expired: boolean; free: number;
}

/** Two pickers cannot be promised the same goods: take this before freeStock() when the plan will be saved. */
export async function lockStock(tx: Tx, warehouseId: string, productIds: string[]): Promise<void> {
  await tx.query('SELECT 1 FROM inventory WHERE warehouse_id = $1 AND product_id = ANY($2) ORDER BY id FOR UPDATE', [warehouseId, productIds]);
}

/** Good stock nobody reserved, in FIFO order. A day is the finest FIFO goes: of goods received the same day, those that expire first leave first. */
export async function freeStock(tx: Tx, warehouseId: string, productIds: string[]): Promise<Balance[]> {
  return (await tx.query(
    `SELECT i.id, i.product_id, i.location_id, i.lot_no, i.serial_no, i.handling_unit_id, i.expiry_date, i.qty - i.qty_reserved AS free,
            l.code, l.status, l.zone_code, l.pick_sequence,
            (i.received_at AT TIME ZONE w.timezone)::date AS received, coalesce(i.expiry_date < (now() AT TIME ZONE w.timezone)::date, false) AS expired
       FROM inventory i JOIN locations l ON l.id = i.location_id JOIN warehouses w ON w.id = i.warehouse_id
      WHERE i.warehouse_id = $1 AND i.product_id = ANY($2) AND i.stock_status = 'good' AND i.qty > i.qty_reserved
      ORDER BY received, i.expiry_date NULLS LAST, i.received_at, l.zone_code, l.pick_sequence NULLS LAST, l.code, i.id`, [warehouseId, productIds])).rows;
}

/** Takes `wanted` of one product from its balances, first in the list first; `left` is what they could not give. */
export function takeFifo<B extends Pick<Balance, 'code' | 'status' | 'lot_no' | 'expired' | 'free'>>(balances: B[], wanted: number, lotNo: string | null) {
  const taken: { row: B; qty: number; available: number }[] = [];
  const skipped: PickPlan['skipped'] = [];
  let left = wanted;
  for (const row of balances) {
    if (left <= 0) break;
    if (row.free <= 0 || (lotNo && row.lot_no !== lotNo)) continue;
    if (row.expired || row.status !== 'active') {
      skipped.push({ code: row.code, qty: row.free, reason: row.expired ? 'expired' : 'closed' });
      continue;
    }
    const qty = Math.min(left, row.free);
    taken.push({ row, qty, available: row.free });
    left = round(left - qty);
    row.free = round(row.free - qty);
  }
  return { taken, skipped, left };
}

export interface Lot { lotNo: string; receivedDate: string; expiryDate: string | null; free: number; cells: number }

/** The Lots of one product that can be picked, in the order FIFO takes them: the same rows and rules a pick uses. */
export async function listLots(tx: Tx, warehouseId: string, sku: string): Promise<{ sku: string; uom: string; lots: Lot[] }> {
  const product = (await tx.query('SELECT id, sku, base_uom FROM products WHERE sku = $1', [sku.trim().toUpperCase()])).rows[0];
  if (!product) throw httpError(404, 'ไม่พบสินค้านี้');
  const lots = new Map<string, Lot>();
  for (const b of await freeStock(tx, warehouseId, [product.id])) {
    if (!b.lot_no || b.expired || b.status !== 'active') continue;
    const lot = lots.get(b.lot_no) ?? { lotNo: b.lot_no, receivedDate: b.received, expiryDate: b.expiry_date, free: 0, cells: 0 };
    lot.free = round(lot.free + b.free);
    lot.cells += 1;
    lots.set(b.lot_no, lot);
  }
  return { sku: product.sku, uom: product.base_uom, lots: [...lots.values()] };
}

export async function pickFifo(tx: Tx, warehouseId: string, input: PickInput, actor: string): Promise<PickPlan> {
  const { product, baseQty: wanted, lotNo, refDoc } = await readGoods(tx, input);

  if (input.save) await lockStock(tx, warehouseId, [product.id]);
  const { taken, skipped, left } = takeFifo(await freeStock(tx, warehouseId, [product.id]), wanted, lotNo);
  if (left > 0) {
    const passed = skipped.length > 0 ? ` ไม่รวมของหมดอายุหรือช่องปิด ${skipped.length} รายการ` : '';
    throw httpError(409, `สต็อกไม่พอ มีให้เบิก ${round(wanted - left).toLocaleString('en')} จาก ${wanted.toLocaleString('en')} ${product.base_uom}${passed}`);
  }
  const key = taken.map((t) => `${t.row.id}:${t.qty}`).join(',');
  const reach = await reachCells(tx, warehouseId, [...new Set(taken.map((t) => t.row.location_id))], taken.map(({ row, qty }) => ({ id: row.id, location_id: row.location_id, qty })));
  const walk = [...reach.keys()];
  taken.sort((a, b) => walk.indexOf(a.row.location_id) - walk.indexOf(b.row.location_id));
  const plan: PickPlan = {
    key, uom: product.base_uom, skipped, reach: [...reach].map(([locationId, r]) => ({ locationId, ...r })),
    lines: taken.map(({ row, qty, available }) => ({
      locationId: row.location_id, code: row.code, lotNo: row.lot_no, receivedDate: row.received, expiryDate: row.expiry_date, qty, available,
    })),
  };
  if (!input.save) return plan;

  if (input.plan !== plan.key) throw httpError(409, 'สต็อกเปลี่ยนไปหลังจากดูแผน ตรวจแผนใหม่แล้วยืนยันอีกครั้ง', plan);
  for (const { row, qty } of taken) {
    await tx.query("SELECT post_stock_movement($1, 'pick', $2, $3, $4, $5, NULL, $6, $7, NULL, $8, 'good', 'good', $9, $10)",
      [warehouseId, product.id, qty, product.base_uom, row.location_id, row.lot_no, row.serial_no, row.handling_unit_id, refDoc, actor]);
  }
  return plan;
}
