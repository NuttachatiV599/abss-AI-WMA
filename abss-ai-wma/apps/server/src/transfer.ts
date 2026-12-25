// Moving goods from one cell to another, also into another warehouse of the same site: what leaves the first cell must
// fit in the second.

import { assertFits } from './capacity.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { readGoods, type Goods, type GoodsInput } from './goods.ts';
import { lockArrivals } from './putaway.ts';

export interface TransferInput extends GoodsInput { fromCode?: string; toCode?: string; toWarehouseId?: string }
export interface Transfer { id: string; lotNo: string; fromCode: string; toCode: string; /** Its code, when it is another one. */ toWarehouse: string | null }
interface Balance { lot_no: string; free: number }

/** The expiry and received dates are not asked for: they are the goods' own and travel with them. */
export async function transfer(tx: Tx, warehouseId: string, input: TransferInput, actor: string): Promise<Transfer> {
  const goods = await readGoods(tx, input);
  const fromCode = codeOf(input.fromCode, 'ต้นทาง');
  const toCode = codeOf(input.toCode, 'ปลายทาง');
  const other = await otherWarehouse(tx, warehouseId, input.toWarehouseId);
  const toWarehouseId = other?.id ?? warehouseId;
  if (!other && fromCode === toCode) throw httpError(400, 'ต้นทางกับปลายทางเป็นช่องเดียวกัน');
  // The room we measure is still there when the goods land. Both warehouses, in one order: two transfers the opposite ways cannot deadlock.
  for (const id of [...new Set([warehouseId, toWarehouseId])].sort()) await lockArrivals(tx, id);

  // KEY SHARE: the cells cannot be retired by a layout publish or template edit until this commits.
  const { rows } = await tx.query(
    `SELECT id, warehouse_id, code FROM locations
      WHERE ((warehouse_id = $1 AND code = $2) OR (warehouse_id = $3 AND code = $4)) AND status <> 'retired' ORDER BY id FOR KEY SHARE`,
    [warehouseId, fromCode, toWarehouseId, toCode]);
  const idOf = (warehouse: string, code: string): string => {
    const row = rows.find((r) => r.warehouse_id === warehouse && r.code === code);
    if (!row) throw httpError(400, `ไม่พบ Location ${code}${other && warehouse === other.id ? ` ในคลัง ${other.code}` : ''}`);
    return row.id;
  };
  const [from, to] = [idOf(warehouseId, fromCode), idOf(toWarehouseId, toCode)];

  const lotNo = await findLot(tx, goods, from, fromCode);
  await assertFits(tx, goods, to);
  const { id } = (await tx.query(
    "SELECT post_stock_movement($1, 'transfer', $2, $3, $4, $5, $6, $7, '', NULL, NULL, 'good', 'good', $8, $9) AS id",
    [warehouseId, goods.product.id, goods.qty, goods.uom, from, to, lotNo, goods.refDoc, actor])).rows[0];
  return { id, lotNo, fromCode, toCode, toWarehouse: other?.code ?? null };
}

/** The warehouse the goods go to, or null when they stay in this one. */
async function otherWarehouse(tx: Tx, warehouseId: string, wanted: string | undefined): Promise<{ id: string; code: string } | null> {
  if (!wanted || wanted === warehouseId) return null;
  const other = (await tx.query(
    `SELECT w.id, w.code, w.site_id = here.site_id AS same_site FROM warehouses w JOIN warehouses here ON here.id = $1 WHERE w.id = $2`, [warehouseId, wanted])).rows[0];
  if (!other) throw httpError(400, 'ไม่พบคลังปลายทาง');
  if (!other.same_site) throw httpError(409, `คลัง ${other.code} ไม่ได้อยู่ในไซต์เดียวกัน โอนตรงไม่ได้ ให้เบิกออกแล้วรับเข้าที่ปลายทาง`);
  return other;
}

/** The Lot to take. Left blank it is the only one there; with several, the person is told which. */
async function findLot(tx: Tx, goods: Goods, from: string, fromCode: string): Promise<string> {
  const { product, baseQty } = goods;
  const balances: Balance[] = (await tx.query(
    `SELECT lot_no, qty - qty_reserved AS free FROM inventory
      WHERE location_id = $1 AND product_id = $2 AND stock_status = 'good' AND serial_no = '' AND handling_unit_id IS NULL AND qty > qty_reserved
      ORDER BY received_at, lot_no`, [from, product.id])).rows;
  if (balances.length === 0) throw httpError(409, `ไม่มี ${product.sku} ที่โอนได้ใน ${fromCode}`);

  const list = balances.map((b) => `${b.lot_no || 'ไม่มี Lot'} (${b.free.toLocaleString('en')} ${product.base_uom})`).join(', ');
  const wanted = goods.lotNo ?? '';
  const chosen = balances.find((b) => b.lot_no === wanted) ?? (wanted === '' && balances.length === 1 ? balances[0] : null);
  if (!chosen) throw httpError(409, wanted ? `ไม่มี Lot ${wanted} ใน ${fromCode} ที่มีคือ ${list}` : `${fromCode} มีหลาย Lot ระบุ Lot ที่จะโอน: ${list}`);
  if (chosen.free < baseQty) {
    throw httpError(409, `${fromCode} มี ${chosen.lot_no ? `Lot ${chosen.lot_no}` : product.sku} ให้โอน ${chosen.free.toLocaleString('en')} จาก ${baseQty.toLocaleString('en')} ${product.base_uom}`);
  }
  return chosen.lot_no;
}

function codeOf(v: unknown, which: string): string {
  const code = String(v ?? '').trim().toUpperCase();
  if (!code) throw httpError(400, `ใส่ช่อง${which}`);
  return code;
}
