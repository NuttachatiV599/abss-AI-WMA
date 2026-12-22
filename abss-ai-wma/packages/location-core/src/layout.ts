// Is this floor plan buildable? Checked on every save of a draft, and again before it is published.
//
// Errors stop a publish: the plan could not exist on the real floor, or two cells would share a code.
// Warnings do not: a rack may stand on an aisle or outside its tape on purpose.

import { codeWithoutSub } from './plan.ts';
import type { LocationSpec, Rack, RackTemplate, StoredLocation } from './types.ts';
import { locationCenter } from './geometry.ts';

export interface PlacedRack { rack: Rack; template: RackTemplate; zoneCode: string }

export interface FloorArea {
  id: string;
  kind: 'zone' | 'aisle';
  zoneCode: string | null;
  posXMm: number;
  posYMm: number;
  widthMm: number;
  lengthMm: number;
}

/** An upright box in the warehouse frame, millimetres. */
export interface Box { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }

export type LayoutIssueKind = 'outside' | 'overlap' | 'same_bays' | 'bay_range' | 'on_aisle' | 'off_zone';
export interface LayoutIssue {
  level: 'error' | 'warning';
  kind: LayoutIssueKind;
  /** The racks and areas to point at. */
  ids: string[];
}

/** The floor space a rack takes after rotation around its corner. */
export function rackBox({ rack, template }: Pick<PlacedRack, 'rack' | 'template'>): Box {
  const w = total(template.bayWidthsMm);
  const d = template.depthMm;
  const a = (rack.rotationDeg * Math.PI) / 180;
  const xs = [0, w * Math.cos(a), -d * Math.sin(a), w * Math.cos(a) - d * Math.sin(a)];
  const ys = [0, w * Math.sin(a), d * Math.cos(a), w * Math.sin(a) + d * Math.cos(a)];
  return {
    x0: Math.round(rack.posXMm + Math.min(...xs)), x1: Math.round(rack.posXMm + Math.max(...xs)),
    y0: Math.round(rack.posYMm + Math.min(...ys)), y1: Math.round(rack.posYMm + Math.max(...ys)),
    z0: rack.posZMm, z1: rack.posZMm + total(template.levelHeightsMm),
  };
}

export function checkLayout(
  floor: { widthMm: number; lengthMm: number },
  racks: readonly PlacedRack[],
  areas: readonly FloorArea[],
): LayoutIssue[] {
  const issues: LayoutIssue[] = [];
  const add = (level: LayoutIssue['level'], kind: LayoutIssueKind, ...ids: string[]) => issues.push({ level, kind, ids });
  const whole: Box = { x0: 0, y0: 0, z0: -Infinity, x1: floor.widthMm, y1: floor.lengthMm, z1: Infinity };
  const boxes = racks.map(rackBox);
  const areaBoxes = areas.map(areaBox);

  racks.forEach((a, i) => {
    if (!contains(whole, boxes[i])) add('error', 'outside', a.rack.id);
    if (lastBay(a) > 99) add('error', 'bay_range', a.rack.id);
    for (let j = i + 1; j < racks.length; j++) {
      const b = racks[j];
      if (overlaps(boxes[i], boxes[j])) add('error', 'overlap', a.rack.id, b.rack.id);
      const sameRow = a.zoneCode === b.zoneCode && a.rack.rowNo === b.rack.rowNo;
      if (sameRow && a.rack.bayStart <= lastBay(b) && b.rack.bayStart <= lastBay(a)) {
        add('error', 'same_bays', a.rack.id, b.rack.id);
      }
    }
    const tape = areaBoxes.filter((_, k) => areas[k].kind === 'zone' && areas[k].zoneCode === a.zoneCode);
    if (tape.length > 0 && !tape.some((t) => contains(t, boxes[i]))) add('warning', 'off_zone', a.rack.id);
    areas.forEach((area, k) => {
      if (area.kind === 'aisle' && boxes[i].z0 <= 0 && overlaps(boxes[i], areaBoxes[k])) add('warning', 'on_aisle', a.rack.id, area.id);
    });
  });
  areas.forEach((area, k) => { if (!contains(whole, areaBoxes[k])) add('error', 'outside', area.id); });
  return issues;
}

/**
 * Live locations that keep their code but end up somewhere else on the floor. On a plan that is only a
 * drawing; in the warehouse somebody has to carry the goods, so the editor says how many hold stock.
 */
export function movedLocations(
  existing: readonly StoredLocation[], before: ReadonlyMap<string, Rack>,
  desired: readonly LocationSpec[], after: ReadonlyMap<string, Rack>,
): StoredLocation[] {
  const corner = (racks: ReadonlyMap<string, Rack>, l: LocationSpec) => {
    const rack = racks.get(l.rackId);
    return rack ? Object.values(locationCenter(rack, { ...l, widthMm: 0, depthMm: 0, heightMm: 0 })).join() : null;
  };
  const wanted = new Map(desired.map((d) => [d.code, d]));
  const moved = new Set<string>();
  for (const l of existing) {
    const next = l.subCode === null ? wanted.get(l.code) : undefined;
    if (next && corner(before, l) !== corner(after, next)) moved.add(l.code);
  }
  return existing.filter((l) => moved.has(codeWithoutSub(l)));
}

const total = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const lastBay = ({ rack, template }: PlacedRack) => rack.bayStart + template.bays - 1;
const areaBox = (a: FloorArea): Box =>
  ({ x0: a.posXMm, y0: a.posYMm, z0: -Infinity, x1: a.posXMm + a.widthMm, y1: a.posYMm + a.lengthMm, z1: Infinity });
/** Touching edges (racks back to back) do not overlap. */
const overlaps = (a: Box, b: Box) =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1 && a.z0 < b.z1 && b.z0 < a.z1;
const contains = (outer: Box, b: Box) =>
  outer.x0 <= b.x0 && outer.y0 <= b.y0 && b.x1 <= outer.x1 && b.y1 <= outer.y1;
