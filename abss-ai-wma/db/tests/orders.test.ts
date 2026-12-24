// Integration test: pick orders through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/orders.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
let cells: string[];
const OPERATOR = 'operator@test.local';
const orders = (method: string, path = '', body?: unknown, email = OPERATOR) => call(method, `/api/warehouses/${warehouseId}/orders${path}`, body, email);
const create = async (lines: object[], more: object = {}) => {
  const res = await orders('POST', '', { lines, ...more });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { id: string; no: number };
};
const plan = (id: string) => orders('POST', `/${id}/pick`, {});
const walk = (res: any) => res.body.stops.map((s: any) => [s.code, ...s.picks.map((p: any) => `${p.sku} ${p.lotNo} ${p.qty}`)]);
const left = async (sku: string) => Number((await sql('SELECT coalesce(sum(qty), 0) AS q FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = $1', [sku]))[0].q);

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  cells = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty').map((l: any) => l.code);
  await call('POST', '/api/products', { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS', packs: [{ uom: 'BOX', factor: 10 }] });
  await call('POST', '/api/products', { sku: 'GLUE', name: 'กาว', baseUom: 'PCS' });
  const row = (cell: number, sku: string, lotNo: string, receivedDate: string, expiryDate?: string) => ({ row: 2, code: cells[cell], sku, qty: 10, lotNo, receivedDate, expiryDate });
  // the oldest nails are the furthest along the walk; glue shares a cell with nails
  const rows = [row(0, 'NAIL', 'NEW', '2026-11-01'), row(0, 'GLUE', 'G1', '2026-10-01'), row(1, 'GLUE', 'G0', '2026-09-01', '2026-10-01'), row(2, 'NAIL', 'OLD', '2026-08-01')];
  assert.equal((await call('POST', `/api/warehouses/${warehouseId}/opening/import`, { rows, save: true })).status, 200);
  const { count } = (await call('GET', `/api/warehouses/${warehouseId}/opening`)).body;
  const saved = await call('PUT', `/api/warehouses/${warehouseId}/opening/counts`, { counts: count.lines.map((l: any) => ({ id: l.id, qty: 10 })) });
  assert.equal((await call('POST', `/api/warehouses/${warehouseId}/opening/confirm`, { revision: saved.body.revision })).status, 200);
});
after(close);

test('the Lots to choose from, in the order FIFO takes them', async () => {
  const lots = async (sku: string, email = OPERATOR) => call('GET', `/api/warehouses/${warehouseId}/lots?sku=${sku}`, undefined, email);
  const nail = (await lots('nail')).body;
  assert.deepEqual([nail.uom, ...nail.lots.map((l: any) => [l.lotNo, l.receivedDate, l.free, l.cells])], ['PCS', ['OLD', '2026-08-01', 10, 1], ['NEW', '2026-11-01', 10, 1]]);
  assert.deepEqual((await lots('GLUE')).body.lots.map((l: any) => l.lotNo), ['G1'], 'an expired Lot is not offered');
  assert.equal((await lots('NOPE')).status, 404);
  assert.equal((await lots('NAIL', 'viewer@test.local')).status, 403);
  assert.equal((await lots('NAIL', 'boss@test.local')).status, 404, 'another company');
});

test('one walk for all products: FIFO chooses the cells, the walk orders them', async () => {
  const { id, no } = await create([{ sku: 'nail', qty: 1.2, uom: 'BOX' }, { sku: 'GLUE', qty: 4 }], { refDoc: 'SO-1', note: 'ส่งบ่าย' });
  const res = await plan(id);
  assert.deepEqual(walk(res), [[cells[0], 'NAIL NEW 2', 'GLUE G1 4'], [cells[2], 'NAIL OLD 10']], JSON.stringify(res.body));
  assert.deepEqual(res.body.skipped.map((s: any) => [s.sku, s.code, s.reason]), [['GLUE', cells[1], 'expired']]);
  assert.deepEqual(res.body.short, []);
  assert.equal(await left('NAIL'), 20, 'a plan takes nothing');

  const done = await orders('POST', `/${id}/pick`, { save: true, plan: res.body.key });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([await left('NAIL'), await left('GLUE')], [8, 16]);
  assert.equal((await sql("SELECT count(*)::int AS n FROM stock_movements WHERE ref_doc = $1 AND movement_type = 'pick'", [`PICK-${no}`]))[0].n, 3);
  const kept = (await orders('GET', `/${id}`)).body;
  assert.deepEqual([kept.status, kept.closedBy, kept.picks.length, kept.lines[0].uom], ['picked', OPERATOR, 3, 'BOX']);

  const again = await orders('POST', `/${id}/pick`, { save: true, plan: res.body.key });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /เบิกไปแล้ว/);
  assert.equal(await left('NAIL'), 8, 'confirming twice takes the goods once');
});

test('the walk finishes one zone before the next', async () => {
  const { id } = await create([{ sku: 'PIP-18L', qty: 250 }, { sku: 'OIL-1L', qty: 5, uom: 'PALLET' }]);
  const zones = (await plan(id)).body.stops.map((s: any) => s.code.split('-')[0]);
  assert.ok(zones.length > 4 && zones.includes('A') && zones.includes('F1'), zones.join());
  assert.deepEqual(zones, [...zones].sort());
});

test('two lines cannot be promised the same goods, and a named Lot is served first', async () => {
  // left: NAIL NEW 8, all in one cell
  const { id } = await create([{ sku: 'NAIL', qty: 5 }, { sku: 'NAIL', qty: 6, lotNo: 'NEW' }]);
  const res = await plan(id);
  assert.deepEqual(res.body.short, [{ sku: 'NAIL', lotNo: '', wanted: 5, found: 2, uom: 'PCS' }]);
  const save = await orders('POST', `/${id}/pick`, { save: true, plan: res.body.key });
  assert.equal(save.status, 409);
  assert.equal(await left('NAIL'), 8, 'all or nothing');
  await orders('DELETE', `/${id}`);
  assert.match((await plan(id)).body.error, /ถูกยกเลิก/);
});

test('saving takes the plan that was seen: a changed order or changed stock is shown first', async () => {
  const { id } = await create([{ sku: 'NAIL', qty: 2 }]);
  const seen = (await plan(id)).body.key;
  assert.equal((await orders('PUT', `/${id}`, { revision: 1, lines: [{ sku: 'NAIL', qty: 2 }, { sku: 'GLUE', qty: 1 }] })).status, 200);
  const stale = await orders('POST', `/${id}/pick`, { save: true, plan: seen });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /เปลี่ยนไป/);
  assert.equal((await orders('PUT', `/${id}`, { revision: 1, lines: [{ sku: 'NAIL', qty: 9 }] })).status, 409, 'an edit of an old revision');
  assert.equal((await orders('POST', `/${id}/pick`, { save: true, plan: stale.body.details.key })).status, 200);
});

test('the same product, unit and Lot twice is one line; bad lines are named', async () => {
  const { id } = await create([{ sku: 'GLUE', qty: 1 }, { sku: 'NAIL', qty: 1 }, { sku: 'GLUE', qty: 2 }]);
  assert.deepEqual((await orders('GET', `/${id}`)).body.lines.map((l: any) => [l.sku, l.qty]), [['GLUE', 3], ['NAIL', 1]]);
  const refused = async (lines: unknown, why: RegExp) => {
    const res = await orders('POST', '', { lines });
    assert.equal(res.status, 400);
    assert.match(res.body.error, why);
  };
  await refused([], /อย่างน้อย 1/);
  await refused([{ sku: 'GLUE', qty: 1 }, { sku: 'NOPE', qty: 1 }], /รายการที่ 2 \(NOPE\): ไม่พบสินค้า/);
  await refused([{ sku: 'GLUE', qty: 1, uom: 'BOX' }], /ไม่มีหน่วย BOX/);
  await refused([{ sku: 'GLUE', qty: 0 }], /จำนวน/);
});

test('a unit or product an open order needs', async () => {
  const { id } = await create([{ sku: 'NAIL', qty: 1, uom: 'BOX' }]);
  const nail = (await call('GET', '/api/products')).body.find((p: any) => p.sku === 'NAIL');
  await call('PUT', `/api/products/${nail.id}`, { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS' });
  assert.match((await plan(id)).body.error, /ไม่มีหน่วย BOX แล้ว/);
  const fresh = (await call('POST', '/api/products', { sku: 'NEVER-MOVED', name: 'x', baseUom: 'PCS' })).body;
  await create([{ sku: 'NEVER-MOVED', qty: 1 }]);
  assert.equal((await call('DELETE', `/api/products/${fresh.id}`)).status, 409);
});

test('the list, numbers, and who may do what', async () => {
  const { open: list, closed, free } = (await orders('GET')).body;
  assert.ok(list.every((o: any) => o.status === 'open') && closed.every((o: any) => o.status !== 'open'));
  assert.deepEqual([...list, ...closed].map((o: any) => o.no).sort((a: number, b: number) => a - b), [...list, ...closed].map((_: any, i: number) => i + 1), 'no number is used twice or skipped');
  assert.equal(free.GLUE, await left('GLUE') - 10, 'expired goods do not count');
  const { id } = list[0];
  assert.equal((await orders('GET', '', undefined, 'viewer@test.local')).status, 403);
  assert.equal((await orders('POST', `/${id}/pick`, {}, 'boss@test.local')).status, 404, 'another company');
  assert.equal((await orders('POST', '', { lines: [{ sku: 'GLUE', qty: 1 }] }, 'boss@test.local')).status, 400);
  assert.equal((await orders('GET', '/nonsense')).status, 400);
});
