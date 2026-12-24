import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateLocations } from '../src/generate.ts';
import { planRegeneration, findDuplicateCodes } from '../src/plan.ts';
import {
  splitLocation, unsplitLocation, mergeLocations, unmergeLocation, resizeLocation, assertRoomToGrow, capacityAt, partsOf, shareOf, SiteEditError,
} from '../src/site.ts';
import type { StoredLocation } from '../src/types.ts';
import { profiles, floorRow, rack, stored } from './fixtures.ts';

const gen = (t = floorRow, r = rack('r1', 2)) => generateLocations({ template: t, rack: r, zoneCode: 'F1', profiles });

test('nothing changes when the template did not change', () => {
  const existing = gen().map((s) => stored(s));
  const plan = planRegeneration(existing, gen());
  assert.equal(plan.unchanged, 3);
  assert.deepEqual([plan.create.length, plan.update.length, plan.retire.length], [0, 0, 0]);
  assert.ok(plan.ok);
});

test('template edit applies at once: wider bays update in place, ids kept', () => {
  const existing = gen().map((s) => stored(s));
  const wider = { ...floorRow, bayWidthsMm: [2000, 2000, 1800] };
  const plan = planRegeneration(existing, gen(wider));
  assert.equal(plan.update.length, 3);
  assert.deepEqual(plan.update.map((u) => u.id), existing.map((e) => e.id));
  assert.equal(plan.update[1].changes.localXMm, 2000);
});

test('adding a bay creates one location; removing an empty bay retires it', () => {
  const existing = gen().map((s) => stored(s));
  const four = { ...floorRow, bays: 4, bayWidthsMm: [1450, 1450, 1450, 1450] };
  assert.deepEqual(planRegeneration(existing, gen(four)).create.map((c) => c.code), ['F1-02-04']);

  const two = { ...floorRow, bays: 2, bayWidthsMm: [2900, 2900] };
  const plan = planRegeneration(existing, gen(two));
  assert.deepEqual(plan.retire.map((r) => r.code), ['F1-02-03']);
  assert.ok(plan.ok);
});

test('removing a bay that holds stock is a conflict, not a silent loss', () => {
  const existing = gen().map((s) => stored(s, s.code === 'F1-02-03' ? { stockQty: 63 } : {}));
  const two = { ...floorRow, bays: 2, bayWidthsMm: [2900, 2900] };
  const plan = planRegeneration(existing, gen(two));
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.conflicts, [{ id: existing[2].id, code: 'F1-02-03', stockQty: 63, reason: 'would_remove_stocked_location' }]);
});

test('a cell edited on site keeps its capacity when the template changes', () => {
  const existing = gen().map((s) => stored(s, s.code === 'F1-02-03' ? { capacityQty: 75, isCustomized: true } : {}));
  const bigger = { ...floorRow, defaultProfileId: 'p-pallet' }; // profile change would reset capacity
  const plan = planRegeneration(existing, gen(bigger));
  const edited = plan.update.find((u) => u.code === 'F1-02-03');
  assert.equal(edited, undefined, 'customized cell has no generated-field change');
  assert.equal(plan.update.find((u) => u.code === 'F1-02-01')!.changes.capacityUom, 'PALLET');
});

test('split F1-02-03 into A and B (the MVP sub-code), then undo it', () => {
  const cell = stored(gen()[2]);
  const { parent, children } = splitLocation(cell, 2);
  assert.deepEqual(parent.changes, { status: 'split' });
  assert.deepEqual(children.map((c) => c.code), ['F1-02-03-A', 'F1-02-03-B']);
  assert.deepEqual(children.map((c) => c.widthMm), [967, 967]);
  assert.deepEqual(children.map((c) => c.capacityQty), [50, 50]);
  assert.equal(children[1].localXMm, cell.localXMm + 967);

  // split children survive regeneration while their parent code is still wanted
  const kids = children.map((c) => stored(c, { subCode: c.subCode, parentLocationId: cell.id }));
  const plan = planRegeneration([{ ...cell, status: 'split' }, ...kids], gen());
  assert.equal(plan.retire.length, 0);
  assert.ok(plan.create.every((c) => c.code !== 'F1-02-03'));

  const undo = unsplitLocation({ ...cell, status: 'split' }, kids);
  assert.deepEqual(undo.retire, kids.map((k) => k.id));
});

test('merge two side-by-side cells; the absorbed one is not re-created by regeneration', () => {
  const [a, b, c] = gen().map((s) => stored(s));
  const m = mergeLocations(b, a);
  assert.equal(m.keep.id, a.id);
  assert.equal(m.keep.changes.widthMm, 1933 * 2);
  assert.equal(m.keep.changes.capacityQty, 200);
  assert.deepEqual(m.absorbed.changes, { status: 'merged', parentLocationId: a.id });

  const after = [{ ...a, ...m.keep.changes }, { ...b, status: 'merged' as const }, c];
  const plan = planRegeneration(after, gen());
  assert.equal(plan.create.length, 0);
  assert.throws(() => mergeLocations(a, c), /not side by side/);
});

test('site edits refuse a cell that holds stock', () => {
  const cell = stored(gen()[0], { stockQty: 10 });
  assert.throws(() => splitLocation(cell, 2), SiteEditError);
  assert.throws(() => mergeLocations(cell, stored(gen()[1])), /still holds stock/);
});

test('resize marks the cell as customized', () => {
  const cell = stored(gen()[0]);
  assert.deepEqual(resizeLocation(cell, { capacityQty: 75 }).changes, { capacityQty: 75, isCustomized: true });
  assert.throws(() => resizeLocation(cell, { widthMm: 0 }), SiteEditError);
});

test('two racks claiming the same row and bays are caught before publish', () => {
  const dup = [...gen(), ...gen(floorRow, rack('r2', 2))];
  assert.deepEqual(findDuplicateCodes(dup), ['F1-02-01', 'F1-02-02', 'F1-02-03']);
});

test('a part holds its share: whole units, never more than the cell did', () => {
  assert.equal(shareOf(100, 966 / 1933), 50, 'a cut in whole millimetres does not cost a can');
  assert.equal(shareOf(1, 0.5), 0.5);
  assert.equal(shareOf(1, 2600 / 2700), 1, 'a pallet place a little narrower still takes a pallet');
  const cell = stored(gen()[0]); // 1,933 mm, 100 cans
  const holds = (n: number) => splitLocation(cell, n).children.map((c) => c.capacityQty);
  assert.deepEqual(holds(3), [33, 33, 33]);
  assert.deepEqual(holds(7).reduce((a, b) => a! + b!, 0)! <= 100, true);
  assert.deepEqual(splitLocation({ ...cell, capacityQty: 99 }, 2).children.map((c) => c.capacityQty), [49, 50]);
  assert.equal(capacityAt(cell, { widthMm: 967 }), 50);
});

test('split into parts of given sizes, along either side', () => {
  const cell = stored(gen()[1]);
  const { children } = splitLocation(cell, [{ sizeMm: 400 }, { sizeMm: 1200, capacityQty: 70 }], 'depth');
  assert.deepEqual(children.map((c) => [c.localYMm - cell.localYMm, c.depthMm, c.widthMm, c.capacityQty]), [[0, 400, 1933, 25], [400, 1200, 1933, 70]]);
  assert.throws(() => splitLocation(cell, [{ sizeMm: 400 }, { sizeMm: 1000 }], 'depth'), /add up to 1600/);
  assert.throws(() => splitLocation(stored(children[0], { subCode: 'A' }), 2), /part of a split cell/);
});

test('undo merges: size, capacity and the other cells come back', () => {
  const [a, b, c] = gen().map((s) => stored(s));
  const join = (x: StoredLocation, y: StoredLocation) => {
    const m = mergeLocations(x, y);
    return [{ ...x, ...m.keep.changes }, { ...y, ...m.absorbed.changes }];
  };
  const [ab, b2] = join(a, b);
  const [abc, c2] = join(ab, c);
  assert.equal(abc.widthMm, 5800);
  const undo = unmergeLocation(abc, [b2, c2]);
  assert.deepEqual([undo.keep.changes.widthMm, undo.keep.changes.capacityQty], [a.widthMm, 100]);
  assert.deepEqual(undo.restored.map((r) => r.id), [b.id, c.id]);
  assert.equal(unmergeLocation({ ...ab, capacityQty: 80 }, [b2]).keep.changes.capacityQty, 40, 'less than the other cell alone: by size');
  assert.throws(() => unmergeLocation(a, []), /is not merged/);
});

test('parts merge only with parts of the same cell, also one behind the other', () => {
  const [a, b] = gen().map((s) => stored(s));
  const cut = (x: StoredLocation, axis?: 'width' | 'depth') => splitLocation(x, 3, axis).children.map((k) => stored(k, { subCode: k.subCode, parentLocationId: x.id }));
  assert.throws(() => mergeLocations(cut(a)[2], b), /not parts of one cell/);
  const [k1, k2, k3] = cut(a, 'depth');
  assert.equal(mergeLocations(k2, k1).keep.changes.depthMm, k1.depthMm + k2.depthMm);
  assert.throws(() => mergeLocations(k1, k3), /not side by side/);
  const merged = { ...k2, status: 'merged' as const, parentLocationId: k1.id };
  assert.deepEqual(partsOf(a, [a, b, k1, merged, k3]).map((k) => k.id), [k1.id, k2.id, k3.id]);
});

test('a cell grows only into free space of its own rack', () => {
  const [a, b, c] = gen().map((s) => stored(s));
  const limit = { widthMm: 5800, depthMm: 1600, heightMm: 9000 };
  assert.throws(() => assertRoomToGrow(a, { widthMm: 2000 }, [a, b, c], limit), /run into F1-02-02/);
  assert.throws(() => assertRoomToGrow(c, { widthMm: 2000 }, [a, b, c], limit), /widthMm can be at most 1934/);
  assertRoomToGrow(a, { widthMm: 2000, heightMm: 2000 }, [a, { ...b, status: 'merged' }, c], limit);
  assertRoomToGrow(a, { widthMm: 900 }, [a, b, c], limit);
});
