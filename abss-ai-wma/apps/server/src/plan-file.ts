// A warehouse from one file: its floor, zones, templates and where every rack stands, measured from a customer's
// drawing. It becomes a draft in the Layout Editor, so a person looks at it before any cell exists.
//
// The file names things by their codes, as people do; the ids are made here.

import type { FloorAreaKind } from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { addZone, saveDraft } from './layouts.ts';
import { loadProfiles } from './rows.ts';
import { createTemplate, listTemplates, type TemplateInput } from './templates.ts';
import { createWarehouse, listWarehouses, updateWarehouse, type WarehouseInput } from './warehouses.ts';

export const PLAN_FORMAT = 'awm-plan-1';
const MAX_ZONES = 100;
const MAX_TEMPLATES = 100;

interface PlanFile {
  format?: string;
  warehouse?: WarehouseInput;
  zones?: { code?: string; name?: string; zoneType?: string }[];
  templates?: TemplateInput[];
  areas?: { kind: FloorAreaKind; zone?: string; name?: string; posXMm: number; posYMm: number; widthMm: number; lengthMm: number; heightMm?: number }[];
  racks?: { zone: string; template: string; rowNo: number; bayStart?: number; posXMm: number; posYMm: number; posZMm?: number; rotationDeg?: number }[];
}

/**
 * All or nothing. A warehouse that already has this code is taken over only while nothing is published in it, so a
 * corrected file can be brought in again; templates are shared by all warehouses and are never changed from a file.
 */
export async function importPlan(tx: Tx, file: PlanFile, actor: string) {
  if (file?.format !== PLAN_FORMAT) throw httpError(400, 'ไฟล์นี้ไม่ใช่ไฟล์ผังของ AWM');
  const zones = list(file.zones, MAX_ZONES, 'zones');
  const templates = list(file.templates, MAX_TEMPLATES, 'templates');
  const areas = list(file.areas, Infinity, 'areas');
  const racks = list(file.racks, Infinity, 'racks');

  const warehouse = await takeWarehouse(tx, file.warehouse ?? {}, actor);
  const zoneIds = await takeZones(tx, warehouse.id, zones, actor);
  const templateIds = await takeTemplates(tx, templates, actor);

  const draft = (await tx.query("SELECT revision FROM layouts WHERE warehouse_id = $1 AND status = 'draft'", [warehouse.id])).rows[0];
  const { check } = await saveDraft(tx, warehouse.id, {
    revision: draft?.revision ?? null,
    areas: areas.map((a) => ({
      id: crypto.randomUUID(), kind: a.kind, zoneId: a.kind === 'zone' ? pick(zoneIds, a.zone, 'โซน') : null, name: a.name ?? '',
      posXMm: a.posXMm, posYMm: a.posYMm, widthMm: a.widthMm, lengthMm: a.lengthMm, heightMm: a.heightMm ?? 0,
    })),
    racks: racks.map((r) => ({
      id: crypto.randomUUID(), zoneId: pick(zoneIds, r.zone, 'โซน'), templateId: pick(templateIds, r.template, 'แบบช่อง'),
      rowNo: r.rowNo, bayStart: r.bayStart ?? 1, posXMm: r.posXMm, posYMm: r.posYMm, posZMm: r.posZMm ?? 0, rotationDeg: r.rotationDeg ?? 0,
    })),
  }, actor);
  return { warehouse, check };
}

async function takeWarehouse(tx: Tx, input: WarehouseInput, actor: string) {
  const existing = (await listWarehouses(tx)).find((w) => w.code === codeOf(input.code));
  if (!existing) return createWarehouse(tx, input, actor);
  const published = await tx.query("SELECT 1 FROM layouts WHERE warehouse_id = $1 AND status = 'published'", [existing.id]);
  if (published.rows.length > 0) throw httpError(409, `คลัง ${existing.code} เผยแพร่ผังแล้ว นำเข้าทับไม่ได้ แก้ในหน้าวางผัง 2D หรือเปลี่ยนรหัสคลังในไฟล์`);
  return updateWarehouse(tx, existing.id, input, actor);
}

/** Zone code → id, adding the ones this warehouse does not have yet. */
async function takeZones(tx: Tx, warehouseId: string, zones: NonNullable<PlanFile['zones']>, actor: string): Promise<Map<string, string>> {
  const ids = new Map<string, string>((await tx.query('SELECT code, id FROM zones WHERE warehouse_id = $1', [warehouseId])).rows.map((z) => [z.code, z.id]));
  for (const zone of zones) {
    const code = codeOf(zone?.code);
    if (!ids.has(code)) ids.set(code, (await addZone(tx, warehouseId, zone, actor)).id);
  }
  return ids;
}

/** Template code → id. One the company already has is used as it is, and must be the same as in the file. */
async function takeTemplates(tx: Tx, templates: TemplateInput[], actor: string): Promise<Map<string, string>> {
  const known = new Map((await listTemplates(tx)).map((t) => [t.code, t]));
  const profiles = await loadProfiles(tx);
  const ids = new Map([...known].map(([code, t]) => [code, t.id]));
  for (const input of templates) {
    const code = codeOf(input?.code);
    const current = known.get(code);
    if (!current) {
      ids.set(code, (await createTemplate(tx, input, actor)).id);
      continue;
    }
    if (shape(input) !== shape({ ...profiles.get(current.defaultProfileId), ...current })) {
      throw httpError(409, `มีแบบช่อง ${code} อยู่แล้ว แต่ขนาดหรือความจุไม่ตรงกับในไฟล์ เปลี่ยนรหัสแบบในไฟล์ก่อน`);
    }
  }
  return ids;
}

/** What makes two templates the same rack holding the same goods. */
const shape = (t: Omit<TemplateInput, 'code' | 'name' | 'capacityQty' | 'capacityUom'> & { capacityQty?: number | null; capacityUom?: string | null }) => JSON.stringify([
  t.rackType, t.bayWidthsMm, t.levelHeightsMm, t.depthMm, t.rows ?? 1, t.rowGapMm ?? 0,
  Number(t.capacityQty), codeOf(t.capacityUom), t.maxWeightKg == null ? null : Number(t.maxWeightKg), t.maxStackLayers ?? null,
]);

const codeOf = (v: unknown) => String(v ?? '').trim().toUpperCase();

function pick(ids: Map<string, string>, code: string | undefined, what: string): string {
  const id = ids.get(codeOf(code));
  if (!id) throw httpError(400, `ไม่พบ${what} ${codeOf(code) || '(ว่าง)'} ที่ผังในไฟล์อ้างถึง`);
  return id;
}

function list<T>(value: T[] | undefined, max: number, what: string): T[] {
  if (!Array.isArray(value) || value.some((v) => v === null || typeof v !== 'object')) throw httpError(400, `ไฟล์ผังไม่ครบ: ${what}`);
  if (value.length > max) throw httpError(400, `${what} เกิน ${max} รายการ`);
  return value;
}
