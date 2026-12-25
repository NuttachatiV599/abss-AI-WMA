// What is wrong with the stock right now: goods below their minimum, goods that expire soon or already have, and cells
// that carry more than they may. Nothing is stored and nothing runs at night: every time someone asks, the stock answers.
// An alert's id names its kind and its cause, so one that gets worse (low → out, expiring → expired) is a new one.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { number } from './fields.ts';
import { audit } from './rows.ts';

export const DEFAULT_EXPIRY_DAYS = 30;
const MAX_EXPIRY_DAYS = 730;
const MOST = 1000; // on the page; worst first

/** Worst first: this is also the order on the bell. */
const KINDS = ['out', 'expired', 'overweight', 'low', 'expiring'] as const;
export interface Alert {
  id: string; kind: typeof KINDS[number]; sku: string | null; name: string | null; uom: string | null;
  /** What there is: goods that can be picked, goods with this date, or kilograms on the cell. `limit`: the minimum, or what the cell carries. */
  qty: number; limit: number | null;
  warehouseId: string | null; warehouse: string | null; lotNo: string | null; expiryDate: string | null; daysLeft: number | null;
  /** The cells it is about, the first few by code. */
  cells: string[]; cellCount: number; seen: boolean;
}

const EXPIRY_DAYS = `coalesce((SELECT expiry_days FROM alert_settings), ${DEFAULT_EXPIRY_DAYS})`;

// Every alert of the company. Goods below the minimum are counted as picking counts them: good, in an open cell, not expired.
const ALERTS = `
  SELECT CASE WHEN s.qty = 0 THEN 'out' ELSE 'low' END AS kind, p.id::text AS cause, p.sku, p.name, p.base_uom AS uom, s.qty, p.min_stock AS "limit",
         NULL::uuid AS "warehouseId", NULL AS warehouse, NULL AS "lotNo", NULL::date AS "expiryDate", NULL::int AS "daysLeft", '{}'::text[] AS cells, 0 AS "cellCount"
    FROM products p
   CROSS JOIN LATERAL (
         SELECT coalesce(sum(i.qty), 0) AS qty
           FROM inventory i JOIN locations l ON l.id = i.location_id JOIN warehouses w ON w.id = i.warehouse_id
          WHERE i.product_id = p.id AND i.stock_status = 'good' AND l.status = 'active'
            AND (i.expiry_date IS NULL OR i.expiry_date >= (now() AT TIME ZONE w.timezone)::date)) s
   WHERE s.qty < p.min_stock
  UNION ALL
  SELECT CASE WHEN g.days < 0 THEN 'expired' ELSE 'expiring' END, concat_ws(':', g.warehouse_id, g.product_id, g.expiry_date, g.lot_no), p.sku, p.name, p.base_uom, g.qty, NULL,
         g.warehouse_id, g.warehouse, g.lot_no, g.expiry_date, g.days, g.cells[1:5], cardinality(g.cells)
    FROM (SELECT i.warehouse_id, w.code AS warehouse, i.product_id, i.lot_no, i.expiry_date, i.expiry_date - (now() AT TIME ZONE w.timezone)::date AS days,
                 sum(i.qty) AS qty, array_agg(DISTINCT l.code::text ORDER BY l.code::text) AS cells
            FROM inventory i JOIN warehouses w ON w.id = i.warehouse_id JOIN locations l ON l.id = i.location_id
           WHERE i.qty > 0 AND i.expiry_date <= (now() AT TIME ZONE w.timezone)::date + ${EXPIRY_DAYS}
           GROUP BY i.warehouse_id, w.id, i.product_id, i.lot_no, i.expiry_date) g
    JOIN products p ON p.id = g.product_id
  UNION ALL
  SELECT 'overweight', l.id::text, NULL, NULL, 'KG', h.kg, l.max_weight_kg, w.id, w.code, NULL, NULL, NULL, ARRAY[l.code::text], 1
    FROM (SELECT i.location_id, sum(i.qty * p.weight_kg) AS kg FROM inventory i JOIN products p ON p.id = i.product_id GROUP BY i.location_id) h
    JOIN locations l ON l.id = h.location_id AND h.kg > l.max_weight_kg
    JOIN warehouses w ON w.id = l.warehouse_id`;

/** Everything that is wrong now, worst first, and whether this person has looked at it; `total` counts what `limit` cut off too. */
async function read(tx: Tx, userId: string, { unseenOnly, limit }: { unseenOnly: boolean; limit: number }): Promise<{ total: number; alerts: Alert[] }> {
  const { rows } = await tx.query(
    `WITH now AS MATERIALIZED (SELECT a.kind || ':' || a.cause AS id, a.* FROM (${ALERTS}) a),
          -- for everyone in the company: whoever asks first notices that a trouble is over
          over AS (DELETE FROM alert_views v WHERE NOT EXISTS (SELECT 1 FROM now n WHERE n.id = v.alert)),
          mine AS (SELECT n.*, EXISTS (SELECT 1 FROM alert_views v WHERE v.alert = n.id AND v.user_id = $1) AS seen FROM now n)
     SELECT m.*, (count(*) OVER ())::int AS total FROM mine m WHERE NOT ($2 AND m.seen)
      ORDER BY array_position($3::text[], m.kind), m."expiryDate", m.warehouse, m.sku, m.cells, m.id LIMIT $4`, [userId, unseenOnly, KINDS, limit]);
  return { total: rows[0]?.total ?? 0, alerts: rows.map(({ total: _, cause: __, ...alert }) => alert) };
}

export async function unseenAlerts(tx: Tx, userId: string, limit: number) {
  const { total, alerts } = await read(tx, userId, { unseenOnly: true, limit });
  return { count: total, items: alerts };
}

/** `ids` that are no alert any more are kept until the next question, which clears them away. */
export async function markAlertsSeen(tx: Tx, ids: string[], userId: string) {
  await tx.query('INSERT INTO alert_views (user_id, alert) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [userId, ids]);
}

/** The page: every alert, the settings, and what cannot be watched because nobody has said it yet. */
export async function listAlerts(tx: Tx, userId: string) {
  const { total, alerts } = await read(tx, userId, { unseenOnly: false, limit: MOST });
  const blind = (await tx.query(
    `SELECT (SELECT count(*) FROM products WHERE min_stock IS NULL)::int AS "noMinimum",
            (SELECT count(DISTINCT p.id) FROM inventory i JOIN products p ON p.id = i.product_id JOIN locations l ON l.id = i.location_id
              WHERE i.qty > 0 AND p.weight_kg IS NULL AND l.max_weight_kg IS NOT NULL)::int AS "noWeight"`)).rows[0];
  return { total, alerts, blind, ...await getAlertSettings(tx) };
}

const getAlertSettings = async (tx: Tx): Promise<{ expiryDays: number }> => (await tx.query(`SELECT ${EXPIRY_DAYS} AS "expiryDays"`)).rows[0];

export async function saveAlertSettings(tx: Tx, input: { expiryDays?: unknown }, actor: string) {
  const expiryDays = number(input.expiryDays, 'จำนวนวันก่อนหมดอายุ', MAX_EXPIRY_DAYS, 0);
  if (expiryDays === null) throw httpError(400, 'ใส่จำนวนวันก่อนหมดอายุ');
  const before = await getAlertSettings(tx);
  if (before.expiryDays === expiryDays) return before;
  const id = (await tx.query('INSERT INTO alert_settings (expiry_days) VALUES ($1) ON CONFLICT (tenant_id) DO UPDATE SET expiry_days = EXCLUDED.expiry_days RETURNING tenant_id', [expiryDays])).rows[0].tenant_id;
  await audit(tx, 'alert_settings', id, 'edit', before, { expiryDays }, actor);
  return { expiryDays };
}
