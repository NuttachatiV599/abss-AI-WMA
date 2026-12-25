// Prints SQL that seeds the pilot site: tenant DEMO, warehouse BKK1, the 5.8 × 4.8 m can-stack area F1
// (9 cells × 100 cans) and one selective rack in zone A. Locations come from location-core, exactly as the
// API will make them.   Usage:  node scripts/seed-demo.ts | psql "$DATABASE_URL"

import { randomUUID } from 'node:crypto';
import { generateLocations } from '../packages/location-core/src/index.ts';
import type { LocationProfile, LocationSpec, Rack, RackTemplate } from '../packages/location-core/src/index.ts';

export const DEMO_TENANT = '00000000-0000-4000-8000-000000000001';
export const OTHER_TENANT = '00000000-0000-4000-8000-000000000002';

const sql: string[] = [];
const emit = (s: string) => sql.push(s);

type Value = string | number | boolean | null | undefined | number[] | object;
function lit(v: Value): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === 'number')) return `ARRAY[${v.join(',')}]::integer[]`;
  if (typeof v === 'object') return `${quote(JSON.stringify(v))}::jsonb`;
  return quote(v);
}
function quote(s: string): string { return `'${s.replace(/'/g, "''")}'`; }
function insert(table: string, row: Record<string, Value>): void {
  const cols = Object.keys(row);
  emit(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => lit(row[c])).join(', ')});`);
}
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

emit('\\o /dev/null');
emit('BEGIN;');
emit('SET search_path = awm, public;');
insert('tenants', { id: DEMO_TENANT, code: 'DEMO', name: 'ลูกค้านำร่อง (ปี๊บ 18 ลิตร)' });
insert('tenants', { id: OTHER_TENANT, code: 'OTHER', name: 'บริษัทอื่น (ทดสอบการแยกข้อมูล)' });
emit(`SELECT set_config('app.tenant_id', ${quote(DEMO_TENANT)}, true) \\gset`);

const warehouseId = randomUUID();
insert('warehouses', { id: warehouseId, code: 'BKK1', name: 'คลังนำร่อง', width_mm: 32_000, length_mm: 20_000, height_mm: 10_000, track_handling_units: true });

const zoneF1 = randomUUID();
const zoneA = randomUUID();
insert('zones', { id: zoneF1, warehouse_id: warehouseId, code: 'F1', name: 'ลานกองปี๊บ', zone_type: 'bulk' });
insert('zones', { id: zoneA, warehouse_id: warehouseId, code: 'A', name: 'ชั้นวางพาเลท', zone_type: 'storage' });

const canStack: LocationProfile = {
  id: randomUUID(), code: 'FLOOR-PIP100', storageMode: 'floor_block', widthMm: 1933, depthMm: 1600, heightMm: 1500,
  maxWeightKg: null, capacityQty: 100, capacityUom: 'CAN', maxStackLayers: 4, locationType: 'bulk',
};
const palletSlot: LocationProfile = {
  id: randomUUID(), code: 'PALLET-STD', storageMode: 'pallet_rack', widthMm: 2700, depthMm: 1100, heightMm: 1500,
  maxWeightKg: 1000, capacityQty: 1, capacityUom: 'PALLET', maxStackLayers: 1, locationType: 'reserve',
};
for (const p of [canStack, palletSlot]) {
  insert('location_profiles', {
    id: p.id, code: p.code, name: p.code === 'FLOOR-PIP100' ? 'ช่องกองปี๊บ 100 ใบ (5×5×4)' : 'ช่องพาเลทมาตรฐาน',
    storage_mode: p.storageMode, width_mm: p.widthMm, depth_mm: p.depthMm, height_mm: p.heightMm,
    max_weight_kg: p.maxWeightKg, capacity_qty: p.capacityQty, capacity_uom: p.capacityUom,
    max_stack_layers: p.maxStackLayers, location_type: p.locationType,
  });
}
const profiles = new Map([canStack, palletSlot].map((p) => [p.id, p]));

const floorRow: RackTemplate = {
  id: randomUUID(), code: 'FLOOR-3B', rackType: 'floor_bulk', bays: 3, levels: 1, rows: 1, rowGapMm: 0, positionsPerCell: 1,
  bayWidthsMm: [1933, 1933, 1934], levelHeightsMm: [1500], depthMm: 1600, defaultProfileId: canStack.id,
  cellOverrides: [], locationCodePattern: '{ZONE}-{ROW}-{BAY}',
};
const selective: RackTemplate = {
  id: randomUUID(), code: 'SEL-5L-10B', rackType: 'selective', bays: 10, levels: 5, rows: 1, rowGapMm: 0, positionsPerCell: 1,
  bayWidthsMm: Array(10).fill(2700), levelHeightsMm: Array(5).fill(1500), depthMm: 1100, defaultProfileId: palletSlot.id,
  cellOverrides: [], locationCodePattern: '{ZONE}-{ROW}-{BAY}-{LEVEL}',
};
for (const t of [floorRow, selective]) {
  insert('rack_templates', {
    id: t.id, code: t.code, name: t.code, rack_type: t.rackType, bays: t.bays, levels: t.levels, rows: t.rows, row_gap_mm: t.rowGapMm,
    positions_per_cell: t.positionsPerCell, bay_widths_mm: t.bayWidthsMm, level_heights_mm: t.levelHeightsMm,
    depth_mm: t.depthMm, default_profile_id: t.defaultProfileId, cell_overrides: t.cellOverrides,
    location_code_pattern: t.locationCodePattern,
  });
}

const layoutId = randomUUID();
insert('layouts', { id: layoutId, warehouse_id: warehouseId, version: 1, name: 'ผังเริ่มต้น', status: 'published', published_at: new Date().toISOString() });

const placed: { rack: Rack; template: RackTemplate; zoneId: string; zoneCode: string }[] = [
  ...[1, 2, 3].map((row) => ({
    rack: { id: randomUUID(), rowNo: row, bayStart: 1, posXMm: 2_000, posYMm: 2_000 + (row - 1) * 1_600, posZMm: 0, rotationDeg: 0 },
    template: floorRow, zoneId: zoneF1, zoneCode: 'F1',
  })),
  {
    rack: { id: randomUUID(), rowNo: 1, bayStart: 1, posXMm: 2_000, posYMm: 12_000, posZMm: 0, rotationDeg: 0 },
    template: selective, zoneId: zoneA, zoneCode: 'A',
  },
];

for (const { rack, template, zoneId, zoneCode } of placed) {
  insert('racks', {
    id: rack.id, layout_id: layoutId, zone_id: zoneId, template_id: template.id, row_no: rack.rowNo,
    bay_start: rack.bayStart, pos_x_mm: rack.posXMm, pos_y_mm: rack.posYMm, pos_z_mm: rack.posZMm, rotation_deg: rack.rotationDeg,
  });
  for (const spec of generateLocations({ template, rack, zoneCode, profiles })) {
    const row: Record<string, Value> = { warehouse_id: warehouseId };
    for (const [k, v] of Object.entries(spec) as [keyof LocationSpec, Value][]) row[snake(k)] = v;
    insert('locations', row);
  }
}

const productId = randomUUID();
insert('products', { id: productId, sku: 'PIP-18L', name: 'ปี๊บ 18 ลิตร', base_uom: 'CAN', width_mm: 235, depth_mm: 235, height_mm: 330, lot_control: true, expiry_control: true });
insert('product_uoms', { product_id: productId, uom: 'PALLET', factor_to_base: 100 });

const oilId = randomUUID();
insert('products', { id: oilId, sku: 'OIL-1L', name: 'น้ำมันพืช 1 ลิตร (ลัง 12 ขวด)', base_uom: 'PCS', lot_control: true, expiry_control: true });
insert('product_uoms', { product_id: oilId, uom: 'CASE', factor_to_base: 12 });
insert('product_uoms', { product_id: oilId, uom: 'PALLET', factor_to_base: 480 });

for (const name of ['Blue & White Logistics', 'สยาม นิปปอน แลบบอราทอรี่']) insert('carriers', { name });

// Opening stock, posted through the same function the app uses.
const receive = (sku: string, qty: number, uom: string, code: string, lot: string, expiry: string) =>
  emit(`SELECT post_stock_movement(${quote(warehouseId)}, 'receive', (SELECT id FROM products WHERE sku = ${quote(sku)}), ${qty}, ${quote(uom)},
         p_to_location => (SELECT id FROM locations WHERE code = ${quote(code)}), p_lot_no => ${quote(lot)},
         p_expiry_date => ${quote(expiry)}, p_ref_doc => 'OPENING', p_actor => 'seed');`);

const floorFill: [string, number, string][] = [
  ['F1-01-01', 100, 'L2611-01'], ['F1-01-02', 100, 'L2611-01'], ['F1-01-03', 63, 'L2611-02'],
  ['F1-02-01', 100, 'L2612-01'], ['F1-02-02', 40, 'L2612-01'], ['F1-02-03', 63, 'L2612-01'],
  ['F1-03-01', 100, 'L2612-02'], ['F1-03-02', 80, 'L2612-02'],
];
for (const [code, qty, lot] of floorFill) receive('PIP-18L', qty, 'CAN', code, lot, lot.endsWith('01') ? '2027-06-30' : '2027-09-30');

// Zone A: one pallet of oil in most lower cells, a few half pallets up high
for (let bay = 1; bay <= 10; bay++) {
  for (let level = 1; level <= 5; level++) {
    const k = (bay * 7 + level * 3) % 10;
    if (k < 3) continue;                                  // ~30% empty
    const code = `A-01-${String(bay).padStart(2, '0')}-0${level}`;
    const lot = `OIL-26${String(10 + (k % 3)).padStart(2, '0')}`;
    if (k < 5) receive('OIL-1L', 20, 'CASE', code, lot, '2027-03-31');  // 240 of 480 → partial
    else receive('OIL-1L', 1, 'PALLET', code, lot, '2027-03-31');
  }
}

emit('COMMIT;');
emit('\\o');
console.log(sql.join('\n'));
