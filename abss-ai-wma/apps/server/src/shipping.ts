// Packing and shipping: what happens to a picked order after its goods left stock. Everything that was picked goes into
// packages, and an order is packed only when they hold exactly that. Then a carrier takes one or more packed orders away.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { flag, number, text } from './fields.ts';
import { round } from './goods.ts';
import { audit } from './rows.ts';

export interface PackingInput {
  /** The revision the person was looking at; 0 when nobody had started. */
  revision?: number;
  recipient?: unknown; address?: unknown; phone?: unknown; carrierId?: unknown;
  packages?: { kind?: unknown; weightKg?: unknown; lines?: { sku?: unknown; qty?: unknown }[] }[];
  /** Everything is in: refuse unless the packages hold exactly what was picked. */
  done?: boolean;
}
export interface ShipmentInput {
  orders?: { id?: unknown; revision?: unknown }[];
  carrierId?: unknown; plate?: unknown; driver?: unknown; trackingNo?: unknown; note?: unknown;
  /** How many packages were checked onto the truck; kept in the audit log. */
  checked?: unknown;
  revision?: number;
}
export interface CarrierInput { name?: unknown; phone?: unknown; trackingUrl?: unknown; active?: unknown }

const KINDS = ['box', 'pallet', 'loose'];
const MAX_PACKAGES = 500;
const MAX_ORDERS = 50;
const SHOWN = 100;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const th = (n: number) => n.toLocaleString('en', { maximumFractionDigits: 3 });

// ───────────────────────────── carriers ─────────────────────────────

const CARRIER = 'id, name, phone, tracking_url AS "trackingUrl", is_active AS active';
export const listCarriers = async (tx: Tx) => (await tx.query(`SELECT ${CARRIER} FROM carriers ORDER BY is_active DESC, name`)).rows;

export async function createCarrier(tx: Tx, input: CarrierInput, actor: string) {
  const carrier = (await tx.query(`INSERT INTO carriers (name, phone, tracking_url) VALUES ($1, $2, $3) RETURNING ${CARRIER}`, readCarrier(input))).rows[0];
  await audit(tx, 'carrier', carrier.id, 'create', null, carrier, actor);
  return carrier;
}
/** Replaces the carrier. `active: false` stops offering it; shipments it took keep its name. */
export async function updateCarrier(tx: Tx, id: string, input: CarrierInput, actor: string) {
  const before = (await tx.query(`SELECT ${CARRIER} FROM carriers WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!before) throw httpError(404, 'ไม่พบขนส่งรายนี้');
  const carrier = (await tx.query(
    `UPDATE carriers SET name = $1, phone = $2, tracking_url = $3, is_active = $4 WHERE id = $5 RETURNING ${CARRIER}`,
    [...readCarrier(input), flag(input.active ?? before.active, 'ใช้งานอยู่'), id])).rows[0];
  await audit(tx, 'carrier', id, 'edit', before, carrier, actor);
  return carrier;
}
function readCarrier(input: CarrierInput) {
  const url = text(input.trackingUrl, 'ลิงก์ติดตาม', 300, false);
  if (url && !(/^https:\/\/[^\s/]+\/\S*$/.test(url) && url.includes('{no}'))) {
    throw httpError(400, 'ลิงก์ติดตามต้องขึ้นต้นด้วย https:// และมี {no} ตรงที่เป็นเลขติดตาม');
  }
  return [text(input.name, 'ชื่อขนส่ง', 120), text(input.phone, 'เบอร์โทร', 60, false), url];
}
async function requireCarrier(tx: Tx, id: unknown): Promise<string> {
  if (!UUID_RE.test(String(id ?? ''))) throw httpError(400, 'เลือกขนส่ง');
  if (!(await tx.query('SELECT 1 FROM carriers WHERE id = $1', [id])).rows[0]) throw httpError(404, 'ไม่พบขนส่งรายนี้');
  return String(id);
}

// ───────────────────────────── reading ─────────────────────────────

// What was really picked, which is what the ledger says; the lines of the order are only what was asked for.
export const PICKED = `(SELECT coalesce(json_agg(json_build_object('sku', t.sku, 'name', t.name, 'qty', t.qty, 'uom', t.base_uom, 'weightKg', t.weight_kg, 'lots', t.lots) ORDER BY t.line_no), '[]') FROM (
    SELECT g.sku, g.name, g.base_uom, g.weight_kg, min(g.line_no) AS line_no, sum(g.qty) AS qty,
           json_agg(json_build_object('lotNo', g.lot_no, 'expiryDate', g.expiry_date, 'qty', g.qty) ORDER BY g.lot_no, g.expiry_date) AS lots
      FROM (SELECT p.sku, p.name, p.base_uom, p.weight_kg, min(n.line_no) AS line_no, m.lot_no, m.expiry_date, sum(m.qty_base) AS qty
              FROM pick_order_picks k JOIN pick_order_lines n ON n.id = k.line_id JOIN stock_movements m ON m.id = k.movement_id JOIN products p ON p.id = m.product_id
             WHERE n.order_id = o.id GROUP BY p.id, m.lot_no, m.expiry_date) g
     GROUP BY g.sku, g.name, g.base_uom, g.weight_kg) t)`;
const PACKAGES = `(SELECT coalesce(json_agg(json_build_object('no', b.package_no, 'kind', b.kind, 'weightKg', b.weight_kg,
      'lines', (SELECT coalesce(json_agg(json_build_object('sku', p.sku, 'name', p.name, 'qty', l.qty, 'uom', p.base_uom) ORDER BY p.sku), '[]')
                  FROM package_lines l JOIN products p ON p.id = l.product_id WHERE l.package_id = b.id)) ORDER BY b.package_no), '[]')
    FROM packages b WHERE b.order_id = o.id)`;
const ORDER = `o.id, o.no, o.ref_doc AS "refDoc", o.note, o.closed_at AS "pickedAt", coalesce(k.status, 'none') AS status, coalesce(k.revision, 0) AS revision,
  k.recipient, k.address, k.phone, k.carrier_id AS "carrierId", k.updated_by AS "updatedBy", k.updated_at AS "updatedAt",
  (SELECT f.no FROM pick_orders f WHERE f.id = o.rest_of) AS "restOfNo", ${PICKED} AS goods, ${PACKAGES} AS packages`;
const FROM = 'FROM pick_orders o LEFT JOIN packings k ON k.order_id = o.id';
const SHIPMENT = `s.id, s.no, s.status, s.carrier_id AS "carrierId", c.name AS carrier, c.phone AS "carrierPhone", c.tracking_url AS "trackingUrl",
  s.plate, s.driver, s.tracking_no AS "trackingNo", s.note, s.revision, s.shipped_by AS "shippedBy", s.shipped_at AS "shippedAt"`;

/** The whole page: orders to pack (oldest first), packed ones that wait for a truck, the latest shipments, and what is not to be shipped. */
export async function listShipping(tx: Tx, warehouseId: string) {
  const orders = async (where: string, order: string) => (await tx.query(
    `SELECT ${ORDER} ${FROM} WHERE o.warehouse_id = $1 AND o.status = 'picked' AND ${where} ORDER BY ${order}`, [warehouseId])).rows;
  const toPack = await orders("coalesce(k.status, 'open') = 'open'", 'o.closed_at, o.no');
  const packed = await orders("k.status = 'packed' AND k.shipment_id IS NULL", 'k.updated_at, o.no');
  const notShipped = await orders("k.status = 'not_shipped'", `k.updated_at DESC, o.no DESC LIMIT ${SHOWN}`);
  const shipments = (await tx.query(
    `SELECT ${SHIPMENT},
            (SELECT json_agg(json_build_object('id', o.id, 'no', o.no, 'refDoc', o.ref_doc, 'recipient', k.recipient,
                      'packages', (SELECT count(*) FROM packages b WHERE b.order_id = o.id)) ORDER BY o.no)
               FROM packings k JOIN pick_orders o ON o.id = k.order_id WHERE k.shipment_id = s.id) AS orders
       FROM shipments s JOIN carriers c ON c.id = s.carrier_id WHERE s.warehouse_id = $1 AND s.status = 'shipped' ORDER BY s.no DESC LIMIT ${SHOWN}`, [warehouseId])).rows;
  // Whom this company shipped to before, the latest address of each, to choose from instead of typing.
  const recipients = (await tx.query(
    `SELECT recipient, address, phone FROM (SELECT DISTINCT ON (recipient) recipient, address, phone, updated_at FROM packings WHERE recipient IS NOT NULL ORDER BY recipient, updated_at DESC) r
      ORDER BY updated_at DESC LIMIT 300`)).rows;
  return { toPack, packed, notShipped, shipments, recipients, carriers: await listCarriers(tx) };
}

/** Who sends it, for labels and delivery notes. */
const loadSender = async (tx: Tx, warehouseId: string) => (await tx.query(
  `SELECT w.code, w.name, w.timezone, s.address, (SELECT name FROM tenants WHERE id = w.tenant_id) AS company
     FROM warehouses w LEFT JOIN sites s ON s.id = w.site_id WHERE w.id = $1`, [warehouseId])).rows[0];

export async function getPacking(tx: Tx, warehouseId: string, orderId: string) {
  const order = (await tx.query(`SELECT ${ORDER}, c.name AS carrier ${FROM} LEFT JOIN carriers c ON c.id = k.carrier_id WHERE o.id = $2 AND o.warehouse_id = $1 AND o.status = 'picked'`, [warehouseId, orderId])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบเบิกนี้ หรือยังหยิบไม่เสร็จ');
  return { ...order, sender: await loadSender(tx, warehouseId) };
}

export async function getShipment(tx: Tx, warehouseId: string, id: string) {
  const shipment = (await tx.query(`SELECT ${SHIPMENT} FROM shipments s JOIN carriers c ON c.id = s.carrier_id WHERE s.id = $2 AND s.warehouse_id = $1`, [warehouseId, id])).rows[0];
  if (!shipment) throw httpError(404, 'ไม่พบเที่ยวส่งนี้');
  const orders = (await tx.query(`SELECT ${ORDER} ${FROM} WHERE k.shipment_id = $1 ORDER BY o.no`, [id])).rows;
  return { ...shipment, orders, sender: await loadSender(tx, warehouseId) };
}

// ───────────────────────────── packing ─────────────────────────────

/** Replaces the whole packing of one order: whom it goes to and what is in every package. */
export async function savePacking(tx: Tx, warehouseId: string, orderId: string, input: PackingInput, actor: string) {
  const { no } = await lockPacking(tx, warehouseId, orderId, input.revision, ['none', 'open']);
  const done = input.done === true;
  const to = [text(input.recipient, 'ชื่อผู้รับ', 160, done), text(input.address, 'ที่อยู่', 400, false), text(input.phone, 'เบอร์ผู้รับ', 60, false)];
  const carrier = input.carrierId ? await requireCarrier(tx, input.carrierId) : null;
  const { goods } = await getPacking(tx, warehouseId, orderId);
  const packages = readPackages(input.packages, goods, done);

  await tx.query(
    `INSERT INTO packings (order_id, status, recipient, address, phone, carrier_id, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (order_id) DO UPDATE SET status = $2, recipient = $3, address = $4, phone = $5, carrier_id = $6, updated_by = $7, updated_at = now(), revision = packings.revision + 1`,
    [orderId, done ? 'packed' : 'open', ...to, carrier, actor]);
  await tx.query('DELETE FROM packages WHERE order_id = $1', [orderId]);
  await tx.query(
    `WITH given AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(no int, kind text, "weightKg" numeric, lines jsonb)),
          made AS (INSERT INTO packages (order_id, package_no, kind, weight_kg) SELECT $1, no, kind, "weightKg" FROM given RETURNING id, package_no)
     INSERT INTO package_lines (package_id, product_id, qty)
     SELECT m.id, p.id, l.qty FROM given g JOIN made m ON m.package_no = g.no
       CROSS JOIN LATERAL jsonb_to_recordset(g.lines) AS l(sku text, qty numeric) JOIN products p ON p.sku = l.sku`,
    [orderId, JSON.stringify(packages.map((p, i) => ({ no: i + 1, ...p })))]);
  if (done) await audit(tx, 'packing', orderId, 'packed', null, { no, recipient: to[0], packages: packages.length }, actor);
  return getPacking(tx, warehouseId, orderId);
}

/** Whom an order goes to, said before anyone packs it: the packing table starts from it. */
export const setRecipient = (tx: Tx, orderId: string, to: { name: string | null; address: string | null; phone: string | null }, actor: string) => tx.query(
  `INSERT INTO packings (order_id, recipient, address, phone, updated_by) VALUES ($1, $2, $3, $4, $5)
   ON CONFLICT (order_id) DO UPDATE SET recipient = $2, address = $3, phone = $4, updated_by = $5, updated_at = now(), revision = packings.revision + 1`,
  [orderId, to.name, to.address, to.phone, actor]);

interface Picked { sku: string; qty: number; uom: string }
/** The packages, checked against what was picked: never more of anything, and with `done` exactly all of it. */
function readPackages(given: PackingInput['packages'], goods: Picked[], done: boolean) {
  if (given !== undefined && !Array.isArray(given)) throw httpError(400, 'รายการกล่องไม่ถูกต้อง');
  if ((given ?? []).length > MAX_PACKAGES) throw httpError(400, `ใบเบิกหนึ่งใบมีได้ไม่เกิน ${MAX_PACKAGES} กล่อง`);
  const left = new Map(goods.map((g) => [g.sku, g.qty]));
  const packages = (given ?? []).map((p, i) => {
    const where = `ชิ้นที่ ${i + 1}`;
    if (!KINDS.includes(String(p?.kind))) throw httpError(400, `${where}: เลือกกล่อง พาเลท หรือไม่ใส่กล่อง`);
    const lines = new Map<string, number>();
    for (const l of Array.isArray(p.lines) ? p.lines : []) {
      const sku = String(l?.sku ?? '');
      const qty = number(l?.qty, `${where}: จำนวน ${sku.slice(0, 40)}`, 1_000_000_000, 3);
      if (!left.has(sku)) throw httpError(409, `${where}: ${sku.slice(0, 40)} ไม่อยู่ในใบเบิกนี้`);
      if (!qty) throw httpError(400, `${where}: ใส่จำนวน ${sku}`);
      left.set(sku, round(left.get(sku)! - qty));
      lines.set(sku, round((lines.get(sku) ?? 0) + qty));
    }
    if (done && lines.size === 0) throw httpError(409, `${where} ยังว่างอยู่ ใส่ของหรือเอาออกก่อน`);
    return { kind: String(p.kind), weightKg: number(p.weightKg, `${where}: น้ำหนัก`, 100_000, 2), lines: [...lines].map(([sku, qty]) => ({ sku, qty })) };
  });
  for (const g of goods) {
    const rest = left.get(g.sku)!;
    if (rest < 0) throw httpError(409, `${g.sku} หยิบมา ${th(g.qty)} ${g.uom} แต่แพ็กเกินไป ${th(-rest)}`);
    if (done && rest > 0) throw httpError(409, `${g.sku} ยังไม่ได้แพ็กอีก ${th(rest)} ${g.uom}`);
  }
  return packages;
}

/** Back to the packing table, as long as no truck took it. */
export async function reopenPacking(tx: Tx, warehouseId: string, orderId: string, input: { revision?: number }, actor: string) {
  const { no } = await lockPacking(tx, warehouseId, orderId, input.revision, ['packed']);
  await setStatus(tx, orderId, 'open', actor);
  await audit(tx, 'packing', orderId, 'reopen', null, { no }, actor);
  return getPacking(tx, warehouseId, orderId);
}

/** The goods do not go out by a carrier: used in-house, or fetched by the customer. `skip: false` takes that back. */
export async function skipShipping(tx: Tx, warehouseId: string, orderId: string, input: { revision?: number; skip?: boolean }, actor: string) {
  const skip = input.skip !== false;
  const { no } = await lockPacking(tx, warehouseId, orderId, input.revision, skip ? ['none', 'open'] : ['not_shipped']);
  if (skip) await tx.query('DELETE FROM packages WHERE order_id = $1', [orderId]);
  await setStatus(tx, orderId, skip ? 'not_shipped' : 'open', actor);
  await audit(tx, 'packing', orderId, skip ? 'skip' : 'unskip', null, { no }, actor);
  return { id: orderId, no };
}

const setStatus = (tx: Tx, orderId: string, status: string, actor: string) => tx.query(
  `INSERT INTO packings (order_id, status, updated_by) VALUES ($1, $2, $3)
   ON CONFLICT (order_id) DO UPDATE SET status = $2, updated_by = $3, updated_at = now(), revision = packings.revision + 1`, [orderId, status, actor]);

/** Everyone who changes a packing locks its order first, also before the packing exists. */
async function lockPacking(tx: Tx, warehouseId: string, orderId: string, revision: unknown, allowed: string[]): Promise<{ no: number }> {
  const order = (await tx.query("SELECT no FROM pick_orders WHERE id = $2 AND warehouse_id = $1 AND status = 'picked' FOR UPDATE", [warehouseId, orderId])).rows[0];
  if (!order) throw httpError(404, 'ไม่พบใบเบิกนี้ หรือยังหยิบไม่เสร็จ');
  const now = (await tx.query('SELECT status, revision, shipment_id FROM packings WHERE order_id = $1', [orderId])).rows[0] ?? { status: 'none', revision: 0, shipment_id: null };
  if (now.shipment_id) throw httpError(409, `PICK-${order.no} ส่งออกไปแล้ว`);
  if (now.revision !== revision) throw httpError(409, `มีคนแก้การแพ็กของ PICK-${order.no} หลังจากที่เปิดหน้านี้ เปิดใหม่เพื่อดูล่าสุด`);
  if (!allowed.includes(now.status)) throw httpError(409, now.status === 'packed' ? `PICK-${order.no} แพ็กเสร็จแล้ว กดแก้การแพ็กก่อน` : `PICK-${order.no} ยังไม่ได้แพ็กเสร็จ`);
  return order;
}

// ───────────────────────────── shipping ─────────────────────────────

const readTruck = (input: ShipmentInput) => [
  text(input.plate, 'ทะเบียนรถ', 40, false), text(input.driver, 'คนขับ', 120, false), text(input.trackingNo, 'เลขติดตาม', 80, false), text(input.note, 'หมายเหตุ', 200, false)];

/** The carrier takes these packed orders away, all of them or none. */
export async function createShipment(tx: Tx, warehouseId: string, input: ShipmentInput, actor: string) {
  const seen = new Map((Array.isArray(input.orders) ? input.orders : []).map((o) => [String(o?.id), o?.revision]));
  if (seen.size < 1 || seen.size > MAX_ORDERS) throw httpError(400, `เลือกใบที่แพ็กแล้ว 1-${MAX_ORDERS} ใบต่อเที่ยว`);
  if (![...seen.keys()].every((id) => UUID_RE.test(id))) throw httpError(400, 'รายการใบเบิกไม่ถูกต้อง');
  const carrier = await requireCarrier(tx, input.carrierId);
  const truck = readTruck(input);
  // One at a time per warehouse for the number; the orders in a fixed order, so two people cannot block each other.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.shipments:' || $1::text, 0))", [warehouseId]);
  const numbers: number[] = [];
  for (const id of [...seen.keys()].sort()) numbers.push((await lockPacking(tx, warehouseId, id, seen.get(id), ['packed'])).no);
  const { id, no } = (await tx.query(
    `INSERT INTO shipments (warehouse_id, no, carrier_id, plate, driver, tracking_no, note, shipped_by)
     SELECT $1, coalesce(max(no), 0) + 1, $2, $3, $4, $5, $6, $7 FROM shipments WHERE warehouse_id = $1 RETURNING id, no`, [warehouseId, carrier, ...truck, actor])).rows[0];
  await tx.query('UPDATE packings SET shipment_id = $1, revision = revision + 1 WHERE order_id = ANY($2::uuid[])', [id, [...seen.keys()]]);
  const packages = Number((await tx.query('SELECT count(*) AS n FROM packages WHERE order_id = ANY($1::uuid[])', [[...seen.keys()]])).rows[0].n);
  await audit(tx, 'shipment', id, 'ship', null, { no, orders: numbers.sort((a, b) => a - b), packages, checked: Number(input.checked) || 0 }, actor);
  return { id, no };
}

/** The truck's details, which are often known only later: the tracking number above all. */
export async function updateShipment(tx: Tx, warehouseId: string, id: string, input: ShipmentInput, actor: string) {
  const before = await lockShipment(tx, warehouseId, id, input.revision);
  const carrier = await requireCarrier(tx, input.carrierId);
  await tx.query('UPDATE shipments SET carrier_id = $2, plate = $3, driver = $4, tracking_no = $5, note = $6, revision = revision + 1 WHERE id = $1', [id, carrier, ...readTruck(input)]);
  const { orders: _, sender: __, ...after } = await getShipment(tx, warehouseId, id);
  await audit(tx, 'shipment', id, 'edit', before, after, actor);
  return { id, no: after.no };
}

/** It did not leave after all: its orders wait for a truck again, still packed. */
export async function cancelShipment(tx: Tx, warehouseId: string, id: string, actor: string) {
  const { no, carrier } = await lockShipment(tx, warehouseId, id);
  const orders = (await tx.query(
    `UPDATE packings k SET shipment_id = NULL, revision = k.revision + 1 FROM pick_orders o WHERE o.id = k.order_id AND k.shipment_id = $1 RETURNING o.no`, [id])).rows.map((o) => o.no);
  await tx.query("UPDATE shipments SET status = 'cancelled', revision = revision + 1 WHERE id = $1", [id]);
  await audit(tx, 'shipment', id, 'cancel', { carrier, orders }, { no }, actor);
  return { id, no };
}

async function lockShipment(tx: Tx, warehouseId: string, id: string, revision?: number) {
  const s = (await tx.query(`SELECT ${SHIPMENT} FROM shipments s JOIN carriers c ON c.id = s.carrier_id WHERE s.id = $2 AND s.warehouse_id = $1 FOR UPDATE OF s`, [warehouseId, id])).rows[0];
  if (!s) throw httpError(404, 'ไม่พบเที่ยวส่งนี้');
  if (s.status !== 'shipped') throw httpError(409, `SHIP-${s.no} ถูกยกเลิกแล้ว`);
  if (revision !== undefined && revision !== s.revision) throw httpError(409, `มีคนแก้ SHIP-${s.no} หลังจากที่เปิดหน้านี้ โหลดหน้าใหม่`);
  return s;
}
