// What stands between a floor stack and the open floor. Stacks are placed side by side, so an inner one is reached
// through its neighbours: every stack on the way that holds goods has to be moved first.
//
// The plan does not say from which side people come. An aisle drawn along a block does: then goods leave only there.
// A block without an aisle is reached from every side that is open floor.

import type { Box } from './layout.ts';

/** The narrowest gap a person with a can walks through. A smaller one between two stacks is no way in. */
export const PASSAGE_MM = 600;
/** Anything lower than this over the floor is in the way of a person. */
const HEADROOM_MM = 2000;

export interface StandingCell {
  id: string;
  box: Box;
  /** A floor stack: once its goods are gone, people walk over its place. Racks stay where they are. */
  isStack: boolean;
}

export interface ReachInput {
  floor: { widthMm: number; lengthMm: number };
  cells: readonly StandingCell[];
  aisles: readonly Box[];
  /** How much work it is to clear a stack; 0 = nothing on it. */
  load: (id: string) => number;
}

type Span = [from: number, to: number];
interface Surroundings { neighbours: string[]; aisle: boolean; open: boolean; edge: boolean }

/**
 * For each wanted stack, the stacks to pass on the way to it, outermost first: the way with the least to move.
 * Empty stacks on the way are included. Null = walled in by racks, so the plan shows no way at all.
 */
export function waysIn({ floor, cells, aisles, load }: ReachInput, wanted: readonly string[]): Map<string, string[] | null> {
  const byId = new Map(cells.map((c) => [c.id, c]));
  const near = index(cells);
  const ways = new Map<string, string[] | null>();

  for (const start of wanted) {
    if (ways.has(start) || !byId.get(start)?.isStack) continue;
    const block = new Map<string, Surroundings>();
    for (const queue = [start]; queue.length > 0;) {
      const id = queue.pop()!;
      if (block.has(id)) continue;
      const around = look(byId.get(id)!, near, floor, aisles);
      block.set(id, around);
      queue.push(...around.neighbours);
    }
    const towardsDoor = leastWork(block, load);
    for (const id of wanted) if (block.has(id)) ways.set(id, wayTo(id, towardsDoor));
  }
  return ways;
}

/** From the doors inwards (Dijkstra): the next stack on the way out of each one; null = it stands at the door. */
function leastWork(block: ReadonlyMap<string, Surroundings>, load: ReachInput['load']): Map<string, string | null> {
  const around = [...block.values()];
  // The edge of the plan is taken for a wall, unless the plan is just the size of the block and nothing else is open.
  const door = (['aisle', 'open', 'edge'] as const).find((kind) => around.some((a) => a[kind]));
  const waiting = new Map<string, { work: number; next: string | null }>();
  if (door) for (const [id, a] of block) if (a[door]) waiting.set(id, { work: 0, next: null });

  const settled = new Map<string, string | null>();
  while (waiting.size > 0) {
    const [id, { work, next }] = [...waiting].reduce((a, b) => (b[1].work < a[1].work ? b : a));
    waiting.delete(id);
    settled.set(id, next);
    const through = work + load(id) + 1e-6; // equal work: the shorter way
    for (const n of block.get(id)!.neighbours) {
      if (!settled.has(n) && through < (waiting.get(n)?.work ?? Infinity)) waiting.set(n, { work: through, next: id });
    }
  }
  return settled;
}

function wayTo(id: string, towardsDoor: ReadonlyMap<string, string | null>): string[] | null {
  if (!towardsDoor.has(id)) return null;
  const way: string[] = [];
  for (let next = towardsDoor.get(id)!; next !== null; next = towardsDoor.get(next)!) way.unshift(next);
  return way;
}

/** What is on the four sides of a stack, one passage deep. */
function look(cell: StandingCell, near: (area: Box) => StandingCell[], floor: ReachInput['floor'], aisles: readonly Box[]): Surroundings {
  const { x0, x1, y0, y1, z0 } = cell.box;
  const z = { z0, z1: z0 + HEADROOM_MM };
  const sides: { strip: Box; along: (b: Box) => Span; wall: boolean }[] = [
    { strip: { x0: x0 - PASSAGE_MM, x1: x0, y0, y1, ...z }, along: alongY, wall: x0 < PASSAGE_MM },
    { strip: { x0: x1, x1: x1 + PASSAGE_MM, y0, y1, ...z }, along: alongY, wall: x1 + PASSAGE_MM > floor.widthMm },
    { strip: { x0, x1, y0: y0 - PASSAGE_MM, y1: y0, ...z }, along: alongX, wall: y0 < PASSAGE_MM },
    { strip: { x0, x1, y0: y1, y1: y1 + PASSAGE_MM, ...z }, along: alongX, wall: y1 + PASSAGE_MM > floor.lengthMm },
  ];
  const out: Surroundings = { neighbours: [], aisle: false, open: false, edge: false };
  for (const { strip, along, wall } of sides) {
    const side = along(strip);
    const standing = near(strip).filter((c) => c.id !== cell.id);
    for (const c of standing) {
      const wide = Math.min(PASSAGE_MM, length(side), length(along(c.box)));
      if (c.isStack && length(shared(side, along(c.box))) >= wide) out.neighbours.push(c.id);
    }
    const gaps = uncovered(side, standing.map((c) => along(c.box)));
    const need = Math.min(PASSAGE_MM, length(side));
    const passable = (spans: Span[]) => spans.some((s) => length(s) >= need);
    if (passable(gaps)) out[wall ? 'edge' : 'open'] = true;
    const marked = aisles.filter((a) => meet(a, strip)).map(along);
    if (passable(gaps.flatMap((gap) => marked.map((a) => shared(gap, a))))) out.aisle = true;
  }
  return out;
}

const alongX = (b: Box): Span => [b.x0, b.x1];
const alongY = (b: Box): Span => [b.y0, b.y1];
const length = ([from, to]: Span) => to - from;
const shared = (a: Span, b: Span): Span => [Math.max(a[0], b[0]), Math.min(a[1], b[1])];
const meet = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1 && a.z0 < b.z1 && b.z0 < a.z1;

function uncovered(side: Span, covers: Span[]): Span[] {
  const gaps: Span[] = [];
  let at = side[0];
  for (const [from, to] of [...covers].sort((a, b) => a[0] - b[0])) {
    if (from > at) gaps.push([at, Math.min(from, side[1])]);
    at = Math.max(at, to);
  }
  if (at < side[1]) gaps.push([at, side[1]]);
  return gaps;
}

/** Finds what stands in an area without going through the whole warehouse. */
function index(cells: readonly StandingCell[]): (area: Box) => StandingCell[] {
  const SQUARE_MM = 3000;
  const squares = new Map<string, StandingCell[]>();
  const squaresOf = (b: Box) => {
    const keys: string[] = [];
    for (let x = Math.floor(b.x0 / SQUARE_MM); x * SQUARE_MM < b.x1; x++) {
      for (let y = Math.floor(b.y0 / SQUARE_MM); y * SQUARE_MM < b.y1; y++) keys.push(`${x}.${y}`);
    }
    return keys;
  };
  for (const c of cells) {
    for (const key of squaresOf(c.box)) {
      const square = squares.get(key);
      if (square) square.push(c); else squares.set(key, [c]);
    }
  }
  return (area) => [...new Set(squaresOf(area).flatMap((key) => squares.get(key) ?? []))].filter((c) => meet(c.box, area));
}
