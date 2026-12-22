// Integration test: adding and editing warehouses through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/warehouses.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const FLOOR = { widthMm: 24_000, lengthMm: 15_500, heightMm: 8000 };
let made: any;

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['boss@test.local', 'manager', OTHER]]);
});
after(close);

test('a manager adds a warehouse; its code is unique in the company only', async () => {
  const input = { code: 'bkk2', name: ' คลังบางนา ', ...FLOOR };
  assert.equal((await call('POST', '/api/warehouses', input, 'operator@test.local')).status, 403);
  made = (await call('POST', '/api/warehouses', input)).body;
  assert.deepEqual([made.code, made.name, made.width_mm, made.length_mm, made.height_mm], ['BKK2', 'คลังบางนา', 24_000, 15_500, 8000]);
  const again = await call('POST', '/api/warehouses', input);
  assert.equal(again.status, 409);
  assert.match(again.body.error, /มีรหัสคลังนี้อยู่แล้ว/);
  assert.equal((await sql("SELECT actor FROM audit_log WHERE entity = 'warehouse' AND entity_id = $1", [made.id]))[0].actor, 'manager@test.local');
  assert.equal((await call('POST', '/api/warehouses', input, 'boss@test.local')).status, 200);
});

test('another company neither sees nor edits it', async () => {
  const codes = async (email: string) => (await call('GET', '/api/warehouses', undefined, email)).body.map((w: any) => w.code);
  assert.deepEqual(await codes('operator@test.local'), ['BKK1', 'BKK2']);
  assert.deepEqual(await codes('boss@test.local'), ['BKK2']);
  assert.equal((await call('PUT', `/api/warehouses/${made.id}`, { code: 'X1', name: 'x', ...FLOOR }, 'boss@test.local')).status, 404);
});

test('bad codes and sizes are refused', async () => {
  for (const bad of [{ code: 'ก1' }, { code: 'A' }, { code: 'ABCDEFGHIJK' }, { name: ' ' }, { widthMm: 0 }, { lengthMm: 999 }, { lengthMm: 1500.5 }, { heightMm: 60_001 }, { widthMm: '24000' }, { widthMm: null }]) {
    assert.equal((await call('POST', '/api/warehouses', { code: 'BKK3', name: 'x', ...FLOOR, ...bad })).status, 400, JSON.stringify(bad));
  }
});

test('from an empty warehouse to live cells, apart from the first warehouse', async () => {
  const url = `/api/warehouses/${made.id}`;
  const start = (await call('GET', `${url}/layout`)).body;
  assert.deepEqual([start.zones, start.racks, start.draft, start.published], [[], [], null, null]);
  assert.deepEqual((await call('GET', `${url}/scene`)).body.locations, []);

  const zone = (await call('POST', `${url}/zones`, { code: 'A', name: 'ชั้นวาง' })).body; // BKK1 has a zone A too
  const template = start.templates.find((t: any) => t.code === 'FLOOR-3B');
  const racks = [{ id: randomUUID(), zoneId: zone.id, templateId: template.id, rowNo: 1, bayStart: 1, posXMm: 10_000, posYMm: 10_000, posZMm: 0, rotationDeg: 0 }];
  const saved = await call('PUT', `${url}/layout/draft`, { revision: null, racks, areas: [] });
  const done = await call('POST', `${url}/layout/publish`, { revision: saved.body.revision });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual((await call('GET', `${url}/scene`)).body.locations.map((l: any) => l.code), ['A-01-01', 'A-01-02', 'A-01-03']);
  const bkk1 = (await call('GET', '/api/warehouses')).body.find((w: any) => w.code === 'BKK1');
  assert.equal((await call('GET', `/api/warehouses/${bkk1.id}/scene`)).body.locations.length, 59);
});

test('editing: rename and resize, but never smaller than the published layout', async () => {
  const url = `/api/warehouses/${made.id}`;
  const small = await call('PUT', url, { code: 'BKK2', name: 'x', ...FLOOR, widthMm: 15_000 });
  assert.equal(small.status, 409);
  assert.match(small.body.error, /แถว A-01/);
  assert.equal((await call('GET', '/api/warehouses')).body.find((w: any) => w.id === made.id).width_mm, 24_000, 'nothing changed');
  const ok = await call('PUT', url, { code: 'BNA', name: 'คลังบางนา 2', ...FLOOR, widthMm: 15_800 });
  assert.deepEqual([ok.status, ok.body.code, ok.body.width_mm], [200, 'BNA', 15_800]);
  assert.equal((await call('PUT', url, { code: 'BKK1', name: 'x', ...FLOOR })).status, 409);
  assert.equal((await call('PUT', url, { code: 'BKK9', name: 'x', ...FLOOR }, 'operator@test.local')).status, 403);
});
