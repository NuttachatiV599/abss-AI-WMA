// Templates made on site: "a rack of this size, holding this much per cell", from one form in the Layout Editor.
// Each brings its own location profile, so its capacity never changes under another template.

import { FLOOR_PATTERN, RACK_PATTERN, assertTemplate, type RackTemplate } from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { audit, toTemplate } from './rows.ts';

const KINDS = {
  floor_bulk: { storageMode: 'floor_block', locationType: 'bulk', pattern: FLOOR_PATTERN },
  selective: { storageMode: 'pallet_rack', locationType: 'reserve', pattern: RACK_PATTERN },
  shelving: { storageMode: 'shelf', locationType: 'pick_face', pattern: RACK_PATTERN },
} as const;

export interface TemplateInput {
  code?: string; name?: string; rackType?: string;
  bayWidthsMm?: number[]; levelHeightsMm?: number[]; depthMm?: number; rows?: number; rowGapMm?: number;
  capacityQty?: number; capacityUom?: string; maxWeightKg?: number | null; maxStackLayers?: number | null;
}

/** Templates as the editor shows them. `deletable`: the company's own, and in no layout, old versions included. */
export async function listTemplates(tx: Tx, id: string | null = null) {
  const { rows } = await tx.query(
    `SELECT t.*, t.tenant_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM racks r WHERE r.template_id = t.id) AS deletable
       FROM rack_templates t WHERE $1::uuid IS NULL OR t.id = $1 ORDER BY t.code`, [id]);
  return rows.map((r) => ({ ...toTemplate(r), name: r.name as string, deletable: r.deletable as boolean }));
}

export async function createTemplate(tx: Tx, input: TemplateInput, actor: string) {
  const code = String(input.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(code)) throw httpError(400, 'รหัสแบบ 2-30 ตัว ใช้ A-Z, 0-9 และขีดกลาง');
  const name = String(input.name ?? '').trim() || code;
  if (name.length > 120) throw httpError(400, 'ชื่อแบบยาวเกิน 120 ตัวอักษร');
  if (!Object.hasOwn(KINDS, input.rackType ?? '')) throw httpError(400, 'เลือกประเภทแบบช่อง');
  const rackType = input.rackType as keyof typeof KINDS;
  const kind = KINDS[rackType];
  const bayWidthsMm = sizes(input.bayWidthsMm, 99, 'ความกว้างช่อง');
  const levelHeightsMm = sizes(input.levelHeightsMm, 20, 'ความสูงชั้น');
  const [depthMm] = sizes([input.depthMm as number], 1, 'ความลึก');
  // Floor codes have no level, so two levels would print the same label.
  if (rackType === 'floor_bulk' && levelHeightsMm.length > 1) throw httpError(400, 'กองพื้นมีได้ 1 ชั้น (จำนวนชั้นที่ซ้อนให้ใส่ใน "ซ้อนได้กี่ชั้น")');
  const rows = input.rows ?? 1;
  const rowGapMm = input.rowGapMm ?? 0;
  assertRows(rackType, rows, rowGapMm);
  const capacityQty = amount(input.capacityQty, 'ความจุต่อช่อง');
  const capacityUom = String(input.capacityUom ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,12}$/.test(capacityUom)) throw httpError(400, 'ใส่หน่วยความจุ เช่น CAN, PALLET');
  const maxWeightKg = input.maxWeightKg == null ? null : amount(input.maxWeightKg, 'น้ำหนักที่รับได้');
  const maxStackLayers = input.maxStackLayers ?? null;
  if (maxStackLayers !== null && !(Number.isInteger(maxStackLayers) && maxStackLayers >= 1 && maxStackLayers <= 99)) {
    throw httpError(400, 'จำนวนชั้นที่ซ้อนได้ต้องเป็น 1-99');
  }

  const profileId = (await tx.query(
    `INSERT INTO location_profiles (code, name, storage_mode, width_mm, depth_mm, height_mm, max_weight_kg, capacity_qty, capacity_uom, max_stack_layers, location_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [code, name, kind.storageMode, bayWidthsMm[0], depthMm, levelHeightsMm[0], maxWeightKg, capacityQty, capacityUom, maxStackLayers, kind.locationType])).rows[0].id;
  const template: Omit<RackTemplate, 'id'> = {
    code, rackType, bays: bayWidthsMm.length, levels: levelHeightsMm.length, rows, rowGapMm, positionsPerCell: 1,
    bayWidthsMm, levelHeightsMm, depthMm, defaultProfileId: profileId, cellOverrides: [], locationCodePattern: kind.pattern,
  };
  assertTemplate({ ...template, id: '' });
  const id = (await tx.query(
    `INSERT INTO rack_templates (code, name, rack_type, bays, levels, bay_widths_mm, level_heights_mm, depth_mm, rows, row_gap_mm, default_profile_id, location_code_pattern)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [code, name, rackType, template.bays, template.levels, bayWidthsMm, levelHeightsMm, depthMm, rows, rowGapMm, profileId, kind.pattern])).rows[0].id;
  await audit(tx, 'rack_template', id, 'create', null, { ...template, name, capacityQty, capacityUom, maxWeightKg, maxStackLayers }, actor);
  return (await listTemplates(tx, id))[0];
}

/** Only a template no layout has ever used: placed ones are part of the warehouse's history. */
export async function deleteTemplate(tx: Tx, id: string, actor: string) {
  const [template] = await listTemplates(tx, id);
  if (!template) throw httpError(404, 'ไม่พบแบบช่องนี้');
  if (!template.deletable) throw httpError(409, 'แบบช่องนี้ถูกใช้ในผังแล้ว ลบไม่ได้');
  await tx.query('DELETE FROM rack_templates WHERE id = $1', [id]);
  // the profile createTemplate() made with it, unless something else has started using it
  await tx.query(
    `DELETE FROM location_profiles p WHERE p.id = $1 AND p.code = $2
        AND NOT EXISTS (SELECT 1 FROM rack_templates t WHERE t.default_profile_id = p.id OR t.cell_overrides::text LIKE '%' || p.id || '%')
        AND NOT EXISTS (SELECT 1 FROM locations l WHERE l.profile_id = p.id)`, [template.defaultProfileId, template.code]);
  await audit(tx, 'rack_template', id, 'delete', template, null, actor);
  return { ok: true };
}

export function assertRows(rackType: string, rows: number, rowGapMm: number): void {
  if (!Number.isInteger(rows) || rows < 1 || rows > 50) throw httpError(400, 'จำนวนแถวต้องเป็น 1-50');
  if (!Number.isInteger(rowGapMm) || rowGapMm < 0 || rowGapMm > 20_000) throw httpError(400, 'ระยะห่างระหว่างแถวต้องเป็น 0-20,000 มม.');
  if (rows > 1 && rackType !== 'floor_bulk') throw httpError(400, 'หลายแถวในแบบเดียวใช้ได้กับกองพื้นเท่านั้น');
}

function sizes(list: number[] | undefined, max: number, what: string): number[] {
  if (!Array.isArray(list) || list.length < 1 || list.length > max) throw httpError(400, `${what}ต้องมี 1-${max} ค่า`);
  if (!list.every((n) => Number.isInteger(n) && n >= 1 && n <= 100_000)) throw httpError(400, `${what}ต้องเป็นจำนวนเต็ม 1-100,000 มม.`);
  return list;
}

function amount(v: number | undefined, what: string): number {
  if (typeof v !== 'number' || !(v >= 0.001 && v <= 10_000_000)) throw httpError(400, `${what}ต้องมากกว่า 0`);
  return v;
}
