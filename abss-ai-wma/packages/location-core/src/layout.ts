// Is this floor plan buildable? Checked on every save of a draft, and again before it is published.
//
// Errors stop a publish: the plan could not exist on the real floor, or two cells would share a code.
// Warnings do not: a rack may stand on an aisle or outside its tape on purpose, and machines are drawn roughly.

import { cellsOf, rackCells, type RackCell } from './cells.ts';
import { codeWithoutSub } from './plan.ts';
import type { LocationSpec, Rack, RackTemplate, StoredLocation } from './types.ts';
import { locationCenter } from './geometry.ts';

export interface PlacedRack { rack: Rack; template: RackTemplate; zoneCode: string }

/** Tape and aisles are painted; a structure (machine, room, wall) takes the floor; an antenna hangs above it. */
export type FloorAreaKind = 'zone' | 'aisle' | 'structure' | 'antenna';

export interface FloorArea {
  id: string;
  kind: FloorAreaKind;
  zoneCode: string | null;
  posXMm: number;
  posYMm: number;
  widthMm: number;
  lengthMm: number;
}

/** An upright box in the warehouse frame, millimetres. */
export interface Box { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }

export type LayoutIssueKind = 'outside' | 'overlap' | 'same_bays' | 'bay_range' | 'on_aisle' | 'on_structure' | 'off_zone';
export interface LayoutIssue {
  level: 'error' | 'warning';
  kind: LayoutIssueKind;
  /** The racks and areas to point at. */
  ids: string[];
}

/** The floor space a rack takes after rotation around its corner: its cells and the walkways between them. */
export function rackBox({ rack, template }: Pick<PlacedRack, 'rack' | 'template'>): Box {
  const cells = cellsOf(rack, template);
  return bounds((cells.length > 0 ? cells : rackCells(template)).map((c) => cellBox(rack, c)));
}

export function cellBox(rack: Rack, c: Omit<RackCell, 'row' | 'bay' | 'level'>): Box {
  const a = (rack.rotationDeg * Math.PI) / 180;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  const corners = [[c.xMm, c.yMm], [c.xMm + c.widthMm, c.yMm], [c.xMm, c.yMm + c.depthMm], [c.xMm + c.widthMm, c.yMm + c.depthMm]];
  const xs = corners.map(([x, y]) => x * cos - y * sin);
  const ys = corners.map(([x, y]) => x * sin + y * cos);
  const z0 = rack.posZMm + c.zMm;
  return {
    x0: Math.round(rack.posXMm + Math.min(...xs)), x1: Math.round(rack.posXMm + Math.max(...xs)),
    y0: Math.round(rack.posYMm + Math.min(...ys)), y1: Math.round(rack.posYMm + Math.max(...ys)),
    z0, z1: z0 + c.heightMm,
  };
}

const bounds = (boxes: readonly Box[]): Box => boxes.reduce((a, b) => ({
  x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), z0: Math.min(a.z0, b.z0),
  x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), z1: Math.max(a.z1, b.z1),
}));

/** A placed rack with what the checks ask about it worked out once. */
function measure(placed: PlacedRack) {
  const { rack, template } = placed;
  const cells = cellsOf(rack, template);
  const box = rackBox(placed);
  // With no holes and no walkways the outline says it all; otherwise things may stand in the gaps.
  const solid = !rack.cellFilter && (template.rows === 1 || template.rowGapMm === 0);
  return {
    ...placed, box,
    boxes: solid ? [box] : cells.map((c) => cellBox(rack, c)),
    slots: new Set(cells.map((c) => `${rack.rowNo + c.row - 1}.${rack.bayStart + c.bay - 1}.${c.level}`)),
    lastRow: rack.rowNo + Math.max(0, ...cells.map((c) => c.row)) - 1,
    lastBay: rack.bayStart + Math.max(0, ...cells.map((c) => c.bay)) - 1,
  };
}
type Measured = ReturnType<typeof measure>;

const collide = (a: Pick<Measured, 'box' | 'boxes'>, b: Pick<Measured, 'box' | 'boxes'>) =>
  overlaps(a.box, b.box) && a.boxes.some((x) => b.boxes.some((y) => overlaps(x, y)));

/** Two racks that both make, say, F1-02-03. A rack and the piece taken out of it share numbers but no slot. */
const sameSlots = (a: Measured, b: Measured) =>
  a.zoneCode === b.zoneCode
  && a.rack.rowNo <= b.lastRow && b.rack.rowNo <= a.lastRow
  && a.rack.bayStart <= b.lastBay && b.rack.bayStart <= a.lastBay
  && [...a.slots].some((slot) => b.slots.has(slot));

export function checkLayout(
  floor: { widthMm: number; lengthMm: number },
  placed: readonly PlacedRack[],
  areas: readonly FloorArea[],
): LayoutIssue[] {
  const issues: LayoutIssue[] = [];
  const add = (level: LayoutIssue['level'], kind: LayoutIssueKind, ...ids: string[]) => issues.push({ level, kind, ids });
  const whole: Box = { x0: 0, y0: 0, z0: -Infinity, x1: floor.widthMm, y1: floor.lengthMm, z1: Infinity };
  const racks = placed.map(measure);
  const areaBoxes = areas.map(areaBox);

  racks.forEach((a, i) => {
    if (!contains(whole, a.box)) add('error', 'outside', a.rack.id);
    if (a.lastBay > 99 || a.lastRow > 99) add('error', 'bay_range', a.rack.id);
    for (let j = i + 1; j < racks.length; j++) {
      const b = racks[j];
      if (collide(a, b)) add('error', 'overlap', a.rack.id, b.rack.id);
      if (sameSlots(a, b)) add('error', 'same_bays', a.rack.id, b.rack.id);
    }
    const tape = areaBoxes.filter((_, k) => areas[k].kind === 'zone' && areas[k].zoneCode === a.zoneCode);
    if (tape.length > 0 && !tape.some((t) => contains(t, a.box))) add('warning', 'off_zone', a.rack.id);
    areas.forEach((area, k) => {
      const kind = area.kind === 'aisle' ? 'on_aisle' : area.kind === 'structure' ? 'on_structure' : null;
      if (kind && a.box.z0 <= 0 && collide(a, { box: areaBoxes[k], boxes: [areaBoxes[k]] })) add('warning', kind, a.rack.id, area.id);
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

export const areaBox = (a: Pick<FloorArea, 'posXMm' | 'posYMm' | 'widthMm' | 'lengthMm'>): Box =>
  ({ x0: a.posXMm, y0: a.posYMm, z0: -Infinity, x1: a.posXMm + a.widthMm, y1: a.posYMm + a.lengthMm, z1: Infinity });
/** Touching edges (racks back to back) do not overlap. */
export const overlaps = (a: Box, b: Box) =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1 && a.z0 < b.z1 && b.z0 < a.z1;
const contains = (outer: Box, b: Box) =>
  outer.x0 <= b.x0 && outer.y0 <= b.y0 && b.x1 <= outer.x1 && b.y1 <= outer.y1;
