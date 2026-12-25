// Integration test: stock alerts and the bell, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/alerts.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const MANAGER = 'manager@test.local', SECOND = 'second@test.local', OPERATOR = 'operator@test.local', BOSS = 'boss@test.local';
let warehouseId: string, today: string, rack: string[];
const ok = (res: any) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const day = (ahead: number) => new Date(Date.parse(today) + ahead * 86_400_000).toISOString().slice(0, 10);
const product = async (sku: string, extra: object = {}) => ok(await call('POST', '/api/products', { sku, name: sku, baseUom: 'PCS', ...extra }));
const change = async (sku: string, extra: object) => {
  const p = ok(await call('GET', '/api/products')).find((x: any) => x.sku === sku);
  return ok(await call('PUT', `/api/products/${p.id}`, { sku, name: sku, baseUom: 'PCS', weightKg: p.weight_kg, minStock: p.min_stock, ...extra }));
};
const move = async (type: string, sku: string, qty: number, extra: object) => ok(await call('POST', '/api/movements', { warehouseId, type, sku, qty, uom: 'PCS', ...extra }));
const page = async (email = MANAGER) => ok(await call('GET', '/api/alerts', undefined, email));
const about = async (sku: string) => (await page()).alerts.filter((a: any) => a.sku === sku);
const kinds = async (sku: string) => (await about(sku)).map((a: any) => a.kind);
const bell = async (email = MANAGER) => ok(await call('GET', '/api/notifications', undefined, email));
const look = async (ids: string[], email = MANAGER) => ok(await call('POST', '/api/notifications/seen', { alerts: ids }, email));
const rung = async (sku: string, email = MANAGER) => (await bell(email)).alerts.filter((a: any) => a.sku === sku).map((a: any) => a.kind);

before(async () => {
  await open();
  await addPeople([[MANAGER, 'manager', DEMO], [SECOND, 'manager', DEMO], [OPERATOR, 'operator', DEMO], [BOSS, 'admin', OTHER]]);
  warehouseId = ok(await call('GET', '/api/warehouses'))[0].id;
  [{ today }] = await sql("SELECT (now() AT TIME ZONE 'Asia/Bangkok')::date AS today");
  const empty = ok(await call('GET', `/api/warehouses/${warehouseId}/scene`)).locations.filter((l: any) => l.occupancy === 'empty').map((l: any) => l.code);
  rack = empty.filter((c: string) => c.startsWith('A-'));
  assert.ok(rack.length > 8, 'the demo has empty rack cells');
});
after(close);

test('below the minimum, at it, and nothing left', async () => {
  await product('NUT', { minStock: 10 });
  await product('FREE');
  assert.deepEqual(await kinds('NUT'), ['out']);
  assert.deepEqual(await kinds('FREE'), [], 'nobody asked');
  await move('receive', 'NUT', 10, { toCode: rack[0] });
  assert.deepEqual(await kinds('NUT'), [], 'the minimum itself is enough');
  await move('pick', 'NUT', 1, { fromCode: rack[0] });
  const [low] = await about('NUT');
  assert.deepEqual([low.kind, low.qty, low.limit, low.uom, low.warehouse], ['low', 9, 10, 'PCS', null]);
  await change('NUT', { minStock: '' });
  assert.deepEqual(await kinds('NUT'), []);
});

test('goods that cannot be picked do not count', async () => {
  await product('PIN', { minStock: 5 });
  await move('receive', 'PIN', 8, { toCode: rack[1] });
  assert.deepEqual(await kinds('PIN'), []);
  await sql("UPDATE locations SET status = 'blocked' WHERE warehouse_id = $1 AND code = $2", [warehouseId, rack[1]]);
  assert.deepEqual(await kinds('PIN'), ['out'], 'closed cell');
  await sql("UPDATE locations SET status = 'active' WHERE warehouse_id = $1 AND code = $2", [warehouseId, rack[1]]);
  await sql("UPDATE inventory SET stock_status = 'on_hold' WHERE product_id = (SELECT id FROM products WHERE sku = 'PIN' AND tenant_id = $1)", [DEMO]);
  assert.deepEqual(await kinds('PIN'), ['out'], 'on hold');
  await sql("UPDATE inventory SET stock_status = 'good', expiry_date = $2 WHERE product_id = (SELECT id FROM products WHERE sku = 'PIN' AND tenant_id = $1)", [DEMO, day(-1)]);
  assert.deepEqual(await kinds('PIN'), ['out', 'expired']);
  await sql("UPDATE inventory SET expiry_date = $2 WHERE product_id = (SELECT id FROM products WHERE sku = 'PIN' AND tenant_id = $1)", [DEMO, today]);
  assert.deepEqual(await kinds('PIN'), ['expiring'], 'good until the end of its day');
});

test('expiry: one alert a Lot and date, by the days that are set', async () => {
  await product('MILK');
  await move('receive', 'MILK', 5, { toCode: rack[2], lotNo: 'M1', expiryDate: day(30) });
  await move('receive', 'MILK', 7, { toCode: rack[3], lotNo: 'M1', expiryDate: day(30) });
  await move('receive', 'MILK', 7, { toCode: rack[4], lotNo: 'M2', expiryDate: day(31) });
  const [only, ...none] = await about('MILK');
  assert.deepEqual([only.kind, only.lotNo, only.qty, only.daysLeft, only.expiryDate, only.cells, only.cellCount, none.length], ['expiring', 'M1', 12, 30, day(30), [rack[2], rack[3]].sort(), 2, 0]);

  assert.equal((await call('PUT', '/api/alert-settings', { expiryDays: 60 }, OPERATOR)).status, 403);
  for (const bad of ['', 0, 731, 'x']) assert.equal((await call('PUT', '/api/alert-settings', { expiryDays: bad })).status, 400, String(bad));
  ok(await call('PUT', '/api/alert-settings', { expiryDays: '31' }));
  assert.deepEqual((await about('MILK')).map((a: any) => a.lotNo), ['M1', 'M2'], 'soonest first');
  assert.equal((await page()).expiryDays, 31);
  const [log] = await sql("SELECT before, after FROM audit_log WHERE entity = 'alert_settings' ORDER BY id DESC LIMIT 1");
  assert.deepEqual(log, { before: { expiryDays: 30 }, after: { expiryDays: 31 } });
  ok(await call('PUT', '/api/alert-settings', { expiryDays: 30 }));
});

test('a cell that carries too much, once the weights are known', async () => {
  await product('LEAD');
  await move('receive', 'LEAD', 101, { toCode: rack[5] });
  const heavy = async () => (await page()).alerts.filter((a: any) => a.kind === 'overweight' && a.cells[0] === rack[5]);
  const { blind } = await page();
  assert.ok(blind.noWeight >= 1);
  await change('LEAD', { weightKg: 9.9 });
  assert.deepEqual(await heavy(), [], '999.9 of 1,000 kg');
  assert.equal((await page()).blind.noWeight, blind.noWeight - 1);
  await change('LEAD', { weightKg: 10 });
  const [cell] = await heavy();
  assert.deepEqual([cell.qty, cell.limit, cell.warehouse !== null], [1010, 1000, true]);
  await move('pick', 'LEAD', 1, { fromCode: rack[5] });
  assert.deepEqual(await heavy(), [], 'exactly what it carries');
});

test('a seen alert leaves the bell of that person only, and rings again when it gets worse or comes back', async () => {
  await product('CORK', { minStock: 10 });
  await move('receive', 'CORK', 4, { toCode: rack[6] });
  assert.deepEqual(await rung('CORK'), ['low']);
  const { count } = await bell();
  const [{ id }] = await about('CORK');
  assert.equal((await look([id])).count, count - 1);
  assert.deepEqual([await rung('CORK'), await rung('CORK', SECOND)], [[], ['low']]);
  assert.equal((await about('CORK'))[0].seen, true, 'still on the page');
  assert.equal((await look([id])).count, count - 1, 'twice is fine');

  await move('pick', 'CORK', 1, { fromCode: rack[6] });
  assert.deepEqual(await rung('CORK'), [], 'less, but the same news');
  await move('pick', 'CORK', 3, { fromCode: rack[6] });
  assert.deepEqual(await rung('CORK'), ['out']);
  await look([(await about('CORK'))[0].id]);

  await move('receive', 'CORK', 20, { toCode: rack[6] });
  await bell(SECOND); // anyone asking is enough to notice that it is over
  await move('pick', 'CORK', 20, { fromCode: rack[6] });
  assert.deepEqual(await rung('CORK'), ['out'], 'news again');
});

test('who may see what, and companies do not meet', async () => {
  assert.equal((await call('GET', '/api/notifications', undefined, OPERATOR)).status, 403);
  await sql("UPDATE memberships SET deny = '{files}' WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)", [DEMO, SECOND]);
  const only = await bell(SECOND);
  assert.deepEqual([only.files, only.alerts.length > 0], [[], true]);
  await sql("UPDATE memberships SET deny = '{alerts}' WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)", [DEMO, SECOND]);
  assert.deepEqual((await bell(SECOND)).alerts, []);

  const mine = (await page()).alerts[0].id;
  await look([mine]);
  assert.deepEqual((await page(BOSS)).alerts, []);
  await bell(BOSS);
  assert.equal((await page()).alerts[0].seen, true, 'another company asking clears nothing here');
  for (const bad of ['x', [1], Array(1001).fill('a'), ['a'.repeat(201)]]) assert.equal((await call('POST', '/api/notifications/seen', { alerts: bad })).status, 400);
  await look(['low:gone']);
  await bell();
  assert.equal(Number((await sql("SELECT count(*) AS n FROM alert_views WHERE alert = 'low:gone'"))[0].n), 0, 'nothing piles up');
});

test('the minimum comes from Excel too, and an empty cell keeps it', async () => {
  const load = (row: object) => call('POST', '/api/products/import', { rows: [{ row: 2, sku: 'XL', ...row }], save: true });
  ok(await load({ name: 'x', baseUom: 'PCS', minStock: '1,200' }));
  ok(await load({ name: 'y' }));
  assert.equal((await about('XL'))[0].limit, 1200);
  assert.equal((await call('POST', '/api/products', { sku: 'NEG', name: 'x', baseUom: 'PCS', minStock: -1 })).status, 400);
});
