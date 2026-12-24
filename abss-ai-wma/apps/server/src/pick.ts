// FIFO picking: someone asks for a quantity, the system says which cells to take it from, oldest received first.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, number, text, unit } from './fields.ts';

export interface PickInput { sku?: string; qty?: unknown; uom?: string; lotNo?: string; refDoc?: string; save?: boolean; plan?: string }
/** Quantities are in the product's base unit. */
export interface PickPlan {
  /** Names this exact plan: saving takes what the person saw, or nothing. */
  key: string;
  uom: string;
  lines: { locationId: string; code: string; lotNo: string; receivedDate: string; expiryDate: string | null; qty: number; available: number }[];
  /** Older or equal claims to be picked that were passed over. */
  skipped: { code: string; qty: number; reason: 'expired' | 'closed' }[];
}

const MAX_QTY = 10_000_000;
const round = (n: number) => Math.round(n * 1000) / 1000;

export async function pickFifo(tx: Tx, warehouseId: string, input: PickInput, actor: string): Promise<PickPlan> {
  const sku = String(input.sku ?? '').trim().toUpperCase();
  const product = (await tx.query('SELECT id, base_uom FROM products WHERE sku = $1', [sku])).rows[0];
  if (!product) throw httpError(400, `ไม่พบสินค้า ${sku}`);
  const uom = blank(input.uom) ? product.base_uom : unit(input.uom, 'หน่วย');
  const factor = uom === product.base_uom ? 1
    : (await tx.query('SELECT factor_to_base FROM product_uoms WHERE product_id = $1 AND uom = $2', [product.id, uom])).rows[0]?.factor_to_base;
  if (!factor) throw httpError(400, `${sku} ไม่มีหน่วย ${uom}`);
  const qty = number(input.qty, 'จำนวน', MAX_QTY, 3);
  if (qty === null) throw httpError(400, 'ใส่จำนวน');
  const lotNo = text(input.lotNo, 'Lot', 40, false);
  const refDoc = text(input.refDoc, 'เอกสารอ้างอิง', 60, false);

  // Lock first, read second: two pickers cannot be promised the same goods.
  if (input.save) await tx.query('SELECT 1 FROM inventory WHERE warehouse_id = $1 AND product_id = $2 ORDER BY id FOR UPDATE', [warehouseId, product.id]);
  // A day is the finest FIFO goes: of goods received the same day, those that expire first leave first.
  const { rows } = await tx.query(
    `SELECT i.id, i.location_id, i.lot_no, i.serial_no, i.handling_unit_id, i.expiry_date, i.qty - i.qty_reserved AS free, l.code, l.status,
            (i.received_at AT TIME ZONE w.timezone)::date AS received, i.expiry_date < (now() AT TIME ZONE w.timezone)::date AS expired
       FROM inventory i JOIN locations l ON l.id = i.location_id JOIN warehouses w ON w.id = i.warehouse_id
      WHERE i.warehouse_id = $1 AND i.product_id = $2 AND i.stock_status = 'good' AND i.qty > i.qty_reserved AND ($3::text IS NULL OR i.lot_no = $3)
      ORDER BY received, i.expiry_date NULLS LAST, i.received_at, l.pick_sequence NULLS LAST, l.code, i.id`, [warehouseId, product.id, lotNo]);

  const wanted = round(qty * factor);
  const skipped: PickPlan['skipped'] = [];
  const taken: { row: Record<string, any>; qty: number }[] = [];
  let left = wanted;
  for (const row of rows) {
    if (left <= 0) break;
    if (row.expired || row.status !== 'active') {
      skipped.push({ code: row.code, qty: row.free, reason: row.expired ? 'expired' : 'closed' });
      continue;
    }
    const take = Math.min(left, row.free);
    taken.push({ row, qty: take });
    left = round(left - take);
  }
  if (left > 0) {
    const passed = skipped.length > 0 ? ` ไม่รวมของหมดอายุหรือช่องปิด ${skipped.length} รายการ` : '';
    throw httpError(409, `สต็อกไม่พอ มีให้เบิก ${round(wanted - left).toLocaleString('en')} จาก ${wanted.toLocaleString('en')} ${product.base_uom}${passed}`);
  }
  const plan: PickPlan = {
    key: taken.map((t) => `${t.row.id}:${t.qty}`).join(','), uom: product.base_uom, skipped,
    lines: taken.map(({ row, qty }) => ({
      locationId: row.location_id, code: row.code, lotNo: row.lot_no, receivedDate: row.received, expiryDate: row.expiry_date, qty, available: row.free,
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
