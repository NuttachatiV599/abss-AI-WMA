// The KPI page of one warehouse: order accuracy, picking speed, space and stock accuracy, for a span of days and for the
// same number of days before it. Counts come back, not percentages, so the page never averages averages.

import type { Tx } from './db.ts';
import { fillUnknown } from './capacity.ts';
import { httpError } from './errors.ts';

const DAY = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 366;
const FAULTS_SHOWN = 50;
// A walk confirmed from a desk takes no time, and one left open over lunch takes hours. Per pick, in seconds.
export const BELIEVABLE = { min: 5, max: 1800 };

export type Grain = 'day' | 'week' | 'month';
interface Span { from: string; to: string }

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => iso(Date.parse(day) + n * DAY);

/** The span cut into days, weeks from Monday or months, so a chart never has more than about 31 columns. The first and last may be shorter. */
export function cut({ from, to }: Span): { grain: Grain; spans: Span[] } {
  const days = (Date.parse(to) - Date.parse(from)) / DAY + 1;
  const grain: Grain = days <= 31 ? 'day' : days <= 184 ? 'week' : 'month';
  const next = (day: string) => {
    if (grain === 'day') return addDays(day, 1);
    const d = new Date(day);
    if (grain === 'week') return addDays(day, 7 - (d.getUTCDay() + 6) % 7);
    return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  };
  const spans: Span[] = [];
  for (let day = from; day <= to; day = next(day)) {
    const last = addDays(next(day), -1);
    spans.push({ from: day, to: last < to ? last : to });
  }
  return { grain, spans };
}

const COUNTS = ['orders', 'faulty', 'short', 'wrong', 'picks', 'seconds', 'walks', 'leftOut', 'counted', 'matched'] as const;
type Counts = Record<(typeof COUNTS)[number], number>;
/** At the end of the span; `cells` 0 = the warehouse had none yet. */
interface Space { used: number; cells: number }

export async function getKpi(tx: Tx, warehouseId: string, query: { from?: string; to?: string }) {
  const warehouse = (await tx.query('SELECT timezone, (now() AT TIME ZONE timezone)::date AS today FROM warehouses WHERE id = $1', [warehouseId])).rows[0];
  if (!warehouse) throw httpError(404, 'ไม่พบคลังนี้');
  const day = (v: string | undefined, what: string) => {
    if (!v || !DAY_RE.test(v) || Number.isNaN(Date.parse(v)) || iso(Date.parse(v)) !== v) throw httpError(400, `${what}ไม่ถูกต้อง`);
    return v;
  };
  const from = day(query.from, 'วันเริ่ม');
  let to = day(query.to, 'วันสิ้นสุด');
  if (from > to) throw httpError(400, 'วันเริ่มต้องไม่หลังวันสิ้นสุด');
  if (from > warehouse.today) throw httpError(400, 'วันเริ่มยังมาไม่ถึง');
  if (to > warehouse.today) to = warehouse.today;
  const days = (Date.parse(to) - Date.parse(from)) / DAY + 1;
  if (days > MAX_DAYS) throw httpError(400, `เลือกได้ไม่เกิน ${MAX_DAYS} วัน`);

  const { grain, spans } = cut({ from, to });
  const before: Span = { from: addDays(from, -days), to: addDays(from, -1) };
  // Midnights in the warehouse's own time. Slot 1 is the span before, slots 2… are `spans`.
  const edges = [before.from, ...spans.map((s) => s.from), addDays(to, 1)];
  const args = [warehouseId, edges, warehouse.timezone];
  const EDGES = `(SELECT array_agg(d::timestamp AT TIME ZONE $3 ORDER BY d) AS at FROM unnest($2::date[]) d) e`;
  const inside = (column: string) => `${column} >= e.at[1] AND ${column} < e.at[cardinality(e.at)]`;

  const orders = (await tx.query(
    `WITH picked AS (
       SELECT width_bucket(o.closed_at, e.at) AS slot, extract(epoch FROM o.closed_at - o.created_at) / 60 AS minutes,
              EXISTS (SELECT 1 FROM pick_orders r WHERE r.rest_of = o.id) AS short, EXISTS (SELECT 1 FROM pick_errors x WHERE x.order_id = o.id) AS wrong
         FROM pick_orders o, ${EDGES}
        -- what was missing for an order and picked later is part of that order, not a second one
        WHERE o.warehouse_id = $1 AND o.status = 'picked' AND o.rest_of IS NULL AND ${inside('o.closed_at')})
     SELECT slot, slot > 1 AS current, count(*)::int AS orders, count(*) FILTER (WHERE short OR wrong)::int AS faulty,
            count(*) FILTER (WHERE short)::int AS short, count(*) FILTER (WHERE wrong)::int AS wrong,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes)::float8 AS minutes
       FROM picked GROUP BY GROUPING SETS ((slot), (slot > 1))`, args)).rows;
  const walks = (await tx.query(
    `SELECT width_bucket(w.picked_at, e.at) AS slot, coalesce(sum(w.picks) FILTER (WHERE ok), 0)::int AS picks, coalesce(sum(w.seconds) FILTER (WHERE ok), 0)::int AS seconds,
            count(*) FILTER (WHERE ok)::int AS walks, count(*) FILTER (WHERE NOT ok)::int AS "leftOut"
       FROM pick_walks w, ${EDGES}, LATERAL (SELECT w.seconds BETWEEN w.picks * ${BELIEVABLE.min} AND w.picks * ${BELIEVABLE.max} AS ok) k
      WHERE w.warehouse_id = $1 AND ${inside('w.picked_at')} GROUP BY 1`, args)).rows;
  const counts = (await tx.query(
    `SELECT width_bucket(x.counted_at, e.at) AS slot, count(*)::int AS counted,
            count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM cycle_count_lines n WHERE n.cell_id = x.id AND n.counted_qty <> n.expected_qty))::int AS matched
       FROM cycle_count_cells x JOIN cycle_counts c ON c.id = x.count_id, ${EDGES}
      WHERE c.warehouse_id = $1 AND c.status = 'closed' AND ${inside('x.counted_at')} GROUP BY 1`, args)).rows;

  const slots: Counts[] = Array.from({ length: edges.length }, () => Object.fromEntries(COUNTS.map((k) => [k, 0])) as Counts);
  for (const row of [...orders.filter((r) => r.slot !== null), ...walks, ...counts]) {
    for (const k of COUNTS) if (k in row) slots[row.slot][k] = row[k];
  }
  const space = await spaceAtEnds(tx, args, edges.length - 1);
  const total = (list: Counts[]) => Object.fromEntries(COUNTS.map((k) => [k, list.reduce((sum, s) => sum + s[k], 0)])) as Counts;
  const median = (current: boolean): number | null => orders.find((r) => r.slot === null && r.current === current)?.minutes ?? null;

  return {
    from, to, grain, before, timezone: warehouse.timezone as string,
    current: { ...total(slots.slice(2)), ...space.at(-1)!, minutes: median(true) },
    previous: { ...slots[1], ...space[0], minutes: median(false) },
    series: spans.map((s, i) => ({ ...s, ...slots[i + 2], ...space[i + 1] })),
    zones: await listZones(tx, warehouseId),
    faults: await listFaults(tx, [warehouseId, [from, addDays(to, 1)], warehouse.timezone], EDGES, inside),
    /** Since when walks are timed here; null = not one yet. */
    timedSince: (await tx.query('SELECT (min(picked_at) AT TIME ZONE $2)::date AS day FROM pick_walks WHERE warehouse_id = $1', [warehouseId, warehouse.timezone])).rows[0].day as string | null,
  };
}

/**
 * Cells with goods in them at every edge but the first, worked back from the stock of now through the ledger. A cell counts
 * from when it was made until it was retired, split or merged (nothing touches its row after that, so updated_at says when).
 */
async function spaceAtEnds(tx: Tx, args: unknown[], ends: number): Promise<Space[]> {
  const { rows } = await tx.query(
    `WITH ends AS (SELECT d::timestamp AT TIME ZONE $3 AS at, row_number() OVER (ORDER BY d)::int - 1 AS n FROM unnest($2::date[]) d),
          list AS (SELECT array_agg(at ORDER BY n) AS at FROM ends WHERE n > 0),
          cells AS (SELECT id, created_at, CASE WHEN status IN ('retired', 'split', 'merged') THEN updated_at END AS gone_at FROM locations WHERE warehouse_id = $1),
          -- a movement in slot n came after the ends 1…n
          moved AS (SELECT c.id, width_bucket(m.created_at, list.at) AS n, sum(d.qty) AS qty
                      FROM list, stock_movements m CROSS JOIN LATERAL (VALUES (m.from_location_id, -m.qty_base), (m.to_location_id, m.qty_base)) d(cell, qty) JOIN cells c ON c.id = d.cell
                     WHERE m.created_at >= list.at[1] AND m.from_location_id IS DISTINCT FROM m.to_location_id GROUP BY 1, 2),
          held AS (SELECT location_id AS id, sum(qty) AS qty FROM inventory WHERE warehouse_id = $1 GROUP BY 1),
          then_ AS (SELECT e.n, e.at, c.created_at, c.gone_at,
                           coalesce(h.qty, 0) - coalesce(sum(m.qty) OVER (PARTITION BY c.id ORDER BY e.n DESC), 0) AS qty
                      FROM ends e CROSS JOIN cells c LEFT JOIN held h ON h.id = c.id LEFT JOIN moved m ON m.id = c.id AND m.n = e.n WHERE e.n > 0)
     SELECT n, count(*)::int AS cells, count(*) FILTER (WHERE qty > 0)::int AS used
       FROM then_ WHERE created_at < at AND (gone_at IS NULL OR gone_at >= at) GROUP BY n`, args);
  const byEnd = new Map(rows.map((r) => [r.n, { used: r.used, cells: r.cells }]));
  return Array.from({ length: ends }, (_, i) => byEnd.get(i + 1) ?? { used: 0, cells: 0 });
}

/** Zone by zone, right now. `fill`: how full the cells are on average, empty ones included, over the `measured` ones. */
async function listZones(tx: Tx, warehouseId: string) {
  const cells: { id: string; zone: string; name: string | null; closed: boolean; occupancy: string; share: number | null; fill_share?: number }[] = (await tx.query(
    `SELECT l.id, l.zone_code AS zone, z.name, l.status <> 'active' AS closed, o.occupancy,
            CASE o.occupancy WHEN 'empty' THEN 0 WHEN 'unknown' THEN NULL ELSE least(o.qty_in_capacity_uom / o.capacity_qty, 1) END AS share
       FROM locations l JOIN v_location_occupancy o ON o.location_id = l.id LEFT JOIN zones z ON z.warehouse_id = l.warehouse_id AND z.code = l.zone_code
      WHERE l.warehouse_id = $1 AND l.status NOT IN ('retired', 'split', 'merged') ORDER BY l.zone_code`, [warehouseId])).rows;
  await fillUnknown(tx, cells);
  const zones = new Map<string, { zone: string; name: string | null; cells: number; used: number; closed: number; measured: number; filled: number }>();
  for (const c of cells) {
    const zone = zones.get(c.zone) ?? { zone: c.zone, name: c.name, cells: 0, used: 0, closed: 0, measured: 0, filled: 0 };
    zones.set(c.zone, zone);
    zone.cells++;
    if (c.occupancy !== 'empty') zone.used++;
    if (c.closed) zone.closed++;
    const share = c.share ?? c.fill_share;
    if (share === undefined) continue;
    zone.measured++;
    zone.filled += Math.min(share, 1);
  }
  return [...zones.values()].map(({ filled, ...z }) => ({ ...z, fill: z.measured ? filled / z.measured : null }));
}

/** The orders that pull the accuracy down, latest first. */
const listFaults = async (tx: Tx, args: unknown[], edges: string, inside: (column: string) => string) => (await tx.query(
  `SELECT o.no, o.ref_doc AS "refDoc", o.closed_at AS "pickedAt", r.no AS "restNo", x.kind, x.note
     FROM pick_orders o LEFT JOIN pick_orders r ON r.rest_of = o.id LEFT JOIN pick_errors x ON x.order_id = o.id, ${edges}
    WHERE o.warehouse_id = $1 AND o.status = 'picked' AND o.rest_of IS NULL AND ${inside('o.closed_at')} AND (r.id IS NOT NULL OR x.order_id IS NOT NULL)
    ORDER BY o.closed_at DESC, o.no DESC LIMIT ${FAULTS_SHOWN}`, args)).rows;
