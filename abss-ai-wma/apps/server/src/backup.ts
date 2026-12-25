// The warehouse on paper: everything people need to keep working while the system is down, in one answer.
// The browser keeps the latest copy on the device (public/offline-copy.js), so it is already there when the network is not.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { listOpenOrders } from './orders.ts';
import { audit } from './rows.ts';

const EXPORTED = 'export_stock';

/** One warehouse as it stands now. Quantities are in base units; stock is in FIFO order within each product. */
export async function getBackup(tx: Tx, warehouseId: string, { withOrders }: { withOrders: boolean }) {
  const warehouse = (await tx.query('SELECT id, code, name, timezone, now() AS "takenAt" FROM warehouses WHERE id = $1', [warehouseId])).rows[0];
  if (!warehouse) throw httpError(404, 'ไม่พบคลังนี้');
  const { takenAt, ...about } = warehouse;
  const stock = (await tx.query(
    `SELECT l.code, l.status AS "cellStatus", p.sku, i.lot_no AS "lotNo", i.expiry_date AS "expiryDate",
            (i.received_at AT TIME ZONE $2)::date AS "receivedDate", i.stock_status AS "stockStatus", i.qty
       FROM inventory i JOIN locations l ON l.id = i.location_id JOIN products p ON p.id = i.product_id
      WHERE i.warehouse_id = $1 AND i.qty > 0
      ORDER BY p.sku, "receivedDate", i.expiry_date NULLS LAST, i.received_at, l.zone_code, l.pick_sequence NULLS LAST, l.code, i.id`,
    [warehouseId, warehouse.timezone])).rows;
  // Every product, not only those in stock: goods of any of them may arrive while the system is down.
  const products = (await tx.query(
    `SELECT p.sku, p.name, p.base_uom AS uom, p.lot_control AS "lotControl", p.expiry_control AS "expiryControl",
            coalesce((SELECT json_agg(json_build_object('uom', u.uom, 'factor', u.factor_to_base) ORDER BY u.factor_to_base)
                        FROM product_uoms u WHERE u.product_id = p.id AND u.uom <> p.base_uom), '[]') AS packs
       FROM products p ORDER BY p.sku`)).rows;
  const emptyCells = (await tx.query(
    `SELECT l.code, l.zone_code AS zone, l.capacity_qty AS "capacityQty", l.capacity_uom AS "capacityUom"
       FROM locations l
      WHERE l.warehouse_id = $1 AND l.status = 'active' AND NOT EXISTS (SELECT 1 FROM inventory i WHERE i.location_id = l.id)
        AND NOT EXISTS (SELECT 1 FROM opening_count_lines n JOIN opening_counts c ON c.id = n.count_id AND c.status = 'open' WHERE n.location_id = l.id)
      ORDER BY l.zone_code, l.pick_sequence NULLS LAST, l.code`, [warehouseId])).rows;
  const lastExport = (await tx.query(
    "SELECT at, actor FROM audit_log WHERE entity = 'warehouse' AND entity_id = $1 AND action = $2 ORDER BY at DESC LIMIT 1", [warehouseId, EXPORTED])).rows[0] ?? null;
  return { warehouse: about, takenAt, stock, products, emptyCells, orders: withOrders ? await listOpenOrders(tx, warehouseId) : [], lastExport };
}

/** Someone took the day's file out of the system: the page shows who and when, so a missed day is seen. */
export async function recordExport(tx: Tx, warehouseId: string, input: { takenAt?: unknown }, actor: string) {
  if (!(await tx.query('SELECT 1 FROM warehouses WHERE id = $1', [warehouseId])).rows[0]) throw httpError(404, 'ไม่พบคลังนี้');
  const takenAt = new Date(String(input.takenAt));
  if (Number.isNaN(takenAt.getTime())) throw httpError(400, 'ไม่มีเวลาของข้อมูลที่ส่งออก');
  await audit(tx, 'warehouse', warehouseId, EXPORTED, null, { takenAt: takenAt.toISOString() }, actor);
  return { at: new Date().toISOString(), actor };
}
