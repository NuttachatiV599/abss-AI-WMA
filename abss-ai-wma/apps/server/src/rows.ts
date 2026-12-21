// Database rows ↔ location-core shapes. The only place that knows both spellings.

import type { LocationProfile, Rack, RackTemplate, StoredLocation, LocationSpec } from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';

export async function loadProfiles(tx: Tx): Promise<Map<string, LocationProfile>> {
  const { rows } = await tx.query('SELECT * FROM location_profiles');
  return new Map(rows.map((r) => [r.id, {
    id: r.id, code: r.code, storageMode: r.storage_mode, widthMm: r.width_mm, depthMm: r.depth_mm,
    heightMm: r.height_mm, maxWeightKg: r.max_weight_kg, capacityQty: r.capacity_qty, capacityUom: r.capacity_uom,
    maxStackLayers: r.max_stack_layers, locationType: r.location_type,
  }]));
}

export function toTemplate(r: Record<string, any>): RackTemplate {
  return {
    id: r.id, code: r.code, rackType: r.rack_type, bays: r.bays, levels: r.levels,
    positionsPerCell: r.positions_per_cell, bayWidthsMm: r.bay_widths_mm, levelHeightsMm: r.level_heights_mm,
    depthMm: r.depth_mm, defaultProfileId: r.default_profile_id, cellOverrides: r.cell_overrides,
    locationCodePattern: r.location_code_pattern,
  };
}

export function toRack(r: Record<string, any>): Rack {
  return {
    id: r.id, rowNo: r.row_no, bayStart: r.bay_start, posXMm: r.pos_x_mm, posYMm: r.pos_y_mm,
    posZMm: r.pos_z_mm, rotationDeg: r.rotation_deg,
  };
}

/** Live locations of the given racks, with the stock they hold. */
export async function loadStoredLocations(tx: Tx, rackIds: string[]): Promise<StoredLocation[]> {
  const { rows } = await tx.query(
    `SELECT l.*, coalesce((SELECT sum(qty) FROM inventory i WHERE i.location_id = l.id), 0) AS stock_qty
       FROM locations l WHERE l.rack_id = ANY($1) AND l.status <> 'retired'`, [rackIds]);
  return rows.map(toStored);
}

export async function loadStoredLocation(tx: Tx, id: string): Promise<StoredLocation | null> {
  const { rows } = await tx.query(
    `SELECT l.*, coalesce((SELECT sum(qty) FROM inventory i WHERE i.location_id = l.id), 0) AS stock_qty
       FROM locations l WHERE l.id = $1`, [id]);
  return rows[0] ? toStored(rows[0]) : null;
}

function toStored(r: Record<string, any>): StoredLocation {
  return {
    id: r.id, rackId: r.rack_id, profileId: r.profile_id, code: r.code, zoneCode: r.zone_code, rowNo: r.row_no,
    bayNo: r.bay_no, levelNo: r.level_no, positionNo: r.position_no, locationType: r.location_type,
    localXMm: r.local_x_mm, localYMm: r.local_y_mm, localZMm: r.local_z_mm, widthMm: r.width_mm,
    depthMm: r.depth_mm, heightMm: r.height_mm, maxWeightKg: r.max_weight_kg, capacityQty: r.capacity_qty,
    capacityUom: r.capacity_uom, maxStackLayers: r.max_stack_layers, pickSequence: r.pick_sequence,
    status: r.status, isCustomized: r.is_customized, subCode: r.sub_code?.trim() || null,
    parentLocationId: r.parent_location_id, stockQty: Number(r.stock_qty),
  };
}

const COLUMN: Record<string, string> = {
  rackId: 'rack_id', profileId: 'profile_id', code: 'code', zoneCode: 'zone_code', rowNo: 'row_no', bayNo: 'bay_no',
  levelNo: 'level_no', positionNo: 'position_no', locationType: 'location_type', localXMm: 'local_x_mm',
  localYMm: 'local_y_mm', localZMm: 'local_z_mm', widthMm: 'width_mm', depthMm: 'depth_mm', heightMm: 'height_mm',
  maxWeightKg: 'max_weight_kg', capacityQty: 'capacity_qty', capacityUom: 'capacity_uom',
  maxStackLayers: 'max_stack_layers', pickSequence: 'pick_sequence', status: 'status', isCustomized: 'is_customized',
  subCode: 'sub_code', parentLocationId: 'parent_location_id',
};

export async function insertLocation(tx: Tx, warehouseId: string, spec: LocationSpec & { subCode?: string; parentLocationId?: string }): Promise<string> {
  const entries = Object.entries(spec).filter(([k]) => k in COLUMN);
  const cols = ['warehouse_id', ...entries.map(([k]) => COLUMN[k])];
  const values = [warehouseId, ...entries.map(([, v]) => v)];
  const { rows } = await tx.query(
    `INSERT INTO locations (${cols.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, values);
  return rows[0].id;
}

export async function updateLocation(tx: Tx, id: string, changes: Record<string, unknown>): Promise<void> {
  const entries = Object.entries(changes).filter(([k]) => k in COLUMN);
  if (entries.length === 0) return;
  const sets = entries.map(([k], i) => `${COLUMN[k]} = $${i + 2}`);
  await tx.query(`UPDATE locations SET ${sets.join(', ')} WHERE id = $1`, [id, ...entries.map(([, v]) => v)]);
}

export async function audit(tx: Tx, entity: string, entityId: string, action: string, before: unknown, after: unknown, actor = 'web'): Promise<void> {
  await tx.query('INSERT INTO audit_log (entity, entity_id, action, before, after, actor) VALUES ($1, $2, $3, $4, $5, $6)',
    [entity, entityId, action, JSON.stringify(before ?? null), JSON.stringify(after ?? null), actor]);
}
