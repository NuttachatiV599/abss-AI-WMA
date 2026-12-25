// Goods that may not be picked: waiting for inspection, damaged or put on hold. QC changes what they are, in their own
// cell or on the way to another, and the ledger keeps every decision. Received and expiry dates stay the goods' own.

import { assertFits } from './capacity.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, number, text } from './fields.ts';
import { assertSameExpiry, readGoods, round } from './goods.ts';
import { lockArrivals, type Condition } from './putaway.ts';

export interface DecisionInput {
  balanceId?: string;
  /** The balance the person was looking at. */
  version?: number;
  /** In base units; the rest of the balance stays as it is. */
  qty?: unknown;
  condition?: Condition;
  /** Also takes the goods to this cell. */
  toCode?: unknown;
  note?: unknown;
}

const TO: Condition[] = ['good', 'qc_pending', 'damaged'];
const RECENT_SHOWN = 50;
const MAX_BASE_QTY = 1_000_000_000;

/** What waits, longest first; what is damaged or on hold; and the latest decisions. */
export async function listHeld(tx: Tx, warehouseId: string) {
  const held = (await tx.query(
    `SELECT i.id, i.row_version AS version, i.location_id AS "locationId", l.code, p.sku, p.name, p.base_uom AS uom, i.lot_no AS "lotNo", i.expiry_date AS "expiryDate",
            i.received_at AS "receivedAt", i.stock_status AS condition, i.qty, i.qty - i.qty_reserved AS free, b.ref_doc AS "refDoc", b.supplier
       FROM inventory i JOIN locations l ON l.id = i.location_id JOIN products p ON p.id = i.product_id
       LEFT JOIN LATERAL ( -- the latest purchase order that brought such goods
         SELECT o.code AS ref_doc, o.supplier FROM stock_movements m JOIN purchase_receipt_moves r ON r.movement_id = m.id
           JOIN purchase_receipts d ON d.id = r.receipt_id JOIN purchase_orders o ON o.id = d.order_id
          WHERE m.product_id = i.product_id AND m.lot_no = i.lot_no AND m.warehouse_id = i.warehouse_id AND m.to_location_id = i.location_id AND m.to_status <> 'good'
          ORDER BY m.created_at DESC LIMIT 1) b ON true
      WHERE i.warehouse_id = $1 AND i.stock_status <> 'good' AND i.qty > 0 ORDER BY i.received_at, l.code, p.sku, i.id`, [warehouseId])).rows;
  const recent = (await tx.query(
    `SELECT m.id, p.sku, m.lot_no AS "lotNo", m.qty, m.uom, m.from_status AS "from", m.to_status AS "to", f.code AS "fromCode", t.code AS "toCode", q.note, m.actor, m.created_at AS at
       FROM quality_decisions q JOIN stock_movements m ON m.id = q.movement_id JOIN products p ON p.id = m.product_id
       JOIN locations f ON f.id = m.from_location_id JOIN locations t ON t.id = m.to_location_id
      WHERE m.warehouse_id = $1 ORDER BY m.created_at DESC, m.id LIMIT ${RECENT_SHOWN}`, [warehouseId])).rows;
  return { held, recent };
}

/** Also takes good stock out of picking, when someone finds it damaged or doubts it. */
export async function decide(tx: Tx, warehouseId: string, input: DecisionInput, actor: string) {
  const qty = number(input.qty, 'จำนวน', MAX_BASE_QTY, 3);
  if (!qty) throw httpError(400, 'ใส่จำนวน');
  const condition = input.condition as Condition;
  if (!TO.includes(condition)) throw httpError(400, 'เลือกผลตรวจ');
  const note = text(input.note, 'หมายเหตุ', 200, false);

  await lockArrivals(tx, warehouseId);
  const b = (await tx.query(
    `SELECT i.*, i.qty - i.qty_reserved AS free, p.sku, p.base_uom, l.code FROM inventory i JOIN products p ON p.id = i.product_id JOIN locations l ON l.id = i.location_id
      WHERE i.id = $2 AND i.warehouse_id = $1 FOR UPDATE OF i`, [warehouseId, input.balanceId])).rows[0];
  if (!b || b.row_version !== input.version) throw httpError(409, 'ยอดนี้เปลี่ยนไปหลังจากที่เปิดดู โหลดใหม่แล้วตรวจอีกครั้ง');
  if (qty > b.free) throw httpError(409, `${b.code} มี ${b.sku} ให้ตัดสิน ${b.free.toLocaleString('en')} ${b.base_uom}`);

  const code = blank(input.toCode) ? b.code : String(input.toCode).trim().toUpperCase();
  const to = (await tx.query("SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2 AND status <> 'retired' FOR KEY SHARE", [warehouseId, code])).rows[0]?.id;
  if (!to) throw httpError(400, `ไม่พบ Location ${code}`);
  const moves = to !== b.location_id;
  if (condition === b.stock_status && !moves) throw httpError(400, 'สถานะและช่องเหมือนเดิม ไม่มีอะไรเปลี่ยน');
  if (moves) await assertFits(tx, await readGoods(tx, { sku: b.sku, qty, uom: b.base_uom }), to);
  await assertSameExpiry(tx, code, { sku: b.sku, productId: b.product_id, lotNo: b.lot_no, serialNo: b.serial_no, unitId: b.handling_unit_id, condition, expiryDate: b.expiry_date }, to);

  await tx.query(
    `INSERT INTO quality_decisions (movement_id, note)
     SELECT post_stock_movement($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10, $11, $12, 'QC', $13), $14`,
    [warehouseId, moves ? 'transfer' : 'status', b.product_id, qty, b.base_uom, b.location_id, to, b.lot_no, b.serial_no, b.handling_unit_id, b.stock_status, condition, actor, note]);
  return { sku: b.sku, uom: b.base_uom, qty, left: round(b.qty - qty), condition, code };
}
