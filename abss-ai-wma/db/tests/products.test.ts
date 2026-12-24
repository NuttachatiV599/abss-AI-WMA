// Integration test: the product register through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/products.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const SOAP = {
  sku: 'soap-01', name: ' สบู่ก้อน  80 ก. ', category: 'ของใช้', baseUom: 'ชิ้น', barcode: '8850000000011',
  widthMm: 60, depthMm: 90, heightMm: 30, weightKg: 0.085, lotControl: false, expiryControl: false,
  packs: [{ uom: 'PALLET', factor: 2880 }, { uom: 'ลัง', factor: 72, barcode: '18850000000018' }],
};
const find = async (sku: string, email?: string) => (await call('GET', '/api/products', undefined, email)).body.find((p: any) => p.sku === sku);
const load = (rows: object[], save = false, email?: string) => call('POST', '/api/products/import', { rows: rows.map((r, i) => ({ row: i + 2, ...r })), save }, email);
const actions = (res: any) => res.body.rows.map((r: any) => r.action);
let id: string;

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['boss@test.local', 'manager', OTHER]]);
});
after(close);

test('a manager adds a product; units and spaces are normalised', async () => {
  assert.equal((await call('POST', '/api/products', SOAP, 'operator@test.local')).status, 403);
  const made = await call('POST', '/api/products', SOAP);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  id = made.body.id;
  const p = await find('SOAP-01', 'operator@test.local');
  assert.deepEqual([p.name, p.base_uom, p.barcode, p.weight_kg, p.uoms, p.on_hand, p.used], ['สบู่ก้อน 80 ก.', 'PCS', '8850000000011', 0.085, ['CASE', 'PALLET'], 0, false]);
  assert.deepEqual(p.packs, [{ uom: 'CASE', factor: 72, barcode: '18850000000018' }, { uom: 'PALLET', factor: 2880, barcode: null }]);
});

test('the stacking limit is kept, imported, and checked', async () => {
  const product = { sku: 'STACKS', name: 'x', baseUom: 'PCS', maxStackLayers: '4' };
  assert.equal((await call('POST', '/api/products', product)).status, 200);
  assert.equal((await find('STACKS')).max_stack_layers, 4);
  assert.deepEqual(actions(await load([{ sku: 'STACKS' }, { sku: 'STACKS-2', name: 'y', baseUom: 'PCS', maxStackLayers: '100' }])), ['same', 'error']);
  assert.equal((await load([{ sku: 'STACKS', maxStackLayers: '3' }], true)).status, 200);
  assert.equal((await find('STACKS')).max_stack_layers, 3);
});

test('SKU and barcode are unique in the company only', async () => {
  const sku = await call('POST', '/api/products', { ...SOAP, barcode: '', packs: [] });
  assert.deepEqual([sku.status, sku.body.error], [409, 'มี SKU นี้อยู่แล้ว']);
  const code = await call('POST', '/api/products', { ...SOAP, sku: 'SOAP-02', packs: [] });
  assert.equal(code.status, 409);
  assert.match(code.body.error, /8850000000011 .*SOAP-01/);
  assert.equal(await find('SOAP-01', 'boss@test.local'), undefined);
  assert.equal((await call('PUT', `/api/products/${id}`, SOAP, 'boss@test.local')).status, 404);
  assert.equal((await call('POST', '/api/products', SOAP, 'boss@test.local')).status, 200);
});

test('bad fields are refused', async () => {
  const bad = [
    { sku: ' ' }, { sku: 'x'.repeat(41) }, { name: '' }, { baseUom: '' }, { baseUom: 'ก้อน' }, { widthMm: 0 }, { widthMm: 'abc' }, { weightKg: -1 }, { barcode: '88 50' },
    { packs: [{ uom: 'CASE', factor: 1 }] }, { packs: [{ uom: 'CASE' }] }, { packs: [{ uom: 'PCS', factor: 12 }] }, { packs: [{ uom: 'CASE', factor: 2 }, { uom: 'CASE', factor: 3 }] },
    { packs: 'CASE' }, { lotControl: 'maybe' }, { packs: [{ uom: 'CASE', factor: 12, barcode: 'A1' }], barcode: 'A1' },
  ];
  for (const b of bad) {
    const { status } = await call('POST', '/api/products', { ...SOAP, sku: 'BAD', barcode: null, packs: [], ...b });
    assert.ok(status === 400 || status === 409, `${status} ${JSON.stringify(b)}`);
  }
});

test('editing replaces the product: a pack left out is gone, an empty field is cleared', async () => {
  const res = await call('PUT', `/api/products/${id}`, { ...SOAP, sku: 'SOAP-1', category: '', barcode: null, packs: [{ uom: 'CASE', factor: 48 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const p = await find('SOAP-1');
  assert.deepEqual([p.category, p.barcode, p.packs], [null, null, [{ uom: 'CASE', factor: 48, barcode: null }]]);
  assert.deepEqual((await sql("SELECT action FROM audit_log WHERE entity = 'product' AND entity_id = $1 ORDER BY id", [id])).map((r: any) => r.action), ['create', 'edit']);
});

test('a new product can be received; after that its base unit and the product itself stay', async () => {
  await call('PUT', `/api/products/${id}`, { ...SOAP, sku: 'SOAP-1', lotControl: true, expiryControl: true });
  const [wh] = (await call('GET', '/api/warehouses')).body;
  const move = { warehouseId: wh.id, type: 'receive', sku: 'SOAP-1', qty: 2, uom: 'CASE', toCode: 'A-01-01-01' };
  assert.match((await call('POST', '/api/movements', move)).body.error, /ใส่ Lot/);
  assert.match((await call('POST', '/api/movements', { ...move, lotNo: 'L1' })).body.error, /วันหมดอายุ/);
  const ok = await call('POST', '/api/movements', { ...move, lotNo: 'L1', expiryDate: '2028-01-31' }, 'operator@test.local');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const p = await find('SOAP-1');
  assert.deepEqual([p.on_hand, p.used], [144, true]);
  assert.equal((await call('PUT', `/api/products/${id}`, { ...SOAP, sku: 'SOAP-1', baseUom: 'BOX' })).status, 409);
  assert.equal((await call('DELETE', `/api/products/${id}`)).status, 409);
});

test('a product that never moved can be deleted', async () => {
  const { body } = await call('POST', '/api/products', { sku: 'TMP', name: 'x', baseUom: 'PCS' });
  assert.equal((await call('DELETE', `/api/products/${body.id}`, undefined, 'operator@test.local')).status, 403);
  assert.equal((await call('DELETE', `/api/products/${body.id}`)).status, 200);
  assert.equal(await find('TMP'), undefined);
});

test('import: preview changes nothing, then saves new and changed rows', async () => {
  const rows = [
    { sku: 'NEW-1', name: 'ของใหม่', baseUom: 'ขวด', widthMm: '1,200', lotControl: 'ใช่', packs: [{ uom: 'ลัง', factor: '12' }, { uom: '', factor: '', barcode: '' }] },
    { sku: 'pip-18l', weightKg: '1.25', packs: [{ uom: 'พาเลท', barcode: 'PLT-1' }] }, // only what is filled in changes
    { sku: 'OIL-1L', name: '' },
  ];
  const preview = await load(rows);
  assert.deepEqual(actions(preview), ['create', 'update', 'same'], JSON.stringify(preview.body));
  assert.equal(await find('NEW-1'), undefined);
  assert.equal((await load(rows, true, 'operator@test.local')).status, 403);
  assert.equal((await load(rows, true)).status, 200);
  const made = await find('NEW-1');
  assert.deepEqual([made.base_uom, made.width_mm, made.lot_control, made.uoms], ['BOTTLE', 1200, true, ['CASE']]);
  const can = await find('PIP-18L');
  assert.deepEqual([can.name, can.width_mm, can.weight_kg, can.lot_control, can.packs], ['ปี๊บ 18 ลิตร', 235, 1.25, true, [{ uom: 'PALLET', factor: 100, barcode: 'PLT-1' }]]);
  assert.deepEqual(actions(await load(rows)), ['same', 'same', 'same']);
});

test('import: each bad row says why, and saving with one refuses all', async () => {
  const rows = [
    { sku: 'OK-1', name: 'ดี', baseUom: 'PCS', barcode: 'B1' },
    { sku: 'ok-1', name: 'ซ้ำ', baseUom: 'PCS' },
    { sku: 'NO-NAME', baseUom: 'PCS' },
    { sku: 'OK-2', name: 'บาร์โค้ดซ้ำในไฟล์', baseUom: 'PCS', barcode: 'B1' },
    { sku: 'OK-3', name: 'บาร์โค้ดซ้ำในระบบ', baseUom: 'PCS', barcode: 'PLT-1' },
    { sku: 'PIP-18L', baseUom: 'PCS' },
    { name: 'ไม่มี SKU', baseUom: 'PCS' },
  ];
  const { body } = await load(rows);
  assert.deepEqual(body.rows.map((r: any) => r.action), ['create', 'error', 'error', 'error', 'error', 'error', 'error']);
  for (const [i, why] of [/ซ้ำกับแถว 2/, /ใส่ชื่อ/, /B1 .*OK-1/, /PLT-1 .*PIP-18L/, /เปลี่ยนหน่วยนับหลักไม่ได้/, /ใส่ SKU/].entries()) assert.match(body.rows[i + 1].error, why);
  const saved = await load(rows, true);
  assert.deepEqual([saved.status, saved.body.details.length], [409, 6]);
  assert.equal(await find('OK-1'), undefined);
  assert.equal((await load([])).status, 400);
});

test('import: 5,000 rows in one go', async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ sku: `BULK-${i}`, name: `สินค้า ${i}`, baseUom: 'PCS', barcode: `BC${i}`, packs: [{ uom: 'CASE', factor: '12' }] }));
  assert.equal((await load(rows, true)).status, 200);
  assert.equal((await call('GET', '/api/products')).body.filter((p: any) => p.sku.startsWith('BULK-')).length, 5000);
  assert.equal((await load([...rows, { sku: 'X' }])).status, 400);
});
