import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateLocations, split, pickSequence } from '../src/generate.ts';
import { footprint, locationCenter, toThree } from '../src/geometry.ts';
import { profiles, floorRow, selective, rack, bin } from './fixtures.ts';

test('the F1 area: 3 floor rows × 3 bays = 9 cells of 100 cans, F1-01-01 … F1-03-03', () => {
  const cells = [1, 2, 3].flatMap((row) =>
    generateLocations({ template: floorRow, rack: rack(`r${row}`, row, { posYMm: (row - 1) * 1600 }), zoneCode: 'F1', profiles }));
  assert.equal(cells.length, 9);
  assert.equal(cells[0].code, 'F1-01-01');
  assert.equal(cells.at(-1)!.code, 'F1-03-03');
  assert.ok(cells.every((c) => c.capacityQty === 100 && c.capacityUom === 'CAN' && c.maxStackLayers === 4));
  // the three bays fill the 5.8 m exactly
  assert.equal(footprint(cells.filter((c) => c.rowNo === 1)).widthMm, 5800);
});

test('a selective rack makes bays × levels locations with stacked heights', () => {
  const cells = generateLocations({ template: selective, rack: rack('r', 1), zoneCode: 'A', profiles });
  assert.equal(cells.length, 50);
  const a010201 = cells.find((c) => c.code === 'A-01-02-01')!;
  assert.equal(a010201.localXMm, 2700);
  assert.equal(a010201.localZMm, 0);
  assert.equal(cells.find((c) => c.code === 'A-01-02-02')!.localZMm, 1500);
});

test('bays may differ in width and levels in height', () => {
  const t = { ...selective, bays: 2, levels: 2, bayWidthsMm: [2700, 1800], levelHeightsMm: [1800, 1200] };
  const cells = generateLocations({ template: t, rack: rack('r', 1), zoneCode: 'A', profiles });
  const b2l2 = cells.find((c) => c.bayNo === 2 && c.levelNo === 2)!;
  assert.deepEqual([b2l2.localXMm, b2l2.localZMm, b2l2.widthMm, b2l2.heightMm], [2700, 1800, 1800, 1200]);
});

test('one cell can hold 2 pallets (config 1–2): it gets POS 01 and 02, others stay 4-part', () => {
  const t = { ...selective, cellOverrides: [{ bay: 1, level: 1, positions: 2 }] };
  const cells = generateLocations({ template: t, rack: rack('r', 1), zoneCode: 'A', profiles });
  assert.equal(cells.length, 51);
  const pair = cells.filter((c) => c.bayNo === 1 && c.levelNo === 1);
  assert.deepEqual(pair.map((c) => c.code), ['A-01-01-01-01', 'A-01-01-01-02']);
  assert.deepEqual(pair.map((c) => c.widthMm), [1350, 1350]);
  assert.equal(cells.find((c) => c.bayNo === 2 && c.levelNo === 1)!.code, 'A-01-02-01');
});

test('a drive-in rack cuts positions along the depth', () => {
  const t = { ...selective, rackType: 'drive_in' as const, bays: 1, levels: 1, bayWidthsMm: [1500], levelHeightsMm: [1800], depthMm: 4800, positionsPerCell: 4 };
  const cells = generateLocations({ template: t, rack: rack('r', 3), zoneCode: 'B', profiles });
  assert.deepEqual(cells.map((c) => c.localYMm), [0, 1200, 2400, 3600]);
  assert.ok(cells.every((c) => c.depthMm === 1200 && c.widthMm === 1500));
  assert.equal(cells[3].code, 'B-03-01-01-04');
});

test('a cell override swaps the profile: pallet floor, bins above', () => {
  const t = { ...selective, bays: 1, levels: 2, bayWidthsMm: [2700], levelHeightsMm: [1500, 400], cellOverrides: [{ bay: 1, level: 2, profileId: bin.id }] };
  const [floor, top] = generateLocations({ template: t, rack: rack('r', 1), zoneCode: 'A', profiles });
  assert.equal(floor.capacityUom, 'PALLET');
  assert.equal(top.capacityUom, 'PCS');
  assert.equal(top.locationType, 'pick_face');
});

test('bay numbering continues across racks in the same row', () => {
  const cells = generateLocations({ template: floorRow, rack: rack('r', 1, { bayStart: 4 }), zoneCode: 'F1', profiles });
  assert.deepEqual(cells.map((c) => c.code), ['F1-01-04', 'F1-01-05', 'F1-01-06']);
});

test('rejects templates whose sizes do not match their counts', () => {
  assert.throws(() => generateLocations({ template: { ...floorRow, bayWidthsMm: [1933] }, rack: rack('r', 1), zoneCode: 'F1', profiles }), /bay widths/);
  assert.throws(() => generateLocations({ template: { ...floorRow, defaultProfileId: 'nope' }, rack: rack('r', 1), zoneCode: 'F1', profiles }), /profile nope/);
});

test('split keeps every millimetre', () => {
  assert.deepEqual(split(5800, 3), [{ offset: 0, size: 1933 }, { offset: 1933, size: 1933 }, { offset: 3866, size: 1934 }]);
});

test('pick sequence snakes: row 2 runs back down the bays', () => {
  assert.ok(pickSequence(1, 1, 1, 1) < pickSequence(1, 9, 1, 1));
  assert.ok(pickSequence(2, 9, 1, 1) < pickSequence(2, 1, 1, 1));
  assert.ok(pickSequence(1, 9, 5, 1) < pickSequence(2, 9, 1, 1));
});

test('3D centre follows rack position and rotation', () => {
  const [cell] = generateLocations({ template: floorRow, rack: rack('r', 1), zoneCode: 'F1', profiles });
  const r = rack('r', 1, { posXMm: 10_000, posYMm: 5_000, rotationDeg: 90 });
  const c = locationCenter(r, cell);
  assert.deepEqual(c, { x: 10_000 - 800, y: 5_000 + 966.5, z: 750 });
  assert.deepEqual(toThree(c), { x: 9.2, y: 0.75, z: -5.9665 });
});
