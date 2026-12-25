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
const MAX_BASE_QTY = 1_000_000_000;
const MAX_LINES = 200;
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

/** One balance keeps one expiry date: goods of another date must not disappear into the one in this cell. */
export async function assertSameExpiry(tx: Tx, code: string, goods: { sku: string; productId: string; lotNo: string; serialNo?: string; unitId?: string | null; condition: string; expiryDate: string | null }, locationId: string): Promise<void> {
  const other = (await tx.query(
    `SELECT 1 FROM inventory WHERE location_id = $1 AND product_id = $2 AND lot_no = $3 AND serial_no = $4 AND handling_unit_id IS NOT DISTINCT FROM $5
        AND stock_status = $6 AND expiry_date IS DISTINCT FROM $7::date`,
    [locationId, goods.productId, goods.lotNo, goods.serialNo ?? '', goods.unitId ?? null, goods.condition, goods.expiryDate])).rows[0];
  if (other) throw httpError(409, `${code} มี ${goods.sku} Lot เดียวกันแต่วันหมดอายุอื่นอยู่แล้ว ใส่ช่องอื่น`);
}

export interface Line { productId: string; sku: string; lotNo: string; qty: number; uom: string; baseQty: number }
export interface LineInput { sku?: unknown; qty?: unknown; uom?: unknown; lotNo?: unknown }
const skuOf = (l: LineInput) => String(l?.sku ?? '').trim().toUpperCase();

/** Checks single lines of a document: what each asks for, or an error that says why not. `given`: every line that will be asked about. */
export async function lineReader(tx: Tx, given: LineInput[]) {
  const products = new Map((await tx.query(
    `SELECT p.id, p.sku, p.base_uom, (SELECT coalesce(json_object_agg(u.uom, u.factor_to_base), '{}') FROM product_uoms u WHERE u.product_id = p.id) AS factors
       FROM products p WHERE p.sku = ANY($1)`, [given.map(skuOf)])).rows.map((p) => [p.sku as string, p]));
  return (l: LineInput) => {
    const sku = skuOf(l);
    const product = products.get(sku);
    if (!product) throw httpError(400, sku ? 'ไม่พบสินค้านี้' : 'ใส่ SKU');
    const uom: string = blank(l.uom) ? product.base_uom : unit(l.uom, 'หน่วย');
    const factor: number | undefined = uom === product.base_uom ? 1 : product.factors[uom];
    if (!factor) throw httpError(400, `ไม่มีหน่วย ${uom}`);
    const qty = number(l.qty, 'จำนวน', MAX_QTY, 3);
    if (!qty) throw httpError(400, 'ใส่จำนวน');
    return { productId: product.id as string, sku, uom, factor, qty, lotNo: text(l.lotNo, 'Lot', 40, false) ?? '' };
  };
}

/**
 * The lines of an order (`document` names its kind), checked, or an error that names the line.
 * The same product, unit and Lot twice is one line with both quantities.
 */
export async function readLines(tx: Tx, given: LineInput[] | undefined, document: string): Promise<Line[]> {
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'ใส่สินค้าอย่างน้อย 1 รายการ');
  if (given.length > MAX_LINES) throw httpError(400, `${document}หนึ่งใบมีได้ไม่เกิน ${MAX_LINES} รายการ`);
  const read = await lineReader(tx, given);

  const lines = new Map<string, Line>();
  given.forEach((l, i) => {
    try {
      const { productId, sku, uom, factor, qty, lotNo } = read(l);
      const key = JSON.stringify([sku, uom, lotNo]);
      const line = lines.get(key) ?? { productId, sku, lotNo, qty: 0, uom, baseQty: 0 };
      line.qty = round(line.qty + qty);
      if (line.qty > MAX_QTY || line.qty * factor > MAX_BASE_QTY) throw httpError(400, 'จำนวนมากเกินไป');
      line.baseQty = round(line.qty * factor);
      if (line.baseQty <= 0) throw httpError(400, 'จำนวนน้อยเกินไป');
      lines.set(key, line);
    } catch (e: any) {
      const sku = skuOf(l);
      if (e.statusCode) e.message = `รายการที่ ${i + 1}${sku ? ` (${sku.slice(0, 40)})` : ''}: ${e.message}`;
      throw e;
    }
  });
  return [...lines.values()];
}
