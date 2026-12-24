// Shapes shared by every module. Field names mirror the SQL columns in camelCase.
// Units: millimetres and kilograms.

export type RackType =
  | 'selective' | 'drive_in' | 'drive_through' | 'carton_flow'
  | 'shelving' | 'cantilever' | 'mezzanine' | 'floor_bulk';

export type LocationType = 'pick_face' | 'reserve' | 'bulk' | 'staging' | 'dock';
export type LocationStatus = 'active' | 'blocked' | 'damaged' | 'split' | 'merged' | 'retired';

/** A reusable cell size and its capacity rules (table location_profiles). */
export interface LocationProfile {
  id: string;
  code: string;
  storageMode: 'pallet_rack' | 'floor_block' | 'bin' | 'shelf' | 'cantilever' | 'deep_lane';
  widthMm: number;
  depthMm: number;
  heightMm: number;
  maxWeightKg?: number | null;
  capacityQty?: number | null;
  capacityUom?: string | null;
  maxStackLayers?: number | null;
  locationType: LocationType;
}

/** One cell that differs from the template default. */
export interface CellOverride {
  bay: number;          // 1-based, within the template
  level: number;        // 1-based
  profileId?: string;
  positions?: number;   // e.g. 2 pallets in this cell only
}

/** Table rack_templates. */
export interface RackTemplate {
  id: string;
  code: string;
  rackType: RackType;
  bays: number;
  levels: number;
  /** Rows one behind the other, each with the next row number. More than 1 only on the floor (floor_bulk). */
  rows: number;
  /** Walkway between two rows. */
  rowGapMm: number;
  positionsPerCell: number;
  bayWidthsMm: number[];
  levelHeightsMm: number[];
  /** Depth of one row. */
  depthMm: number;
  defaultProfileId: string;
  cellOverrides: CellOverride[];
  locationCodePattern: string;
}

/** Cells as "row.bay.level" within the template: all but these, or only these. */
export interface CellFilter {
  mode: 'except' | 'only';
  cells: string[];
}

/** Table racks: one rack placed on the floor plan. A template of several rows takes rowNo, rowNo + 1, … */
export interface Rack {
  id: string;
  rowNo: number;
  bayStart: number;
  posXMm: number;
  posYMm: number;
  posZMm: number;
  rotationDeg: number;
  /** Null or missing: every cell of the template. */
  cellFilter?: CellFilter | null;
}

/** A location the generator wants to exist. */
export interface LocationSpec {
  rackId: string;
  profileId: string;
  code: string;
  zoneCode: string;
  rowNo: number;
  bayNo: number;
  levelNo: number;
  positionNo: number;
  locationType: LocationType;
  localXMm: number;
  localYMm: number;
  localZMm: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  maxWeightKg: number | null;
  capacityQty: number | null;
  capacityUom: string | null;
  maxStackLayers: number | null;
  pickSequence: number;
}

/** A location row as stored, plus how much stock sits in it. */
export interface StoredLocation extends LocationSpec {
  id: string;
  status: LocationStatus;
  isCustomized: boolean;
  subCode: string | null;
  parentLocationId: string | null;
  stockQty: number;
}
