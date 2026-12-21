// What must change in the database when a template is edited or a layout is published.
//
// Locations are matched by code, so a location keeps its id (and its stock and history) for as long as its
// code survives. The plan never deletes stock: a location that would disappear while holding stock is a
// conflict, and the caller must refuse the change until the stock is moved.

import type { LocationSpec, StoredLocation } from './types.ts';

/** Columns a site edit owns. Regeneration leaves them alone on customized locations. */
const SITE_OWNED = ['widthMm', 'depthMm', 'heightMm', 'maxWeightKg', 'capacityQty', 'capacityUom', 'maxStackLayers', 'profileId', 'locationType'] as const;
/** Columns regeneration always keeps in step with the template and the rack. */
const GENERATED = ['rackId', 'zoneCode', 'rowNo', 'bayNo', 'levelNo', 'positionNo', 'localXMm', 'localYMm', 'localZMm', 'pickSequence'] as const;

type Field = (typeof SITE_OWNED)[number] | (typeof GENERATED)[number];

export interface LocationUpdate {
  id: string;
  code: string;
  changes: Partial<Pick<LocationSpec, Field>>;
}

export interface Conflict {
  id: string;
  code: string;
  stockQty: number;
  reason: 'would_remove_stocked_location';
}

export interface RegenerationPlan {
  create: LocationSpec[];
  update: LocationUpdate[];
  retire: StoredLocation[];
  unchanged: number;
  conflicts: Conflict[];
  /** True when the plan can be applied without losing track of any stock. */
  ok: boolean;
}

/**
 * @param existing live locations (status ≠ retired) of the racks being regenerated
 * @param desired  what generateLocations() returns for those racks now
 */
export function planRegeneration(existing: readonly StoredLocation[], desired: readonly LocationSpec[]): RegenerationPlan {
  const wanted = new Map(desired.map((d) => [d.code, d]));
  const have = new Map(existing.filter((e) => e.subCode === null).map((e) => [e.code, e]));
  const plan: RegenerationPlan = { create: [], update: [], retire: [], unchanged: 0, conflicts: [], ok: true };

  for (const spec of desired) {
    const current = have.get(spec.code);
    if (!current) { plan.create.push(spec); continue; }
    const fields: readonly Field[] = current.isCustomized ? GENERATED : [...GENERATED, ...SITE_OWNED];
    const changes: Partial<Record<Field, unknown>> = {};
    for (const f of fields) if (current[f] !== spec[f]) changes[f] = spec[f];
    if (Object.keys(changes).length === 0) plan.unchanged++;
    else plan.update.push({ id: current.id, code: current.code, changes: changes as LocationUpdate['changes'] });
  }

  for (const loc of existing) {
    // A split child lives as long as its parent's code is still wanted.
    const ownCode = loc.subCode === null ? loc.code : loc.code.slice(0, -2);
    if (wanted.has(ownCode)) {
      if (loc.subCode !== null) plan.unchanged++;
      continue;
    }
    if (loc.stockQty > 0) {
      plan.conflicts.push({ id: loc.id, code: loc.code, stockQty: loc.stockQty, reason: 'would_remove_stocked_location' });
    } else {
      plan.retire.push(loc);
    }
  }

  plan.ok = plan.conflicts.length === 0;
  return plan;
}

/** Codes that collide across racks: two racks claiming the same row and bays. Run before publishing a layout. */
export function findDuplicateCodes(specs: readonly LocationSpec[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const s of specs) (seen.has(s.code) ? dup : seen).add(s.code);
  return [...dup].sort();
}
