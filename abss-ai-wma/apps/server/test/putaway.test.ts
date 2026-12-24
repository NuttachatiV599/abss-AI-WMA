import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choose } from '../src/putaway.ts';

const cell = (name: string, room: number, topUp = false, home = false) => ({ name, room, topUp, home });
const places = (cells: ReturnType<typeof cell>[], qty: number) => choose(cells, qty).map((c) => [c.cell.name, c.qty]);

test('the smallest cell that takes everything', () => {
  assert.deepEqual(places([cell('big', 100), cell('snug', 40), cell('small', 30)], 35), [['snug', 35]]);
});
test('equal cells are filled in walking order', () => {
  assert.deepEqual(places([cell('a', 1), cell('b', 1), cell('c', 1)], 2), [['a', 1], ['b', 1]]);
});
test('too much for one cell: the biggest first, the rest where it just fits', () => {
  assert.deepEqual(places([cell('s', 20), cell('l', 100), cell('m', 50)], 115), [['l', 100], ['s', 15]]);
});
test('same Lot first, then zones that know the product, then anywhere', () => {
  assert.deepEqual(places([cell('far', 500), cell('home', 60, false, true), cell('same lot', 10, true)], 100), [['same lot', 10], ['home', 60], ['far', 30]]);
});
test('what does not fit is left over', () => {
  assert.deepEqual(places([cell('a', 5)], 8), [['a', 5]]);
  assert.deepEqual(places([], 8), []);
});
