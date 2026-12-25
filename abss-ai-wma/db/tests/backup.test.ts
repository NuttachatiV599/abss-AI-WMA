// Integration test: the copy of a warehouse for when the system is down, through the API, all rolled back.
//   DATABASE_URL=… node --test db/tests/backup.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
const backup = (email = 'operator@test.local') => call('GET', `/api/warehouses/${warehouseId}/backup`, undefined, email);

before(async () => {
  await open();
  await addPeople([['operator@test.local', 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses', undefined, 'operator@test.local')).body;
});
after(close);

test('all stock in FIFO order, and every usable empty cell', async () => {
  const { status, body } = await backup();
  assert.equal(status, 200, JSON.stringify(body));
  const [{ n, q }] = await sql('SELECT count(*)::int AS n, sum(qty) AS q FROM inventory WHERE warehouse_id = $1 AND qty > 0', [warehouseId]);
  assert.ok(n > 0);
  assert.deepEqual([body.stock.length, body.stock.reduce((sum: number, s: any) => sum + s.qty, 0)], [n, Number(q)]);
  const keys = body.stock.map((s: any) => `${s.sku} ${s.receivedDate} ${s.expiryDate ?? '9999'}`);
  assert.deepEqual(keys, [...keys].sort());
  assert.ok(body.stock.every((s: any) => body.products.some((p: any) => p.sku === s.sku)));
  const taken = new Set(body.stock.map((s: any) => s.code));
  assert.ok(body.emptyCells.length > 0 && body.emptyCells.every((c: any) => !taken.has(c.code)));

  await sql("UPDATE locations SET status = 'blocked' WHERE warehouse_id = $1 AND code = $2", [warehouseId, body.emptyCells[0].code]);
  assert.equal((await backup()).body.emptyCells.length, body.emptyCells.length - 1, 'a closed cell takes no goods');
});

test('open orders come along for those who may pick', async () => {
  await call('POST', `/api/warehouses/${warehouseId}/orders`, { refDoc: 'SO-9', lines: [{ sku: 'PIP-18L', qty: 3 }] }, 'operator@test.local');
  assert.deepEqual((await backup()).body.orders.map((o: any) => [o.refDoc, o.lines[0].qty]), [['SO-9', 3]]);
  assert.deepEqual((await backup('viewer@test.local')).body.orders, []);
});

test('who took the file last, and no other company', async () => {
  const { takenAt, lastExport } = (await backup()).body;
  assert.equal(lastExport, null);
  const done = (body: object, email?: string) => call('POST', `/api/warehouses/${warehouseId}/backup/exported`, body, email ?? 'viewer@test.local');
  assert.equal((await done({ takenAt })).status, 200);
  assert.equal((await backup()).body.lastExport.actor, 'viewer@test.local');
  assert.equal((await done({})).status, 400);
  assert.equal((await done({ takenAt }, 'boss@test.local')).status, 404);
  assert.equal((await backup('boss@test.local')).status, 404);
});
