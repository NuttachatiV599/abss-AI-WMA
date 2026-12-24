// Site edits: resize, split and merge cells on the floor, as the team finds the real space.
// Splitting and merging need empty, active cells, so stock never ends up in a cell that is no longer there.
// A cell with goods in it can be resized, but never to hold less than what is in it.
// Each function returns the rows to write; the caller writes them in one transaction and an audit_log row.

import type { LocationSpec, StoredLocation } from './types.ts';
import { split } from './generate.ts';
import { codeWithoutSub } from './plan.ts';

export class SiteEditError extends Error {}

const SIZES = ['widthMm', 'depthMm', 'heightMm'] as const;
const LOCAL = { widthMm: 'localXMm', depthMm: 'localYMm', heightMm: 'localZMm' } as const;
type Size = Pick<LocationSpec, (typeof SIZES)[number]>;
type SizeEdit = Partial<Size & Pick<LocationSpec, 'maxWeightKg' | 'capacityQty' | 'capacityUom' | 'maxStackLayers'>>;

/** Cells that take up space: not split up, not part of another cell, not gone. */
export const isStanding = (loc: Pick<StoredLocation, 'status'>): boolean => !['split', 'merged', 'retired'].includes(loc.status);

/**
 * What a part of a cell holds, in proportion to its size. Within 5% of a whole number counts as that number, because
 * 100 cans over 966 of 1,933 mm are 50, not 49.97, and a pallet place that lost 5 cm still takes a pallet.
 * A few big units further off are rounded down: 2.5 pallets are 2. Less than one whole stays a fraction (half a pallet).
 */
export function shareOf(capacity: number, ratio: number): number {
  const exact = capacity * ratio;
  const whole = Math.round(exact);
  if (whole >= 1 && Math.abs(exact - whole) <= exact * 0.05) return whole;
  return exact >= 1 ? Math.floor(exact) : Math.max(0.001, round3(exact));
}

/** The capacity a cell would have at another size, going by volume. */
export function capacityAt(loc: StoredLocation, size: Partial<Size>): number | null {
  if (loc.capacityQty === null) return null;
  const ratio = SIZES.reduce((r, k) => r * ((size[k] ?? loc[k]) / loc[k]), 1);
  return ratio === 1 ? loc.capacityQty : shareOf(loc.capacityQty, ratio);
}

/** Change one cell's size or capacity. The cell keeps the edit when its template changes later. */
export function resizeLocation(loc: StoredLocation, edit: SizeEdit): { id: string; changes: SizeEdit & { isCustomized: true } } {
  for (const k of SIZES) {
    const v = edit[k];
    if (v !== undefined && !(Number.isInteger(v) && v > 0)) throw new SiteEditError(`${k} must be a positive whole number`);
  }
  if (edit.capacityQty != null && !(edit.capacityQty > 0)) throw new SiteEditError('capacityQty must be > 0');
  if (loc.status !== 'active' && loc.status !== 'blocked') throw new SiteEditError(`${loc.code} is ${loc.status}`);
  return { id: loc.id, changes: { ...edit, isCustomized: true } };
}

/**
 * Whether a cell can grow to `size` where it stands: its left front corner stays, and it may not run into another
 * cell of the rack or past `limit` (the far corner of the rack, in the rack's own frame).
 */
export function assertRoomToGrow(loc: StoredLocation, size: Partial<Size>, cells: readonly StoredLocation[], limit: Size): void {
  const grown = { ...loc, ...size };
  for (const k of SIZES) {
    if (grown[k] > loc[k] && grown[LOCAL[k]] + grown[k] > limit[k]) {
      throw new SiteEditError(`${loc.code} would leave its rack: ${k} can be at most ${limit[k] - loc[LOCAL[k]]}`);
    }
  }
  const hit = cells.find((c) => c.id !== loc.id && isStanding(c) && shareSpace(grown, c) && !shareSpace(loc, c));
  if (hit) throw new SiteEditError(`${loc.code} would run into ${hit.code}`);
}

export interface SplitPart { sizeMm: number; capacityQty?: number | null }
export interface SplitResult {
  parent: { id: string; changes: { status: 'split' } };
  children: (LocationSpec & { subCode: string; parentLocationId: string })[];
}

/** F1-02-03 → F1-02-03-A, F1-02-03-B … cut along the width (default) or the depth, evenly or into the given parts. */
export function splitLocation(loc: StoredLocation, cut: number | readonly SplitPart[], axis: 'width' | 'depth' = 'width'): SplitResult {
  assertEditable(loc);
  if (loc.subCode !== null) throw new SiteEditError(`${loc.code} is part of a split cell`); // a code has room for one letter
  const count = typeof cut === 'number' ? cut : cut.length;
  if (!Number.isInteger(count) || count < 2 || count > 26) throw new SiteEditError('split into 2–26 parts');
  const length = axis === 'width' ? loc.widthMm : loc.depthMm;
  if (length < count) throw new SiteEditError(`${loc.code} is too small to split into ${count}`);
  const parts: readonly SplitPart[] = typeof cut === 'number' ? split(length, cut).map((p) => ({ sizeMm: p.size })) : cut;
  if (!parts.every((p) => Number.isInteger(p.sizeMm) && p.sizeMm > 0 && (p.capacityQty == null || p.capacityQty > 0))) {
    throw new SiteEditError('every part needs a size and a capacity above 0');
  }
  if (parts.reduce((sum, p) => sum + p.sizeMm, 0) !== length) throw new SiteEditError(`the parts must add up to ${length} mm`);

  let offset = 0;
  let left = loc.capacityQty ?? 0; // rounded shares together never hold more than the cell did
  const children = parts.map(({ sizeMm, capacityQty }, i) => {
    const subCode = String.fromCharCode(65 + i);
    const ratio = sizeMm / length;
    const share = loc.capacityQty === null ? null : Math.max(0.001, Math.min(shareOf(loc.capacityQty, ratio), left));
    left = round3(left - (share ?? 0));
    const at = offset;
    offset += sizeMm;
    return {
      ...stripStored(loc),
      code: `${loc.code}-${subCode}`,
      subCode,
      parentLocationId: loc.id,
      localXMm: loc.localXMm + (axis === 'width' ? at : 0),
      localYMm: loc.localYMm + (axis === 'depth' ? at : 0),
      widthMm: axis === 'width' ? sizeMm : loc.widthMm,
      depthMm: axis === 'depth' ? sizeMm : loc.depthMm,
      capacityQty: capacityQty ?? share,
      maxWeightKg: loc.maxWeightKg === null ? null : Math.floor(loc.maxWeightKg * ratio * 100) / 100,
    };
  });
  return { parent: { id: loc.id, changes: { status: 'split' } }, children };
}

/** The live parts of a split cell, also those that were merged into another part. */
export const partsOf = (parent: StoredLocation, cells: readonly StoredLocation[]): StoredLocation[] =>
  cells.filter((c) => c.subCode !== null && codeWithoutSub(c) === parent.code);

/** Undo a split: the parent comes back, the children retire. */
export function unsplitLocation(parent: StoredLocation, children: readonly StoredLocation[]) {
  if (parent.status !== 'split') throw new SiteEditError(`${parent.code} is not split`);
  for (const c of children) {
    if (c.subCode === null || codeWithoutSub(c) !== parent.code) throw new SiteEditError(`${c.code} does not belong to ${parent.code}`);
    if (c.status !== 'merged') assertEditable(c);
  }
  return {
    parent: { id: parent.id, changes: { status: 'active' as const } },
    retire: children.map((c) => c.id),
  };
}

/**
 * Join two cells that touch, side by side or one behind the other, into one. The first cell grows and keeps its code;
 * the other is marked 'merged' (not retired) so template regeneration does not bring it back.
 */
export function mergeLocations(a: StoredLocation, b: StoredLocation) {
  assertEditable(a);
  assertEditable(b);
  const along = (['widthMm', 'depthMm'] as const).find((k) => touch(a, b, k));
  if (!along) throw new SiteEditError(`${a.code} and ${b.code} are not side by side`);
  // A part joins only parts of the same cell: when that cell is put back together, its space must be its own.
  if ((a.subCode !== null || b.subCode !== null) && codeWithoutSub(a) !== codeWithoutSub(b)) {
    throw new SiteEditError(`${a.code} and ${b.code} are not parts of one cell`);
  }
  if (a.capacityUom !== b.capacityUom) throw new SiteEditError(`${a.code} and ${b.code} count in different units`);
  const [keep, absorbed] = a[LOCAL[along]] <= b[LOCAL[along]] ? [a, b] : [b, a];
  return {
    keep: {
      id: keep.id,
      changes: {
        [along]: keep[along] + absorbed[along],
        capacityQty: sum(keep.capacityQty, absorbed.capacityQty),
        maxWeightKg: sum(keep.maxWeightKg, absorbed.maxWeightKg),
        isCustomized: true as const,
      } as Partial<Size> & { capacityQty: number | null; maxWeightKg: number | null; isCustomized: true },
    },
    absorbed: { id: absorbed.id, changes: { status: 'merged' as const, parentLocationId: keep.id } },
  };
}

/** Undo merges: every cell that joined `keep` comes back as it was, and `keep` gives back their space and capacity. */
export function unmergeLocation(keep: StoredLocation, absorbed: readonly StoredLocation[]) {
  assertEditable(keep);
  if (absorbed.length === 0 || !absorbed.every((c) => c.status === 'merged' && c.parentLocationId === keep.id)) {
    throw new SiteEditError(`${keep.code} is not merged`);
  }
  const size: Partial<Size> = {};
  for (const k of ['widthMm', 'depthMm'] as const) {
    const starts = absorbed.map((c) => c[LOCAL[k]] - keep[LOCAL[k]]).filter((d) => d > 0);
    if (starts.length > 0) size[k] = Math.min(keep[k], ...starts);
  }
  const without = (field: 'capacityQty' | 'maxWeightKg'): number | null => {
    const all = keep[field];
    if (all === null) return null;
    const left = round3(all - absorbed.reduce((s, c) => s + (c[field] ?? 0), 0));
    if (left > 0) return left;
    // the merged cell was given a smaller capacity by hand
    const ratio = (['widthMm', 'depthMm'] as const).reduce((r, k) => r * ((size[k] ?? keep[k]) / keep[k]), 1);
    return shareOf(all, ratio);
  };
  return {
    keep: { id: keep.id, changes: { ...size, capacityQty: without('capacityQty'), maxWeightKg: without('maxWeightKg') } },
    restored: absorbed.map((c) => ({ id: c.id, changes: { status: 'active' as const, parentLocationId: null } })),
  };
}

function assertEditable(loc: StoredLocation): void {
  if (loc.status !== 'active') throw new SiteEditError(`${loc.code} is ${loc.status}`);
  if (loc.stockQty > 0) throw new SiteEditError(`${loc.code} still holds stock: move it first`);
}

/** Same rack and level, same extent across, and one ends where the other begins. */
function touch(a: StoredLocation, b: StoredLocation, along: 'widthMm' | 'depthMm'): boolean {
  const across = along === 'widthMm' ? 'depthMm' : 'widthMm';
  const same = a.rackId === b.rackId && a.levelNo === b.levelNo && a.localZMm === b.localZMm && a.heightMm === b.heightMm
    && a[LOCAL[across]] === b[LOCAL[across]] && a[across] === b[across];
  return same && (a[LOCAL[along]] + a[along] === b[LOCAL[along]] || b[LOCAL[along]] + b[along] === a[LOCAL[along]]);
}

const shareSpace = (a: LocationSpec, b: LocationSpec): boolean =>
  SIZES.every((k) => a[LOCAL[k]] < b[LOCAL[k]] + b[k] && b[LOCAL[k]] < a[LOCAL[k]] + a[k]);

function stripStored(loc: StoredLocation): LocationSpec {
  const { id: _id, status: _s, isCustomized: _c, subCode: _sub, parentLocationId: _p, stockQty: _q, ...spec } = loc;
  return spec;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function sum(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : round3(a + b);
}
