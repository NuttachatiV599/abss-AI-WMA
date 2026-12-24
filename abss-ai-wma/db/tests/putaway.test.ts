// Integration test: receiving into suggested cells through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/putaway.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
const tin = { sku: 'TIN', uom: 'CAN', lotNo: 'T1', expiryDate: '2090-01-31' };
const put = (qty: number, more: object = {}, email = 'operator@test.local') =>
  call('POST', `/api/warehouses/${warehouseId}/putaway`, { ...tin, qty, ...more }, email);
const placed = (res: any) => (res.body.lines ?? [res.body]).map((l: any) => [l.code, l.qty, l.reason]);
const save = async (qty: number, more: object = {}) => put(qty, { ...more, save: true, plan: (await put(qty, more)).body.key });
const cellOf = async (code: string) => (await sql('SELECT id FROM locations WHERE code = $1', [code]))[0].id;

// Seed: the floor F1 (100 CAN a cell) has one empty cell, F1-03-03. Empty it a little more so there is something to choose from.
before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  for (const [code, qty, lotNo] of [['F1-01-01', 100, 'L2611-01'], ['F1-02-02', 40, 'L2612-01']] as const) {
    const res = await call('POST', '/api/movements', { warehouseId, type: 'pick', sku: 'PIP-18L', qty, uom: 'CAN', fromCode: code, lotNo });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  await call('POST', '/api/products', { sku: 'TIN', name: 'ปี๊บเปล่า', baseUom: 'CAN', lotControl: true, expiryControl: true, packs: [{ uom: 'STACK', factor: 25 }] });
  await call('POST', '/api/products', { sku: 'BOLT', name: 'น็อต', baseUom: 'PCS', weightKg: 1.5, packs: [{ uom: 'PALLET', factor: 1000 }] });
});
after(close);

test('a plan names empty cells and changes nothing', async () => {
  const res = await put(130);
  assert.deepEqual(placed(res), [['F1-01-01', 100, 'empty'], ['F1-02-02', 30, 'empty']], JSON.stringify(res.body));
  assert.deepEqual(res.body.lines.map((l: any) => [l.after, l.capacity, l.capacityUom]), [[100, 100, 'CAN'], [30, 100, 'CAN']]);
  assert.deepEqual([res.body.expired, (await put(1, { expiryDate: '2020-01-31' })).body.expired], [false, true]);
  assert.equal((await sql("SELECT 1 FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = 'TIN'")).length, 0);
});

test('a cell that cannot be used is passed over', async () => {
  const avoid = [await cellOf('F1-01-01')];
  assert.deepEqual(placed(await put(130, { avoid })), [['F1-02-02', 100, 'empty'], ['F1-03-03', 30, 'empty']]);
  assert.equal((await put(130, { avoid: ['x'] })).status, 400);
});

test('saving puts the goods where the person saw, or nowhere', async () => {
  const seen = (await put(130)).body.key;
  assert.equal((await save(30, { refDoc: 'PO-1' })).status, 200);
  const stale = await put(130, { save: true, plan: seen });
  assert.equal(stale.status, 409);
  assert.ok(stale.body.details.key);
  const rows = await sql("SELECT l.code, m.movement_type, m.qty, m.uom, m.actor FROM stock_movements m JOIN locations l ON l.id = m.to_location_id WHERE m.ref_doc = 'PO-1'");
  assert.deepEqual(rows, [{ code: 'F1-01-01', movement_type: 'receive', qty: 30, uom: 'CAN', actor: 'operator@test.local' }]);
});

test('the same Lot is topped up, another Lot or expiry date is not put on top of it', async () => {
  assert.deepEqual(placed(await put(20)), [['F1-01-01', 20, 'same-lot']]);
  assert.deepEqual(placed(await put(20, { lotNo: 'T2' })), [['F1-02-02', 20, 'empty']]);
  assert.deepEqual(placed(await put(20, { expiryDate: '2091-01-31' })), [['F1-02-02', 20, 'empty']]);
});

test('packs stay whole', async () => {
  // 70 left in F1-01-01: two stacks of 25, not 2.8
  const res = await put(3, { uom: 'STACK' });
  assert.deepEqual([placed(res), res.body.uom], [[['F1-01-01', 2, 'same-lot'], ['F1-02-02', 1, 'empty']], 'STACK']);
  const half = await put(0.4, { uom: 'STACK' });
  assert.deepEqual([placed(half), half.body.uom], [[['F1-01-01', 10, 'same-lot']], 'CAN']);
});

test('without a Lot, only goods of the same day share a balance', async () => {
  await call('POST', '/api/products', { sku: 'PLAIN', name: 'ไม่คุม Lot', baseUom: 'CAN' });
  const plain = { sku: 'PLAIN', lotNo: '', expiryDate: '' };
  assert.equal((await save(10, plain)).status, 200);
  const [[code, , reason]] = placed(await put(5, plain));
  assert.equal(reason, 'same-lot');
  await sql("UPDATE inventory SET received_at = received_at - interval '3 days' WHERE product_id = (SELECT id FROM products WHERE sku = 'PLAIN')");
  const [[other, , why]] = placed(await put(5, plain));
  assert.notEqual(other, code);
  assert.equal(why, 'empty');
});

test('a cell carries no more than its weight limit', async () => {
  // a pallet slot holds 1 PALLET = 1000 bolts of 1.5 kg, but only 1000 kg
  const res = await put(700, { sku: 'BOLT', uom: 'PCS', lotNo: '', expiryDate: '' });
  assert.deepEqual(res.body.lines.map((l: any) => l.qty), [666, 34]);
  assert.match((await put(1, { sku: 'BOLT', uom: 'PALLET', lotNo: '', expiryDate: '' })).body.error, /วางได้ 0 จาก 1 PALLET แต่ถ้าแยก PALLET จะวางได้ครบ ใส่จำนวนเป็น PCS/);
});

test('closed cells and cells being counted are not offered', async () => {
  await call('PATCH', `/api/locations/${await cellOf('F1-02-02')}`, { status: 'blocked' });
  const count = await call('POST', `/api/warehouses/${warehouseId}/opening/import`, { rows: [{ row: 2, code: 'F1-03-03', sku: 'TIN', qty: 5, lotNo: 'T9', expiryDate: '2090-01-31' }], save: true });
  assert.equal(count.status, 200, JSON.stringify(count.body));
  assert.ok((await put(60, { lotNo: 'T3' })).status === 409, 'no floor cell is left');
});

test('it says why nothing fits', async () => {
  assert.match((await put(5000)).body.error, /ช่องว่างไม่พอ วางได้ \d+ จาก 5,000 CAN$/);
  await call('POST', '/api/products', { sku: 'ODD', name: 'ไม่มีหน่วยพาเลท', baseUom: 'PCS' });
  assert.match((await put(1, { sku: 'ODD', uom: 'PCS' })).body.error, /เพิ่มหน่วยแพ็ก/);
  assert.match((await put(1, { lotNo: '' })).body.error, /คุม Lot/);
  assert.match((await put(1, { expiryDate: '' })).body.error, /คุมวันหมดอายุ/);
  assert.equal((await put(0)).status, 400);
});

test('only operators of this company', async () => {
  assert.equal((await put(1, {}, 'viewer@test.local')).status, 403);
  assert.equal((await put(1, {}, 'boss@test.local')).status, 400);
});
