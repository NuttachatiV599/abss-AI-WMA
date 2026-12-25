// Integration test: the history of who changed what, through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/history.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
// @ts-expect-error browser code, no types
import { EVENT_TH, itemText, titleOf } from '../../apps/server/public/history-text.js';
import { KINDS } from '../../apps/server/src/history.ts';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

const ADMIN = 'admin@test.local', MANAGER = 'manager@test.local', OPERATOR = 'operator@test.local';
let warehouseId: string, cells: any[], minute = 0;

/** The tests run in one transaction, so in one moment: each step gets a minute of its own, as it would have in real life. */
const step = async (method: string, path: string, body?: unknown, email = MANAGER) => {
  const res = await call(method, path, body, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await sql("SELECT set_config('app.tenant_id', $1, true)", [DEMO]);
  minute += 1;
  await sql("UPDATE audit_log SET at = '2031-03-10 01:00+00'::timestamptz + make_interval(mins => $1) WHERE at = now()", [minute]);
  await sql("UPDATE stock_movements SET created_at = '2031-03-10 01:00+00'::timestamptz + make_interval(mins => $1) WHERE created_at = now()", [minute]);
  return res.body;
};
const DAY = { from: '2031-03-10', to: '2031-03-10' };
const history = async (filter: Record<string, string> = {}, email = MANAGER) => {
  const res = await call('GET', `/api/history?${new URLSearchParams({ ...DAY, ...filter })}`, undefined, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const said = (e: any) => [titleOf(e), e.actor, e.items.map((i: any) => `${i.label}: ${itemText(e, i)}`)];

before(async () => {
  await open();
  await addPeople([[ADMIN, 'admin', DEMO], [MANAGER, 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  cells = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty' && l.zone_code === 'A');
});
after(close);

test('a change says what it was before, and one request is one event', async () => {
  const { id } = await step('POST', '/api/products', { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS' });
  await step('PUT', `/api/products/${id}`, { sku: 'NAIL', name: 'ตะปูเหล็ก', baseUom: 'PCS', packs: [{ uom: 'BOX', factor: 10 }] });
  await step('POST', '/api/products/import', { save: true, rows: Array.from({ length: 25 }, (_, i) => ({ row: i + 2, sku: `IMP-${i + 10}`, name: `ของ ${i}`, baseUom: 'PCS' })) });
  const { events, next, actors } = await history({ kind: 'master' });
  assert.equal(next, null);
  assert.deepEqual(actors, [MANAGER]);
  assert.deepEqual(events.map((e: any) => [titleOf(e), e.count, e.items.length]), [['เพิ่มสินค้า', 25, 20], ['แก้สินค้า', 1, 1], ['เพิ่มสินค้า', 1, 1]]);
  assert.deepEqual(said(events[1]), ['แก้สินค้า', MANAGER, ['NAIL: ชื่อ: ตะปู → ตะปูเหล็ก · หน่วยแพ็ก: (ว่าง) → 1 BOX = 10']]);

  const { moment, actor, entity, action } = events[0];
  const whole = await call('GET', `/api/history/event?${new URLSearchParams({ moment, actor, entity, action })}`);
  assert.equal(whole.body.items.length, 25);
  assert.equal((await history({ kind: 'master', full: '1' })).events[0].items.length, 25);
});

test('goods in and out are there with cell, Lot, reason and document', async () => {
  const [a, b] = cells.map((l) => l.code);
  await step('POST', '/api/movements', { warehouseId, type: 'receive', sku: 'NAIL', qty: 5, uom: 'BOX', lotNo: 'N1', toCode: a, refDoc: 'PO-77' }, OPERATOR);
  await step('POST', '/api/movements', { warehouseId, type: 'transfer', sku: 'NAIL', qty: 20, uom: 'PCS', lotNo: 'N1', fromCode: a, toCode: b }, OPERATOR);
  const stock = (await call('GET', `/api/locations/${cells[1].id}`)).body.stock[0];
  await step('POST', `/api/warehouses/${warehouseId}/adjust`, { balanceId: stock.id, version: stock.version, qty: 18, reason: 'damaged', note: 'ตกน้ำ' });
  const { events, actors } = await history({ kind: 'stock' });
  assert.deepEqual(events.map(said), [
    ['ปรับยอด', MANAGER, [`NAIL: −2 PCS · ${b} · Lot N1 · ชำรุด ทิ้งแล้ว · ตกน้ำ`]],
    ['โอนย้าย', OPERATOR, [`NAIL: 20 PCS · ${a} → ${b} · Lot N1`]],
    ['รับเข้า', OPERATOR, [`NAIL: +5 BOX · ${a} · Lot N1`]],
  ]);
  assert.equal(events[2].ref, 'PO-77');
  assert.deepEqual(actors, [MANAGER, OPERATOR]);
});

test('filters: person, warehouse, words, days in Thailand', async () => {
  await step('PATCH', `/api/locations/${cells[2].id}`, { status: 'blocked' });
  const order = await step('POST', `/api/warehouses/${warehouseId}/orders`, { lines: [{ sku: 'NAIL', qty: 1 }], refDoc: 'SO-5' }, OPERATOR);
  const titles = async (filter: Record<string, string>) => (await history(filter)).events.map(titleOf);
  assert.deepEqual(await titles({ actor: OPERATOR }), ['เขียนใบเบิก', 'โอนย้าย', 'รับเข้า']);
  assert.deepEqual(await titles({ warehouseId }), ['เขียนใบเบิก', 'แก้ช่อง', 'ปรับยอด', 'โอนย้าย', 'รับเข้า'], 'products belong to no warehouse');
  assert.deepEqual(await titles({ q: cells[2].code }), ['แก้ช่อง']);
  assert.deepEqual(await titles({ q: `pick-${order.no}` }), ['เขียนใบเบิก']);
  assert.deepEqual(await titles({ q: 'PO-77' }), ['รับเข้า']);
  assert.deepEqual(await titles({ q: 'ตะปูเหล็ก' }), ['ปรับยอด', 'โอนย้าย', 'รับเข้า', 'แก้สินค้า']);
  assert.deepEqual(await titles({ q: '100%' }), []);
  assert.deepEqual(await titles({ from: '2031-03-11', to: '2031-03-12' }), []);
  await sql("UPDATE audit_log SET at = '2031-03-10 17:30+00' WHERE entity = 'location' AND at > '2031-01-01'"); // half past midnight on the 11th in Bangkok
  assert.deepEqual(await titles({ from: '2031-03-11', to: '2031-03-11' }), ['แก้ช่อง']);
  for (const bad of [{ from: '10/03/2031' }, { from: '2031-03-12' }, { kind: 'x' }, { before: "'" }, { warehouseId: 'x' }]) {
    assert.equal((await call('GET', `/api/history?${new URLSearchParams({ ...DAY, ...bad } as any)}`)).status, 400, JSON.stringify(bad));
  }
});

test('pages: nothing twice, nothing lost, and no request cut in two', async () => {
  await sql("INSERT INTO audit_log (entity, entity_id, action, actor, at) SELECT 'site', gen_random_uuid(), a, 'p@test.local', '2031-05-01 03:00+00'::timestamptz + make_interval(secs => n) FROM generate_series(1, 45) n, unnest(ARRAY['create', 'edit']) a");
  const seen: string[] = [];
  let before = '', pages = 0;
  do {
    const { events, next } = await history({ from: '2031-05-01', to: '2031-05-01', ...(before ? { before } : {}) });
    seen.push(...events.map((e: any) => `${e.moment} ${e.action}`));
    before = next;
    pages += 1;
  } while (before);
  assert.deepEqual([seen.length, new Set(seen).size, pages], [90, 90, 3]);
});

test('roles given and taken are for admins only, with the role before', async () => {
  await step('PUT', '/api/members', { email: 'new@test.local', role: 'operator', displayName: 'สมชาย' }, ADMIN);
  await step('PUT', '/api/members', { email: 'new@test.local', role: 'manager' }, ADMIN);
  const { user_id: id } = (await call('GET', '/api/members', undefined, ADMIN)).body.find((m: any) => m.email === 'new@test.local');
  await step('DELETE', `/api/members/${id}`, undefined, ADMIN);
  assert.equal((await call('DELETE', `/api/members/${id}`, undefined, ADMIN)).status, 404);
  assert.deepEqual((await history({ kind: 'people' }, ADMIN)).events.map(said), [
    ['ถอนผู้ใช้ออก', ADMIN, ['new@test.local: อีเมล เดิม: new@test.local · สิทธิ์ เดิม: หัวหน้าคลัง · ชื่อที่แสดง เดิม: สมชาย']],
    ['ให้สิทธิ์ผู้ใช้', ADMIN, ['new@test.local: สิทธิ์: พนักงานคลัง → หัวหน้าคลัง']],
    ['ให้สิทธิ์ผู้ใช้', ADMIN, ['new@test.local: สิทธิ์: พนักงานคลัง · ชื่อที่แสดง: สมชาย']],
  ]);
  assert.equal((await call('GET', `/api/history?${new URLSearchParams({ ...DAY, kind: 'people' })}`)).status, 403);
  assert.equal((await call('GET', `/api/history/event?${new URLSearchParams({ moment: '2031-03-10 01:00:00+00', entity: 'membership', action: 'set' })}`)).status, 403);
  const all = await history();
  assert.ok(!all.events.some((e: any) => e.entity === 'membership') && !all.actors.includes(ADMIN));
});

test('another company sees none of it, and nobody can rewrite it', async () => {
  assert.deepEqual((await history({}, 'boss@test.local')).events, []);
  await sql("SELECT set_config('app.tenant_id', $1, true)", [DEMO]);
  for (const change of ['UPDATE audit_log SET actor = NULL', 'DELETE FROM audit_log', 'UPDATE stock_movements SET actor = NULL', 'DELETE FROM stock_movements']) {
    await sql('SAVEPOINT s');
    await sql('SET LOCAL ROLE awm_app');
    await assert.rejects(sql(change), /permission denied/, change);
    await sql('ROLLBACK TO SAVEPOINT s');
  }
});

test('everything the code writes to history has a name and a filter', () => {
  const src = new URL('../../apps/server/src/', import.meta.url);
  const code = readdirSync(src).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(new URL(f, src), 'utf8')).join('\n');
  const calls = [...code.matchAll(/audit\(tx, '(\w+)', [^']*?(?:'(\w+)'|EXPORTED)(?: : '(\w+)')?/g)];
  assert.ok(calls.length > 40);
  const filtered = Object.values(KINDS).flat() as string[];
  for (const [, entity, action = 'export_stock', other] of calls) {
    for (const a of [action, other].filter(Boolean)) assert.ok(EVENT_TH[`${entity}.${a}`], `${entity}.${a} has no name in history-text.js`);
    assert.ok(filtered.includes(entity), `${entity} is in no filter of history.ts`);
  }
});
