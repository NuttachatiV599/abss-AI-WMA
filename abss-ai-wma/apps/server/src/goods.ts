// "So many of this product, in this unit": what every request that moves stock starts with.

import type { Sized } from './capacity.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, number, text, unit } from './fields.ts';

export interface GoodsInput { sku?: string; qty?: unknown; uom?: string; lotNo?: string; refDoc?: string }
export interface Goods {
  product: Sized & { id: string; sku: string; base_uom: string; lot_control: boolean; expiry_control: boolean };
  uom: string;
  /** Base units in one `uom`. */
  factor: number;
  qty: number;
  /** `qty` in the product's base unit. */
  baseQty: number;
  lotNo: string | null;
  refDoc: string | null;
}

const MAX_QTY = 10_000_000;
/** Quantities have three decimals in the database. */
export const round = (n: number) => Math.round(n * 1000) / 1000;

export async function readGoods(tx: Tx, input: GoodsInput): Promise<Goods> {
  const sku = String(input.sku ?? '').trim().toUpperCase();
  const product = (await tx.query(
    'SELECT id, sku, base_uom, width_mm, depth_mm, height_mm, weight_kg, max_stack_layers, lot_control, expiry_control FROM products WHERE sku = $1', [sku])).rows[0];
  if (!product) throw httpError(400, `ไม่พบสินค้า ${sku}`);
  const uom = blank(input.uom) ? product.base_uom : unit(input.uom, 'หน่วย');
  const factor = uom === product.base_uom ? 1
    : (await tx.query('SELECT factor_to_base FROM product_uoms WHERE product_id = $1 AND uom = $2', [product.id, uom])).rows[0]?.factor_to_base;
  if (!factor) throw httpError(400, `${sku} ไม่มีหน่วย ${uom}`);
  const qty = number(input.qty, 'จำนวน', MAX_QTY, 3);
  if (!qty) throw httpError(400, 'ใส่จำนวน');
  return {
    product, uom, factor, qty, baseQty: round(qty * factor),
    lotNo: text(input.lotNo, 'Lot', 40, false), refDoc: text(input.refDoc, 'เอกสารอ้างอิง', 60, false),
  };
}

/** Goods that must be traceable do not come in without their Lot and expiry date. */
export function requireTrace(product: { sku: string; lot_control: boolean; expiry_control: boolean }, lotNo: unknown, expiryDate: unknown): void {
  if (product.lot_control && blank(lotNo)) throw httpError(400, `${product.sku} คุม Lot: ใส่ Lot ก่อนรับเข้า`);
  if (product.expiry_control && blank(expiryDate)) throw httpError(400, `${product.sku} คุมวันหมดอายุ: ใส่วันหมดอายุก่อนรับเข้า`);
}
