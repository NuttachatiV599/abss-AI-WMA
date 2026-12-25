import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLayout, rackBox, movedLocations, type FloorArea, type PlacedRack } from '../src/layout.ts';
import { generateLocations } from '../src/generate.ts';
import { planRegeneration } from '../src/plan.ts';
import { splitLocation } from '../src/site.ts';
import { locationCenter } from '../src/geometry.ts';
import { profiles, floorRow, selective, rack, stored } from './fixtures.ts';

const floor = { widthMm: 32_000, lengthMm: 20_000 };
const place = (id: string, rowNo: number, x: number, y: number, over: Partial<PlacedRack['rack']> = {}, template = floorRow): PlacedRack =>
  ({ rack: rack(id, rowNo, { posXMm: x, posYMm: y, ...over }), template, zoneCode: 'F1' });
const area = (over: Partial<FloorArea>): FloorArea =>
  ({ id: 'a1', kind: 'aisle', zoneCode: null, posXMm: 0, posYMm: 0, widthMm: 1000, lengthMm: 1000, ...over });
const kinds = (racks: PlacedRack[], areas: FloorArea[] = []) => checkLayout(floor, racks, areas).map((i) => `${i.level}:${i.kind}:${i.ids}`);

test('rackBox covers exactly the generated cells at 0, 90, 180 and 270 degrees', () => {
  for (const rotationDeg of [0, 90, 180, 270]) {
    const p = place('r', 1, 10_000, 9_000, { rotationDeg });
    const b = rackBox(p);
    const centers = generateLocations({ ...p, profiles }).map((l) => locationCenter(p.rack, l));
    const upright = rotationDeg % 180 === 0;
    assert.deepEqual([b.x1 - b.x0, b.y1 - b.y0], upright ? [5800, 1600] : [1600, 5800]);
    for (const c of centers) assert.ok(c.x > b.x0 && c.x < b.x1 && c.y > b.y0 && c.y < b.y1, `${rotationDeg}: ${c.x},${c.y}`);
  }
});

test('racks back to back are fine; one millimetre of overlap is not', () => {
  assert.deepEqual(kinds([place('a', 1, 0, 0), place('b', 2, 0, 1600)]), []);
  assert.deepEqual(kinds([place('a', 1, 0, 0), place('b', 2, 0, 1599)]), ['error:overlap:a,b']);
  assert.deepEqual(kinds([place('a', 1, 0, 0), place('b', 2, 0, 0, { posZMm: 3000 })]), [], 'one above the other on a mezzanine');
});

test('a rack or an area outside the building is an error', () => {
  assert.deepEqual(kinds([place('a', 1, 26_201, 0)]), ['error:outside:a']);
  assert.deepEqual(kinds([place('a', 1, 0, 0, { rotationDeg: 90 })]), ['error:outside:a'], 'turned out through the wall');
  assert.deepEqual(kinds([], [area({ posXMm: 31_500 })]), ['error:outside:a1']);
});

test('one row may continue over several racks, but never reuse a bay', () => {
  assert.deepEqual(kinds([place('a', 1, 0, 0), place('b', 1, 6000, 0, { bayStart: 4 })]), []);
  assert.deepEqual(kinds([place('a', 1, 0, 0), place('b', 1, 6000, 0, { bayStart: 3 })]), ['error:same_bays:a,b']);
  assert.deepEqual(kinds([place('a', 1, 0, 0, { bayStart: 98 })]), ['error:bay_range:a']);
});

test('standing on an aisle or off the zone tape is only a warning', () => {
  const tape = area({ id: 'z', kind: 'zone', zoneCode: 'F1', widthMm: 5800, lengthMm: 1600 });
  assert.deepEqual(kinds([place('a', 1, 0, 0)], [tape]), []);
  assert.deepEqual(kinds([place('a', 1, 100, 0)], [tape]), ['warning:off_zone:a']);
  assert.deepEqual(kinds([place('a', 1, 0, 0)], [area({})]), ['warning:on_aisle:a,a1']);
  assert.deepEqual(kinds([place('a', 1, 0, 0)], [area({ kind: 'structure' })]), ['warning:on_structure:a,a1']);
  assert.deepEqual(kinds([place('a', 1, 0, 0)], [area({ kind: 'antenna' })]), [], 'an antenna hangs above the goods');
});

test('moving a rack keeps every cell and reports it as moved; a new layout version alone does not', () => {
  const live = place('old', 2, 0, 0);
  const cells = generateLocations({ ...live, profiles }).map((s) => stored(s));
  const [parent, ...rest] = cells;
  const { children } = splitLocation(parent, 2);
  const kids = children.map((c) => stored(c, { subCode: c.subCode, parentLocationId: parent.id, stockQty: 5 }));
  const existing = [{ ...parent, status: 'split' as const }, ...rest, ...kids];
  const publish = (next: PlacedRack) => {
    const desired = generateLocations({ ...next, profiles });
    return {
      plan: planRegeneration(existing, desired),
      moved: movedLocations(existing, new Map([['old', live.rack]]), desired, new Map([['new', next.rack]])).map((l) => l.code),
    };
  };

  const same = publish(place('new', 2, 0, 0));
  assert.deepEqual([same.plan.create.length, same.plan.retire.length, same.moved.length], [0, 0, 0]);
  assert.ok(same.plan.update.every((u) => u.changes.rackId === 'new'));
  assert.equal(same.plan.update.length, 5, 'split children move to the new rack with their parent');

  const shifted = publish(place('new', 2, 0, 3000));
  assert.ok(shifted.plan.ok);
  assert.deepEqual(shifted.moved.sort(), ['F1-02-01', 'F1-02-01-A', 'F1-02-01-B', 'F1-02-02', 'F1-02-03']);
});

test('split children shift with their parent when the template gets wider bays', () => {
  const r = rack('r', 2);
  const cells = generateLocations({ template: floorRow, rack: r, zoneCode: 'F1', profiles }).map((s) => stored(s));
  const kids = splitLocation(cells[1], 2).children.map((c) => stored(c, { subCode: c.subCode, parentLocationId: cells[1].id }));
  const wider = generateLocations({ template: { ...floorRow, bayWidthsMm: [2000, 2000, 1800] }, rack: r, zoneCode: 'F1', profiles });
  const plan = planRegeneration([...cells, ...kids], wider);
  assert.deepEqual(plan.update.filter((u) => u.code.length > 8).map((u) => u.changes), [{ localXMm: 2000 }, { localXMm: 2966 }]);
});

const block = { ...floorRow, rows: 3, rowGapMm: 500 };

test('a floor block of several rows: one row number each, with the walkway between them', () => {
  const p = place('b', 4, 0, 0, {}, block);
  const cells = generateLocations({ ...p, profiles });
  assert.deepEqual(cells.map((c) => c.code), ['F1-04-01', 'F1-04-02', 'F1-04-03', 'F1-05-01', 'F1-05-02', 'F1-05-03', 'F1-06-01', 'F1-06-02', 'F1-06-03']);
  assert.deepEqual([...new Set(cells.map((c) => c.localYMm))], [0, 2100, 4200]);
  assert.equal(rackBox(p).y1, 3 * 1600 + 2 * 500);
  assert.deepEqual(kinds([p, place('n', 6, 10_000, 0)]), ['error:same_bays:b,n'], 'the block owns rows 4 to 6');
  assert.deepEqual(kinds([p, place('n', 7, 10_000, 0)]), []);
  assert.deepEqual(kinds([place('b', 98, 0, 0, {}, block)]), ['error:bay_range:b']);
  assert.deepEqual(kinds([p], [area({ posYMm: 1600, widthMm: 5800, lengthMm: 500 })]), [], 'an aisle painted in the walkway');
  assert.throws(() => generateLocations({ ...place('s', 1, 0, 0, {}, { ...selective, rows: 2 }), profiles }), /floor/);
});

test('cells deleted from a rack leave a hole: no code, no floor taken, the others unchanged', () => {
  for (const rotationDeg of [0, 90, 180, 270]) {
    const full = place('b', 1, 10_000, 10_000, { rotationDeg }, { ...block, rowGapMm: 0 });
    const holed = { ...full, rack: { ...full.rack, cellFilter: { mode: 'except' as const, cells: ['2.3.1', '3.3.1'] } } };
    const before = generateLocations({ ...full, profiles });
    const after = generateLocations({ ...holed, profiles });
    assert.deepEqual(after, before.filter((c) => !['F1-02-03', 'F1-03-03'].includes(c.code)));
    const plan = planRegeneration(before.map((s) => stored(s, { stockQty: s.code === 'F1-02-03' ? 5 : 0 })), after);
    assert.deepEqual([plan.retire.map((l) => l.code), plan.conflicts.map((l) => l.code)], [['F1-03-03'], ['F1-02-03']]);
    const only = { ...full, rack: { ...full.rack, id: 'p', cellFilter: { mode: 'only' as const, cells: ['2.3.1', '3.3.1'] } } };
    assert.deepEqual(kinds([holed, only]), [], 'the piece fits exactly in the hole it came from');
    assert.deepEqual(kinds([full, only]), ['error:overlap:b,p', 'error:same_bays:b,p']);
  }
});

test('a piece taken out and placed elsewhere keeps its codes; new bays of the template go to the rack, not the piece', () => {
  const live = place('old', 1, 0, 0, {}, block);
  const existing = generateLocations({ ...live, profiles }).map((s) => stored(s, { stockQty: 7 }));
  const rest: PlacedRack = { ...live, rack: { ...live.rack, id: 'rest', cellFilter: { mode: 'except', cells: ['3.1.1'] } } };
  const piece: PlacedRack = { ...live, rack: { ...live.rack, id: 'piece', posXMm: 12_000, cellFilter: { mode: 'only', cells: ['3.1.1'] } } };
  const desired = [rest, piece].flatMap((p) => generateLocations({ ...p, profiles }));
  const plan = planRegeneration(existing, desired);
  assert.deepEqual([plan.ok, plan.create.length, plan.retire.length], [true, 0, 0]);
  const moved = movedLocations(existing, new Map([['old', live.rack]]), desired, new Map([['rest', rest.rack], ['piece', piece.rack]]));
  assert.deepEqual(moved.map((l) => l.code), ['F1-03-01']);
  const wider = { ...block, bays: 4, bayWidthsMm: [...block.bayWidthsMm, 1000] };
  assert.deepEqual([rest, piece].map((p) => generateLocations({ ...p, template: wider, profiles }).length), [11, 1]);
});

test('a cell merged into one that is deleted starts again on its own', () => {
  const p = place('r', 1, 0, 0);
  const [a, b, c] = generateLocations({ ...p, profiles }).map((s) => stored(s));
  const existing = [a, { ...b, status: 'merged' as const, parentLocationId: a.id }, c];
  const holed = { ...p, rack: { ...p.rack, cellFilter: { mode: 'except' as const, cells: ['1.1.1'] } } };
  const plan = planRegeneration(existing, generateLocations({ ...holed, profiles }));
  assert.deepEqual([plan.create.map((l) => l.code), plan.retire.map((l) => l.code)], [['F1-01-02'], ['F1-01-02', 'F1-01-01']]);
});

test('a tall selective rack fits the pilot building', () => {
  assert.deepEqual(kinds([place('s', 1, 2000, 12_000, {}, selective)]), []);
});
