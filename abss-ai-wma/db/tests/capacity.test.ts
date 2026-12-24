// Integration test: capacity from product sizes through the API, and what cells then take, as awm_app, all rolled back.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let wh: string;
const FLOOR = { widthMm: 1933, depthMm: 1600, heightMm: 1500 }; // a cell of the pilot stack
const ok = (r: { status: number; body: any }) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const work = (body: object, email?: string) => call('POST', '/api/capacity', { sku: 'PIP-18L', on: '1200x1200', cells: [FLOOR], ...body }, email);
const add = async (sku: string, more: object) => ok(await call('POST', '/api/products', { sku, name: sku, baseUom: 'PCS', ...more }));
const receive = (sku: string, qty: number, toCode: string, more: object = {}) => call('POST', '/api/movements', { warehouseId: wh, type: 'receive', sku, qty, uom: 'PCS', toCode, ...more }, 'operator@test.local');
const plan = (sku: string, qty: number, more: object = {}) => call('POST', `/api/warehouses/${wh}/putaway`, { sku, qty, ...more }, 'operator@test.local');
const at = async (code: string) => ok(await call('GET', `/api/warehouses/${wh}/scene`)).locations.find((l: any) => l.code === code);
let slots: string[];

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: wh }] = ok(await call('GET', '/api/warehouses'));
  slots = ok(await call('GET', `/api/warehouses/${wh}/scene`)).locations.filter((l: any) => l.occupancy === 'empty' && l.capacity_uom === 'PALLET').map((l: any) => l.code);
});
beforeEach(() => sql('SAVEPOINT one_test'));
after(close);
const undo = () => sql('ROLLBACK TO SAVEPOINT one_test');

test('the pilot stack comes out at the 100 cans it was drawn with', async () => {
  const { uom, cells } = ok(await work({ maxStackLayers: 4 }));
  assert.deepEqual([uom, cells[0].qty, cells[0].layers], ['CAN', 100, 4]);
  assert.match(cells[0].text, /5 × 5 = 25 CAN ต่อชั้น × 4 ชั้น = 100 CAN/);
  assert.equal(ok(await work({ on: 'floor' })).cells[0].qty, 192);
  assert.match(ok(await work({ cells: [{ ...FLOOR, heightMm: 2000 }], maxStackLayers: 4 })).cells[0].text, /ช่องสูงพอ 5 ชั้น แต่กำหนดให้ซ้อนได้ 4 ชั้น/);
  assert.equal(ok(await work({ cells: [FLOOR, { ...FLOOR, widthMm: 900 }] })).cells[1].qty, 0, 'no pallet fits half a cell');
});

test('packs, weight and the stacking limit of the product', async () => {
  assert.equal(ok(await work({ uom: 'PALLET', maxStackLayers: 1 })).cells[0].qty, 1, 'one layer of pallets, not of cans');
  await add('BOX', { widthMm: 400, depthMm: 300, heightMm: 250, weightKg: 20, maxStackLayers: 3, packs: [{ uom: 'PALLET', factor: 40 }] });
  const [cell] = ok(await work({ sku: 'BOX', cells: [{ ...FLOOR, maxWeightKg: 500 }] })).cells;
  assert.deepEqual([cell.qty, cell.layers], [25, 3]);
  assert.match(cell.text, /12 PCS ต่อชั้น × 3 ชั้น = 36 PCS.*จึงวางได้แค่ 25 PCS/);
  assert.match(ok(await work({ sku: 'BOX', uom: 'PALLET' })).cells[0].text, /ไม่ถึง 1 PALLET/);
  await undo();
});

test('what cannot be worked out is said', async () => {
  assert.match((await work({ sku: 'OIL-1L' })).body.error, /ยังไม่มีขนาด/);
  assert.match((await work({ uom: 'CASE' })).body.error, /ไม่มีหน่วย CASE/);
  for (const bad of [{ sku: '' }, { sku: 'NOPE' }, { on: 'x' }, { cells: [] }, { cells: [{ widthMm: 100 }] }, { cells: [{ ...FLOOR, heightMm: -1 }] }]) assert.equal((await work(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await work({}, 'operator@test.local')).status, 403);
  assert.equal((await work({}, 'boss@test.local')).status, 400);
});

test('a named cell takes no more than its capacity, its size or its weight limit', async () => {
  const can = { uom: 'CAN', lotNo: 'T', expiryDate: '2090-01-01' };
  assert.match((await receive('PIP-18L', 101, 'F1-03-03', can)).body.error, /F1-03-03 รับได้อีก 100 CAN จาก 101 \(ความจุ 100 CAN\)/);
  ok(await receive('PIP-18L', 100, 'F1-03-03', can));
  // counted in pieces, in a cell counted in pallets: 6 × 2 across and deep (400 × 500), 3 high
  await add('CRATE', { widthMm: 400, depthMm: 500, heightMm: 500, weightKg: 10 });
  assert.match((await receive('CRATE', 37, slots[0])).body.error, /รับได้อีก 36 PCS จาก 37 \(คิดจากขนาดสินค้า เต็มช่องได้ 36 PCS\)/);
  ok(await receive('CRATE', 30, slots[0]));
  assert.match((await receive('CRATE', 7, slots[0])).body.error, /รับได้อีก 6 PCS/);
  await add('LEAD', { weightKg: 300 });
  assert.match((await receive('LEAD', 3, slots[0])).body.error, /รับได้อีก 2 PCS.*น้ำหนักได้ 1,000 กก/);
  // nothing known about it: the person decides
  await add('ODD', {});
  ok(await receive('ODD', 9999, slots[1]));
  // transfers follow the same rule
  ok(await receive('LEAD', 2, slots[2]));
  const move = await call('POST', '/api/movements', { warehouseId: wh, type: 'transfer', sku: 'LEAD', qty: 2, uom: 'PCS', fromCode: slots[2], toCode: slots[0] }, 'operator@test.local');
  ok(move);
  assert.match((await receive('LEAD', 1, slots[0])).body.error, /น้ำหนัก/);
  await undo();
});

test('goods without the unit of the cells are offered cells by their size, and those cells show how full they are', async () => {
  await add('CRATE', { widthMm: 400, depthMm: 500, heightMm: 400 });
  const { lines, uom } = ok(await plan('CRATE', 10));
  assert.deepEqual([lines.length, uom, lines[0].bySize, lines[0].capacityUom, lines[0].after], [1, 'PCS', true, 'PCS', 10]);
  ok(await plan('CRATE', 10, { save: true, plan: `${lines[0].locationId}:10` }));
  const cell = await at(lines[0].code);
  assert.deepEqual([cell.occupancy, cell.fill_share], ['partial', 10 / lines[0].capacity]);
  assert.equal(ok(await call('GET', `/api/locations/${cell.id}`)).fill_share, cell.fill_share);
  const more = ok(await plan('CRATE', 5));
  assert.deepEqual([more.lines[0].code, more.lines[0].reason, more.lines[0].after], [lines[0].code, 'same-lot', 15]);
  await undo();
});

test('a set capacity is never raised by size, and a bigger product is suggested only as far as it fits', async () => {
  const can = { uom: 'CAN', lotNo: 'T', expiryDate: '2090-01-01' };
  assert.deepEqual(ok(await plan('PIP-18L', 100, can)).lines.map((l: any) => [l.capacity, l.bySize]), [[100, false]], '192 would fit without a pallet');
  await add('BIG', { baseUom: 'CAN', widthMm: 600, depthMm: 500, heightMm: 700 });
  const big = ok(await plan('BIG', 5));
  assert.deepEqual([big.lines[0].capacity, big.lines[0].bySize], [18, true]);
  ok(await receive('BIG', 30, 'F1-03-03', { uom: 'CAN' })); // the person knows better: 100 CAN is what the cell says
  assert.equal((await at('F1-03-03')).capacity_qty, 100);
  await undo();
});
