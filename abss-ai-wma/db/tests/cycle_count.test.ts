// Integration test: cycle counts and adjustments through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/cycle_count.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const OPERATOR = 'operator@test.local';
let base: string, warehouseId: string;
let cells: { id: string; code: string }[]; // empty pallet cells

const move = (type: string, code: string, qty: number, more: object = {}) =>
  call('POST', '/api/movements', { warehouseId, type, sku: 'NAIL', qty, uom: 'PCS', [type === 'receive' ? 'toCode' : 'fromCode']: code, ...more });
const start = async (...codes: string[]) => {
  const res = await call('POST', `${base}/counts`, { codes });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { id: string; no: number };
};
const look = async (count: string, cell: { id: string }) => (await call('GET', `${base}/counts/${count}/cells/${cell.id}`, undefined, OPERATOR)).body;
/** Counts a cell: `qtys` for what the system knows, in order. */
const count = async (id: string, cell: { id: string }, qtys: unknown[], found: object[] = [], seen?: string) => {
  const sheet = await look(id, cell);
  return call('PUT', `${base}/counts/${id}/cells/${cell.id}`, { seen: seen ?? sheet.seen, goods: (sheet.goods ?? []).map((g: any, i: number) => ({ balanceId: g.balanceId, qty: qtys[i] })), found }, OPERATOR);
};
const sheet = async (id: string, email?: string) => (await call('GET', `${base}/counts/${id}`, undefined, email)).body;
const finish = async (id: string, reason: string | null = 'lost', more: object = {}) => {
  const { revision, lines } = await sheet(id);
  return call('POST', `${base}/counts/${id}/close`, { revision, reasons: reason ? lines.map((l: any) => ({ id: l.id, reason })) : [], ...more });
};
/** The ledger's adjustments of one cell, newest last: a test's history is all of one moment, so the API cannot order it. */
const adjusted = (cell: { id: string }) => sql(
  `SELECT m.qty, m.to_location_id IS NOT NULL AS "in", m.ref_doc, a.reason, a.note FROM stock_movements m JOIN stock_adjustments a ON a.movement_id = m.id
    WHERE $1 IN (m.from_location_id, m.to_location_id)`, [cell.id]);
const stock = async (cell: { id: string }) => (await call('GET', `/api/locations/${cell.id}`)).body;

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  base = `/api/warehouses/${warehouseId}`;
  cells = (await call('GET', `${base}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty' && l.zone_code === 'A');
  assert.equal((await call('POST', '/api/products', { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS', packs: [{ uom: 'BOX', factor: 10 }] })).status, 200);
  assert.equal((await call('POST', '/api/products', { sku: 'GLUE', name: 'กาว', baseUom: 'PCS', lotControl: true })).status, 200);
});
after(close);

test('who may do what', async () => {
  const { id } = await start(cells[9].code);
  assert.equal((await call('POST', `${base}/counts`, { codes: [cells[8].code] }, OPERATOR)).status, 403);
  assert.equal((await call('GET', `${base}/counts`, undefined, 'viewer@test.local')).status, 403);
  assert.equal((await call('GET', `${base}/counts/${id}`, undefined, 'boss@test.local')).status, 404);
  assert.equal((await call('POST', `${base}/counts/${id}/close`, {}, OPERATOR)).status, 403);
  assert.equal((await call('DELETE', `${base}/counts/${id}`)).status, 200);
  assert.equal((await count(id, cells[9], [])).status, 409, 'a cancelled count takes no numbers');
  assert.equal((await call('POST', '/api/movements', { warehouseId, type: 'adjust', sku: 'NAIL', qty: 1, uom: 'PCS', toCode: cells[9].code }, OPERATOR)).status, 400);
});

test('the most picked goods are class A and come first; a cell is on one open count at a time', async () => {
  const [a, b] = cells;
  await move('receive', a.code, 100);
  for (let i = 0; i < 20; i++) await move('pick', a.code, 1);
  const list = (await call('GET', `${base}/counts/suggest?n=200`)).body;
  assert.deepEqual([list[0].code, list[0].abc, list[0].due, list[0].lastCounted], [a.code, 'A', true, null]);
  assert.equal(list.at(-1).abc, null, 'empty cells last');
  assert.equal((await call('GET', `${base}/counts/suggest?n=1&zone=F1`)).body[0].code.slice(0, 2), 'F1');
  const { id } = await start(a.code.toLowerCase(), a.code, b.code);
  assert.equal((await sheet(id)).cells.length, 2);
  const again = await call('POST', `${base}/counts`, { codes: [a.code, 'Z-99-99'] });
  assert.equal(again.status, 409);
  assert.match(again.body.error, new RegExp(`ไม่พบช่อง Z-99-99 · ${a.code} อยู่ในใบนับอื่น`));
  assert.ok(!(await call('GET', `${base}/counts/suggest?n=200`)).body.some((c: any) => c.code === a.code));
  await call('DELETE', `${base}/counts/${id}`);
});

test('a counter learns what differs, never how much; closing posts the difference with its reason', async () => {
  const [a, b, c] = cells; // a: 80 NAIL, b and c empty
  const { id, no } = await start(a.code, b.code, c.code);
  assert.doesNotMatch(JSON.stringify(await look(id, a)), /"(qty|expected)"/);
  assert.equal((await count(id, a, [''])).status, 400, 'an empty box is not zero');
  assert.deepEqual((await count(id, a, [77])).body.different, [{ sku: 'NAIL', lotNo: '' }]);
  assert.equal((await count(id, b, [], [{ sku: 'glue', qty: 4 }])).status, 400, 'a Lot is needed');
  assert.equal((await count(id, b, [], [{ sku: 'glue', qty: 4, lotNo: 'G1' }])).status, 200);
  assert.equal((await count(id, a, [77], [{ sku: 'NAIL', qty: 1 }])).status, 409, 'already on the sheet');

  const seen = await sheet(id, OPERATOR);
  assert.equal(seen.lines, undefined);
  assert.deepEqual(seen.cells.map((x: any) => [x.different, Boolean(x.countedAt)]), [[true, true], [true, true], [false, false]]);
  assert.match((await finish(id, null)).body.error, /เลือกเหตุผล/);
  assert.match((await finish(id, 'other')).body.error, /หมายเหตุ/);
  assert.match((await finish(id, 'lost', { revision: 1 })).body.error, /มีคนนับเพิ่ม/);
  assert.equal((await stock(a)).stock[0].qty, 80, 'nothing changed yet');

  const done = await finish(id);
  assert.deepEqual(done.body, { no, cells: 3, counted: 2, adjusted: 2 }, JSON.stringify(done.body));
  assert.equal((await stock(a)).stock[0].qty, 77);
  assert.deepEqual(await adjusted(a), [{ qty: 3, in: false, ref_doc: `COUNT-${no}`, reason: 'lost', note: null }]);
  assert.deepEqual((await stock(b)).stock.map((s: any) => [s.sku, s.lot_no, s.qty]), [['GLUE', 'G1', 4]]);

  const { closed } = (await call('GET', `${base}/counts`)).body;
  assert.deepEqual([closed[0].no, closed[0].cells, closed[0].counted, closed[0].different], [no, 3, 2, 2]);
  const states = (await call('GET', `${base}/counts/suggest?n=200`)).body;
  assert.equal(states.find((x: any) => x.code === a.code).due, false);
  assert.equal(states.find((x: any) => x.code === c.code).due, true, 'a cell nobody counted is still due');
  assert.equal((await finish(id)).status, 409, 'closed once');
});

test('the warehouse stays open: what moves is counted again, never adjusted twice', async () => {
  const [a] = cells; // 77
  const { id } = await start(a.code);
  const { seen } = await look(id, a);
  assert.equal((await move('pick', a.code, 2)).status, 200, 'goods move while the cell is on a count'); // 75
  const late = await count(id, a, [77], [], seen);
  assert.deepEqual([late.status, late.body.details], [409, { recount: true }]);

  await count(id, a, [70]);
  await move('pick', a.code, 5); // 70 in the system: what was counted no longer means anything
  assert.equal((await sheet(id)).lines[0].problem, 'moved');
  const refused = await finish(id);
  assert.match(refused.body.error, new RegExp(`${a.code} มีของเข้าหรือออก`));
  assert.equal((await stock(a)).stock[0].qty, 70);

  await count(id, a, [70]);
  await move('pick', a.code, 1); // a cell that agreed may go on moving
  assert.deepEqual([(await finish(id)).body.adjusted, (await stock(a)).stock[0].qty], [0, 69]);
});

test('found goods that were received meanwhile are not posted twice', async () => {
  const d = cells[3];
  const { id } = await start(d.code);
  await count(id, d, [], [{ sku: 'NAIL', qty: 6 }]);
  await move('receive', d.code, 6);
  assert.equal((await finish(id)).status, 409);
  await count(id, d, [6]);
  assert.equal((await finish(id)).body.adjusted, 0);
  assert.equal((await stock(d)).stock[0].qty, 6);
});

test('a shortage names the open pick orders that may explain it; a manager can send a cell back', async () => {
  const [a] = cells; // 69
  const order = await call('POST', `${base}/orders`, { lines: [{ sku: 'NAIL', qty: 5, uom: 'PCS' }] });
  assert.equal(order.status, 200, JSON.stringify(order.body));
  const { id } = await start(a.code);
  await count(id, a, [64], [{ sku: 'GLUE', lotNo: 'G9', qty: 2 }]);
  const line = (await sheet(id)).lines.find((l: any) => l.sku === 'NAIL');
  assert.deepEqual([line.orders.length, line.expected, line.counted], [1, 69, 64]);
  assert.equal((await call('POST', `${base}/counts/${id}/cells/${a.id}/recount`)).status, 200);
  assert.deepEqual([(await sheet(id)).cells[0].countedAt, (await sheet(id)).cells[0].different, (await sheet(id)).lines.length], [null, false, 0]);
  assert.match((await finish(id)).body.error, /ยังไม่ได้นับ/);
  assert.deepEqual((await look(id, a)).found.map((f: any) => f.sku), ['GLUE'], 'found goods stay on the list');
  await count(id, a, [69], [{ sku: 'GLUE', lotNo: 'G9', qty: 0 }]);
  assert.equal((await finish(id)).body.adjusted, 0);
});

test('a closed cell can lose goods to a count but not gain them', async () => {
  const d = cells[3]; // 6
  await call('PATCH', `/api/locations/${d.id}`, { status: 'blocked' });
  const { id } = await start(d.code);
  await count(id, d, [8]);
  assert.match((await finish(id)).body.error, /ปิดอยู่/);
  await count(id, d, [0]);
  assert.equal((await finish(id)).status, 200);
  assert.equal((await stock(d)).stock.length, 0);
  await call('PATCH', `/api/locations/${d.id}`, { status: 'active' });
});

test('found goods take the received date of their Lot, not of today', async () => {
  const [, b, , d] = cells; // b: GLUE G1
  await sql("UPDATE inventory SET received_at = '2026-01-05T03:00Z' WHERE location_id = $1", [b.id]);
  const { id } = await start(d.code);
  await count(id, d, [], [{ sku: 'GLUE', lotNo: 'G1', qty: 1 }]);
  assert.equal((await finish(id, 'found')).status, 200);
  assert.equal((await stock(d)).stock[0].received_at.slice(0, 10), '2026-01-05');
});

test('one balance is adjusted on the spot, with a reason and on the number that was seen', async () => {
  const [a] = cells; // 69
  const [s] = (await stock(a)).stock;
  const adjust = (more: object, email?: string) => call('POST', `${base}/adjust`, { balanceId: s.id, version: s.version, qty: 60, reason: 'damaged', note: 'พาเลทล้ม', ...more }, email);
  assert.equal((await adjust({}, OPERATOR)).status, 403);
  assert.equal((await adjust({ reason: undefined })).status, 400);
  assert.equal((await adjust({ qty: '' })).status, 400);
  assert.equal((await adjust({ qty: 69 })).status, 400);
  assert.deepEqual((await adjust({})).body, { code: a.code, sku: 'NAIL', uom: 'PCS', before: 69, after: 60 });
  assert.equal((await adjust({ qty: 50 })).status, 409, 'the number on the screen is old now');
  assert.equal((await stock(a)).stock[0].qty, 60);
  assert.deepEqual((await adjusted(a)).find((x) => x.reason === 'damaged'), { qty: 9, in: false, ref_doc: null, reason: 'damaged', note: 'พาเลทล้ม' });
  await assert.rejects(async () => { await sql('SAVEPOINT s'); try { await sql('SET LOCAL ROLE awm_app'); await sql('DELETE FROM stock_adjustments'); } finally { await sql('ROLLBACK TO SAVEPOINT s'); } }, /permission denied/);
});
