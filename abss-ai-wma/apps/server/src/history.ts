// Who did what, when, and what it was before: the ledger and audit_log read as one timeline, newest first.
// Everything one request wrote carries the same moment (now() is the start of its transaction), so the rows of one
// moment, person and kind of change are one event: a receipt into eight cells is one line, not eight.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';

/** What the page can filter on → the entities in audit_log. 'stock' is the ledger. */
export const KINDS = {
  stock: ['stock'],
  documents: ['purchase_order', 'pick_order', 'pick_round', 'packing', 'shipment'],
  counts: ['opening_count', 'cycle_count'],
  layout: ['layout', 'zone', 'location', 'rack_template', 'warehouse', 'site', 'rfid_reader'],
  master: ['product', 'carrier', 'alert_settings', 'rfid_tag'],
  people: ['membership', 'company', 'api_key', 'file_settings'],
} as const;
export type Kind = keyof typeof KINDS;

const PAGE = 40;
const ITEMS_SHOWN = 20;
const ITEMS_MAX = 1000;
const ZONE = 'Asia/Bangkok'; // a day in the filter is a day in Thailand
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HistoryQuery {
  from?: string; to?: string; kind?: string; actor?: string; warehouseId?: string; q?: string;
  /** `next` of the page before. */
  before?: string;
  /** Every item of every event, for the Excel file. */
  full?: string;
}

/** `withPeople`: who may use the company is for its admins only. */
export async function listHistory(tx: Tx, query: HistoryQuery, { withPeople }: { withPeople: boolean }) {
  const day = (v: string | undefined, what: string) => {
    if (!v || !DAY_RE.test(v) || Number.isNaN(Date.parse(v))) throw httpError(400, `${what}ไม่ถูกต้อง`);
    return v;
  };
  const from = day(query.from, 'วันเริ่ม'), to = day(query.to, 'วันสิ้นสุด');
  if (from > to) throw httpError(400, 'วันเริ่มต้องไม่หลังวันสิ้นสุด');
  if (query.before && !MOMENT_RE.test(query.before)) throw httpError(400, 'bad before');
  if (query.warehouseId && !UUID_RE.test(query.warehouseId)) throw httpError(400, 'bad warehouseId');
  if (query.kind && !Object.hasOwn(KINDS, query.kind)) throw httpError(400, 'bad kind');
  if (query.kind === 'people' && !withPeople) throw httpError(403, 'ประวัติสิทธิ์ผู้ใช้ดูได้เฉพาะผู้ดูแลระบบ');
  const kinds = query.kind ? [query.kind as Kind] : (Object.keys(KINDS) as Kind[]).filter((k) => k !== 'people' || withPeople);
  const entities = kinds.flatMap((k) => KINDS[k] as readonly string[]);
  const q = (query.q ?? '').trim().slice(0, 100);
  const like = q ? `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : null;
  const span = [from, to, entities, query.before || null];

  const events = (await tx.query(
    `WITH span AS (SELECT $1::date::timestamp AT TIME ZONE '${ZONE}' AS since, ($2::date + 1)::timestamp AT TIME ZONE '${ZONE}' AS until)
     SELECT e.at::text AS moment, e.at, e.actor, e.entity, e.action, e.ref, e.warehouse_id AS "warehouseId" FROM (
       SELECT DISTINCT a.at, a.actor, a.entity, a.action, '' AS ref, a.warehouse_id
         FROM audit_log a, span
        WHERE a.at >= since AND a.at < until AND a.entity = ANY($3) AND ($4::timestamptz IS NULL OR a.at < $4::timestamptz)
          AND ($5::text IS NULL OR a.actor = $5) AND ($6::uuid IS NULL OR a.warehouse_id = $6)
          AND ($7::text IS NULL OR ${LABEL} ILIKE $7 OR EXISTS (
                SELECT 1 FROM jsonb_path_query(jsonb_build_array(a.before, a.after), 'strict $.** ? (@.type() == "string")') s
                 WHERE s #>> '{}' ILIKE $7 AND s #>> '{}' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-'))
       UNION ALL
       SELECT DISTINCT m.created_at, m.actor, 'stock', m.movement_type, coalesce(m.ref_doc, ''), m.warehouse_id
         FROM stock_movements m, span
        WHERE 'stock' = ANY($3) AND m.created_at >= since AND m.created_at < until AND ($4::timestamptz IS NULL OR m.created_at < $4::timestamptz)
          AND ($5::text IS NULL OR m.actor = $5)
          AND ($6::uuid IS NULL OR m.warehouse_id = $6 OR EXISTS (SELECT 1 FROM locations l WHERE l.id = m.to_location_id AND l.warehouse_id = $6))
          AND ($7::text IS NULL OR m.ref_doc ILIKE $7 OR m.lot_no ILIKE $7
               OR EXISTS (SELECT 1 FROM products p WHERE p.id = m.product_id AND (p.sku ILIKE $7 OR p.name ILIKE $7))
               OR EXISTS (SELECT 1 FROM locations l WHERE l.id IN (m.from_location_id, m.to_location_id) AND l.code ILIKE $7))
     ) e ORDER BY e.at DESC FETCH FIRST ${PAGE} ROWS WITH TIES`, // one request is never cut in two by a page
    [...span, query.actor || null, query.warehouseId || null, like])).rows;

  await fillItems(tx, events, query.full ? ITEMS_MAX : ITEMS_SHOWN);
  return {
    events,
    next: events.length >= PAGE ? events.at(-1).moment as string : null,
    // who can be chosen: only with the first page
    ...(query.before ? {} : { actors: await listActors(tx, from, to, entities) }),
  };
}

/** All items of one event, when the list showed only the first ones. */
export async function getEvent(tx: Tx, query: { moment?: string; actor?: string; entity?: string; action?: string; ref?: string; warehouseId?: string }, { withPeople }: { withPeople: boolean }) {
  const { moment, entity = '', action = '' } = query;
  if (!moment || !MOMENT_RE.test(moment)) throw httpError(400, 'bad moment');
  if (query.warehouseId && !UUID_RE.test(query.warehouseId)) throw httpError(400, 'bad warehouseId');
  if (!withPeople && (KINDS.people as readonly string[]).includes(entity)) throw httpError(403, 'ประวัติสิทธิ์ผู้ใช้ดูได้เฉพาะผู้ดูแลระบบ');
  const event: Record<string, any> = { moment, actor: query.actor || null, entity, action, ref: query.ref ?? '', warehouseId: query.warehouseId || null };
  await fillItems(tx, [event], ITEMS_MAX);
  if (event.count === 0) throw httpError(404, 'ไม่พบรายการนี้');
  return event;
}

async function listActors(tx: Tx, from: string, to: string, entities: string[]): Promise<string[]> {
  return (await tx.query(
    `WITH span AS (SELECT $1::date::timestamp AT TIME ZONE '${ZONE}' AS since, ($2::date + 1)::timestamp AT TIME ZONE '${ZONE}' AS until)
     SELECT actor FROM audit_log, span WHERE at >= since AND at < until AND entity = ANY($3) AND actor IS NOT NULL
     UNION SELECT actor FROM stock_movements, span WHERE 'stock' = ANY($3) AND created_at >= since AND created_at < until AND actor IS NOT NULL
     ORDER BY 1`, [from, to, entities])).rows.map((r) => r.actor);
}

/** What the row is about, in the words people use: a cell, a document number, a SKU, an email. */
const LABEL = `(CASE a.entity
    WHEN 'location'      THEN (SELECT l.code FROM locations l WHERE l.id = a.entity_id)
    WHEN 'pick_order'    THEN 'PICK-'    || (SELECT o.no FROM pick_orders o WHERE o.id = a.entity_id)
    WHEN 'packing'       THEN 'PICK-'    || (SELECT o.no FROM pick_orders o WHERE o.id = a.entity_id)
    WHEN 'pick_round'    THEN 'ROUND-'   || (SELECT r.no FROM pick_rounds r WHERE r.id = a.entity_id)
    WHEN 'shipment'      THEN 'SHIP-'    || (SELECT s.no FROM shipments s WHERE s.id = a.entity_id)
    WHEN 'opening_count' THEN 'OPENING-' || (SELECT c.no FROM opening_counts c WHERE c.id = a.entity_id)
    WHEN 'cycle_count'   THEN 'COUNT-'   || (SELECT c.no FROM cycle_counts c WHERE c.id = a.entity_id)
    WHEN 'layout'        THEN 'เวอร์ชัน ' || coalesce(a.after ->> 'version', a.before ->> 'version')
    WHEN 'product'       THEN coalesce(a.after ->> 'sku', a.before ->> 'sku')
    WHEN 'rfid_tag'      THEN coalesce(a.after ->> 'sku', a.before ->> 'sku')
    -- removals did not always say who it was: the last time the person was given a role does
    WHEN 'membership'    THEN coalesce(a.after ->> 'email', a.before ->> 'email', (SELECT e.after ->> 'email' FROM audit_log e
                                WHERE e.entity = 'membership' AND e.entity_id = a.entity_id AND e.after ->> 'email' IS NOT NULL ORDER BY e.at DESC LIMIT 1))
    WHEN 'site'          THEN coalesce(a.after ->> 'name', a.before ->> 'name')
    WHEN 'api_key'       THEN coalesce(a.after ->> 'name', a.before ->> 'name')
    WHEN 'carrier'       THEN coalesce(a.after ->> 'name', a.before ->> 'name')
    WHEN 'warehouse'     THEN coalesce(a.after ->> 'code', a.before ->> 'code', (SELECT w.code FROM warehouses w WHERE w.id = a.entity_id))
    ELSE coalesce(a.after ->> 'code', a.before ->> 'code') END)`;

/** Adds `count` and the first `limit` items to each event. */
async function fillItems(tx: Tx, events: Record<string, any>[], limit: number): Promise<void> {
  const keys = JSON.stringify(events.map((e, i) => ({ i, moment: e.moment, actor: e.actor, entity: e.entity, action: e.action, ref: e.ref, warehouse: e.warehouseId })));
  const KEYS = `jsonb_to_recordset($1::jsonb) AS k(i int, moment timestamptz, actor text, entity text, action text, ref text, warehouse uuid)`;
  const { rows } = await tx.query(
    `SELECT k.i, x.total, x.item FROM ${KEYS}, LATERAL (
       SELECT count(*) OVER ()::int AS total, a.id,
              jsonb_build_object('label', ${LABEL},
                -- a whole count sheet thrown away: its number says enough
                'before', CASE WHEN a.entity = 'opening_count' AND a.action = 'cancel' THEN a.before - 'lines' ELSE a.before END, 'after', a.after) AS item
         FROM audit_log a WHERE a.at = k.moment AND a.actor IS NOT DISTINCT FROM k.actor AND a.entity = k.entity AND a.action = k.action
          AND a.warehouse_id IS NOT DISTINCT FROM k.warehouse ORDER BY a.id LIMIT $2) x
      WHERE k.entity <> 'stock' ORDER BY k.i, x.id`, [keys, limit]);
  const stock = await tx.query(
    `SELECT k.i, x.total, x.item FROM ${KEYS}, LATERAL (
       SELECT count(*) OVER ()::int AS total, row_number() OVER (ORDER BY p.sku, m.lot_no, f.code, t.code, m.id) AS n,
              jsonb_build_object('label', p.sku, 'name', p.name, 'qty', m.qty, 'uom', m.uom, 'lotNo', m.lot_no, 'from', f.code, 'to', t.code,
                'toWarehouse', CASE WHEN t.warehouse_id <> m.warehouse_id THEN (SELECT w.code FROM warehouses w WHERE w.id = t.warehouse_id) END,
                'fromStatus', m.from_status, 'toStatus', m.to_status, 'reason', j.reason, 'note', coalesce(j.note, d.note)) AS item
         FROM stock_movements m JOIN products p ON p.id = m.product_id
         LEFT JOIN locations f ON f.id = m.from_location_id LEFT JOIN locations t ON t.id = m.to_location_id
         LEFT JOIN stock_adjustments j ON j.movement_id = m.id LEFT JOIN quality_decisions d ON d.movement_id = m.id
        WHERE m.created_at = k.moment AND m.actor IS NOT DISTINCT FROM k.actor AND m.movement_type = k.action AND coalesce(m.ref_doc, '') = k.ref
          AND m.warehouse_id = k.warehouse ORDER BY n LIMIT $2) x
      WHERE k.entity = 'stock' ORDER BY k.i, x.n`, [keys, limit]);
  for (const e of events) Object.assign(e, { count: 0, items: [] });
  for (const { i, total, item } of [...rows, ...stock.rows]) {
    events[i].count = total;
    events[i].items.push(item);
  }
}
