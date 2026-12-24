// Integration test: moving goods between two cells through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/transfer.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, addPeople, call, close, open } from './api.ts';

let warehouseId: string;
let cells: any[];
let from: string;
let to: string;
const move = (body: object, email = 'operator@test.local') => call('POST', '/api/movements', { warehouseId, sku: 'SOAP', uom: 'PCS', ...body }, email);
const transfer = (body: object, email?: string) => move({ type: 'transfer', fromCode: from, toCode: to, ...body }, email);
const stock = async (code: string) => (await call('GET', `/api/locations/${cells.find((l) => l.code === code).id}`)).body.stock
  .map((s: any) => [s.lot_no, s.qty, s.expiry_date]);

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  cells = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty' && l.capacity_uom === 'PALLET');
  [from, to] = cells.map((l) => l.code);
  await call('POST', '/api/products', { sku: 'SOAP', name: 'สบู่', baseUom: 'PCS', packs: [{ uom: 'PALLET', factor: 100 }] });
  for (const [lotNo, qty, expiryDate] of [['A', 60, '2090-01-31'], ['B', 40, '2090-02-28']]) {
    assert.equal((await move({ type: 'receive', toCode: from, qty, lotNo, expiryDate })).status, 200);
  }
});
after(close);

test('several Lots in the cell: the person is told which, and nothing moves', async () => {
  const res = await transfer({ qty: 10 });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /ระบุ Lot.*A \(60 PCS\), B \(40 PCS\)/);
  assert.match((await transfer({ qty: 10, lotNo: 'C' })).body.error, /ไม่มี Lot C/);
  assert.match((await transfer({ qty: 61, lotNo: 'A' })).body.error, /60 จาก 61 PCS/);
  assert.deepEqual(await stock(to), []);
});

test('goods keep their own expiry date, whatever is sent', async () => {
  const res = await transfer({ qty: 60, lotNo: 'A', fromCode: ` ${from.toLowerCase()} `, expiryDate: '2030-01-01' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await stock(to), [['A', 60, '2090-01-31']]);
});

test('the only Lot there needs no naming', async () => {
  const res = await transfer({ qty: 10 });
  assert.equal(res.body.lotNo, 'B', JSON.stringify(res.body));
});

test('no more goes in than fits', async () => {
  assert.equal((await move({ type: 'receive', toCode: from, qty: 40, lotNo: 'B', expiryDate: '2090-02-28' })).status, 200);
  const res = await transfer({ qty: 31 });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /รับได้อีก 30 PCS จาก 31/);
  assert.equal((await transfer({ qty: 30 })).status, 200, 'exactly full is fine');
  assert.match((await transfer({ qty: 1 })).body.error, /รับได้อีก 0 PCS/);
});

test('refused: same cell, missing or unknown cell, a viewer, a cell without the product', async () => {
  assert.match((await transfer({ qty: 1, toCode: from.toLowerCase() })).body.error, /ช่องเดียวกัน/);
  assert.equal((await transfer({ qty: 1, toCode: '' })).status, 400);
  assert.match((await transfer({ qty: 1, toCode: 'Z-99-99-99' })).body.error, /ไม่พบ Location/);
  assert.equal((await transfer({ qty: 1 }, 'viewer@test.local')).status, 403);
  assert.match((await transfer({ qty: 1, fromCode: cells[2].code })).body.error, /ไม่มี SOAP/);
});
