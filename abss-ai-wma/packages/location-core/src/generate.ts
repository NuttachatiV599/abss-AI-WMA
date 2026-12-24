// Rack × template × profiles → the locations that rack must have.
//
// Geometry (where a cell is, how big it is) comes from the template: bay widths, level heights, depth.
// Rules (capacity, weight, stack layers, location type) come from the cell's profile.
// A cell with several positions is cut along the depth for deep racks and along the width otherwise.

import { cellsOf } from './cells.ts';
import { formatCode, patternFor } from './code.ts';
import type { LocationProfile, LocationSpec, Rack, RackTemplate, RackType } from './types.ts';

const DEEP_RACKS: ReadonlySet<RackType> = new Set(['drive_in', 'drive_through', 'carton_flow']);

export interface GenerateInput {
  template: RackTemplate;
  rack: Rack;
  zoneCode: string;
  profiles: ReadonlyMap<string, LocationProfile>;
}

export function generateLocations({ template, rack, zoneCode, profiles }: GenerateInput): LocationSpec[] {
  assertTemplate(template);
  const deep = DEEP_RACKS.has(template.rackType);
  const out: LocationSpec[] = [];

  for (const cell of cellsOf(rack, template)) {
    const { bay, level } = cell;
    const override = template.cellOverrides.find((o) => o.bay === bay && o.level === level);
    const profileId = override?.profileId ?? template.defaultProfileId;
    const profile = profiles.get(profileId);
    if (!profile) throw new Error(`profile ${profileId} not found for bay ${bay} level ${level}`);

    const positions = override?.positions ?? template.positionsPerCell;
    const pattern = patternFor(template.locationCodePattern, positions);
    const bayNo = rack.bayStart + bay - 1;
    const rowNo = rack.rowNo + cell.row - 1;
    const slices = split(deep ? cell.depthMm : cell.widthMm, positions);

    slices.forEach(({ offset, size }, i) => {
      const pos = i + 1;
      out.push({
        rackId: rack.id,
        profileId,
        code: formatCode(pattern, { zone: zoneCode, row: rowNo, bay: bayNo, level, pos }),
        zoneCode,
        rowNo,
        bayNo,
        levelNo: level,
        positionNo: pos,
        locationType: profile.locationType,
        localXMm: cell.xMm + (deep ? 0 : offset),
        localYMm: cell.yMm + (deep ? offset : 0),
        localZMm: cell.zMm,
        widthMm: deep ? cell.widthMm : size,
        depthMm: deep ? size : cell.depthMm,
        heightMm: cell.heightMm,
        maxWeightKg: share(profile.maxWeightKg, positions),
        capacityQty: share(profile.capacityQty, positions),
        capacityUom: profile.capacityUom ?? null,
        maxStackLayers: profile.maxStackLayers ?? null,
        pickSequence: pickSequence(rowNo, bayNo, level, pos),
      });
    });
  }
  return out;
}

/** Serpentine walk: odd rows go up the bays, even rows come back down, so a picker never doubles back. */
export function pickSequence(row: number, bay: number, level: number, pos: number): number {
  const along = row % 2 === 1 ? bay : 100 - bay;
  return row * 1_000_000 + along * 10_000 + level * 100 + pos;
}

export function assertTemplate(t: RackTemplate): void {
  const fail = (msg: string) => { throw new RangeError(`template ${t.code}: ${msg}`); };
  if (t.bayWidthsMm.length !== t.bays) fail(`needs ${t.bays} bay widths, has ${t.bayWidthsMm.length}`);
  if (t.levelHeightsMm.length !== t.levels) fail(`needs ${t.levels} level heights, has ${t.levelHeightsMm.length}`);
  if (![...t.bayWidthsMm, ...t.levelHeightsMm, t.depthMm].every((n) => Number.isInteger(n) && n > 0)) {
    fail('sizes must be positive whole millimetres');
  }
  if (!Number.isInteger(t.rows) || t.rows < 1 || t.rows > 50) fail('rows must be 1–50');
  if (!Number.isInteger(t.rowGapMm) || t.rowGapMm < 0 || t.rowGapMm > 20_000) fail('row gap must be 0–20,000 mm');
  // Rack codes and floor codes both name one row; a real rack that is several rows deep is several racks.
  if (t.rows > 1 && t.rackType !== 'floor_bulk') fail('only floor blocks can have several rows');
  if (t.positionsPerCell < 1) fail('positionsPerCell must be at least 1');
  for (const o of t.cellOverrides) {
    if (o.bay < 1 || o.bay > t.bays || o.level < 1 || o.level > t.levels) fail(`override outside the rack: bay ${o.bay} level ${o.level}`);
    if (o.positions !== undefined && o.positions < 1) fail(`override positions must be at least 1`);
  }
}

/** Cuts a length into n whole-millimetre slices; the last slice takes the remainder so nothing is lost. */
export function split(length: number, n: number): { offset: number; size: number }[] {
  const base = Math.floor(length / n);
  return Array.from({ length: n }, (_, i) => ({
    offset: i * base,
    size: i === n - 1 ? length - base * (n - 1) : base,
  }));
}

function share(value: number | null | undefined, n: number): number | null {
  if (value === null || value === undefined) return null;
  return n === 1 ? value : Math.floor((value / n) * 1000) / 1000;
}
