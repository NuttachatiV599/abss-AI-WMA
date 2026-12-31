import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { VIEWS, paint, percent, pickBands, summarise, useOf } from '../public/heat-scale.js';

const loc = (id: string, more = {}) => ({ id, code: `F1-01-0${id}`, zone_code: 'F1', occupancy: 'partial', qty_in_capacity_uom: 0, capacity_qty: 100, ...more });

test('every number of picks up to the most falls in exactly one band', () => {
  for (const most of [1, 2, 3, 5, 6, 7, 31, 32, 40, 243, 1000]) {
    const bands = pickBands(most);
    for (let n = 1; n <= most; n++) assert.equal(bands.filter((b: any) => b.has(n)).length, 1, `${n} of ${most}`);
    assert.equal(bands.at(-1).color, '#7a3408', 'the most picked is always the darkest');
  }
  assert.deepEqual(pickBands(0), []);
  assert.deepEqual(pickBands(40).map((b: any) => b.name), ['1-2 ครั้ง', '3-4 ครั้ง', '5-9 ครั้ง', '10-19 ครั้ง', '20-40 ครั้ง']);
});

test('how full: by quantity, by size, or not known; every share and every idle day has one band', () => {
  assert.equal(useOf(loc('1', { qty_in_capacity_uom: 48 })), 0.48);
  assert.equal(useOf(loc('1', { occupancy: 'unknown', fill_share: 0.3 })), 0.3);
  assert.equal(useOf(loc('1', { occupancy: 'unknown' })), null);
  assert.equal(useOf(loc('1', { occupancy: 'empty', capacity_qty: null })), 0);
  for (const v of [0, 0.001, 0.25, 0.2501, 0.5, 0.75, 1, 1.00005, 1.0001, 3]) assert.equal(VIEWS.use.bands([]).filter((b: any) => b.has(v)).length, 1, `${v}`);
  for (const v of [0, 30, 31, 60, 90, 91, 180, 181, 4000]) assert.equal(VIEWS.idle.bands([]).filter((b: any) => b.has(v)).length, 1, `${v}`);
  assert.deepEqual([0, 0.001, 0.5, 0.999, 1, 1.2].map(percent), [0, 1, 50, 99, 100, 120]);
});

test('the summary: zones, the cells that stand out, and how few make up half of the picks', () => {
  const cells = [loc('1'), loc('2'), loc('3'), loc('4', { zone_code: 'A' })];
  const heat = { cells: { 1: { picks: 2, idle: 91 }, 2: { picks: 6, idle: 90 }, 4: { picks: 4, idle: null } } };
  const picks = summarise('picks', cells, paint('picks', cells, heat));
  assert.deepEqual([picks.total, picks.half, picks.ranked.map((c: any) => c.loc.id)], [12, 1, ['2', '4', '1']]);
  assert.deepEqual(picks.zones.map((z: any) => [z.zone, z.sum]), [['A', 4], ['F1', 8]]);
  const idle = paint('idle', cells, heat);
  assert.deepEqual([idle.bands.at(-1).name, idle.bands.at(-1).cells], ['ไม่มีของ', 2]);
  assert.deepEqual(summarise('idle', cells, idle).zones.map((z: any) => [z.zone, z.measured, z.long]), [['A', 0, 0], ['F1', 2, 1]]);
});
