// Integration test: several warehouses on one site, searching and moving goods between them, all rolled back.
//   DATABASE_URL=… node --test db/tests/sites.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const FLOOR = { widthMm: 24_000, lengthMm: 15_500, heightMm: 8000 };
let a: any; // on the site
let b: any; // on the site too
let far: any; // on no site
let site: any;
const get = async (path: string, email?: string) => (await call('GET', path, undefined, email)).body;
const cellOf = async (warehouse: any, code: string) => (await get(`/api/warehouses/${warehouse.id}/scene`)).locations.find((l: any) => l.code === code);
const stock = async (warehouse: any, code: string) => (await get(`/api/locations/${(await cellOf(warehouse, code)).id}`)).stock.map((s: any) => [s.sku, s.lot_no, s.qty, s.expiry_date]);
const move = (body: object, email = 'operator@test.local') => call('POST', '/api/movements', { warehouseId: a.id, sku: 'SOAP', uom: 'CAN', ...body }, email);
const transfer = (body: object, email?: string) => move({ type: 'transfer', fromCode: 'A-01-01', toCode: 'A-01-01', toWarehouseId: b.id, ...body }, email);

/** Three cells: A-01-01 to A-01-03, the same codes in every warehouse. */
async function addCells(warehouse: any) {
  const url = `/api/warehouses/${warehouse.id}`;
  const zone = (await call('POST', `${url}/zones`, { code: 'A', name: 'พื้น' })).body;
  const template = (await get(`${url}/layout`, 'manager@test.local')).templates.find((t: any) => t.code === 'FLOOR-3B');
  const racks = [{ id: randomUUID(), zoneId: zone.id, templateId: template.id, rowNo: 1, bayStart: 1, posXMm: 5000, posYMm: 5000, posZMm: 0, rotationDeg: 0 }];
  const { revision } = (await call('PUT', `${url}/layout/draft`, { revision: null, racks, areas: [] })).body;
  assert.equal((await call('POST', `${url}/layout/publish`, { revision })).status, 200);
}

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
});
after(close);

test('a site is made with its first warehouse, and the next one joins it', async () => {
  a = (await call('POST', '/api/warehouses', { code: 'WA', name: 'คลัง A', ...FLOOR, newSiteName: ' โรงงานบางนา ' })).body;
  assert.equal(a.site_name, 'โรงงานบางนา');
  b = (await call('POST', '/api/warehouses', { code: 'WB', name: 'คลัง B', ...FLOOR, siteId: a.site_id })).body;
  assert.equal(b.site_id, a.site_id);
  far = (await call('POST', '/api/warehouses', { code: 'WC', name: 'คลัง C', ...FLOOR })).body;
  assert.deepEqual([far.site_id, far.site_name], [null, null]);
  [site] = await get('/api/sites', 'viewer@test.local');
  assert.equal(site.id, a.site_id);
});

test('nothing is half made: a refused warehouse leaves no site, a taken name is said', async () => {
  assert.equal((await call('POST', '/api/warehouses', { code: 'WA', name: 'x', ...FLOOR, newSiteName: 'ไซต์สอง' })).status, 409);
  assert.equal((await get('/api/sites')).length, 1);
  assert.match((await call('POST', '/api/warehouses', { code: 'WD', name: 'x', ...FLOOR, newSiteName: 'โรงงานบางนา' })).body.error, /มีไซต์ชื่อนี้/);
  assert.equal((await call('POST', '/api/warehouses', { code: 'WD', name: 'x', ...FLOOR, newSiteName: ' ' })).status, 400);
  for (const siteId of ['x', randomUUID()]) assert.equal((await call('POST', '/api/warehouses', { code: 'WD', name: 'x', ...FLOOR, siteId })).status, 400);
});

test('another company neither sees nor uses the site', async () => {
  assert.deepEqual(await get('/api/sites', 'boss@test.local'), []);
  assert.equal((await call('POST', '/api/warehouses', { code: 'WD', name: 'x', ...FLOOR, siteId: site.id }, 'boss@test.local')).status, 400);
  assert.equal((await call('PUT', `/api/sites/${site.id}`, { name: 'x' }, 'boss@test.local')).status, 404);
  assert.equal((await call('PUT', `/api/sites/${site.id}`, { name: 'x' }, 'operator@test.local')).status, 403);
});

test('editing a warehouse keeps its site unless one is sent', async () => {
  const edit = (more: object) => call('PUT', `/api/warehouses/${b.id}`, { code: 'WB', name: 'คลัง B', ...FLOOR, ...more });
  assert.equal((await edit({})).body.site_id, site.id);
  assert.equal((await edit({ siteId: null })).body.site_id, null);
  assert.equal((await edit({ siteId: site.id })).body.site_id, site.id);
});

test('goods go straight to another warehouse of the site, with their dates and one ledger row', async () => {
  for (const w of [a, b, far]) await addCells(w);
  await call('POST', '/api/products', { sku: 'SOAP', name: 'สบู่', baseUom: 'CAN' });
  assert.equal((await move({ type: 'receive', toCode: 'A-01-01', qty: 60, lotNo: 'L1', expiryDate: '2090-01-31' })).status, 200);
  await sql("UPDATE inventory SET received_at = '2026-01-05' WHERE lot_no = 'L1'");

  const res = await transfer({ qty: 25, refDoc: 'TR-1' }); // the same code in both warehouses is not the same cell
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.toWarehouse, res.body.lotNo], ['WB', 'L1']);
  assert.deepEqual(await stock(a, 'A-01-01'), [['SOAP', 'L1', 35, '2090-01-31']]);
  assert.deepEqual(await stock(b, 'A-01-01'), [['SOAP', 'L1', 25, '2090-01-31']]);
  const [there] = await sql("SELECT i.warehouse_id, i.received_at::date::text AS received FROM inventory i JOIN locations l ON l.id = i.location_id WHERE l.warehouse_id = $1", [b.id]);
  assert.deepEqual(there, { warehouse_id: b.id, received: '2026-01-05' });
  assert.equal((await sql("SELECT count(*)::int AS n FROM stock_movements WHERE ref_doc = 'TR-1'"))[0].n, 1);
});

test('both cells tell where the goods went and came from', async () => {
  const last = async (w: any) => { const h = (await get(`/api/locations/${(await cellOf(w, 'A-01-01')).id}`)).history.find((m: any) => m.ref_doc === 'TR-1'); return [h.direction, h.other_warehouse, h.other_code]; };
  assert.deepEqual(await last(a), ['out', 'WB', 'A-01-01']);
  assert.deepEqual(await last(b), ['in', 'WA', 'A-01-01']);
});

test('the other warehouse can pick them, FIFO and all', async () => {
  const url = `/api/warehouses/${b.id}/pick`;
  const plan = (await call('POST', url, { sku: 'SOAP', qty: 5, uom: 'CAN' }, 'operator@test.local'));
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal((await call('POST', url, { sku: 'SOAP', qty: 26, uom: 'CAN' }, 'operator@test.local')).status, 409);
});

test('a search says which other warehouse of the site has the goods', async () => {
  const elsewhere = (w: any, query: string) => get(`/api/warehouses/${w.id}/elsewhere?${query}`, 'viewer@test.local');
  assert.deepEqual(await elsewhere(a, 'q=soa'), [{ id: b.id, code: 'WB', name: 'คลัง B', cells: 1, qty: 25, uom: 'CAN' }]);
  assert.equal((await elsewhere(b, 'sku=SOAP'))[0].code, 'WA');
  assert.deepEqual(await elsewhere(a, 'sku=SOA'), []);
  assert.deepEqual(await elsewhere(a, 'q=%25'), [], 'a % is only a %');
  assert.deepEqual(await elsewhere(a, 'q='), []);
  assert.deepEqual(await elsewhere(far, 'q=soap'), []);
});

test('refused: off the site, unknown, no such cell, too much, a viewer', async () => {
  assert.match((await transfer({ qty: 1, toWarehouseId: far.id })).body.error, /ไซต์เดียวกัน/);
  assert.equal((await transfer({ qty: 1, toWarehouseId: randomUUID() })).status, 400);
  assert.match((await transfer({ qty: 1, toCode: 'Z-01-01' })).body.error, /ในคลัง WB/);
  assert.match((await transfer({ qty: 36 })).body.error, /35 จาก 36/);
  assert.equal((await transfer({ qty: 1 }, 'viewer@test.local')).status, 403);
  assert.match((await transfer({ qty: 1, toWarehouseId: a.id })).body.error, /ช่องเดียวกัน/);
  const capacity = Number((await cellOf(b, 'A-01-02')).capacity_qty);
  await move({ type: 'receive', toCode: 'A-01-02', qty: capacity, lotNo: 'L2', expiryDate: '2090-01-31' });
  await transfer({ qty: capacity, fromCode: 'A-01-02', toCode: 'A-01-02' });
  assert.match((await transfer({ qty: 1, toCode: 'A-01-02' })).body.error, /รับได้อีก 0/);
});

test('the database itself keeps goods on their site, and a receipt in its own warehouse', async () => {
  const [product] = await sql("SELECT id FROM products WHERE sku = 'SOAP'");
  const post = async (type: string, to: any) => {
    await sql('SAVEPOINT post');
    const from = type === 'transfer' ? (await sql("SELECT id FROM locations WHERE warehouse_id = $1 AND code = 'A-01-01'", [a.id]))[0].id : null;
    const [cell] = await sql("SELECT id FROM locations WHERE warehouse_id = $1 AND code = 'A-01-03'", [to.id]);
    try { return await sql("SELECT post_stock_movement($1, $2, $3, 1, 'CAN', $4, $5, $6)", [a.id, type, product.id, from, cell.id, type === 'transfer' ? 'L1' : '']); } finally { await sql('ROLLBACK TO SAVEPOINT post'); }
  };
  await get('/api/sites', 'manager@test.local'); // back to the first company
  await assert.rejects(post('transfer', far), /another site/);
  await assert.rejects(post('receive', b), /another site/);
  assert.equal((await post('transfer', b)).length, 1);
});

test('a site goes only when it is empty', async () => {
  assert.match((await call('DELETE', `/api/sites/${site.id}`)).body.error, /WA, WB/);
  const renamed = await call('PUT', `/api/sites/${site.id}`, { name: 'บางนา', address: 'กม. 18' });
  assert.deepEqual(renamed.body, { id: site.id, name: 'บางนา', address: 'กม. 18' });
  for (const w of [a, b]) await call('PUT', `/api/warehouses/${w.id}`, { code: w.code, name: w.name, ...FLOOR, siteId: null });
  assert.equal((await call('DELETE', `/api/sites/${site.id}`)).status, 200);
  assert.match((await transfer({ qty: 1 })).body.error, /ไซต์เดียวกัน/);
});
