// Integration test: opening stock through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/opening.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const OPERATOR = 'operator@test.local';
const STAPLE = { sku: 'STAPLE', name: 'ลวดเย็บ', baseUom: 'PCS', packs: [{ uom: 'CASE', factor: 12 }] };
let url: string;
let warehouseId: string;
let free: string[]; // empty pallet cells

const load = (rows: object[], save = false, email?: string) => call('POST', `${url}/import`, { rows: rows.map((r, i) => ({ row: i + 2, ...r })), save }, email);
const opening = async (email?: string) => (await call('GET', url, undefined, email)).body;
const lineOf = async (code: string, uom?: string) => (await opening()).count.lines.find((l: any) => l.code === code && (!uom || l.uom === uom));
const count = (counts: object[], email = OPERATOR) => call('PUT', `${url}/counts`, { counts }, email);
const receive = (code: string) => call('POST', '/api/movements', { warehouseId, type: 'receive', sku: 'STAPLE', qty: 1, uom: 'PCS', toCode: code });

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  url = `/api/warehouses/${warehouseId}/opening`;
  const { body } = await call('GET', `/api/warehouses/${warehouseId}/scene`);
  free = body.locations.filter((l: any) => l.occupancy === 'empty' && l.zone_code === 'A').map((l: any) => l.code);
  assert.equal((await call('POST', '/api/products', STAPLE)).status, 200);
});
after(close);

test('a file is checked against the layout, the register and the stock already there', async () => {
  const [a, b] = free;
  const pip = { code: a, sku: 'PIP-18L', qty: '10', lotNo: 'L1', expiryDate: '31/12/2570' };
  const rows = [
    { code: a.toLowerCase(), sku: 'staple', qty: '1,200', uom: 'ชิ้น' },
    pip,
    { ...pip, lotNo: '' }, { ...pip, expiryDate: '' }, { ...pip, expiryDate: '31/12/2028' }, { ...pip, lotNo: 'L2', expiryDate: '31/02/2027' }, { ...pip, lotNo: 'L2', expiryDate: '12/31/2027' },
    { code: 'Z-99-99', sku: 'STAPLE', qty: 1 }, { sku: 'STAPLE', qty: 1 }, { code: 'F1-01-01', sku: 'STAPLE', qty: 1 },
    { code: b, sku: 'NOPE', qty: 1 }, { code: b, qty: 1 }, { code: b, sku: 'STAPLE', qty: 0 }, { code: b, sku: 'STAPLE' }, { code: b, sku: 'STAPLE', qty: 1, uom: 'BOX' },
  ];
  const { status, body } = await load(rows);
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.rows.map((r: any) => r.action), ['create', 'create', ...Array(13).fill('error')]);
  const why = [/ใส่ Lot/, /ใส่วันหมดอายุ/, /วันหมดอายุ 2027-12-31 ที่แถว 3/, /31\/02\/2027/, /12\/31\/2027/, /ไม่พบ Location Z-99-99/, /ใส่ Location/, /มีสต็อกในระบบแล้ว/,
    /ไม่พบสินค้า NOPE/, /ใส่ SKU/, /มากกว่า 0/, /ใส่จำนวน/, /ไม่มีหน่วย BOX \(มี PCS, CASE\)/];
  why.forEach((re, i) => assert.match(body.rows[i + 2].error, re));
  assert.equal((await opening()).count, null, 'a preview saves nothing');
  const refused = await load(rows, true);
  assert.deepEqual([refused.status, refused.body.details.length], [409, 13]);
  assert.equal((await opening()).count, null);
});

test('only a manager imports, removes and confirms; a viewer and another company see nothing', async () => {
  const rows = [{ code: free[0], sku: 'STAPLE', qty: 1 }];
  assert.equal((await load(rows, true, OPERATOR)).status, 403);
  assert.equal((await call('POST', `${url}/confirm`, { revision: 1 }, OPERATOR)).status, 403);
  assert.equal((await call('DELETE', url, undefined, OPERATOR)).status, 403);
  assert.equal((await call('GET', url, undefined, 'viewer@test.local')).status, 403);
  assert.equal((await load(rows, true, 'boss@test.local')).status, 404);
});

test('rows of the same goods are added up; importing again updates and adds', async () => {
  const [a, b, c] = free;
  const first = [
    { code: a, sku: 'STAPLE', qty: 5, uom: 'CASE' }, { code: a, sku: 'STAPLE', qty: 2.5, uom: 'CASE' }, { code: a, sku: 'STAPLE', qty: 7 },
    { code: b, sku: 'OIL-1L', qty: 2, uom: 'PALLET', lotNo: 'O1', expiryDate: '2027-03-31' },
  ];
  const preview = (await load(first)).body.rows;
  assert.match(preview[1].warning, /รวมกับแถว 2/);
  assert.match(preview[3].warning, /รวมทั้งช่อง 2 เกินความจุ 1 PALLET/);
  assert.equal((await load(first, true)).status, 200);
  assert.deepEqual([(await lineOf(a, 'CASE')).expected, (await lineOf(a, 'PCS')).expected, (await opening()).count.lines.length], [7.5, 7, 3]);

  const { id } = await lineOf(a, 'PCS');
  await count([{ id, qty: 7 }]);
  const again = [...first.slice(0, 2), { code: a, sku: 'STAPLE', qty: 9 }, { code: c, sku: 'STAPLE', qty: 3 }];
  const second = (await load(again, true)).body.rows;
  assert.deepEqual(second.map((r: any) => r.action), ['same', 'same', 'update', 'create']);
  assert.match(second[2].warning, /เดิม 7/);
  assert.deepEqual([(await lineOf(a, 'PCS')).expected, (await lineOf(a, 'PCS')).counted], [9, 7], 'a count survives a new file');
  const clash = (await load([{ code: b, sku: 'OIL-1L', qty: 1, uom: 'CASE', lotNo: 'O1', expiryDate: '2027-04-30' }])).body.rows[0];
  assert.match(clash.error, /2027-03-31 ในใบนับ/);
});

test('while it is counted: nothing is stock, the cells take no goods, the product stays', async () => {
  const product = (await call('GET', '/api/products')).body.find((p: any) => p.sku === 'STAPLE');
  assert.deepEqual([product.on_hand, product.used], [0, true]);
  assert.equal((await call('DELETE', `/api/products/${product.id}`)).status, 409);
  const res = await receive(free[0]);
  assert.equal(res.status, 409);
  assert.match(res.body.error, new RegExp(`${free[0]} อยู่ในใบนับ`));
  const move = await call('POST', `/api/warehouses/${warehouseId}/empty-cells`, { moves: [{ fromCode: 'F1-01-03', toCode: free[0] }] });
  assert.equal(move.status, 409);
  assert.equal((await receive(free[5])).status, 200, 'other cells work as usual');
});

test('counting: exact, different, taken back, found, removed', async () => {
  const [a, b, c, d] = free;
  const cases = await lineOf(a, 'CASE');
  assert.equal((await count([{ id: cases.id, qty: -1 }])).status, 400);
  assert.equal((await count([{ id: cases.id, qty: 'abc' }])).status, 400);
  assert.equal((await count([{ id: warehouseId, qty: 1 }])).status, 409);
  const saved = await count([{ id: cases.id, qty: '7' }, { id: (await lineOf(b)).id, qty: 2 }]);
  assert.deepEqual([saved.status, saved.body.lines[0].counted, saved.body.lines[0].countedBy], [200, 7, OPERATOR]);
  assert.equal((await count([{ id: cases.id, qty: '' }])).body.lines[0].counted, null);
  await count([{ id: cases.id, qty: 7 }]);

  const found = { code: d, sku: 'STAPLE', qty: 4 };
  const res = await call('POST', `${url}/lines`, found, OPERATOR);
  assert.deepEqual([res.status, res.body.lines[0].expected, res.body.lines[0].counted], [200, 0, 4], JSON.stringify(res.body));
  assert.equal((await call('POST', `${url}/lines`, found, OPERATOR)).status, 409);
  assert.equal((await call('POST', `${url}/lines`, { ...found, code: 'F1-01-01' }, OPERATOR)).status, 400);
  assert.equal((await call('DELETE', `${url}/lines/${res.body.lines[0].id}`, undefined, OPERATOR)).status, 403);
  assert.equal((await call('DELETE', `${url}/lines/${res.body.lines[0].id}`)).status, 200);
  assert.equal((await call('POST', `${url}/lines`, found, OPERATOR)).status, 200);
  assert.equal((await lineOf(c)).counted, null);
});

test('confirming needs every line counted, the latest revision and usable cells', async () => {
  const [, , c, d] = free;
  const confirm = async (revision?: number) => call('POST', `${url}/confirm`, { revision: revision ?? (await opening()).count.revision });
  assert.match((await confirm()).body.error, /ยังไม่ได้นับ 1 รายการ/);
  const seen = (await opening()).count.revision;
  await count([{ id: (await lineOf(c)).id, qty: 0 }]);
  assert.match((await confirm(seen)).body.error, /มีคนแก้ยอดนับ/);

  const [cell] = await sql('SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2', [warehouseId, d]);
  await call('PATCH', `/api/locations/${cell.id}`, { status: 'blocked' });
  const blocked = await confirm();
  assert.deepEqual([blocked.status, blocked.body.details.length], [409, 1]);
  assert.match((await lineOf(d)).problem, /ปิดอยู่/);
  await call('PATCH', `/api/locations/${cell.id}`, { status: 'active' });

  const done = await confirm();
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.no, done.body.lines, done.body.posted, done.body.different], [1, 5, 4, 4]);
});

test('what was counted is now stock, with the ledger to show for it', async () => {
  const [a, b, c, d] = free;
  const stock = async (code: string) => {
    const [{ id }] = await sql("SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2 AND status <> 'retired'", [warehouseId, code]);
    return (await call('GET', `/api/locations/${id}`)).body;
  };
  const first = await stock(a);
  assert.deepEqual(first.stock.map((s: any) => s.qty), [7 * 12 + 7], 'cases and loose pieces are one balance');
  assert.deepEqual(first.history.map((h: any) => [h.movement_type, h.ref_doc]), [['count', 'OPENING-1'], ['count', 'OPENING-1']]);
  const oil = (await stock(b)).stock[0];
  assert.deepEqual([oil.qty, oil.lot_no, oil.expiry_date], [960, 'O1', '2027-03-31']);
  assert.deepEqual([(await stock(c)).stock.length, (await stock(d)).stock[0].qty], [0, 4]);

  const after = await opening(OPERATOR);
  assert.equal(after.count, null);
  assert.deepEqual(after.confirmed.map((x: any) => [x.no, x.lines, x.different]), [[1, 5, 4]]);
  assert.equal((await receive(a)).status, 200, 'open for business');
  assert.equal((await count([{ id: warehouseId, qty: 1 }])).status, 409);
});

test('the next zone can follow, and a count can be thrown away', async () => {
  const c = free[2];
  assert.equal((await load([{ code: free[0], sku: 'STAPLE', qty: 1 }])).body.rows[0].action, 'error');
  assert.equal((await load([{ code: c, sku: 'STAPLE', qty: 1 }], true)).status, 200);
  assert.equal((await opening()).count.no, 2);
  assert.equal((await call('DELETE', url)).status, 200);
  assert.equal((await opening()).count, null);
  assert.equal((await receive(c)).status, 200);
});

test('5,000 rows: import, count and confirm', async () => {
  const code = free[3];
  await sql('DELETE FROM inventory WHERE location_id IN (SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2)', [warehouseId, code]);
  const rows = Array.from({ length: 5000 }, (_, i) => ({ code, sku: 'STAPLE', qty: 1, lotNo: `B${i}` }));
  assert.equal((await load(rows, true)).status, 200);
  const { count: big } = await opening();
  const saved = await count(big.lines.map((l: any) => ({ id: l.id, qty: l.expected })));
  const done = await call('POST', `${url}/confirm`, { revision: saved.body.revision });
  assert.deepEqual([done.status, done.body.posted, done.body.different], [200, 5000, 0]);
});
