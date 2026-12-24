// Site edits: the team finds the real space and changes cells where they stand, usually after scanning the label.
// The rules (what may be cut or joined, what a part holds) are in packages/location-core/src/site.ts; here they meet
// the database, and every change leaves a row in audit_log.

import {
  SiteEditError, assertRoomToGrow, capacityAt, cellBox, codeWithoutSub, footprint, generateLocations, isAsGenerated, isStanding, mergeLocations, overlaps, partsOf,
  resizeLocation, splitLocation, unmergeLocation, unsplitLocation, type LocationSpec, type SplitPart, type StoredLocation,
} from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { lockArrivals } from './putaway.ts';
import { audit, insertLocation, loadProfiles, lockStoredLocations, lockStructure, toRack, toTemplate, updateLocation } from './rows.ts';

const SIZE_TH = { widthMm: 'กว้าง', depthMm: 'ลึก', heightMm: 'สูง' } as const;
const STATUS_TH: Record<string, string> = { active: 'เปิดใช้', blocked: 'ปิดชั่วคราว', damaged: 'ชำรุด', split: 'ถูกแบ่งแล้ว', merged: 'ถูกรวมแล้ว', retired: 'ถูกลบแล้ว' };
const MAX_MM = 100_000;
const MAX_CAPACITY = 1_000_000;

const thai = (n: number) => n.toLocaleString('en', { maximumFractionDigits: 3 });
const named = ({ id, code }: StoredLocation) => ({ id, code });

export interface CellRef { id: string; code: string }
export interface EditInput { widthMm?: number; depthMm?: number; heightMm?: number; capacityQty?: number; status?: string; preview?: boolean }
export interface SplitInput { count?: number; parts?: SplitPart[]; axis?: string; preview?: boolean }

// ───────────────────────── the cell and its rack ─────────────────────────

interface Site { warehouseId: string; loc: StoredLocation; cells: StoredLocation[] }

/**
 * The cell with every live cell of its rack, locked until the transaction ends. No layout publish regenerates them
 * meanwhile, and no goods arrive: a receipt that measured the old capacity has landed, the next one sees the new.
 * With lock = false it is only looked at.
 */
async function openSite(tx: Tx, id: string, { lock = true } = {}): Promise<Site> {
  if (lock) await lockStructure(tx);
  const row = (await tx.query("SELECT warehouse_id, rack_id FROM locations WHERE id = $1 AND status <> 'retired'", [id])).rows[0];
  if (!row?.rack_id) throw httpError(404, 'ไม่พบช่องนี้ อาจถูกแก้ไปแล้ว ค้นหาหรือสแกนใหม่');
  if (lock) await lockArrivals(tx, row.warehouse_id);
  const cells = await lockStoredLocations(tx, { rackIds: [row.rack_id] }, lock);
  return { warehouseId: row.warehouse_id, loc: cells.find((c) => c.id === id)!, cells };
}

/** The rack as its template makes it: what each cell would be, and how far the rack reaches. */
async function loadRack(tx: Tx, { loc }: Site) {
  const r = (await tx.query(
    `SELECT r.*, z.code AS zone_code, to_jsonb(t) AS template, w.height_mm AS roof_mm FROM racks r
       JOIN zones z ON z.id = r.zone_id JOIN rack_templates t ON t.id = r.template_id
       JOIN layouts l ON l.id = r.layout_id JOIN warehouses w ON w.id = l.warehouse_id WHERE r.id = $1`, [loc.rackId])).rows[0];
  const template = toTemplate(r.template);
  const specs = generateLocations({ template, rack: toRack(r), zoneCode: r.zone_code, profiles: await loadProfiles(tx) });
  const reach = footprint(specs);
  // Nothing but the roof is above a floor stack; a rack ends where its steel does.
  const limit = template.rackType === 'floor_bulk' ? { ...reach, heightMm: r.roof_mm - r.pos_z_mm } : reach;
  return { limit, specOf: (code: string): LocationSpec | undefined => specs.find((s) => s.code === code) };
}

/** An open count sheet names cells: one that disappears would leave its lines without a place. */
async function assertNotCounted(tx: Tx, cells: StoredLocation[]): Promise<void> {
  const { rows } = await tx.query(
    `SELECT DISTINCT l.code FROM opening_count_lines n JOIN opening_counts c ON c.id = n.count_id AND c.status = 'open'
       JOIN locations l ON l.id = n.location_id WHERE n.location_id = ANY($1) ORDER BY 1`, [cells.map((c) => c.id)]);
  if (rows.length > 0) throw httpError(409, `${rows.map((r) => r.code).join(', ')} อยู่ในใบนับสต็อกตั้งต้น ยืนยันยอดก่อนจึงแบ่งหรือรวมได้`);
}

/** Runs a rule of location-core; its refusal becomes an answer in Thai. */
function check<T>(edit: () => T): T {
  try { return edit(); } catch (e) {
    if (e instanceof SiteEditError) throw httpError(409, inThai(e.message));
    throw e;
  }
}
const RULES: [RegExp, (...m: string[]) => string][] = [
  [/^(\S+) still holds stock/, (code) => `${code} ยังมีของอยู่ ย้ายออกก่อนจึงแบ่งหรือรวมได้`],
  [/^(\S+) is part of a split cell/, (code) => `${code} แบ่งมาแล้ว ถ้าต้องการหลายส่วนขึ้น ให้รวมกลับก่อนแล้วแบ่งใหม่`],
  [/^(\S+) is not (?:split|merged)/, (code) => `${code} ไม่ได้ถูกแบ่งหรือรวมไว้`],
  [/^(\S+) is (\w+)/, (code, status) => `${code} ${STATUS_TH[status] ?? status} แก้ไม่ได้`],
  [/^(\S+) and (\S+) are not side by side/, (a, b) => `${a} กับ ${b} ไม่ได้ติดกันพอดี หรือขนาดไม่เท่ากัน จึงรวมไม่ได้`],
  [/^(\S+) and (\S+) are not parts of one cell/, (a, b) => `${a} กับ ${b} ไม่ได้แบ่งมาจากช่องเดียวกัน รวมช่องที่แบ่งไว้กลับก่อน`],
  [/^(\S+) and (\S+) count in different units/, (a, b) => `${a} กับ ${b} นับความจุคนละหน่วย จึงรวมไม่ได้`],
  [/^(\S+) would run into (\S+)/, (a, b) => `${a} ขยายไม่ได้ ชนกับช่อง ${b} ลดขนาด ${b} ก่อน`],
  [/^(\S+) would leave its rack: (\w+) can be at most (\d+)/, (code, side, max) => `${code} ${SIZE_TH[side as keyof typeof SIZE_TH]}ได้ไม่เกิน ${thai(Number(max))} มม. ถ้าพื้นที่จริงใหญ่กว่านี้ แก้ในหน้าวางผัง 2D`],
  [/^the parts must add up to (\d+)/, (total) => `ขนาดทุกส่วนต้องรวมกันได้ ${thai(Number(total))} มม.`],
  [/^split into/, () => 'แบ่งได้ 2-26 ส่วน'],
  [/^(\S+) is too small to split/, (code) => `${code} เล็กเกินกว่าจะแบ่ง`],
];
function inThai(message: string): string {
  for (const [rule, say] of RULES) {
    const m = rule.exec(message);
    if (m) return say(...m.slice(1));
  }
  return message;
}

const wholeMm = (v: unknown, what: string): number => {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_MM) throw httpError(400, `${what}ต้องเป็นจำนวนเต็ม 1-${thai(MAX_MM)} มม.`);
  return v as number;
};
const capacity = (v: unknown): number => {
  const n = Math.round(Number(v) * 1000) / 1000;
  if (!(n > 0 && n <= MAX_CAPACITY)) throw httpError(400, `ความจุต้องมากกว่า 0 ไม่เกิน ${thai(MAX_CAPACITY)}`);
  return n;
};

// ───────────────────────── size and capacity ─────────────────────────

/** Size, capacity or open / blocked. A new size without a capacity gets one in proportion. */
export async function editCell(tx: Tx, id: string, input: EditInput, actor: string) {
  const site = await openSite(tx, id, { lock: !input.preview });
  const { loc, cells } = site;
  const changes: Partial<StoredLocation> = {};

  if (input.status !== undefined) {
    if (!['active', 'blocked'].includes(input.status) || !['active', 'blocked'].includes(loc.status)) throw httpError(409, `เปลี่ยนสถานะ ${loc.code} ไม่ได้`);
    changes.status = input.status as StoredLocation['status'];
  }
  const size: Partial<Pick<LocationSpec, keyof typeof SIZE_TH>> = {};
  for (const [k, what] of Object.entries(SIZE_TH) as [keyof typeof SIZE_TH, string][]) {
    if (input[k] !== undefined && wholeMm(input[k], what) !== loc[k]) size[k] = input[k];
  }
  const resized = Object.keys(size).length > 0;
  if (resized || input.capacityQty !== undefined) {
    if (input.capacityQty !== undefined && !loc.capacityUom) throw httpError(409, `${loc.code} ไม่มีหน่วยความจุ`);
    const holds = input.capacityQty !== undefined ? capacity(input.capacityQty) : capacityAt(loc, size);
    const edited = check(() => resizeLocation(loc, { ...size, capacityQty: holds })).changes;
    const { limit, specOf } = await loadRack(tx, site);
    check(() => assertRoomToGrow(loc, size, cells, limit));
    if (input.preview) return { capacityQty: holds, capacityUom: loc.capacityUom };
    await assertStillHolds(tx, loc, holds, Object.entries(size).some(([k, v]) => v < loc[k as keyof typeof size]));
    const spec = specOf(loc.code);
    Object.assign(changes, edited, { isCustomized: !(spec && isAsGenerated({ ...loc, ...edited }, spec)) });
  }

  const changed = Object.fromEntries(Object.entries(changes).filter(([k, v]) => v !== loc[k as keyof StoredLocation]));
  if (Object.keys(changed).length > 0) {
    await updateLocation(tx, loc.id, changed);
    await audit(tx, 'location', loc.id, 'edit', loc, changed, actor);
  }
  return { cells: [named(loc)] };
}

/** A cell may not become too small for what is in it. Raising a capacity that is already exceeded is an improvement. */
async function assertStillHolds(tx: Tx, loc: StoredLocation, holds: number | null, smaller: boolean): Promise<void> {
  const less = holds !== null && loc.capacityQty !== null && holds < loc.capacityQty;
  if (loc.stockQty === 0 || !(less || smaller)) return;
  const { used, occupancy } = (await tx.query(
    'SELECT qty_in_capacity_uom AS used, occupancy FROM v_location_occupancy WHERE location_id = $1', [loc.id])).rows[0];
  if (occupancy === 'unknown') throw httpError(409, `${loc.code} มีของที่วัดเป็น ${loc.capacityUom ?? 'หน่วยความจุ'} ไม่ได้ ย้ายออกก่อนจึงลดขนาดได้`);
  if (holds !== null && holds < used) {
    throw httpError(409, `${loc.code} มีของอยู่ ${thai(used)} ${loc.capacityUom} ลดความจุเหลือ ${thai(holds)} ไม่ได้ ย้ายออกก่อนอย่างน้อย ${thai(used - holds)} ${loc.capacityUom}`);
  }
}

// ───────────────────────── split, merge, and back ─────────────────────────

export async function splitCell(tx: Tx, id: string, input: SplitInput, actor: string) {
  const { warehouseId, loc } = await openSite(tx, id, { lock: !input.preview });
  const axis = input.axis ?? 'width';
  if (axis !== 'width' && axis !== 'depth') throw httpError(400, 'axis must be width or depth');
  if (input.parts !== undefined && !Array.isArray(input.parts)) throw httpError(400, 'parts must be a list');
  const cut = input.parts?.map((p) => ({ sizeMm: wholeMm(p?.sizeMm, 'ขนาดแต่ละส่วน'), capacityQty: p.capacityQty == null ? null : capacity(p.capacityQty) }));
  const { parent, children } = check(() => splitLocation(loc, cut ?? input.count ?? 2, axis));
  await assertNotCounted(tx, [loc]);
  if (input.preview) {
    return { parts: children.map((c) => ({ code: c.code, sizeMm: axis === 'width' ? c.widthMm : c.depthMm, capacityQty: c.capacityQty })), capacityUom: loc.capacityUom };
  }
  await updateLocation(tx, parent.id, parent.changes);
  const cells: CellRef[] = [];
  for (const child of children) cells.push({ id: await insertLocation(tx, warehouseId, child), code: child.code });
  await audit(tx, 'location', loc.id, 'split', loc, children.map((c) => c.code), actor);
  return { cells };
}

export async function mergeCells(tx: Tx, pair: { a?: string; b?: string }, actor: string) {
  const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!UUID_RE.test(String(pair.a)) || !UUID_RE.test(String(pair.b)) || pair.a === pair.b) throw httpError(400, 'เลือกช่องที่จะรวม 2 ช่อง');
  const site = await openSite(tx, pair.a!);
  const { loc: a, cells } = site;
  const b = cells.find((c) => c.id === pair.b);
  if (!b) throw httpError(409, 'รวมได้เฉพาะช่องที่อยู่ในโครงเดียวกันและติดกัน');
  const { keep, absorbed } = check(() => mergeLocations(a, b));
  // The last two parts of a split cell together are that cell: its own code and label are right again.
  if (a.subCode !== null && partsOf(parentOf(a, cells), cells).filter(isStanding).length === 2) return unsplit(tx, site, actor);
  await assertNotCounted(tx, [a, b]);
  await updateLocation(tx, keep.id, keep.changes);
  await updateLocation(tx, absorbed.id, absorbed.changes);
  const codes = keep.id === a.id ? [a.code, b.code] : [b.code, a.code];
  for (const c of [a, b]) await audit(tx, 'location', c.id, 'merge', codes, keep.changes, actor);
  return { cells: [named(keep.id === a.id ? a : b)] };
}

/** A part of a split cell: the whole cell comes back. A merged cell: the cells that joined it come back. */
export async function restoreCell(tx: Tx, id: string, actor: string) {
  const site = await openSite(tx, id);
  const { loc, cells } = site;
  if (loc.subCode !== null || loc.status === 'split') return unsplit(tx, site, actor);

  const joined = joinedTo(loc, cells);
  const { keep, restored } = check(() => unmergeLocation(loc, joined));
  await assertNotCounted(tx, [loc]);
  const { specOf } = await loadRack(tx, site);
  const spec = specOf(loc.code);
  await updateLocation(tx, keep.id, { ...keep.changes, isCustomized: !(spec && isAsGenerated({ ...loc, ...keep.changes }, spec)) });
  for (const r of restored) await updateLocation(tx, r.id, r.changes);
  const all = [loc, ...joined];
  for (const c of all) await audit(tx, 'location', c.id, 'unmerge', loc, all.map((x) => x.code), actor);
  return { cells: all.map(named) };
}

async function unsplit(tx: Tx, { loc, cells }: Site, actor: string) {
  const whole = loc.status === 'split' ? loc : parentOf(loc, cells);
  const parts = partsOf(whole, cells);
  const { parent, retire } = check(() => unsplitLocation(whole, parts));
  await assertNotCounted(tx, parts);
  await tx.query("UPDATE locations SET status = 'retired', rack_id = NULL WHERE id = ANY($1)", [retire]);
  await updateLocation(tx, parent.id, parent.changes);
  await audit(tx, 'location', parent.id, 'unsplit', parts.map((c) => c.code), null, actor);
  return { cells: [named(whole)] };
}

function parentOf(part: StoredLocation, cells: StoredLocation[]): StoredLocation {
  const parent = cells.find((c) => c.code === codeWithoutSub(part));
  if (!parent) throw httpError(409, `ไม่พบช่องเดิมของ ${part.code}`);
  return parent;
}
const joinedTo = (loc: StoredLocation, cells: StoredLocation[]) => cells.filter((c) => c.status === 'merged' && c.parentLocationId === loc.id);

// ───────────────────────── what can be done with a cell ─────────────────────────

/** For the edit form: what this cell can be merged with, and what undoing would bring back. */
export async function editChoices(tx: Tx, id: string) {
  const { warehouseId, loc, cells } = await openSite(tx, id, { lock: false });
  const merges = cells.filter((c) => c.id !== loc.id && canMerge(loc, c)).map(named);
  let restore: { kind: 'split' | 'merge'; codes: string[]; to: string[]; inTheWay: string[] } | null = null;
  const joined = joinedTo(loc, cells);
  if (loc.subCode !== null) {
    const parts = partsOf(parentOf(loc, cells), cells).filter(isStanding);
    restore = { kind: 'split', codes: parts.map((c) => c.code), to: [codeWithoutSub(loc)], inTheWay: parts.filter((c) => c.stockQty > 0 || c.status !== 'active').map((c) => c.code) };
  } else if (joined.length > 0) {
    restore = { kind: 'merge', codes: [loc.code], to: [loc.code, ...joined.map((c) => c.code)], inTheWay: loc.stockQty > 0 ? [loc.code] : [] };
  }
  return { merges, restore, beside: await besideCell(tx, warehouseId, loc) };
}

const REACH_MM = 300; // a cell this close to a side is next to it

/**
 * The cells next to each side: [before, after] along the width and the depth. Part A of a split lies at the "before"
 * side, and a rack may stand turned around, so people are told by the neighbours which end that is.
 */
async function besideCell(tx: Tx, warehouseId: string, loc: StoredLocation): Promise<Record<'width' | 'depth', [string | null, string | null]>> {
  const rows = (await tx.query(
    `SELECT l.id, l.code, l.local_x_mm, l.local_y_mm, l.local_z_mm, l.width_mm, l.depth_mm, l.height_mm,
            r.pos_x_mm, r.pos_y_mm, r.pos_z_mm, r.rotation_deg
       FROM locations l JOIN racks r ON r.id = l.rack_id
      WHERE l.warehouse_id = $1 AND l.status NOT IN ('retired', 'split', 'merged') ORDER BY l.code`, [warehouseId])).rows;
  const boxOf = (r: any, moved: Partial<Record<'xMm' | 'yMm' | 'widthMm' | 'depthMm', number>> = {}) => cellBox(toRack(r), {
    xMm: r.local_x_mm, yMm: r.local_y_mm, zMm: r.local_z_mm, widthMm: r.width_mm, depthMm: r.depth_mm, heightMm: r.height_mm, ...moved,
  });
  const own = rows.find((r) => r.id === loc.id);
  const others = rows.filter((r) => r.id !== loc.id).map((r) => ({ code: r.code as string, box: boxOf(r) }));
  const nextTo = (side: Parameters<typeof boxOf>[1]) => {
    if (!own) return null;
    const strip = boxOf(own, side);
    return others.find(({ box }) => overlaps(strip, box))?.code ?? null;
  };
  return {
    width: [nextTo({ xMm: loc.localXMm - REACH_MM, widthMm: REACH_MM }), nextTo({ xMm: loc.localXMm + loc.widthMm, widthMm: REACH_MM })],
    depth: [nextTo({ yMm: loc.localYMm - REACH_MM, depthMm: REACH_MM }), nextTo({ yMm: loc.localYMm + loc.depthMm, depthMm: REACH_MM })],
  };
}
function canMerge(a: StoredLocation, b: StoredLocation): boolean {
  try { mergeLocations(a, b); return true; } catch { return false; }
}

/** The cells that stand where a code used to be: the parts of a split cell, the cell another one joined, the cell put back together. */
export async function cellsNow(tx: Tx, warehouseId: string, code: string): Promise<{ why: 'split' | 'merged' | 'whole' | null; cells: CellRef[] }> {
  const none = { why: null, cells: [] };
  const COLUMNS = 'id, code, status, sub_code, parent_location_id';
  let row = (await tx.query(
    `SELECT ${COLUMNS} FROM locations WHERE warehouse_id = $1 AND code = $2 ORDER BY status = 'retired', updated_at DESC LIMIT 1`, [warehouseId, code.trim().toUpperCase()])).rows[0];
  let why: 'split' | 'merged' | 'whole' | null = null;
  for (let hops = 0; row && hops < 100; hops++) {
    if (row.status === 'split') {
      const { rows } = await tx.query(
        "SELECT id, code FROM locations WHERE parent_location_id = $1 AND sub_code IS NOT NULL AND status NOT IN ('retired', 'split', 'merged') ORDER BY code", [row.id]);
      return { why: 'split', cells: rows };
    }
    if (row.status !== 'merged' && row.status !== 'retired') return why ? { why, cells: [{ id: row.id, code: row.code }] } : none;
    if (row.status === 'retired' && !row.sub_code) return none; // taken out of the layout
    why = row.status === 'merged' ? 'merged' : 'whole';
    row = (await tx.query(`SELECT ${COLUMNS} FROM locations WHERE id = $1`, [row.parent_location_id])).rows[0];
  }
  return none;
}

// ───────────────────────── history ─────────────────────────

/** The last edits of a cell, newest first, each as one sentence. A part of a split cell also tells how it came to be. */
export async function cellEdits(tx: Tx, loc: { id: string; parent_location_id: string | null }): Promise<{ at: string; actor: string | null; text: string }[]> {
  const { rows } = await tx.query(
    `SELECT at, actor, action, before, after FROM audit_log
      WHERE entity = 'location' AND (entity_id = $1 OR entity_id = $2) ORDER BY at DESC, id DESC LIMIT 20`, [loc.id, loc.parent_location_id]);
  return rows.map((r) => ({ at: r.at, actor: r.actor, text: sentence(r) })).filter((r) => r.text);
}

function sentence({ action, before, after }: { action: string; before: any; after: any }): string {
  switch (action) {
    case 'split': return `แบ่ง ${before.code} เป็น ${after.join(', ')}`;
    case 'unsplit': return `รวม ${before.join(', ')} กลับเป็นช่องเดียว`;
    case 'merge': return `รวม ${before.join(' กับ ')}`;
    case 'unmerge': return `แยกกลับเป็น ${after.join(', ')}`;
    case 'edit': {
      const said: string[] = [];
      for (const [k, what] of Object.entries(SIZE_TH)) if (after[k] !== undefined && after[k] !== before[k]) said.push(`${what} ${thai(before[k])} → ${thai(after[k])} มม.`);
      if (after.capacityQty != null && after.capacityQty !== before.capacityQty) {
        said.push(`ความจุ ${before.capacityQty == null ? '' : `${thai(before.capacityQty)} → `}${thai(after.capacityQty)} ${before.capacityUom ?? ''}`.trim());
      }
      if (after.status && after.status !== before.status) said.push(after.status === 'active' ? 'เปิดใช้ช่อง' : 'ปิดช่องชั่วคราว');
      return said.join(' · ');
    }
    default: return '';
  }
}
