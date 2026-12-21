// Site edits: resize, split and merge cells on the floor, as the team finds the real space.
// Every edit is allowed only on an empty, active location, so stock never ends up in a cell that changed shape.
// Each function returns the rows to write; the caller writes them in one transaction and an audit_log row.

import type { LocationSpec, StoredLocation } from './types.ts';
import { split } from './generate.ts';

export class SiteEditError extends Error {}

type SizeEdit = Partial<Pick<LocationSpec, 'widthMm' | 'depthMm' | 'heightMm' | 'maxWeightKg' | 'capacityQty' | 'capacityUom' | 'maxStackLayers'>>;

/** Change one cell's size or capacity. The cell keeps the edit when its template changes later. */
export function resizeLocation(loc: StoredLocation, edit: SizeEdit): { id: string; changes: SizeEdit & { isCustomized: true } } {
  for (const k of ['widthMm', 'depthMm', 'heightMm'] as const) {
    const v = edit[k];
    if (v !== undefined && !(Number.isInteger(v) && v > 0)) throw new SiteEditError(`${k} must be a positive whole number`);
  }
  if (edit.capacityQty != null && edit.capacityQty <= 0) throw new SiteEditError('capacityQty must be > 0');
  if (loc.status !== 'active' && loc.status !== 'blocked') throw new SiteEditError(`${loc.code} is ${loc.status}`);
  return { id: loc.id, changes: { ...edit, isCustomized: true } };
}

export interface SplitResult {
  parent: { id: string; changes: { status: 'split' } };
  children: (LocationSpec & { subCode: string; parentLocationId: string })[];
}

/** F1-02-03 → F1-02-03-A, F1-02-03-B … cut along the width (default) or the depth. */
export function splitLocation(loc: StoredLocation, count: number, axis: 'width' | 'depth' = 'width'): SplitResult {
  assertEditable(loc);
  if (!Number.isInteger(count) || count < 2 || count > 26) throw new SiteEditError('split into 2–26 parts');
  const length = axis === 'width' ? loc.widthMm : loc.depthMm;
  if (length < count) throw new SiteEditError(`${loc.code} is too small to split into ${count}`);

  const children = split(length, count).map(({ offset, size }, i) => {
    const subCode = String.fromCharCode(65 + i);
    const ratio = size / length;
    return {
      ...stripStored(loc),
      code: `${loc.code}-${subCode}`,
      subCode,
      parentLocationId: loc.id,
      localXMm: loc.localXMm + (axis === 'width' ? offset : 0),
      localYMm: loc.localYMm + (axis === 'depth' ? offset : 0),
      widthMm: axis === 'width' ? size : loc.widthMm,
      depthMm: axis === 'depth' ? size : loc.depthMm,
      capacityQty: loc.capacityQty === null ? null : floor3(loc.capacityQty * ratio), // 1 pallet → 0.5 + 0.5
      maxWeightKg: loc.maxWeightKg === null ? null : floor3(loc.maxWeightKg * ratio),
    };
  });
  return { parent: { id: loc.id, changes: { status: 'split' } }, children };
}

/** Undo a split: the parent comes back, the children retire. */
export function unsplitLocation(parent: StoredLocation, children: readonly StoredLocation[]) {
  if (parent.status !== 'split') throw new SiteEditError(`${parent.code} is not split`);
  for (const c of children) {
    if (c.parentLocationId !== parent.id) throw new SiteEditError(`${c.code} does not belong to ${parent.code}`);
    if (c.stockQty > 0) throw new SiteEditError(`${c.code} still holds stock`);
  }
  return {
    parent: { id: parent.id, changes: { status: 'active' as const } },
    retire: children.map((c) => c.id),
  };
}

/**
 * Join two side-by-side cells into one. The left cell grows and keeps its code; the right cell is marked
 * 'merged' (not retired) so template regeneration does not bring it back.
 */
export function mergeLocations(a: StoredLocation, b: StoredLocation) {
  assertEditable(a);
  assertEditable(b);
  const [left, right] = a.localXMm <= b.localXMm ? [a, b] : [b, a];
  const sameLine = left.rackId === right.rackId && left.levelNo === right.levelNo
    && left.localYMm === right.localYMm && left.depthMm === right.depthMm;
  if (!sameLine || left.localXMm + left.widthMm !== right.localXMm) {
    throw new SiteEditError(`${left.code} and ${right.code} are not side by side`);
  }
  return {
    keep: {
      id: left.id,
      changes: {
        widthMm: left.widthMm + right.widthMm,
        capacityQty: sum(left.capacityQty, right.capacityQty),
        maxWeightKg: sum(left.maxWeightKg, right.maxWeightKg),
        isCustomized: true as const,
      },
    },
    absorbed: { id: right.id, changes: { status: 'merged' as const, parentLocationId: left.id } },
  };
}

function assertEditable(loc: StoredLocation): void {
  if (loc.status !== 'active') throw new SiteEditError(`${loc.code} is ${loc.status}`);
  if (loc.stockQty > 0) throw new SiteEditError(`${loc.code} still holds stock: move it first`);
}

function stripStored(loc: StoredLocation): LocationSpec {
  const { id: _id, status: _s, isCustomized: _c, subCode: _sub, parentLocationId: _p, stockQty: _q, ...spec } = loc;
  return spec;
}

function floor3(n: number): number {
  return Math.floor(n * 1000) / 1000;
}

function sum(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}
