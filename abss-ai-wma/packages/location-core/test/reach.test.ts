import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waysIn, type ReachInput, type StandingCell } from '../src/reach.ts';
import { cellBox, type Box } from '../src/layout.ts';
import { generateLocations } from '../src/generate.ts';
import { profiles, floorRow, rack } from './fixtures.ts';

const box = (x0: number, y0: number, w: number, l: number, z0 = 0): Box => ({ x0, y0, z0, x1: x0 + w, y1: y0 + l, z1: z0 + 1500 });
const stack = (id: string, b: Box): StandingCell => ({ id, box: b, isStack: true });
/** A block of stacks "row.bay", 1.9 × 1.6 m each, with its corner at (x, y). */
const block = (rows: number, bays: number, x = 5000, y = 5000, gap = 0) =>
  Array.from({ length: rows * bays }, (_, i) => {
    const [r, b] = [Math.floor(i / bays), i % bays];
    return stack(`${r + 1}.${b + 1}`, box(x + b * 1900, y + r * (1600 + gap), 1900, 1600));
  });
const ways = (cells: StandingCell[], wanted: string[], more: Partial<ReachInput> = {}) =>
  Object.fromEntries(waysIn({ floor: { widthMm: 30_000, lengthMm: 30_000 }, cells, aisles: [], load: () => 1, ...more }, wanted));

test('on open floor only the middle of a 3 × 3 block is behind something: the lightest neighbour', () => {
  const loads: Record<string, number> = { '1.2': 1, '2.1': 1, '2.3': 0.63, '3.2': 0.8 };
  assert.deepEqual(ways(block(3, 3), ['2.2', '1.1', '3.2'], { load: (id) => loads[id] ?? 1 }), { '2.2': ['2.3'], '1.1': [], '3.2': [] });
});

test('an aisle along one side is the only way in, outermost stack first', () => {
  const aisle = box(5000, 9800, 5700, 1500); // in front of row 3
  assert.deepEqual(ways(block(3, 3), ['1.2', '2.2', '3.2'], { aisles: [aisle] }), { '1.2': ['3.2', '2.2'], '2.2': ['3.2'], '3.2': [] });
  const loads: Record<string, number> = { '3.2': 1, '2.2': 1 };
  assert.deepEqual(ways(block(3, 3), ['1.2'], { aisles: [aisle], load: (id) => loads[id] ?? 0 })['1.2']!.length, 3, 'around, over empty places');
  assert.deepEqual(ways(block(3, 3), ['2.2'], { aisles: [box(5000, 12_000, 5700, 1500)] })['2.2']!.length, 1, 'an aisle further away says nothing');
});

test('walls close a side; a plan just the size of the block has no walls', () => {
  // against the left and back walls: out over bay 3 or row 3
  assert.deepEqual(ways(block(3, 3, 0, 0), ['1.2', '2.2', '1.3'], { load: (id) => (id === '3.2' ? 2 : 1) }), { '1.2': ['1.3'], '2.2': ['2.3'], '1.3': [] });
  assert.deepEqual(ways(block(3, 3, 0, 0), ['1.1', '2.2'], { floor: { widthMm: 5700, lengthMm: 4800 }, load: (id) => (id === '1.2' ? 0.5 : 1) }), { '1.1': [], '2.2': ['1.2'] });
});

test('a gap is a way in only when a person fits through', () => {
  const lane = (gap: number) => ways(block(3, 1, 0, 5000, gap), ['2.1'], { floor: { widthMm: 1900, lengthMm: 30_000 } })['2.1'];
  assert.deepEqual(lane(599)!.length, 1);
  assert.deepEqual(lane(600), []);
});

test('racks cannot be moved out of the way', () => {
  const shelf = (id: string, b: Box): StandingCell => ({ id, box: b, isStack: false });
  const racks = [shelf('w', box(4000, 4000, 1000, 5000)), shelf('e', box(6900, 4000, 1000, 5000)), shelf('s', box(4000, 4000, 4000, 1000))];
  const cells = [...block(2, 1), ...racks];
  assert.deepEqual(ways(cells, ['1.1', '2.1', 'w']), { '1.1': ['2.1'], '2.1': [] });
  assert.deepEqual(ways([...cells, shelf('n', box(4000, 8200, 4000, 1000))], ['1.1']), { '1.1': null });
  assert.deepEqual(ways([...cells, shelf('high', box(4000, 8200, 4000, 1000, 2500))], ['1.1']), { '1.1': ['2.1'] }, 'people walk under it');
});

test('a turned block works the same as a straight one', () => {
  for (const rotationDeg of [0, 90, 180, 270]) {
    const cells = [1, 2, 3].flatMap((row) => {
      const a = (rotationDeg * Math.PI) / 180, back = (row - 1) * 1600;
      const placed = rack(`r${row}`, row, { rotationDeg, posXMm: 15_000 - Math.round(Math.sin(a)) * back, posYMm: 15_000 + Math.round(Math.cos(a)) * back });
      return generateLocations({ template: floorRow, rack: placed, zoneCode: 'F1', profiles }).map((l) => stack(l.code, cellBox(placed, {
        xMm: l.localXMm, yMm: l.localYMm, zMm: l.localZMm, widthMm: l.widthMm, depthMm: l.depthMm, heightMm: l.heightMm })));
    });
    const load = (id: string) => (id === 'F1-02-03' ? 0.1 : 1);
    assert.deepEqual(ways(cells, ['F1-02-02', 'F1-03-01'], { load }), { 'F1-02-02': ['F1-02-03'], 'F1-03-01': [] }, `${rotationDeg}°`);
  }
});
