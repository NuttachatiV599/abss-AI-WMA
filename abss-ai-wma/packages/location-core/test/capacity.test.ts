import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PALLETS, fitGoods } from '../src/index.ts';

const size = (widthMm: number, depthMm: number, heightMm: number) => ({ widthMm, depthMm, heightMm });
const can = size(235, 235, 330);
const floorCell = size(1933, 1600, 1500);

test('the pilot stack: 5 × 5 cans on a 1.2 m pallet, 4 layers, 100 in all', () => {
  assert.deepEqual(fitGoods(floorCell, can, { pallet: PALLETS[0] }), { pallets: 1, across: 5, deep: 5, layers: 4, layersByHeight: 4, qty: 100 });
});
test('without a pallet the cell itself is the floor', () => {
  assert.deepEqual(fitGoods(floorCell, can), { pallets: null, across: 8, deep: 6, layers: 4, layersByHeight: 4, qty: 192 });
});
test('a stacking limit below what the height allows decides', () => {
  const fit = fitGoods(floorCell, can, { maxLayers: 3 });
  assert.deepEqual([fit.layers, fit.layersByHeight, fit.qty], [3, 4, 144]);
});
test('goods and pallets are turned when more fit that way', () => {
  assert.equal(fitGoods(size(600, 400, 100), size(400, 200, 100)).qty, 3, '600 / 200 across, 400 / 400 deep');
  const fit = fitGoods(size(2700, 1200, 1500), can, { pallet: size(1000, 1200, 150) });
  assert.deepEqual([fit.pallets, fit.across, fit.deep], [2, 4, 5]);
  assert.equal(fitGoods(size(2700, 1200, 1500), can, { pallet: size(1000, 1200, 150), maxPallets: 1 }).pallets, 1);
});
test('what is too big, or a pallet that does not fit, holds nothing', () => {
  assert.equal(fitGoods(size(200, 2000, 2000), can).qty, 0);
  assert.equal(fitGoods(size(2000, 2000, 140), can, { pallet: PALLETS[0] }).qty, 0);
  assert.equal(fitGoods(size(2700, 1100, 1500), can, { pallet: PALLETS[0] }).pallets, 0);
});
test('exactly full is full', () => assert.equal(fitGoods(size(470, 235, 660), can).qty, 4));
