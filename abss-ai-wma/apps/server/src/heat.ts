// What the heatmap of the 3D floor adds to the scene: how often each cell was picked from, and how long its goods have
// been lying there without anyone asking for them. Both are read from the ledger; nothing is stored for it.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';

const MAX_DAYS = 366;

export interface HeatCell { picks: number; /** null = the cell is empty. */ idle: number | null; sku: string | null; name: string | null }

export async function getHeat(tx: Tx, warehouseId: string, query: { days?: string }) {
  const days = Number(query.days ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw httpError(400, `เลือกได้ 1-${MAX_DAYS} วัน`);
  // Whole days in the warehouse's own time, today included, as on the Dashboard.
  const span = (await tx.query(
    `SELECT s.day::text AS "from", s.day::timestamp AT TIME ZONE w.timezone AS at,
            (SELECT (min(m.created_at) AT TIME ZONE w.timezone)::date::text FROM stock_movements m WHERE m.warehouse_id = w.id) AS since
       FROM warehouses w, LATERAL (SELECT (now() AT TIME ZONE w.timezone)::date - ($2::int - 1) AS day) s WHERE w.id = $1`, [warehouseId, days])).rows[0];
  if (!span) throw httpError(404, 'ไม่พบคลังนี้');

  // One visit is one time: everything saved together has the same created_at, however many Lots or orders it was for.
  // A cell that joined another, or a part of a cell that is whole again, counts for the cell standing there now.
  const picked: { id: string | null; picks: number }[] = (await tx.query(
    `WITH RECURSIVE visits AS (SELECT from_location_id AS cell, created_at FROM stock_movements
                                WHERE warehouse_id = $1 AND movement_type = 'pick' AND created_at >= $2 GROUP BY 1, 2),
          climb AS (SELECT l.id AS cell, l.id, l.status, l.parent_location_id FROM locations l WHERE l.id IN (SELECT cell FROM visits)
                    UNION
                    SELECT c.cell, p.id, p.status, p.parent_location_id FROM climb c JOIN locations p ON p.id = c.parent_location_id WHERE c.status IN ('merged', 'retired')),
          standing AS (SELECT cell, id FROM climb WHERE status NOT IN ('split', 'merged', 'retired'))
     SELECT s.id, count(DISTINCT (coalesce(s.id, v.cell), v.created_at))::int AS picks FROM visits v LEFT JOIN standing s USING (cell) GROUP BY 1`,
    [warehouseId, span.at])).rows;

  // Goods waiting behind older ones are not idle: what counts is the last pick of the product anywhere in the warehouse.
  // Goods that came after it have been waiting since they came.
  const lying: { id: string; idle: number; sku: string; name: string }[] = (await tx.query(
    `WITH held AS (SELECT location_id, product_id, min(received_at) AS received_at FROM inventory WHERE warehouse_id = $1 GROUP BY 1, 2),
          asked AS (SELECT h.product_id, (SELECT m.created_at FROM stock_movements m
                                           WHERE m.product_id = h.product_id AND m.warehouse_id = $1 AND m.movement_type = 'pick' ORDER BY m.created_at DESC LIMIT 1) AS at
                      FROM (SELECT DISTINCT product_id FROM held) h)
     SELECT DISTINCT ON (h.location_id) h.location_id AS id, p.sku, p.name,
            greatest(0, (now() AT TIME ZONE w.timezone)::date - (greatest(h.received_at, a.at) AT TIME ZONE w.timezone)::date) AS idle
       FROM held h JOIN asked a USING (product_id) JOIN products p ON p.id = h.product_id JOIN warehouses w ON w.id = $1
      ORDER BY h.location_id, idle DESC, p.sku`, [warehouseId])).rows;

  const cells: Record<string, HeatCell> = {};
  const cell = (id: string) => (cells[id] ??= { picks: 0, idle: null, sku: null, name: null });
  let gone = 0;
  for (const { id, picks } of picked) if (id) cell(id).picks = picks; else gone += picks;
  for (const { id, ...rest } of lying) Object.assign(cell(id), rest);
  return {
    days, from: span.from as string,
    /** The first day anything was recorded here; null = nothing yet. */
    since: span.since as string | null,
    /** Picks from cells that no longer stand: deleted, or split into parts since. */
    gone, cells,
  };
}
