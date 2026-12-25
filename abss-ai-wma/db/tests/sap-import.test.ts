// Integration test: files a person exported from SAP, as public/sap-import.js sends them; all rolled back.
//   DATABASE_URL=… node --test db/tests/sap-import.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const BOSS = 'boss@test.local';
let W: string, warehouse: string;
const ok = (res: any) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const post = (kind: string, rows: Record<string, unknown>[], save = false, extra = {}, email?: string) =>
  call('POST', '/api/import/sap', { kind, save, rows: rows.map((values, i) => ({ row: i + 2, values: kind === 'products' ? values : { warehouse, ...values } })), ...extra }, email);
const verdicts = (body: any) => body.items.map((i: any) => [i.label, i.action]);
const count = async (table: string) => Number((await sql(`SELECT count(*) AS n FROM ${table}`))[0].n);
const po = (document: string, sku: string, qty: unknown, more = {}) => ({ document, sku, qty, ...more });

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], [BOSS, 'admin', OTHER]]);
  W = (ok(await call('GET', '/api/warehouses')) as any[])[0].id;
  warehouse = (await sql('SELECT code FROM warehouses WHERE id = $1', [W]))[0].code;
});
after(close);

test('products: a look changes nothing, then they come in, without padding zeros', async () => {
  const was = await count('products');
  const rows = [{ sku: '000000000000910001', name: 'OIL', baseUom: 'CAN', lotControl: 'X' }, { sku: '910002', name: 'BOX', baseUom: 'PCS' }, { sku: '910003', name: '', baseUom: 'PCS' }];
  const look = ok(await post('products', rows));
  assert.deepEqual(verdicts(look), [['910001', 'create'], ['910002', 'create'], ['910003', 'error']]);
  assert.deepEqual(look.items[2].problems, [{ row: 4, text: 'ชื่อสินค้า ว่าง' }]);
  assert.equal(await count('products'), was);
  assert.equal((await post('products', rows, true)).status, 409, 'saving is for what was right');
  assert.equal(await count('products'), was);
  ok(await post('products', rows.slice(0, 2), true));
  assert.equal(await count('products'), was + 2);
  assert.deepEqual(verdicts(ok(await post('products', rows.slice(0, 2)))), [['910001', 'same'], ['910002', 'same']]);
});

test('documents: each has its own verdict, and the good ones can come in alone', async () => {
  const was = await count('purchase_orders');
  const rows = [po('4600000001', '910001', 5, { uom: 'CAN', supplier: 'ACME', expectedDate: '20270131' }), po('4600000001', '910002', '1,000'), po('4600000002', 'NONE', 1), po('4600000002', '910002', 'x')];
  const look = ok(await post('purchases', rows));
  assert.deepEqual(verdicts(look), [['4600000001', 'create'], ['4600000002', 'error']]);
  assert.deepEqual(look.items[1].problems.map((p: any) => p.row), [5, 4]);
  assert.match(look.items[1].problems[1].text, /^NONE: ไม่พบสินค้า/);
  assert.equal(await count('purchase_orders'), was);
  ok(await post('purchases', rows.slice(0, 2), true));
  const { open: list } = ok(await call('GET', `/api/warehouses/${W}/purchases`));
  const order = list.find((o: any) => o.code === '4600000001');
  assert.deepEqual([order.supplier, order.expectedDate, order.lines.map((l: any) => [l.sku, l.qty])], ['ACME', '2027-01-31', [['910001', 5], ['910002', 1000]]]);
  assert.equal((await sql("SELECT actor FROM audit_log WHERE entity = 'purchase_order' ORDER BY id DESC LIMIT 1"))[0].actor, 'manager@test.local');
});

test('a file that would take goods off a document says which', async () => {
  const [item] = ok(await post('purchases', [po('4600000001', '910001', 6)])).items;
  assert.deepEqual([item.action, item.removed], ['update', ['910002']]);
  const [same] = ok(await post('purchases', [po('4600000001', '910001', 5, { uom: 'CAN' }), po('4600000001', '910002', 1000)])).items;
  assert.equal(same.action, 'same');
});

test('orders come in too; text follows the way of writing numbers, a number does not', async () => {
  const rows = [po('0080000101', '910002', '1.000,000', { shipName: 'SHOP' }), po('0080000101', '910001', 2.5)];
  ok(await post('orders', rows.slice(0, 1), true, { decimal: ',' }));
  const order = ok(await call('GET', `/api/warehouses/${W}/orders`)).open.find((o: any) => o.refDoc === '0080000101');
  assert.equal(order.lines[0].qty, 1000);
  assert.deepEqual(ok(await post('orders', rows.slice(0, 1), false, { decimal: ',' })).items[0].action, 'same');
  assert.ok(ok(await post('orders', rows, false, { decimal: ',' })).items[0].problems.every((p: any) => !/ไม่ใช่ตัวเลข/.test(p.text)));
});

test('each kind needs its own right, and companies do not meet', async () => {
  assert.equal((await post('photos', [{ sku: 'A' }])).status, 400);
  assert.equal((await post('orders', [])).status, 400);
  assert.equal((await post('purchases', [po('1', '910001', 1)], false, {}, 'operator@test.local')).status, 403);
  const { body } = await post('purchases', [po('4600000001', '910001', 1)], false, {}, BOSS);
  assert.deepEqual([body.items, body.loose.length], [[], 1], 'their products and warehouses are not ours');
  assert.equal(typeof ok(await call('GET', '/api/import/sap')).plants, 'object');
});
