// The pilot site: floor stacks of 18 L cans in zone F1, plus a standard selective rack in zone A.
import type { LocationProfile, Rack, RackTemplate, StoredLocation, LocationSpec } from '../src/types.ts';

export const canStack: LocationProfile = {
  id: 'p-can100', code: 'FLOOR-PIP100', storageMode: 'floor_block',
  widthMm: 1933, depthMm: 1600, heightMm: 1500,
  maxWeightKg: null, capacityQty: 100, capacityUom: 'CAN', maxStackLayers: 4, locationType: 'bulk',
};

export const palletSlot: LocationProfile = {
  id: 'p-pallet', code: 'PALLET-STD', storageMode: 'pallet_rack',
  widthMm: 1350, depthMm: 1100, heightMm: 1500,
  maxWeightKg: 1000, capacityQty: 1, capacityUom: 'PALLET', maxStackLayers: 1, locationType: 'reserve',
};

export const bin: LocationProfile = {
  id: 'p-bin', code: 'BIN-S', storageMode: 'bin',
  widthMm: 400, depthMm: 600, heightMm: 300,
  maxWeightKg: 20, capacityQty: 40, capacityUom: 'PCS', maxStackLayers: null, locationType: 'pick_face',
};

export const profiles = new Map([canStack, palletSlot, bin].map((p) => [p.id, p]));

/** 5.8 m area cut into three bays (one floor row); three of these rows make the 5.8 × 4.8 m F1 area. */
export const floorRow: RackTemplate = {
  id: 't-floor3', code: 'FLOOR-3B', rackType: 'floor_bulk',
  bays: 3, levels: 1, rows: 1, rowGapMm: 0, positionsPerCell: 1,
  bayWidthsMm: [1933, 1933, 1934], levelHeightsMm: [1500], depthMm: 1600,
  defaultProfileId: canStack.id, cellOverrides: [], locationCodePattern: '{ZONE}-{ROW}-{BAY}',
};

export const selective: RackTemplate = {
  id: 't-sel', code: 'SEL-5L-10B', rackType: 'selective',
  bays: 10, levels: 5, rows: 1, rowGapMm: 0, positionsPerCell: 1,
  bayWidthsMm: Array(10).fill(2700), levelHeightsMm: Array(5).fill(1500), depthMm: 1100,
  defaultProfileId: palletSlot.id, cellOverrides: [], locationCodePattern: '{ZONE}-{ROW}-{BAY}-{LEVEL}',
};

export function rack(id: string, rowNo: number, over: Partial<Rack> = {}): Rack {
  return { id, rowNo, bayStart: 1, posXMm: 0, posYMm: 0, posZMm: 0, rotationDeg: 0, ...over };
}

let n = 0;
export function stored(spec: LocationSpec, over: Partial<StoredLocation> = {}): StoredLocation {
  return {
    ...spec, id: `loc-${++n}`, status: 'active', isCustomized: false,
    subCode: null, parentLocationId: null, stockQty: 0, ...over,
  };
}
