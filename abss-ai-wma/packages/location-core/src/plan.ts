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

  // A cell merged into a neighbour that goes away has nothing left to be part of: it starts again on its own.
  const restarted = new Set<StoredLocation>();
  const byId = new Map(existing.map((e) => [e.id, e]));
  for (const loc of have.values()) {
    const keeper = loc.status === 'merged' && loc.parentLocationId ? byId.get(loc.parentLocationId) : undefined;
    if (keeper && !wanted.has(keeper.code) && wanted.has(loc.code)) {
      have.delete(loc.code);
      restarted.add(loc);
    }
  }
  plan.retire.push(...restarted);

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
    // A split child lives as long as its parent's code is still wanted, and goes where the parent goes.
    if (restarted.has(loc)) continue;
    const spec = wanted.get(codeWithoutSub(loc));
    if (spec) {
      if (loc.subCode === null) continue;
      const parent = have.get(spec.code);
      const changes = parent ? followParent(loc, parent, spec) : {};
      if (Object.keys(changes).length === 0) plan.unchanged++;
      else plan.update.push({ id: loc.id, code: loc.code, changes });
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

/** Whether a cell is just what its template makes it, so it no longer has to be kept apart as edited on site. */
export function isAsGenerated(loc: LocationSpec, spec: LocationSpec): boolean {
  return SITE_OWNED.every((f) => loc[f] === spec[f]);
}

/** F1-02-03-A → F1-02-03: the code the generator knows a cell by. */
export function codeWithoutSub(loc: Pick<StoredLocation, 'code' | 'subCode'>): string {
  return loc.subCode === null ? loc.code : loc.code.slice(0, -2);
}

function followParent(child: StoredLocation, parent: StoredLocation, spec: LocationSpec): LocationUpdate['changes'] {
  const changes: LocationUpdate['changes'] = {};
  if (child.rackId !== spec.rackId) changes.rackId = spec.rackId;
  for (const f of ['localXMm', 'localYMm', 'localZMm'] as const) {
    if (spec[f] !== parent[f]) changes[f] = child[f] + spec[f] - parent[f];
  }
  return changes;
}

/** Codes that collide across racks: two racks claiming the same row and bays. Run before publishing a layout. */
export function findDuplicateCodes(specs: readonly LocationSpec[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const s of specs) (seen.has(s.code) ? dup : seen).add(s.code);
  return [...dup].sort();
}
