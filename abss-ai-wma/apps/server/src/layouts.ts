// The 2D Layout Editor's server side: one draft per warehouse, saved as a whole document, checked on every
// save, and published in one transaction that regenerates the warehouse's cells.

import {
  checkLayout, generateLocations, isValidZone, movedLocations, planRegeneration,
  type CellFilter, type FloorArea, type FloorAreaKind, type LayoutIssue, type LayoutIssueKind, type PlacedRack, type RegenerationPlan, type StoredLocation,
} from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import {
  applyPlan, audit, insertRows, loadProfiles, loadWarehouseLocations, lockStoredLocations, lockStructure, toRack, toTemplate,
} from './rows.ts';
import { listTemplates } from './templates.ts';

const MAX_RACKS = 500;
const MAX_AREAS = 300;
const MAX_LISTED = 50; // codes named in an answer; the counts are always complete
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZONE_TYPES = ['storage', 'picking', 'bulk', 'staging', 'dock', 'qc_hold', 'returns'];

const ISSUE_TH: Record<LayoutIssueKind, string> = {
  outside: 'อยู่นอกพื้นที่คลัง',
  overlap: 'วางทับกัน',
  same_bays: 'ใช้โซน แถว และเลขช่องซ้ำกัน รหัส Location จะชนกัน',
  bay_range: 'เลขแถวหรือเลขช่องเกิน 99',
  on_aisle: 'ขวางทางเดิน',
  on_structure: 'ทับสิ่งกีดขวาง',
  off_zone: 'อยู่นอกเส้นโซนของตัวเอง',
};

/** What the page sends: positions and sizes in millimetres, ids made by the browser. */
interface DraftInput {
  /** The revision this copy was loaded with; null when it started from the published layout. */
  revision?: number | null;
  racks?: RackInput[];
  areas?: AreaInput[];
}
interface RackInput { id: string; zoneId: string; templateId: string; rowNo: number; bayStart: number; posXMm: number; posYMm: number; posZMm: number; rotationDeg: number; cellFilter?: CellFilter | null }
interface AreaInput { id: string; kind: FloorAreaKind; zoneId: string | null; name: string; posXMm: number; posYMm: number; widthMm: number; lengthMm: number; heightMm?: number }
const AREA_TH: Record<FloorAreaKind, string> = { zone: 'เส้นโซน', aisle: 'ทางเดิน', structure: 'สิ่งกีดขวาง', antenna: 'เสาอากาศ' };

// ───────────────────────── read ─────────────────────────

/** Everything the editor needs: the draft if there is one, else the published layout to start from. */
export async function loadEditor(tx: Tx, warehouseId: string) {
  const warehouse = await loadWarehouse(tx, warehouseId);
  const layouts = (await tx.query(
    "SELECT id, version, status, revision, published_at, updated_at FROM layouts WHERE warehouse_id = $1 AND status IN ('draft', 'published')", [warehouseId])).rows;
  const draft = layouts.find((l) => l.status === 'draft') ?? null;
  const published = layouts.find((l) => l.status === 'published') ?? null;
  const source = draft ?? published;
  const templates = await listTemplates(tx);
  const uoms = (await tx.query('SELECT base_uom AS uom FROM products UNION SELECT uom FROM product_uoms ORDER BY uom')).rows.map((r) => r.uom);
  const zones = (await tx.query('SELECT id, code, name, zone_type FROM zones WHERE warehouse_id = $1 ORDER BY code', [warehouseId])).rows;
  const { racks, areas } = source ? await loadDocument(tx, source.id) : { racks: [], areas: [] };
  return { warehouse, zones, templates, uoms, draft, published, racks, areas, stock: await stockByCell(tx, warehouseId), check: draft ? (await review(tx, warehouse, draft.id)).report : null };
}

/** Cells that hold goods, by the numbers a plan gives them; what sits in a split cell counts for the whole cell. */
async function stockByCell(tx: Tx, warehouseId: string) {
  return (await tx.query(
    `SELECT l.zone_code AS zone, l.row_no AS row, l.bay_no AS bay, l.level_no AS level, sum(i.qty) AS qty
       FROM inventory i JOIN locations l ON l.id = i.location_id
      WHERE l.warehouse_id = $1 AND i.qty > 0 GROUP BY 1, 2, 3, 4`, [warehouseId])).rows.map((r) => ({ ...r, qty: Number(r.qty) }));
}

async function loadWarehouse(tx: Tx, id: string) {
  const wh = (await tx.query('SELECT id, code, name, width_mm, length_mm, height_mm FROM warehouses WHERE id = $1', [id])).rows[0];
  if (!wh) throw httpError(404, 'warehouse not found');
  return wh;
}

async function loadDocument(tx: Tx, layoutId: string): Promise<{ racks: RackInput[]; areas: AreaInput[] }> {
  const racks = (await tx.query('SELECT * FROM racks WHERE layout_id = $1 ORDER BY row_no, bay_start, id', [layoutId])).rows
    .map((r) => ({ ...toRack(r), zoneId: r.zone_id, templateId: r.template_id }));
  const areas = (await tx.query('SELECT * FROM floor_areas WHERE layout_id = $1 ORDER BY kind DESC, id', [layoutId])).rows
    .map((a) => ({ id: a.id, kind: a.kind, zoneId: a.zone_id, name: a.name, posXMm: a.pos_x_mm, posYMm: a.pos_y_mm, widthMm: a.width_mm, lengthMm: a.length_mm, heightMm: a.height_mm }));
  return { racks, areas };
}

// ───────────────────────── check ─────────────────────────

interface Report {
  issues: (LayoutIssue & { message: string })[];
  /** Null while the plan has errors that make its cells meaningless. */
  changes: {
    cells: number; create: number; retire: number; retired: string[]; moved: number; movedWithStock: string[];
    conflicts: { code: string; stockQty: number }[]; conflictCount: number; movedWithStockCount: number;
  } | null;
  canPublish: boolean;
}

/** A layout's racks and floor areas in the shapes checkLayout() reads. */
async function loadPlacement(tx: Tx, layoutId: string): Promise<{ placed: PlacedRack[]; areas: FloorArea[] }> {
  const rows = (await tx.query(
    `SELECT r.*, z.code AS zone_code, to_jsonb(t) AS template FROM racks r
       JOIN zones z ON z.id = r.zone_id JOIN rack_templates t ON t.id = r.template_id WHERE r.layout_id = $1`, [layoutId])).rows;
  const placed = rows.map((r) => ({ rack: toRack(r), template: toTemplate(r.template), zoneCode: r.zone_code }));
  const areas = (await tx.query(
    'SELECT a.*, z.code AS zone_code FROM floor_areas a LEFT JOIN zones z ON z.id = a.zone_id WHERE a.layout_id = $1', [layoutId])).rows
    .map((a) => ({ id: a.id, kind: a.kind, zoneCode: a.zone_code, posXMm: a.pos_x_mm, posYMm: a.pos_y_mm, widthMm: a.width_mm, lengthMm: a.length_mm }));
  return { placed, areas };
}

const floorOf = (warehouse: any) => ({ widthMm: warehouse.width_mm, lengthMm: warehouse.length_mm });

function placementNames(placed: PlacedRack[], areas: FloorArea[]): Map<string, string> {
  return new Map([
    ...placed.map(({ rack, zoneCode }) => [rack.id, `แถว ${zoneCode}-${String(rack.rowNo).padStart(2, '0')}`] as const),
    ...areas.map((a) => [a.id, a.kind === 'zone' ? `เส้นโซน ${a.zoneCode}` : AREA_TH[a.kind]] as const),
  ]);
}

/** What makes the published layouts that use a template unbuildable: key → a sentence. Compared before and after an edit. */
export async function publishedErrors(tx: Tx, templateId: string): Promise<Map<string, string>> {
  const { rows } = await tx.query(
    `SELECT l.id AS layout_id, w.id, w.code, w.width_mm, w.length_mm FROM layouts l JOIN warehouses w ON w.id = l.warehouse_id
      WHERE l.status = 'published' AND EXISTS (SELECT 1 FROM racks r WHERE r.layout_id = l.id AND r.template_id = $1)`, [templateId]);
  const errors = new Map<string, string>();
  for (const wh of rows) {
    const { placed, areas } = await loadPlacement(tx, wh.layout_id);
    const names = placementNames(placed, areas);
    for (const { level, kind, ids } of checkLayout(floorOf(wh), placed, areas)) {
      if (level === 'error') errors.set([kind, ...ids].join(), `คลัง ${wh.code}: ${ids.map((id) => names.get(id)).join(' และ ')} ${ISSUE_TH[kind]}`);
    }
  }
  return errors;
}

/** Names of what the published layout would have outside this warehouse's floor. */
export async function outsideFloor(tx: Tx, warehouse: any): Promise<string[]> {
  const published = (await tx.query("SELECT id FROM layouts WHERE warehouse_id = $1 AND status = 'published'", [warehouse.id])).rows[0];
  if (!published) return [];
  const { placed, areas } = await loadPlacement(tx, published.id);
  const names = placementNames(placed, areas);
  return checkLayout(floorOf(warehouse), placed, areas).filter((i) => i.kind === 'outside').map((i) => names.get(i.ids[0])!);
}

/** What publishing this layout would do to the live cells, and what stands in the way. */
async function review(tx: Tx, warehouse: any, layoutId: string, locked?: StoredLocation[]): Promise<{ report: Report; plan: RegenerationPlan | null }> {
  const { placed, areas } = await loadPlacement(tx, layoutId);
  const issues = checkLayout(floorOf(warehouse), placed, areas)
    .map((i) => ({ ...i, message: ISSUE_TH[i.kind] }));
  if (issues.some((i) => i.kind === 'same_bays' || i.kind === 'bay_range')) {
    return { report: { issues, changes: null, canPublish: false }, plan: null };
  }

  const profiles = await loadProfiles(tx);
  const desired = placed.flatMap((p) => generateLocations({ ...p, profiles }));
  const existing = locked ?? await loadWarehouseLocations(tx, warehouse.id);
  const plan = planRegeneration(existing, desired);
  const liveRacks = (await tx.query(
    'SELECT DISTINCT r.* FROM racks r JOIN locations l ON l.rack_id = r.id WHERE l.warehouse_id = $1', [warehouse.id])).rows.map(toRack);
  const moved = movedLocations(existing, new Map(liveRacks.map((r) => [r.id, r])), desired, new Map(placed.map((p) => [p.rack.id, p.rack])));
  const movedWithStock = moved.filter((l) => l.stockQty > 0).map((l) => l.code).sort();
  const changes = {
    cells: desired.length, create: plan.create.length, retire: plan.retire.length,
    retired: plan.retire.map((l) => l.code).sort().slice(0, MAX_LISTED), moved: moved.length,
    movedWithStock: movedWithStock.slice(0, MAX_LISTED), movedWithStockCount: movedWithStock.length,
    conflicts: plan.conflicts.slice(0, MAX_LISTED).map(({ code, stockQty }) => ({ code, stockQty })), conflictCount: plan.conflicts.length,
  };
  return { report: { issues, changes, canPublish: plan.ok && !issues.some((i) => i.level === 'error') }, plan };
}

// ───────────────────────── write ─────────────────────────

export async function saveDraft(tx: Tx, warehouseId: string, input: DraftInput, actor: string) {
  const warehouse = await loadWarehouse(tx, warehouseId);
  const racks = parseList(input.racks, MAX_RACKS, 'โครง', parseRack);
  const areas = parseList(input.areas, MAX_AREAS, 'เส้นพื้น', parseArea);
  await assertKnown(tx, 'SELECT id FROM zones WHERE warehouse_id = $1', [warehouseId], [...racks.map((r) => r.zone_id), ...areas.map((a) => a.zone_id)], 'โซน');
  await assertKnown(tx, 'SELECT id FROM rack_templates', [], racks.map((r) => r.template_id), 'Template');

  const draft = await openDraft(tx, warehouseId, input.revision ?? null);
  // The editor saves every few seconds: history says who began the draft, and publishing what came of it.
  if (input.revision == null) await audit(tx, 'layout', draft.id, 'draft', null, { version: draft.version }, actor);
  await tx.query('DELETE FROM racks WHERE layout_id = $1', [draft.id]);
  await tx.query('DELETE FROM floor_areas WHERE layout_id = $1', [draft.id]);
  await insertRows(tx, 'racks', racks.map((r) => ({ ...r, layout_id: draft.id })));
  await insertRows(tx, 'floor_areas', areas.map((a) => ({ ...a, layout_id: draft.id })));
  const { report } = await review(tx, warehouse, draft.id);
  return { version: draft.version, revision: draft.revision, check: report };
}

const STALE = 'ร่างนี้ถูกแก้หรือเผยแพร่จากหน้าจออื่นแล้ว โหลดหน้าใหม่เพื่อทำต่อจากฉบับล่าสุด';

/** The warehouse's draft with its revision moved on by one; a new one when the page started from the published layout. */
async function openDraft(tx: Tx, warehouseId: string, revision: number | null) {
  if (revision === null) {
    const exists = await tx.query("SELECT 1 FROM layouts WHERE warehouse_id = $1 AND status = 'draft'", [warehouseId]);
    if (exists.rows.length > 0) throw httpError(409, STALE);
    return (await tx.query(
      `INSERT INTO layouts (warehouse_id, version, name, based_on_layout_id)
       SELECT $1, coalesce(max(version), 0) + 1, 'ผังเวอร์ชัน ' || (coalesce(max(version), 0) + 1),
              (SELECT id FROM layouts WHERE warehouse_id = $1 AND status = 'published')
         FROM layouts WHERE warehouse_id = $1 RETURNING id, version, revision`, [warehouseId])).rows[0];
  }
  const draft = (await tx.query(
    `UPDATE layouts SET revision = revision + 1, updated_at = now()
      WHERE warehouse_id = $1 AND status = 'draft' AND revision = $2 RETURNING id, version, revision`, [warehouseId, revision])).rows[0];
  if (!draft) throw httpError(409, STALE);
  return draft;
}

export async function discardDraft(tx: Tx, warehouseId: string, actor: string) {
  const draft = (await tx.query("SELECT id, version FROM layouts WHERE warehouse_id = $1 AND status = 'draft' FOR UPDATE", [warehouseId])).rows[0];
  if (draft) {
    await audit(tx, 'layout', draft.id, 'discard', { version: draft.version }, null, actor); // first: history looks up its warehouse
    await tx.query('DELETE FROM layouts WHERE id = $1', [draft.id]);
  }
  return { ok: true };
}

/** Draft → published, the old one → archived, and every cell created, moved or retired, or nothing at all. */
export async function publishDraft(tx: Tx, warehouseId: string, revision: number | undefined, actor: string) {
  await lockStructure(tx);
  const warehouse = await loadWarehouse(tx, warehouseId);
  const draft = (await tx.query(
    "SELECT id, version, revision FROM layouts WHERE warehouse_id = $1 AND status = 'draft' FOR UPDATE", [warehouseId])).rows[0];
  // The person approved the summary of one revision; anything newer has not been looked at.
  if (!draft || draft.revision !== revision) throw httpError(409, STALE);

  const { report, plan } = await review(tx, warehouse, draft.id, await lockStoredLocations(tx, { warehouseId }));
  if (!plan || !report.canPublish) throw httpError(409, 'ยังเผยแพร่ไม่ได้ แก้รายการที่แจ้งไว้ก่อน', report);

  await tx.query("UPDATE layouts SET status = 'archived' WHERE warehouse_id = $1 AND status = 'published'", [warehouseId]);
  await tx.query("UPDATE layouts SET status = 'published', published_at = now() WHERE id = $1", [draft.id]);
  await applyPlan(tx, warehouseId, plan);
  await audit(tx, 'layout', draft.id, 'publish', null, { version: draft.version, ...report.changes }, actor);
  return { version: draft.version, changes: report.changes };
}

export async function addZone(tx: Tx, warehouseId: string, input: { code?: string; name?: string; zoneType?: string }, actor: string) {
  await loadWarehouse(tx, warehouseId);
  const code = String(input.code ?? '').trim().toUpperCase();
  const name = String(input.name ?? '').trim();
  const zoneType = input.zoneType ?? 'storage';
  if (!isValidZone(code)) throw httpError(400, 'รหัสโซน 1-2 ตัว ขึ้นต้นด้วยตัวอักษร และไม่ใช้ I หรือ O เช่น A, F1');
  if (!name || name.length > 80) throw httpError(400, 'ใส่ชื่อโซน ไม่เกิน 80 ตัวอักษร');
  if (!ZONE_TYPES.includes(zoneType)) throw httpError(400, 'ประเภทโซนไม่ถูกต้อง');
  const zone = (await tx.query(
    'INSERT INTO zones (warehouse_id, code, name, zone_type) VALUES ($1, $2, $3, $4) RETURNING id, code, name, zone_type', [warehouseId, code, name, zoneType])).rows[0];
  await audit(tx, 'zone', zone.id, 'create', null, zone, actor);
  return zone;
}

// ───────────────────────── input ─────────────────────────

function parseList<I, O>(list: I[] | undefined, max: number, what: string, parse: (item: I) => O): O[] {
  if (!Array.isArray(list)) throw httpError(400, 'racks and areas must be lists');
  if (list.length > max) throw httpError(400, `${what}เกิน ${max} รายการ`);
  return list.map(parse);
}

function parseRack(r: RackInput) {
  if (![0, 90, 180, 270].includes(r?.rotationDeg)) throw httpError(400, 'หมุนได้ 0, 90, 180 หรือ 270 องศา');
  return {
    id: uuid(r.id), zone_id: uuid(r.zoneId), template_id: uuid(r.templateId),
    row_no: whole(r.rowNo, 1, 99, 'เลขแถว'), bay_start: whole(r.bayStart, 1, 99, 'เลขช่องเริ่มต้น'),
    pos_x_mm: position(r.posXMm), pos_y_mm: position(r.posYMm), pos_z_mm: position(r.posZMm), rotation_deg: r.rotationDeg,
    cell_filter: cellFilter(r.cellFilter),
  };
}

const MAX_CELLS = 5000; // 50 rows × 99 bays
function cellFilter(f: CellFilter | null | undefined): CellFilter | null {
  if (f == null) return null;
  const ok = (f.mode === 'except' || f.mode === 'only') && Array.isArray(f.cells) && f.cells.length <= MAX_CELLS
    && f.cells.every((c) => typeof c === 'string' && /^[1-9]\d?\.[1-9]\d?\.[1-9]\d?$/.test(c));
  if (!ok) throw httpError(400, 'cellFilter must be { mode: except | only, cells: ["row.bay.level"] }');
  if (f.cells.length === 0) {
    if (f.mode === 'only') throw httpError(400, 'โครงต้องมีอย่างน้อย 1 ช่อง');
    return null;
  }
  return { mode: f.mode, cells: [...new Set(f.cells)] };
}

function parseArea(a: AreaInput) {
  if (!Object.hasOwn(AREA_TH, a?.kind ?? '')) throw httpError(400, `area kind must be one of ${Object.keys(AREA_TH).join(', ')}`);
  return {
    id: uuid(a.id), kind: a.kind, zone_id: a.kind === 'zone' ? uuid(a.zoneId) : null, name: String(a.name ?? '').trim().slice(0, 80),
    pos_x_mm: position(a.posXMm), pos_y_mm: position(a.posYMm),
    width_mm: whole(a.widthMm, 1, 1_000_000, 'ความกว้าง'), length_mm: whole(a.lengthMm, 1, 1_000_000, 'ความยาว'),
    height_mm: whole(a.heightMm ?? 0, 0, 60_000, 'ความสูง (มม.) '),
  };
}

const uuid = (v: unknown): string => {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw httpError(400, 'ids must be UUIDs');
  return v;
};
const whole = (v: unknown, min: number, max: number, what: string): number => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw httpError(400, `${what}ต้องเป็นจำนวนเต็ม ${min}-${max}`);
  return v as number;
};
const position = (v: unknown) => whole(v, -1_000_000, 1_000_000, 'ตำแหน่ง (มม.) ');

/** Foreign keys only prove "same company"; a zone must also belong to this warehouse. */
async function assertKnown(tx: Tx, sql: string, params: unknown[], ids: (string | null)[], what: string): Promise<void> {
  const known = new Set((await tx.query(sql, params)).rows.map((r) => r.id));
  if (ids.some((id) => id !== null && !known.has(id.toLowerCase()))) throw httpError(400, `ไม่พบ${what}ที่เลือก`);
}
