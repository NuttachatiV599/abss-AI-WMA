// Moving goods from one cell to another: what leaves the first cell must fit in the second.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { readGoods, round, type Goods, type GoodsInput } from './goods.ts';
import { lockArrivals } from './putaway.ts';

export interface TransferInput extends GoodsInput { fromCode?: string; toCode?: string }
export interface Transfer { id: string; lotNo: string; fromCode: string; toCode: string }
interface Balance { lot_no: string; free: number }

/** The expiry and received dates are not asked for: they are the goods' own and travel with them. */
export async function transfer(tx: Tx, warehouseId: string, input: TransferInput, actor: string): Promise<Transfer> {
  const goods = await readGoods(tx, input);
  const fromCode = codeOf(input.fromCode, 'ต้นทาง');
  const toCode = codeOf(input.toCode, 'ปลายทาง');
  if (fromCode === toCode) throw httpError(400, 'ต้นทางกับปลายทางเป็นช่องเดียวกัน');
  await lockArrivals(tx, warehouseId); // the room we measure is still there when the goods land

  // KEY SHARE: the cells cannot be retired by a layout publish or template edit until this commits.
  const { rows } = await tx.query(
    "SELECT id, code FROM locations WHERE warehouse_id = $1 AND code = ANY($2) AND status <> 'retired' ORDER BY id FOR KEY SHARE", [warehouseId, [fromCode, toCode]]);
  const idOf = (code: string): string => {
    const row = rows.find((r) => r.code === code);
    if (!row) throw httpError(400, `ไม่พบ Location ${code}`);
    return row.id;
  };
  const [from, to] = [idOf(fromCode), idOf(toCode)];

  const lotNo = await findLot(tx, goods, from, fromCode);
  await assertRoom(tx, goods, to, toCode);
  const { id } = (await tx.query(
    "SELECT post_stock_movement($1, 'transfer', $2, $3, $4, $5, $6, $7, '', NULL, NULL, 'good', 'good', $8, $9) AS id",
    [warehouseId, goods.product.id, goods.qty, goods.uom, from, to, lotNo, goods.refDoc, actor])).rows[0];
  return { id, lotNo, fromCode, toCode };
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

/** Only refuses what it can measure: a cell without a capacity, or counted in a unit this product lacks, is the person's call. */
async function assertRoom(tx: Tx, goods: Goods, to: string, toCode: string): Promise<void> {
  const cell = (await tx.query(
    `SELECT l.capacity_qty, l.capacity_uom, o.qty_in_capacity_uom AS used,
            CASE WHEN l.capacity_uom = $3 THEN 1::numeric
                 ELSE (SELECT u.factor_to_base FROM product_uoms u WHERE u.product_id = $2 AND u.uom = l.capacity_uom) END AS factor
       FROM locations l JOIN v_location_occupancy o ON o.location_id = l.id WHERE l.id = $1`, [to, goods.product.id, goods.product.base_uom])).rows[0];
  if (!cell?.capacity_qty || !cell.factor) return;
  const room = Math.max(0, round((cell.capacity_qty - cell.used) * cell.factor));
  if (goods.baseQty <= room) return;
  throw httpError(409, `${toCode} รับได้อีก ${room.toLocaleString('en')} ${goods.product.base_uom} จาก ${goods.baseQty.toLocaleString('en')} (ความจุ ${cell.capacity_qty.toLocaleString('en')} ${cell.capacity_uom})`);
}

function codeOf(v: unknown, which: string): string {
  const code = String(v ?? '').trim().toUpperCase();
  if (!code) throw httpError(400, `ใส่ช่อง${which}`);
  return code;
}
