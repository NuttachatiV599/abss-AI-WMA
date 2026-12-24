// Emptying cells: all goods of one cell go to another, Lot by Lot and pallet by pallet, through the ledger.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';

export interface CellMove { fromCode: string; toCode: string }

const MAX_MOVES = 50;
const REF_DOC = 'LAYOUT-CHANGE';

/** All of the moves or none of them. */
export async function emptyCells(tx: Tx, warehouseId: string, moves: CellMove[] | undefined, actor: string) {
  if (!Array.isArray(moves) || moves.length < 1 || moves.length > MAX_MOVES) throw httpError(400, `ย้ายได้ครั้งละ 1-${MAX_MOVES} ช่อง`);
  const wanted = moves.map((m) => ({ from: codeOf(m?.fromCode), to: codeOf(m?.toCode) }));
  const sources = new Set(wanted.map((m) => m.from));
  if (sources.size < wanted.length) throw httpError(400, 'มีช่องต้นทางซ้ำกัน');
  const back = wanted.find((m) => sources.has(m.to));
  if (back) throw httpError(400, `${back.to} เป็นช่องที่กำลังย้ายออก เลือกปลายทางอื่น`);

  // FOR UPDATE, in one order: nobody receives into a cell being emptied, and two of these calls cannot deadlock.
  const { rows } = await tx.query(
    "SELECT id, code FROM locations WHERE warehouse_id = $1 AND code = ANY($2) AND status <> 'retired' ORDER BY id FOR UPDATE",
    [warehouseId, [...new Set(wanted.flatMap((m) => [m.from, m.to]))]]);
  const idOf = new Map<string, string>(rows.map((r) => [r.code, r.id]));
  let lines = 0;
  for (const { from, to } of wanted) {
    for (const code of [from, to]) if (!idOf.has(code)) throw httpError(400, `ไม่พบ Location ${code}`);
    const stock = (await tx.query(
      `SELECT i.*, i.expiry_date::text AS expiry, p.base_uom, p.sku FROM inventory i JOIN products p ON p.id = i.product_id
        WHERE i.location_id = $1 AND i.qty > 0 ORDER BY i.id`, [idOf.get(from)])).rows;
    for (const s of stock) {
      if (Number(s.qty_reserved) > 0) throw httpError(409, `${s.sku} ใน ${from} ถูกจองไว้แล้ว ย้ายไม่ได้`);
      await tx.query(
        "SELECT post_stock_movement($1, 'transfer', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13)",
        [warehouseId, s.product_id, s.qty, s.base_uom, idOf.get(from), idOf.get(to), s.lot_no, s.serial_no, s.expiry,
          s.handling_unit_id, s.stock_status, REF_DOC, actor]);
      lines++;
    }
  }
  return { moved: wanted.length, lines };
}

function codeOf(v: unknown): string {
  const code = String(v ?? '').trim().toUpperCase();
  if (!code) throw httpError(400, 'เลือกช่องปลายทางให้ครบ');
  return code;
}
