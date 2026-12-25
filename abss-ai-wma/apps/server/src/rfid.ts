// Checking stock by RFID with fixed readers. A round is one reading of all antennas, sent by apps/rfid-bridge. It is compared
// with what the ledger says was there when the reading ended, area by area; a difference is shown, never posted.
//
// An area is the cells that cannot be told apart by who read them: one shelf cell under its own antenna, or a whole floor zone
// whose antennas overlap. Goods are compared by product and Lot, not tag by tag, because no movement names the tags it moved.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { blank, number, text } from './fields.ts';
import { audit } from './rows.ts';

const MAX_PORT = 64;
const MAX_READERS = 20;
const MAX_TAGS = 20_000;
const MAX_REGISTER = 2000;
const ROUNDS_SHOWN = 24;
const TAGS_SHOWN = 200;
/** A tag nobody registered is forgotten after this long: goods of others pass by too. */
const FORGET_DAYS = 30;
const EPC_RE = /^[0-9A-F]{8,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 'item': each tag stands for a quantity. 'pallet': one tag a pallet, one pallet a cell, whatever is left on it. */
type Tagged = 'item' | 'pallet';
export interface Port { port: number; covers: string[]; tagged: Tagged }
interface Reader { id: string; code: string; ports: Port[] }
type Status = 'ok' | 'silent' | 'refused';

const readEpc = (v: unknown) => {
  const epc = String(v ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (!EPC_RE.test(epc)) throw httpError(400, `รหัสแท็ก (EPC) “${String(v).slice(0, 40)}” ใช้ไม่ได้ ต้องเป็นเลขฐานสิบหก 8-128 ตัว`);
  return epc;
};

// ───────────────────────────── areas ─────────────────────────────

interface Cell { id: string; code: string; zone: string }
export interface AreaPort { reader: string; port: number; tagged: Tagged; cells: string[] }
export interface Area { cells: string[]; ports: AreaPort[] }

/** Ports that share a cell belong to one area, also through a third one. */
export function groupPorts(ports: AreaPort[]): Area[] {
  let areas: Area[] = [];
  for (const port of ports) {
    if (port.cells.length === 0) continue;
    const mine = areas.filter((a) => a.cells.some((c) => port.cells.includes(c)));
    areas = areas.filter((a) => !mine.includes(a));
    areas.push({ cells: [...new Set([...mine.flatMap((a) => a.cells), ...port.cells])], ports: [...mine.flatMap((a) => a.ports), port] });
  }
  return areas;
}

const loadCells = async (tx: Tx, warehouseId: string): Promise<Cell[]> => (await tx.query(
  `SELECT id, code, zone_code AS zone FROM locations WHERE warehouse_id = $1 AND status NOT IN ('retired', 'split', 'merged') ORDER BY pick_sequence NULLS LAST, code`, [warehouseId])).rows;
const areasOf = (readers: Reader[], cells: Cell[]) => groupPorts(readers.flatMap((r) => r.ports.map((p) => ({
  reader: r.code, port: p.port, tagged: p.tagged, cells: cells.filter((c) => p.covers.includes(c.zone) || p.covers.includes(c.code)).map((c) => c.id),
}))));

// ───────────────────────────── readers ─────────────────────────────

const loadReaders = async (tx: Tx, warehouseId: string): Promise<Reader[]> =>
  (await tx.query('SELECT id, code, ports FROM rfid_readers WHERE warehouse_id = $1 ORDER BY code', [warehouseId])).rows;

const readCode = (v: unknown) => {
  const code = text(v, 'ชื่อเครื่องอ่าน', 40)!;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) throw httpError(400, 'ชื่อเครื่องอ่านใช้ได้เฉพาะ A-Z 0-9 . _ - เพราะเป็นส่วนหนึ่งของ topic');
  return code;
};

/** Adds a reader, or changes one: what it is called, and what each antenna port looks at. */
export async function saveReader(tx: Tx, warehouseId: string, id: string | null, input: { code?: unknown; ports?: unknown }, actor: string) {
  await lockWarehouse(tx, warehouseId);
  const readers = await loadReaders(tx, warehouseId);
  const before = readers.find((r) => r.id === id);
  if (id && !before) throw httpError(404, 'ไม่พบเครื่องอ่านนี้');
  const code = readCode(input.code);
  if (readers.some((r) => r.id !== id && r.code === code)) throw httpError(409, `มีเครื่องอ่านชื่อ ${code} อยู่แล้ว`);

  const cells = await loadCells(tx, warehouseId);
  const known = new Set(cells.flatMap((c) => [c.code, c.zone]));
  if (!Array.isArray(input.ports ?? [])) throw httpError(400, 'ports ต้องเป็นรายการ');
  const ports = ((input.ports ?? []) as any[]).map((p): Port => {
    const port = readPort(p?.port);
    if (p.tagged !== 'item' && p.tagged !== 'pallet') throw httpError(400, `เสา ${port}: เลือกว่าแท็กติดที่ชิ้นหรือที่พาเลท`);
    const covers = Array.isArray(p.covers) ? [...new Set<string>(p.covers.map((c: unknown) => String(c).trim().toUpperCase()).filter(Boolean))] : [];
    const unknown = covers.filter((c) => !known.has(c));
    if (unknown.length > 0) throw httpError(400, `เสา ${port}: ไม่พบโซนหรือช่อง ${unknown.slice(0, 5).join(', ')}`);
    return { port, covers, tagged: p.tagged };
  }).sort((a, b) => a.port - b.port);
  if (new Set(ports.map((p) => p.port)).size < ports.length) throw httpError(400, 'มีเสาเลขซ้ำกัน');

  const next = [...readers.filter((r) => r.id !== id), { id: id ?? '', code, ports }];
  const mixed = areasOf(next, cells).find((a) => new Set(a.ports.map((p) => p.tagged)).size > 1);
  if (mixed) throw httpError(409, `${mixed.ports.map((p) => `${p.reader} เสา ${p.port}`).join(', ')} เห็นช่องเดียวกัน ต้องนับแบบเดียวกัน (ชิ้นหรือพาเลท)`);

  const saved = (await tx.query(id
    ? 'UPDATE rfid_readers SET code = $2, ports = $3 WHERE id = $4 AND warehouse_id = $1 RETURNING id'
    : 'INSERT INTO rfid_readers (warehouse_id, code, ports) VALUES ($1, $2, $3) RETURNING id', [warehouseId, code, JSON.stringify(ports), ...(id ? [id] : [])])).rows[0];
  await audit(tx, 'rfid_reader', saved.id, id ? 'edit' : 'create', before ? { code: before.code, ports: before.ports } : null, { code, ports }, actor);
  return { id: saved.id };
}

export async function deleteReader(tx: Tx, warehouseId: string, id: string, actor: string) {
  await lockWarehouse(tx, warehouseId);
  const reader = (await loadReaders(tx, warehouseId)).find((r) => r.id === id);
  if (!reader) throw httpError(404, 'ไม่พบเครื่องอ่านนี้');
  await audit(tx, 'rfid_reader', id, 'delete', { code: reader.code, ports: reader.ports }, null, actor); // first: it asks which warehouse
  await tx.query('DELETE FROM rfid_readers WHERE id = $1', [id]);
  return { id };
}

function readPort(v: unknown): number {
  const port = Number(v);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) throw httpError(400, `เลขเสาอากาศต้องเป็น 1-${MAX_PORT}`);
  return port;
}
/** One at a time per warehouse; NO KEY: goods may move meanwhile. */
async function lockWarehouse(tx: Tx, id: string) {
  if (!(await tx.query('SELECT 1 FROM warehouses WHERE id = $1 FOR NO KEY UPDATE', [id])).rows[0]) throw httpError(404, 'ไม่พบคลังนี้');
}

// ───────────────────────────── tags ─────────────────────────────

/** Says what these tags are stuck on. A tag that was on something else before is on this now: tags are used again. */
export async function registerTags(tx: Tx, input: { epcs?: unknown; sku?: unknown; lotNo?: unknown; qty?: unknown; pallet?: unknown }, actor: string) {
  const epcs = readEpcs(input.epcs);
  const product = (await tx.query('SELECT id, sku, lot_control FROM products WHERE sku = $1', [String(input.sku ?? '').trim().toUpperCase()])).rows[0];
  if (!product) throw httpError(400, `ไม่พบสินค้า ${String(input.sku ?? '').slice(0, 40)}`);
  const lotNo = text(input.lotNo, 'Lot', 40, false) ?? '';
  if (product.lot_control && !lotNo) throw httpError(400, `${product.sku} คุม Lot: ใส่ Lot ด้วย`);
  const qty = input.pallet === true ? null : blank(input.qty) ? 1 : number(input.qty, 'จำนวนต่อแท็ก', 1_000_000, 3);
  const { rows } = await tx.query(
    `INSERT INTO rfid_tags (epc, product_id, lot_no, qty, registered_by) SELECT e, $2, $3, $4, $5 FROM unnest($1::text[]) e
     ON CONFLICT (tenant_id, epc) DO UPDATE SET product_id = EXCLUDED.product_id, lot_no = EXCLUDED.lot_no, qty = EXCLUDED.qty, registered_by = EXCLUDED.registered_by, registered_at = now()
     RETURNING xmax = 0 AS created`, [epcs, product.id, lotNo, qty, actor]);
  await audit(tx, 'rfid_tag', product.id, 'register', null, { sku: product.sku, lotNo, tagCount: epcs.length, perTag: qty }, actor);
  const created = rows.filter((r) => r.created).length;
  return { created, changed: rows.length - created };
}

export async function removeTags(tx: Tx, input: { epcs?: unknown }, actor: string) {
  const { rows } = await tx.query(
    `WITH gone AS (DELETE FROM rfid_tags WHERE epc = ANY($1) RETURNING product_id)
     SELECT p.id, p.sku, count(*)::int AS n FROM gone JOIN products p ON p.id = gone.product_id GROUP BY p.id, p.sku ORDER BY p.sku`, [readEpcs(input.epcs)]);
  for (const r of rows) await audit(tx, 'rfid_tag', r.id, 'remove', { sku: r.sku, tagCount: r.n }, null, actor);
  return { removed: rows.reduce((sum, r) => sum + r.n, 0) };
}

function readEpcs(given: unknown): string[] {
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'ใส่รหัสแท็กอย่างน้อย 1 ตัว');
  if (given.length > MAX_REGISTER) throw httpError(400, `ครั้งละไม่เกิน ${MAX_REGISTER.toLocaleString('en')} แท็ก`);
  return [...new Set(given.map(readEpc))];
}

const SIGHTING = `s.seen_at AS "seenAt", r.code AS reader, s.port`;

export async function listTags(tx: Tx, query: { q?: string }) {
  const q = (query.q ?? '').trim().slice(0, 100);
  const where = `($1 = '' OR t.epc LIKE '%' || replace(upper($1), ' ', '') || '%' OR p.sku ILIKE '%' || $1 || '%' OR p.name ILIKE '%' || $1 || '%' OR t.lot_no ILIKE '%' || $1 || '%')`;
  const found = 'FROM rfid_tags t JOIN products p ON p.id = t.product_id';
  const safe = q.replace(/[%_\\]/g, (c) => `\\${c}`);
  return {
    total: (await tx.query(`SELECT count(*)::int AS n ${found} WHERE ${where}`, [safe])).rows[0].n as number,
    tags: (await tx.query(
      `SELECT t.epc, p.sku, p.name, p.base_uom AS uom, t.lot_no AS "lotNo", t.qty, ${SIGHTING}
         ${found} LEFT JOIN rfid_sightings s ON s.epc = t.epc LEFT JOIN rfid_readers r ON r.id = s.reader_id
        WHERE ${where} ORDER BY t.registered_at DESC, t.epc LIMIT ${TAGS_SHOWN}`, [safe])).rows,
  };
}

// ───────────────────────────── a round comes in ─────────────────────────────

interface Sighting { epc: string; reader: string; port: number; reads: number; rssi: number | null }
interface Line { sku: string; name: string; uom: string; lotNo: string; expected: number; seen: number }
interface AreaResult {
  cells: string[]; tagged: Tagged; ports: { reader: string; port: number }[];
  /** Why nothing can be concluded here, or null. */
  unsure: string | null;
  lines: Line[];
}

export async function receiveRound(tx: Tx, warehouseId: string, input: Record<string, unknown>, actor: string) {
  const id = String(input.id ?? '');
  if (!UUID_RE.test(id)) throw httpError(400, 'id ของรอบต้องเป็น UUID');
  const [startedAt, given] = [readMoment(input.startedAt, 'startedAt'), readMoment(input.endedAt, 'endedAt')];
  if (startedAt > given) throw httpError(400, 'startedAt ต้องไม่หลัง endedAt');
  const { readers: heard, sightings } = readReadings(input.readers);

  await lockWarehouse(tx, warehouseId);
  const again = (await tx.query('SELECT tags, unknown, different, unsure FROM rfid_rounds WHERE id = $1', [id])).rows[0];
  if (again) return { id, repeated: true, ...again };
  // a clock that is a little fast must not compare with a moment that is still to come
  const now = (await tx.query('SELECT clock_timestamp() AS now')).rows[0].now as Date;
  const endedAt = given > now ? now : given;

  await tx.query('INSERT INTO rfid_readers (warehouse_id, code) SELECT $1, c FROM unnest($2::text[]) c ON CONFLICT DO NOTHING', [warehouseId, heard.map((r) => r.code)]);
  await tx.query(
    `UPDATE rfid_readers r SET status = x.status, antennas = x.antennas, seen_at = $3 FROM jsonb_to_recordset($2::jsonb) AS x(code text, status text, antennas jsonb)
      WHERE r.warehouse_id = $1 AND r.code = x.code AND (r.seen_at IS NULL OR r.seen_at < $3)`, [warehouseId, JSON.stringify(heard), endedAt]);
  const readers = await loadReaders(tx, warehouseId);

  // Overlapping antennas read the same tag: it stands where it was read best.
  const best = new Map<string, Sighting>();
  for (const s of sightings) {
    const other = best.get(s.epc);
    if (!other || s.reads > other.reads || (s.reads === other.reads && (s.rssi ?? -999) > (other.rssi ?? -999))) best.set(s.epc, s);
  }
  const tags = [...best.values()];
  const known = new Map((await tx.query('SELECT epc, product_id AS product, lot_no AS lot, qty FROM rfid_tags WHERE epc = ANY($1)', [tags.map((t) => t.epc)])).rows.map((r) => [r.epc, r]));

  const cells = await loadCells(tx, warehouseId);
  const areas = areasOf(readers, cells).filter((a) => a.ports.some((p) => heard.some((h) => h.code === p.reader))); // others have a bridge of their own
  const areaOfPort = new Map(areas.flatMap((a) => a.ports.map((p) => [`${p.reader}:${p.port}`, a])));
  const stock = await stockAt(tx, areas.flatMap((a) => a.cells), endedAt);
  const products = new Map((await tx.query('SELECT id, sku, name, base_uom AS uom FROM products WHERE id = ANY($1)',
    [[...new Set([...stock.map((s) => s.product), ...[...known.values()].map((k) => k.product)])]])).rows.map((p) => [p.id, p]));

  const codeOf = new Map(cells.map((c) => [c.id, c.code]));
  const results = areas.map((area): AreaResult => {
    const tagged = area.ports[0]!.tagged;
    const lines = new Map<string, Line>();
    const line = (product: string, lot: string) => {
      const key = `${product}|${lot}`;
      if (!lines.has(key)) lines.set(key, { ...pick(products.get(product)!), lotNo: lot, expected: 0, seen: 0 });
      return lines.get(key)!;
    };
    for (const s of stock) if (area.cells.includes(s.location)) line(s.product, s.lot).expected += tagged === 'pallet' ? 1 : s.qty;
    for (const t of tags) {
      const tag = known.get(t.epc);
      if (!tag || areaOfPort.get(`${t.reader}:${t.port}`) !== area || (tag.qty === null) !== (tagged === 'pallet')) continue;
      line(tag.product, tag.lot).seen += tag.qty ?? 1;
    }
    return {
      cells: area.cells.map((c) => codeOf.get(c)!), tagged, ports: area.ports.map(({ reader, port }) => ({ reader, port })),
      unsure: whyUnsure(area, heard), lines: [...lines.values()].sort((a, b) => a.sku.localeCompare(b.sku) || a.lotNo.localeCompare(b.lotNo)),
    };
  });

  const round = {
    tags: tags.length, unknown: tags.filter((t) => !known.has(t.epc)).length, unplaced: tags.filter((t) => !areaOfPort.has(`${t.reader}:${t.port}`)).length,
    different: results.filter((a) => !a.unsure && a.lines.some((l) => l.expected !== l.seen)).length, unsure: results.filter((a) => a.unsure).length,
  };
  await tx.query(
    `INSERT INTO rfid_rounds (id, warehouse_id, started_at, ended_at, sent_by, tags, unknown, unplaced, different, unsure, readers, areas)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, warehouseId, startedAt < endedAt ? startedAt : endedAt, endedAt, actor, round.tags, round.unknown, round.unplaced, round.different, round.unsure,
      JSON.stringify(heard.map((h) => ({ code: h.code, status: h.status, tags: tags.filter((t) => t.reader === h.code).length }))), JSON.stringify(results)]);

  const readerId = new Map(readers.map((r) => [r.code, r.id]));
  await tx.query(
    `INSERT INTO rfid_sightings (epc, reader_id, port, reads, rssi, seen_at)
     SELECT x.epc, x.reader, x.port, x.reads, x.rssi, $2 FROM jsonb_to_recordset($1::jsonb) AS x(epc text, reader uuid, port smallint, reads int, rssi numeric)
     ON CONFLICT (tenant_id, epc) DO UPDATE SET reader_id = EXCLUDED.reader_id, port = EXCLUDED.port, reads = EXCLUDED.reads, rssi = EXCLUDED.rssi, seen_at = EXCLUDED.seen_at
      WHERE rfid_sightings.seen_at < EXCLUDED.seen_at`, [JSON.stringify(tags.map((t) => ({ ...t, reader: readerId.get(t.reader) }))), endedAt]);
  await tx.query(
    `DELETE FROM rfid_sightings s WHERE s.seen_at < now() - make_interval(days => $1) AND NOT EXISTS (SELECT 1 FROM rfid_tags t WHERE t.epc = s.epc)`, [FORGET_DAYS]);
  return { id, repeated: false, tags: round.tags, unknown: round.unknown, different: round.different, unsure: round.unsure };
}

const pick = ({ sku, name, uom }: { sku: string; name: string; uom: string }) => ({ sku, name, uom });

/** A reader that kept silent, or an antenna that came loose, says nothing about the goods below it. */
function whyUnsure(area: Area, heard: { code: string; status: Status; antennas: Record<string, string> }[]): string | null {
  for (const { reader, port } of area.ports) {
    const h = heard.find((x) => x.code === reader);
    if (!h) return `${reader} ไม่อยู่ในรอบนี้`;
    if (h.status === 'silent') return `${reader} ไม่ตอบ`;
    if (h.status === 'refused') return `${reader} เริ่มอ่านไม่ได้`;
    if (h.antennas[port] === 'disconnected') return `${reader} เสา ${port} หลุด`;
  }
  return null;
}

/** What the ledger says was in these cells at `at`: a round may arrive hours later, after the network came back. */
async function stockAt(tx: Tx, locationIds: string[], at: Date): Promise<{ location: string; product: string; lot: string; qty: number }[]> {
  return (await tx.query(
    `SELECT location, product, lot, sum(qty) AS qty FROM (
       SELECT location_id AS location, product_id AS product, lot_no AS lot, qty FROM inventory WHERE location_id = ANY($1)
       UNION ALL SELECT to_location_id, product_id, lot_no, -qty_base FROM stock_movements WHERE to_location_id = ANY($1) AND created_at > $2
       UNION ALL SELECT from_location_id, product_id, lot_no, qty_base FROM stock_movements WHERE from_location_id = ANY($1) AND created_at > $2) x
      GROUP BY location, product, lot HAVING sum(qty) > 0`, [locationIds, at])).rows;
}

function readMoment(v: unknown, what: string): Date {
  const at = new Date(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:\d{2})$/.test(v) ? v : NaN);
  if (Number.isNaN(at.getTime())) throw httpError(400, `${what} ต้องเป็นเวลาพร้อมเขตเวลา เช่น 2027-01-31T09:00:00Z`);
  return at;
}

function readReadings(given: unknown) {
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_READERS) throw httpError(400, `readers ต้องมี 1-${MAX_READERS} เครื่อง`);
  const sightings: Sighting[] = [];
  const readers = given.map((r: any) => {
    const code = readCode(r?.code);
    if (!['ok', 'silent', 'refused'].includes(r.status)) throw httpError(400, `${code}: status ต้องเป็น ok, silent หรือ refused`);
    if (!Array.isArray(r.tags ?? [])) throw httpError(400, `${code}: tags ต้องเป็นรายการ`);
    if (sightings.length + (r.tags ?? []).length > MAX_TAGS) throw httpError(400, `รอบละไม่เกิน ${MAX_TAGS.toLocaleString('en')} แท็ก`);
    for (const t of r.tags ?? []) {
      const reads = Number(t?.reads ?? 1), rssi = blank(t?.rssi) ? null : Number(t.rssi);
      if (!Number.isInteger(reads) || reads < 1 || reads > 2 ** 31 - 1 || (rssi !== null && !(Math.abs(rssi) < 1000))) throw httpError(400, `${code}: reads หรือ rssi ของแท็กไม่ถูกต้อง`);
      sightings.push({ epc: readEpc(t?.epc), reader: code, port: readPort(t?.antenna), reads, rssi });
    }
    const antennas = Object.fromEntries(Object.entries(r.antennas ?? {}).filter(([port, s]) => /^\d{1,2}$/.test(port) && (s === 'connected' || s === 'disconnected'))) as Record<string, string>;
    return { code, status: r.status as Status, antennas };
  });
  if (new Set(readers.map((r) => r.code)).size < readers.length) throw httpError(400, 'มีเครื่องอ่านซ้ำกันในรอบเดียว');
  return { readers, sightings };
}

// ───────────────────────────── the page ─────────────────────────────

const ROUND = `id, started_at AS "startedAt", ended_at AS "endedAt", received_at AS "receivedAt", sent_by AS "sentBy", tags, unknown, unplaced, different, unsure`;

export async function getRfid(tx: Tx, warehouseId: string) {
  const cells = await loadCells(tx, warehouseId);
  const readers = (await tx.query('SELECT id, code, ports, status, antennas, seen_at AS "seenAt" FROM rfid_readers WHERE warehouse_id = $1 ORDER BY code', [warehouseId])).rows;
  const rounds = (await tx.query(`SELECT ${ROUND} FROM rfid_rounds WHERE warehouse_id = $1 ORDER BY ended_at DESC LIMIT ${ROUNDS_SHOWN}`, [warehouseId])).rows;
  // read here lately, and nobody has said what they are on
  const unknown = (await tx.query(
    `SELECT s.epc, ${SIGHTING} FROM rfid_sightings s JOIN rfid_readers r ON r.id = s.reader_id AND r.warehouse_id = $1
      WHERE NOT EXISTS (SELECT 1 FROM rfid_tags t WHERE t.epc = s.epc) ORDER BY s.seen_at DESC, r.code, s.port, s.epc LIMIT ${TAGS_SHOWN}`, [warehouseId])).rows;
  return { readers, rounds, latest: rounds[0] ? await getRound(tx, warehouseId, rounds[0].id) : null, unknown, places: { zones: [...new Set(cells.map((c) => c.zone))].sort(), cells: cells.map((c) => c.code) } };
}

export async function getRound(tx: Tx, warehouseId: string, id: string) {
  const round = (await tx.query(`SELECT ${ROUND}, readers, areas FROM rfid_rounds WHERE warehouse_id = $1 AND id = $2`, [warehouseId, id])).rows[0];
  if (!round) throw httpError(404, 'ไม่พบรอบนี้');
  return round as Record<string, any> & { areas: AreaResult[] };
}
