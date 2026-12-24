// Integration test: received dates and FIFO picking through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/fifo.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
let free: string[];
const post = (path: string, body: object, email?: string) => call('POST', `/api/warehouses/${warehouseId}/${path}`, body, email);
const pick = (qty: number, more: object = {}) => post('pick', { sku: 'NAIL', qty, ...more }, 'operator@test.local');
const taken = (res: any) => res.body.lines.map((l: any) => [l.code, l.lotNo, l.qty]);

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  free = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty').map((l: any) => l.code);
  await call('POST', '/api/products', { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS', packs: [{ uom: 'BOX', factor: 10 }] });
});
after(close);

test('opening stock brings its received date', async () => {
  const [a, b, c, d, e] = free;
  const row = (code: string, lotNo: string, receivedDate?: string, expiryDate?: string) => ({ row: 2, code, sku: 'NAIL', qty: 10, lotNo, receivedDate, expiryDate });
  const future = (await post('opening/import', { rows: [row(a, 'X', '2099-01-01')] })).body.rows[0];
  assert.match(future.error, /ยังมาไม่ถึง/);
  const rows = [row(a, 'NEW', '15/11/2569'), row(b, 'OLD', '2026-09-01'), row(c, 'SAME-DAY', '2026-10-01', '2090-12-31'), row(d, 'SAME-DAY-SOON', '2026-10-01', '2090-06-30'),
    row(e, 'EXPIRED', '2026-01-01', '2026-02-01')];
  assert.equal((await post('opening/import', { rows, save: true })).status, 200);
  const again = (await post('opening/import', { rows: [row(a, 'NEW'), row(b, 'OLD', '2026-08-01')] })).body.rows;
  assert.deepEqual(again.map((r: any) => r.action), ['same', 'update'], 'an empty date erases nothing');
  const { count } = (await call('GET', `/api/warehouses/${warehouseId}/opening`)).body;
  assert.equal(count.lines.find((l: any) => l.lotNo === 'NEW').receivedDate, '2026-11-15');
  const saved = await call('PUT', `/api/warehouses/${warehouseId}/opening/counts`, { counts: count.lines.map((l: any) => ({ id: l.id, qty: 10 })) });
  assert.equal((await post('opening/confirm', { revision: saved.body.revision })).status, 200);
});

test('the plan is oldest first, then soonest to expire, and says what it passes over', async () => {
  const [a, b, c, d, e] = free;
  const res = await pick(3.2, { uom: 'BOX' });
  assert.deepEqual(taken(res), [[b, 'OLD', 10], [d, 'SAME-DAY-SOON', 10], [c, 'SAME-DAY', 10], [a, 'NEW', 2]], JSON.stringify(res.body));
  assert.deepEqual(res.body.skipped, [{ code: e, qty: 10, reason: 'expired' }]);
  assert.deepEqual(taken(await pick(5, { lotNo: 'NEW' })), [[a, 'NEW', 5]]);
  assert.match((await pick(41)).body.error, /มีให้เบิก 40 จาก 41 PCS/);
  assert.equal((await pick(0)).status, 400);
  assert.equal((await pick(1, { uom: 'CASE' })).status, 400);
  assert.equal((await post('pick', { sku: 'NAIL', qty: 1 }, 'viewer@test.local')).status, 403);
  assert.equal((await post('pick', { sku: 'NAIL', qty: 1 }, 'boss@test.local')).status, 400);
});

test('goods that move keep their place in the queue', async () => {
  const [, b] = free;
  const to = free[6];
  assert.equal((await post('empty-cells', { moves: [{ fromCode: b, toCode: to }] })).status, 200);
  assert.deepEqual(taken(await pick(1)), [[to, 'OLD', 1]]);
  const move = { warehouseId, type: 'transfer', sku: 'NAIL', qty: 4, uom: 'PCS', fromCode: free[3], toCode: free[7], lotNo: 'SAME-DAY-SOON' };
  assert.equal((await call('POST', '/api/movements', move)).status, 200);
  const line = (await pick(24)).body.lines.find((l: any) => l.code === free[7]);
  assert.deepEqual([line.receivedDate, line.expiryDate], ['2026-10-01', '2090-06-30'], 'the expiry date came along too');
});

test('saving takes the plan that was seen, or nothing', async () => {
  const seen = (await pick(12)).body.key;
  assert.equal((await pick(2, { save: true, plan: (await pick(2)).body.key })).status, 200);
  const stale = await pick(12, { save: true, plan: seen });
  assert.equal(stale.status, 409);
  const done = await pick(12, { save: true, plan: stale.body.details.key, refDoc: 'SO-1' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const [{ left }] = await sql("SELECT sum(qty) AS left FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = 'NAIL'");
  assert.equal(left, 50 - 14);
  assert.deepEqual((await sql("SELECT DISTINCT movement_type FROM stock_movements WHERE ref_doc = 'SO-1'")).map((r: any) => r.movement_type), ['pick']);
});

test('a closed cell is passed over', async () => {
  const first = (await pick(1)).body.lines[0];
  await call('PATCH', `/api/locations/${first.locationId}`, { status: 'blocked' });
  const res = (await pick(1)).body;
  assert.notEqual(res.lines[0].code, first.code);
  assert.ok(res.skipped.some((s: any) => s.code === first.code && s.reason === 'closed'));
});
