// Adjusting stock to what is really there. Every adjustment is a ledger row of type 'adjust' with a reason beside it.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, number, text } from './fields.ts';
import { round } from './goods.ts';

export const REASONS = ['unknown', 'lost', 'found', 'damaged', 'expired', 'returned', 'entry', 'other'] as const;
export type Reason = (typeof REASONS)[number];
const MAX_BASE_QTY = 1_000_000_000;

export interface Adjustment {
  locationId: string; productId: string; unitId: string | null; lotNo: string; serialNo: string; status: string; expiryDate: string | null;
  /** In base units: below zero takes out, above zero puts in. */
  delta: number;
  uom: string;
  reason: Reason; note: string | null;
  countLineId: string | null;
}

export function readReason(input: { reason?: unknown; note?: unknown }): { reason: Reason; note: string | null } {
  const reason = input.reason as Reason;
  if (!REASONS.includes(reason)) throw httpError(400, 'เลือกเหตุผลที่ปรับยอด');
  const note = text(input.note, 'หมายเหตุ', 200, false);
  if (reason === 'other' && !note) throw httpError(400, 'เหตุผลอื่น: ใส่หมายเหตุ');
  return { reason, note };
}

/** A real quantity in base units; zero is an answer, an empty box is not. */
export function readCount(v: unknown, what: string): number {
  if (blank(v)) throw httpError(400, `ใส่${what}`);
  return Number(v) === 0 ? 0 : number(v, what, MAX_BASE_QTY, 3)!;
}

/**
 * The caller has locked the balances. Goods put into a cell that did not hold them take the oldest received date of the
 * same Lot in the warehouse, so FIFO does not treat found goods as new.
 */
export async function postAdjustments(tx: Tx, warehouseId: string, list: Adjustment[], refDoc: string | null, actor: string): Promise<void> {
  if (list.length === 0) return;
  await tx.query(
    `INSERT INTO stock_adjustments (movement_id, reason, note, count_line_id)
     SELECT post_stock_movement($1, 'adjust', x."productId", abs(x.delta), x.uom,
                                CASE WHEN x.delta < 0 THEN x."locationId" END, CASE WHEN x.delta > 0 THEN x."locationId" END,
                                x."lotNo", x."serialNo", x."expiryDate", x."unitId", x.status, x.status, $3, $4,
                                CASE WHEN x.delta > 0 AND x."lotNo" <> '' THEN
                                  (SELECT min(i.received_at) FROM inventory i WHERE i.warehouse_id = $1 AND i.product_id = x."productId" AND i.lot_no = x."lotNo") END),
            x.reason, x.note, x."countLineId"
       FROM jsonb_to_recordset($2::jsonb) AS x("locationId" uuid, "productId" uuid, "unitId" uuid, "lotNo" text, "serialNo" text, status text,
                                               "expiryDate" date, delta numeric, uom text, reason text, note text, "countLineId" uuid)`,
    [warehouseId, JSON.stringify(list), refDoc, actor]);
}

/** One balance set right on the spot: broken cans, a receipt typed wrong. `version` is the balance the person was looking at. */
export async function adjustBalance(tx: Tx, warehouseId: string, input: { balanceId?: string; version?: number; qty?: unknown; reason?: unknown; note?: unknown }, actor: string) {
  const qty = readCount(input.qty, 'ยอดจริง');
  const { reason, note } = readReason(input);
  const b = (await tx.query(
    `SELECT i.*, p.sku, p.base_uom, l.code, l.status AS cell_status FROM inventory i JOIN products p ON p.id = i.product_id JOIN locations l ON l.id = i.location_id
      WHERE i.id = $2 AND i.warehouse_id = $1 FOR UPDATE OF i`, [warehouseId, input.balanceId])).rows[0];
  if (!b || b.row_version !== input.version) throw httpError(409, 'ยอดนี้เปลี่ยนไปหลังจากที่เปิดดู โหลดใหม่แล้วตรวจอีกครั้ง');
  const delta = round(qty - b.qty);
  if (delta === 0) throw httpError(400, 'ยอดจริงเท่ากับยอดในระบบ ไม่ต้องปรับ');
  if (qty < b.qty_reserved) throw httpError(409, `${b.sku} ใน ${b.code} จองไว้ให้รอบหยิบ ${b.qty_reserved.toLocaleString('en')} ${b.base_uom} ให้คนหยิบแจ้งของไม่ครบในรอบก่อน แล้วค่อยปรับยอด`);
  if (delta > 0 && b.cell_status !== 'active') throw httpError(409, `ช่อง ${b.code} ปิดอยู่ เปิดใช้ช่องก่อนจึงเพิ่มยอดได้`);
  await postAdjustments(tx, warehouseId, [{
    locationId: b.location_id, productId: b.product_id, unitId: b.handling_unit_id, lotNo: b.lot_no, serialNo: b.serial_no, status: b.stock_status,
    expiryDate: b.expiry_date, delta, uom: b.base_uom, reason, note, countLineId: null,
  }], null, actor);
  return { code: b.code, sku: b.sku, uom: b.base_uom, before: b.qty, after: qty };
}
