// /api/v1: what an ERP, an accounting program or an online shop may do, signed in with a key (keys.ts).
// Kept apart from the pages' API, which changes with the pages: names and meanings here stay. It speaks in the words
// both sides know (warehouse code, SKU, the other system's own document number), never in our ids.
// Sending the same document twice makes it once, so a caller that got no answer can simply send again.
// openapi.ts describes every route; a test checks that neither has one the other lacks.

import type { Context, Hono } from 'hono';
import { nameOf } from '../public/roles.js';
import { withKey, type Connect, type KeyLogin, type Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, text } from './fields.ts';
import { MAX_FILE_BYTES } from './file-format.ts';
import { FILE_RIGHTS, receiveFile, type SentFile } from './files.ts';
import { hashKey } from './keys.ts';
import { openApi } from './openapi.ts';
import { cancelOrder, createOrder, readOrder, updateOrder } from './orders.ts';
import { importProducts, type SheetRow } from './products.ts';
import { cancelPurchase, createPurchase, getPurchase, listPurchases, readPurchase, updatePurchase, type PurchaseInput } from './purchases.ts';
import { receiveRound } from './rfid.ts';
import { PICKED, setRecipient } from './shipping.ts';

const V1 = '/api/v1';
const MAX_PRODUCTS = 500;

export function addPublicApi(app: Hono, connectFor: (c: Context) => Connect, withinLimit: (c: Context) => Promise<boolean>) {
  /** Runs `work` for the key in the Authorization header, in its company, if it has the right `need`. */
  const reply = async (c: Context, need: string | null, work: (tx: Tx, me: KeyLogin) => Promise<unknown>) => {
    if (!(await withinLimit(c))) {
      c.header('retry-after', '60');
      throw httpError(429, 'เรียกถี่เกินไป รอ 1 นาทีแล้วลองใหม่');
    }
    const hash = await hashKey(/^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? '');
    const answer = hash && await withKey(connectFor(c), hash, async (tx, me) => {
      if (!me) return null;
      if (need && !me.rights.includes(need)) throw httpError(403, `คีย์ “${me.name}” ไม่มีสิทธิ์ “${nameOf(need)}”`);
      return { body: await work(tx, me) };
    });
    if (!answer) {
      c.header('www-authenticate', 'Bearer');
      throw httpError(401, 'คีย์ไม่ถูกต้องหรือถูกยกเลิกแล้ว ส่งมาใน header: Authorization: Bearer awm_…');
    }
    return c.json(answer.body as any);
  };
  const body = async (c: Context): Promise<any> => {
    const given = await c.req.json().catch(() => { throw httpError(400, 'body ต้องเป็น JSON'); });
    if (given === null || typeof given !== 'object' || Array.isArray(given)) throw httpError(400, 'body ต้องเป็น JSON object');
    return given;
  };
  const warehouse = (tx: Tx, c: Context) => findWarehouse(tx, c.req.param('warehouse') ?? '');

  // These two answer anyone and never ask the database.
  app.get(`${V1}/health`, (c) => c.json({ ok: true }));
  app.get(`${V1}/openapi.json`, (c) => c.json(openApi(new URL(c.req.url).origin)));

  app.get(V1, (c) => reply(c, null, async (_tx, me) => ({ key: me.name, company: me.company, rights: me.rights })));
  app.get(`${V1}/warehouses`, (c) => reply(c, null, async (tx) => ({
    warehouses: (await tx.query('SELECT w.code, w.name, s.name AS site FROM warehouses w LEFT JOIN sites s ON s.id = w.site_id ORDER BY w.code')).rows })));

  app.get(`${V1}/products`, (c) => reply(c, 'view', (tx) => listProducts(tx, c.req.query())));
  app.post(`${V1}/products`, (c) => reply(c, 'products', async (tx, me) => saveProducts(tx, await body(c), me.actor)));
  app.get(`${V1}/movements`, (c) => reply(c, 'view', (tx) => listMovements(tx, c.req.query())));

  // Answers 200 for a refused file too: it did arrive, and people are told. Any other answer means: send it again later.
  app.post(`${V1}/files`, (c) => reply(c, null, async (tx, me) => {
    if (!FILE_RIGHTS.some((r) => me.rights.includes(r))) throw httpError(403, `คีย์ “${me.name}” ส่งไฟล์ไม่ได้ ต้องมีสิทธิ์ ${FILE_RIGHTS.map((r) => `“${nameOf(r)}”`).join(' หรือ ')}`);
    return receiveFile(tx, await fileOf(c), me);
  }));

  const W = `${V1}/warehouses/:warehouse`;
  app.post(`${W}/rfid/rounds`, (c) => reply(c, 'rfid', async (tx, me) => receiveRound(tx, await warehouse(tx, c), await body(c), me.actor)));
  app.get(`${W}/stock`, (c) => reply(c, 'view', async (tx) => listStock(tx, await warehouse(tx, c), c.req.query())));

  app.get(`${W}/orders`, (c) => reply(c, 'orders', async (tx) => listOrders(tx, await warehouse(tx, c), c.req.query())));
  app.post(`${W}/orders`, (c) => reply(c, 'orders', async (tx, me) => sendOrder(tx, await warehouse(tx, c), await body(c), me.actor)));
  const order = `${W}/orders/:ref`;
  const ref = (c: Context) => c.req.param('ref') ?? '';
  app.get(order, (c) => reply(c, 'orders', async (tx) => getOrder(tx, await warehouse(tx, c), ref(c))));
  app.put(order, (c) => reply(c, 'orders', async (tx, me) => replaceOrder(tx, await warehouse(tx, c), ref(c), await body(c), me.actor)));
  app.delete(order, (c) => reply(c, 'orders', async (tx, me) => withdrawOrder(tx, await warehouse(tx, c), ref(c), me.actor)));

  app.get(`${W}/purchases`, (c) => reply(c, 'purchases', async (tx) => {
    const { open, closed } = await listPurchases(tx, await warehouse(tx, c));
    return { purchases: [...open, ...closed].map(purchaseView) };
  }));
  app.post(`${W}/purchases`, (c) => reply(c, 'purchases', async (tx, me) => sendPurchase(tx, await warehouse(tx, c), await body(c), me.actor)));
  const purchase = `${W}/purchases/:code`;
  const code = (c: Context) => c.req.param('code') ?? '';
  app.get(purchase, (c) => reply(c, 'purchases', async (tx) => showPurchase(tx, await warehouse(tx, c), code(c))));
  app.put(purchase, (c) => reply(c, 'purchases', async (tx, me) => replacePurchase(tx, await warehouse(tx, c), code(c), await body(c), me.actor)));
  app.delete(purchase, (c) => reply(c, 'purchases', async (tx, me) => withdrawPurchase(tx, await warehouse(tx, c), code(c), me.actor)));
}

/** A file as the body, its name in the address. One that is too big may come as its `size` alone, so that it is refused by name. */
export async function fileOf(c: Context): Promise<SentFile> {
  const length = Number(c.req.query('size') ?? c.req.header('content-length') ?? 0);
  const bytes = length > MAX_FILE_BYTES ? new Uint8Array() : new Uint8Array(await c.req.arrayBuffer());
  return { name: c.req.query('name'), bytes, size: Math.max(bytes.length, length || 0) };
}

type Query = Record<string, string | undefined>;

async function findWarehouse(tx: Tx, code: string): Promise<string> {
  const found = (await tx.query('SELECT id FROM warehouses WHERE code = upper($1)', [code.trim()])).rows[0];
  if (!found) throw httpError(404, `ไม่พบคลัง ${code.slice(0, 40)}`);
  return found.id;
}
function pageSize(query: Query, usual: number, max: number): number {
  const n = Number(query.limit ?? usual);
  if (!Number.isInteger(n) || n < 1 || n > max) throw httpError(400, `limit ต้องเป็น 1-${max}`);
  return n;
}
/** One more row than the page was read: whether there is a next one. */
const cut = <T>(rows: T[], limit: number) => ({ page: rows.slice(0, limit), more: rows.length > limit });

// ───────────────────────────── products and stock ─────────────────────────────

async function listProducts(tx: Tx, query: Query) {
  const limit = pageSize(query, 500, 1000);
  const { page, more } = cut((await tx.query(
    `SELECT p.sku, p.name, p.category, p.base_uom AS "baseUom", (SELECT u.barcode FROM product_uoms u WHERE u.product_id = p.id AND u.uom = p.base_uom) AS barcode,
            p.width_mm AS "widthMm", p.depth_mm AS "depthMm", p.height_mm AS "heightMm", p.weight_kg AS "weightKg", p.max_stack_layers AS "maxStackLayers", p.min_stock AS "minStock",
            p.lot_control AS "lotControl", p.expiry_control AS "expiryControl",
            (SELECT coalesce(json_agg(json_build_object('uom', u.uom, 'factor', u.factor_to_base, 'barcode', u.barcode) ORDER BY u.factor_to_base, u.uom), '[]')
               FROM product_uoms u WHERE u.product_id = p.id AND u.uom <> p.base_uom) AS packs
       FROM products p WHERE p.sku > $1 ORDER BY p.sku LIMIT $2`, [query.after ?? '', limit + 1])).rows, limit);
  return { products: page, next: more ? page.at(-1)!.sku : null };
}

/** Adds and changes products by SKU, all or nothing. What is left out stays as it is, like an empty cell in the Excel file. */
async function saveProducts(tx: Tx, input: { products?: unknown }, actor: string) {
  const given = input.products;
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'ใส่ products อย่างน้อย 1 รายการ');
  if (given.length > MAX_PRODUCTS) throw httpError(400, `ส่งได้ครั้งละไม่เกิน ${MAX_PRODUCTS} รายการ`);
  const { rows } = await importProducts(tx, { rows: given.map((p, i): SheetRow => ({ ...p, row: i + 1 })), save: true }, actor);
  return { products: rows.map(({ sku, action }) => ({ sku, result: { create: 'created', update: 'updated', same: 'unchanged', error: 'error' }[action] })) };
}

/** Every product, also at zero, so a shop can close what is sold out. Quantities are in base units. */
async function listStock(tx: Tx, warehouseId: string, query: Query) {
  const limit = pageSize(query, 500, 1000);
  const { page, more } = cut((await tx.query(
    `SELECT p.sku, p.name, p.base_uom AS uom, coalesce(i.on_hand, 0) AS "onHand", coalesce(i.held, 0) AS held, coalesce(i.reserved, 0) AS reserved,
            coalesce(w.waiting, 0) AS waiting, greatest(coalesce(i.free, 0) - coalesce(w.waiting, 0), 0) AS available
       FROM (SELECT * FROM products WHERE sku > $2 AND ($3::text[] IS NULL OR sku = ANY($3)) ORDER BY sku LIMIT $4) p
       LEFT JOIN LATERAL (
         -- as pick orders count it: good, in an open cell and not expired
         SELECT sum(b.qty) AS on_hand, sum(b.qty_reserved) AS reserved, sum(b.qty) FILTER (WHERE NOT b.usable) AS held, sum(b.qty - b.qty_reserved) FILTER (WHERE b.usable) AS free
           FROM (SELECT i.qty, i.qty_reserved, i.stock_status = 'good' AND l.status = 'active'
                        AND (i.expiry_date IS NULL OR i.expiry_date >= (now() AT TIME ZONE h.timezone)::date) AS usable
                   FROM inventory i JOIN locations l ON l.id = i.location_id JOIN warehouses h ON h.id = i.warehouse_id
                  WHERE i.warehouse_id = $1 AND i.product_id = p.id) b) i ON true
       LEFT JOIN LATERAL (
         -- an open order reserves nothing until it is in a round, but its goods are promised
         SELECT sum(n.qty * CASE WHEN n.uom = p.base_uom THEN 1 ELSE u.factor_to_base END) AS waiting
           FROM pick_order_lines n JOIN pick_orders o ON o.id = n.order_id LEFT JOIN product_uoms u ON u.product_id = p.id AND u.uom = n.uom
          WHERE n.product_id = p.id AND o.warehouse_id = $1 AND o.status = 'open' AND o.round_id IS NULL) w ON true
      ORDER BY p.sku`,
    [warehouseId, query.after ?? '', blank(query.sku) ? null : query.sku!.split(',').map((s) => s.trim().toUpperCase()), limit + 1])).rows, limit);
  return { stock: page, next: more ? page.at(-1)!.sku : null };
}

// ───────────────────────────── the ledger, as a feed ─────────────────────────────

const CURSOR_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::\d{2})?)\|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/**
 * Everything that went in, out or elsewhere, oldest first. The caller keeps `next` and asks from there the next time.
 * A row carries the time its transaction began, so one that is still being written could end up behind the cursor and
 * never be seen: rows are therefore given out two minutes late.
 */
async function listMovements(tx: Tx, query: Query) {
  const limit = pageSize(query, 500, 1000);
  let after: string[] = ['-infinity', '00000000-0000-0000-0000-000000000000'];
  if (query.after) {
    let cursor = '';
    try { cursor = atob(query.after); } catch { /* not one of ours */ }
    const parts = CURSOR_RE.exec(cursor);
    if (!parts) throw httpError(400, 'after ต้องเป็นค่า next ที่ได้จากครั้งก่อน');
    after = [parts[1]!, parts[2]!];
  } else if (query.since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(query.since) || Number.isNaN(Date.parse(query.since))) throw httpError(400, 'since ต้องเป็นวันที่ เช่น 2027-01-31');
    after[0] = `${query.since} 00:00:00+07`;
  }
  const { page, more } = cut((await tx.query(
    `SELECT m.id, m.created_at::text AS moment, m.created_at AS at, m.movement_type AS type, p.sku, m.qty_base AS qty, p.base_uom AS uom, m.lot_no AS "lotNo", m.expiry_date AS "expiryDate",
            CASE WHEN f.id IS NOT NULL THEN json_build_object('warehouse', fw.code, 'location', f.code, 'condition', m.from_status) END AS "from",
            CASE WHEN t.id IS NOT NULL THEN json_build_object('warehouse', tw.code, 'location', t.code, 'condition', m.to_status) END AS "to",
            m.ref_doc AS document, o.ref_doc AS ref, j.reason
       FROM stock_movements m JOIN products p ON p.id = m.product_id
       LEFT JOIN locations f ON f.id = m.from_location_id LEFT JOIN warehouses fw ON fw.id = f.warehouse_id
       LEFT JOIN locations t ON t.id = m.to_location_id LEFT JOIN warehouses tw ON tw.id = t.warehouse_id
       LEFT JOIN stock_adjustments j ON j.movement_id = m.id
       LEFT JOIN pick_order_picks k ON k.movement_id = m.id LEFT JOIN pick_order_lines n ON n.id = k.line_id LEFT JOIN pick_orders o ON o.id = n.order_id
      WHERE (m.created_at, m.id) > ($1::timestamptz, $2::uuid) AND m.created_at < now() - interval '2 minutes'
      ORDER BY m.created_at, m.id LIMIT $3`, [...after, limit + 1])).rows, limit);
  const last = page.at(-1);
  return {
    movements: page.map(({ moment: _, ...m }) => m),
    next: last ? btoa(`${last.moment}|${last.id}`) : query.after ?? null, more,
  };
}

// ───────────────────────────── pick orders ─────────────────────────────

interface ShipTo { name: string | null; address: string | null; phone: string | null }
interface OrderInput { ref?: unknown; note?: unknown; lines?: any[]; shipTo?: { name?: unknown; address?: unknown; phone?: unknown } }

/** What the rounds made of one order: itself, and one more for what could not be found. The slowest one is how far the order is. */
const PROGRESS = ['open', 'picking', 'picked', 'packed', 'shipped', 'not_shipped', 'cancelled'];

async function viewOrders(tx: Tx, ids: string[]) {
  const { rows } = await tx.query(
    `WITH RECURSIVE family AS (
       SELECT id AS root, id FROM pick_orders WHERE id = ANY($1) UNION ALL SELECT f.root, o.id FROM family f JOIN pick_orders o ON o.rest_of = f.id)
     SELECT f.root, o.id, o.no, o.ref_doc AS ref, o.note, o.created_at AS "createdAt", k.recipient, k.address, k.phone,
            CASE WHEN o.status = 'cancelled' THEN 'cancelled' WHEN o.status = 'open' THEN CASE WHEN o.round_id IS NULL THEN 'open' ELSE 'picking' END
                 WHEN s.id IS NOT NULL THEN 'shipped' WHEN k.status IN ('packed', 'not_shipped') THEN k.status ELSE 'picked' END AS status,
            ${PICKED} AS goods,
            CASE WHEN s.id IS NOT NULL THEN json_build_object('no', 'SHIP-' || s.no, 'carrier', c.name, 'trackingNo', s.tracking_no, 'trackingUrl', c.tracking_url, 'shippedAt', s.shipped_at) END AS shipment,
            (SELECT json_agg(json_build_object('sku', p.sku, 'qty', n.qty, 'uom', n.uom, 'lotNo', n.lot_no) ORDER BY n.line_no)
               FROM pick_order_lines n JOIN products p ON p.id = n.product_id WHERE n.order_id = o.id) AS lines
       FROM family f JOIN pick_orders o ON o.id = f.id LEFT JOIN packings k ON k.order_id = o.id
       LEFT JOIN shipments s ON s.id = k.shipment_id LEFT JOIN carriers c ON c.id = s.carrier_id
      ORDER BY o.no`, [ids]);
  return ids.map((id) => {
    const family = rows.filter((r) => r.root === id);
    const own = family.find((r) => r.id === id)!;
    return {
      ref: own.ref, status: PROGRESS.find((s) => family.some((r) => r.status === s)), note: own.note, createdAt: own.createdAt,
      shipTo: { name: own.recipient, address: own.address, phone: own.phone }, lines: own.lines,
      parts: family.map((r) => ({
        no: `PICK-${r.no}`, status: r.status,
        picked: r.goods.map((g: any) => ({ sku: g.sku, qty: g.qty, uom: g.uom, lots: g.lots })),
        shipment: r.shipment && { ...r.shipment, trackingUrl: r.shipment.trackingNo && r.shipment.trackingUrl ? r.shipment.trackingUrl.replaceAll('{no}', encodeURIComponent(r.shipment.trackingNo)) : null },
      })),
    };
  });
}

/** Orders written on or after `since` (Thai time; the last 7 days unless said), by number. */
async function listOrders(tx: Tx, warehouseId: string, query: Query) {
  const limit = pageSize(query, 100, 200);
  if (query.since && (!/^\d{4}-\d{2}-\d{2}$/.test(query.since) || Number.isNaN(Date.parse(query.since)))) throw httpError(400, 'since ต้องเป็นวันที่ เช่น 2027-01-31');
  const after = Number(query.after ?? 0);
  if (!Number.isInteger(after) || after < 0 || after > 2 ** 31 - 1) throw httpError(400, 'after ต้องเป็นค่า next ที่ได้จากครั้งก่อน');
  const { page, more } = cut((await tx.query(
    `SELECT id, no FROM pick_orders WHERE warehouse_id = $1 AND rest_of IS NULL AND no > $2
        AND created_at >= coalesce($3::date::timestamp AT TIME ZONE 'Asia/Bangkok', now() - interval '7 days') ORDER BY no LIMIT $4`,
    [warehouseId, after, query.since ?? null, limit + 1])).rows, limit);
  return { orders: await viewOrders(tx, page.map((o) => o.id)), next: more ? String(page.at(-1)!.no) : null };
}

/** The order with this number of theirs. People may have typed the same one twice: the live one counts, then the latest. */
async function findOrder(tx: Tx, warehouseId: string, ref: string): Promise<{ id: string; no: number; status: string; revision: number } | undefined> {
  return (await tx.query(
    `SELECT id, no, status, revision FROM pick_orders WHERE warehouse_id = $1 AND ref_doc = $2 AND rest_of IS NULL ORDER BY status = 'cancelled', no DESC LIMIT 1`,
    [warehouseId, text(ref, 'เลขเอกสาร (ref)', 60)])).rows[0];
}
async function requireOrder(tx: Tx, warehouseId: string, ref: string) {
  const order = await findOrder(tx, warehouseId, ref);
  if (!order) throw httpError(404, `ไม่พบใบเบิกของ ${ref.slice(0, 60)}`);
  return order;
}
const getOrder = async (tx: Tx, warehouseId: string, ref: string) => (await viewOrders(tx, [(await requireOrder(tx, warehouseId, ref)).id]))[0];

function readShipTo({ shipTo }: OrderInput): ShipTo {
  if (shipTo !== undefined && shipTo !== null && typeof shipTo !== 'object') throw httpError(400, 'shipTo ต้องเป็น object');
  return { name: text(shipTo?.name, 'ชื่อผู้รับ', 160, false), address: text(shipTo?.address, 'ที่อยู่', 400, false), phone: text(shipTo?.phone, 'เบอร์ผู้รับ', 60, false) };
}

/** Whether the order in the warehouse is what was sent. */
async function sameOrder(tx: Tx, id: string, input: OrderInput, to: ShipTo): Promise<boolean> {
  const [now] = await viewOrders(tx, [id]);
  const { note, lines } = await readOrder(tx, input);
  const plain = (ls: any[]) => ls.map((l) => JSON.stringify([l.sku, l.qty, l.uom, l.lotNo])).sort();
  // once it is picked, the packing table may have corrected the address
  const whereTo = now!.status === 'open' ? now!.shipTo : to;
  return JSON.stringify([now!.note, whereTo, plain(now!.lines)]) === JSON.stringify([note, to, plain(lines)]);
}

async function sendOrder(tx: Tx, warehouseId: string, input: OrderInput, actor: string) {
  const ref = text(input.ref, 'เลขเอกสาร (ref)', 60)!;
  const to = readShipTo(input);
  // The lock that numbers orders: the same document sent twice at once waits here for the first.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.pick_orders:' || $1::text, 0))", [warehouseId]);
  const known = await findOrder(tx, warehouseId, ref);
  if (known) {
    if (known.status === 'cancelled') throw httpError(409, `${ref} (PICK-${known.no}) ถูกยกเลิกไปแล้ว ถ้าต้องการเบิกจริงให้ส่งด้วยเลขเอกสารใหม่`);
    if (!(await sameOrder(tx, known.id, input, to))) throw httpError(409, `มีใบเบิกของ ${ref} อยู่แล้ว (PICK-${known.no}) แต่เนื้อหาไม่ตรงกัน ใช้ PUT ถ้าต้องการแก้`);
    return getOrder(tx, warehouseId, ref);
  }
  const { id } = await createOrder(tx, warehouseId, { refDoc: ref, note: input.note, lines: input.lines }, actor);
  if (to.name || to.address || to.phone) await setRecipient(tx, id, to, actor);
  return getOrder(tx, warehouseId, ref);
}

/** `removed`: SKUs that were on the document and are not any more. */
export interface Synced { result: 'created' | 'updated' | 'unchanged'; removed: string[] }
const goneFrom = (before: { sku: string }[], after: { sku?: unknown }[]): string[] => {
  const kept = new Set(after.map((l) => String(l.sku ?? '').trim().toUpperCase()));
  return [...new Set(before.map((l) => l.sku))].filter((sku) => !kept.has(sku));
};

/** Makes the order, or makes the one there is say the same. What a file does not carry stays as people left it. */
export async function syncOrder(tx: Tx, warehouseId: string, input: { ref: string; shipTo: ShipTo; lines: any[] }, actor: string): Promise<Synced> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.pick_orders:' || $1::text, 0))", [warehouseId]);
  const known = await findOrder(tx, warehouseId, input.ref);
  if (known && known.status !== 'cancelled') {
    const [now] = await viewOrders(tx, [known.id]);
    const { name, address, phone } = input.shipTo;
    const whole = { note: now!.note, lines: input.lines, shipTo: { name: name ?? now!.shipTo.name, address: address ?? now!.shipTo.address, phone: phone ?? now!.shipTo.phone } };
    if (await sameOrder(tx, known.id, whole, readShipTo(whole))) return { result: 'unchanged', removed: [] };
    await replaceOrder(tx, warehouseId, input.ref, whole, actor);
    return { result: 'updated', removed: goneFrom(now!.lines, input.lines) };
  }
  await sendOrder(tx, warehouseId, input, actor);
  return { result: 'created', removed: [] };
}

async function replaceOrder(tx: Tx, warehouseId: string, ref: string, input: OrderInput, actor: string) {
  const order = await requireOrder(tx, warehouseId, ref);
  const to = readShipTo(input);
  if (order.status === 'open' && await sameOrder(tx, order.id, input, to)) return getOrder(tx, warehouseId, ref);
  await updateOrder(tx, warehouseId, order.id, { refDoc: ref, note: input.note, lines: input.lines, revision: order.revision }, actor);
  await setRecipient(tx, order.id, to, actor);
  return getOrder(tx, warehouseId, ref);
}

async function withdrawOrder(tx: Tx, warehouseId: string, ref: string, actor: string) {
  const order = await requireOrder(tx, warehouseId, ref);
  if (order.status !== 'cancelled') await cancelOrder(tx, warehouseId, order.id, actor);
  return getOrder(tx, warehouseId, ref);
}

// ───────────────────────────── purchase orders ─────────────────────────────

/** Without the people and the cells: those are the warehouse's own. */
const purchaseView = (o: any) => ({
  code: o.code, status: o.status, supplier: o.supplier, expectedDate: o.expectedDate, inspect: o.inspect, note: o.note, createdAt: o.createdAt, closedAt: o.closedAt,
  lines: o.lines.map((l: any) => ({ sku: l.sku, qty: l.qty, uom: l.uom, baseUom: l.baseUom, ordered: l.ordered, arrived: l.arrived, good: l.good, waitingQc: l.inspect, damaged: l.damaged })),
});

async function findPurchase(tx: Tx, warehouseId: string, code: string): Promise<{ id: string; code: string; status: string; revision: number } | undefined> {
  return (await tx.query(
    `SELECT id, code, status, revision FROM purchase_orders WHERE warehouse_id = $1 AND upper(code) = upper($2) ORDER BY status = 'cancelled', created_at DESC LIMIT 1`,
    [warehouseId, text(code, 'เลขที่ใบสั่งซื้อ', 60)])).rows[0];
}
async function requirePurchase(tx: Tx, warehouseId: string, code: string) {
  const order = await findPurchase(tx, warehouseId, code);
  if (!order) throw httpError(404, `ไม่พบใบสั่งซื้อ ${code.slice(0, 60)}`);
  return order;
}
async function showPurchase(tx: Tx, warehouseId: string, code: string) {
  const order = await getPurchase(tx, warehouseId, (await requirePurchase(tx, warehouseId, code)).id);
  return {
    ...purchaseView(order),
    deliveries: order.receipts.map((r: any) => ({
      refDoc: r.refDoc, receivedAt: r.receivedAt,
      goods: (r.goods ?? []).map((g: any) => ({ sku: g.sku, qty: g.qty, uom: g.uom, lotNo: g.lotNo, expiryDate: g.expiryDate, condition: g.condition })),
    })),
  };
}
async function samePurchase(tx: Tx, warehouseId: string, id: string, input: PurchaseInput): Promise<boolean> {
  const [now, sent] = [await getPurchase(tx, warehouseId, id), await readPurchase(tx, input)];
  const plain = (o: any) => JSON.stringify([o.supplier, o.expectedDate, o.inspect, o.note, o.lines.map((l: any) => JSON.stringify([l.sku, l.qty, l.uom])).sort()]);
  return plain(now) === plain(sent);
}

async function sendPurchase(tx: Tx, warehouseId: string, input: PurchaseInput, actor: string) {
  const code = text(input.code, 'เลขที่ใบสั่งซื้อ', 60)!;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.purchase_orders:' || $1::text, 0))", [warehouseId]);
  const known = await findPurchase(tx, warehouseId, code);
  if (!known) await createPurchase(tx, warehouseId, input, actor);
  else if (known.status === 'cancelled') throw httpError(409, `${known.code} ถูกยกเลิกไปแล้ว ถ้าต้องการสั่งจริงให้ส่งด้วยเลขใหม่`);
  else if (!(await samePurchase(tx, warehouseId, known.id, input))) throw httpError(409, `มีใบสั่งซื้อ ${known.code} อยู่แล้ว แต่เนื้อหาไม่ตรงกัน ใช้ PUT ถ้าต้องการแก้`);
  return showPurchase(tx, warehouseId, code);
}

/** The same for a purchase order: whether it needs QC, and its note, are the warehouse's own. */
export async function syncPurchase(tx: Tx, warehouseId: string, input: { code: string; supplier: string | null; expectedDate: string | null; lines: any[] }, actor: string): Promise<Synced> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.purchase_orders:' || $1::text, 0))", [warehouseId]);
  const known = await findPurchase(tx, warehouseId, input.code);
  if (known && known.status !== 'cancelled') {
    const now = await getPurchase(tx, warehouseId, known.id);
    const whole = { code: known.code, supplier: input.supplier ?? now.supplier, expectedDate: input.expectedDate ?? now.expectedDate, inspect: now.inspect, note: now.note, lines: input.lines };
    if (await samePurchase(tx, warehouseId, known.id, whole)) return { result: 'unchanged', removed: [] };
    await replacePurchase(tx, warehouseId, known.code, whole, actor);
    return { result: 'updated', removed: goneFrom(now.lines, input.lines) };
  }
  await sendPurchase(tx, warehouseId, input, actor);
  return { result: 'created', removed: [] };
}

async function replacePurchase(tx: Tx, warehouseId: string, code: string, given: PurchaseInput, actor: string) {
  const order = await requirePurchase(tx, warehouseId, code);
  const input = { ...given, code: order.code, revision: order.revision };
  if (order.status !== 'open' || !(await samePurchase(tx, warehouseId, order.id, input))) await updatePurchase(tx, warehouseId, order.id, input, actor);
  return showPurchase(tx, warehouseId, code);
}

async function withdrawPurchase(tx: Tx, warehouseId: string, code: string, actor: string) {
  const order = await requirePurchase(tx, warehouseId, code);
  if (order.status !== 'cancelled') await cancelPurchase(tx, warehouseId, order.id, actor);
  return showPurchase(tx, warehouseId, code);
}
