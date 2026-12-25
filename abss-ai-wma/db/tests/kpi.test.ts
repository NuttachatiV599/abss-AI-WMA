// Integration test: the KPI page's numbers through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/kpi.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string, cells: string[], today: string;
const OPERATOR = 'operator@test.local';
const api = (method: string, path: string, body?: unknown, email = OPERATOR) => call(method, `/api/warehouses/${warehouseId}/${path}`, body, email);
const ok = async (method: string, path: string, body?: unknown, email = OPERATOR) => {
  const res = await api(method, path, body, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const day = (ago: number) => new Date(Date.parse(today) - ago * 86_400_000).toISOString().slice(0, 10);
const kpi = (from: number, to: number) => ok('GET', `kpi?from=${day(from)}&to=${day(to)}`, undefined, 'manager@test.local');
const at = (ago: number, time = '10:00') => `${day(ago)} ${time}+07`;

const write = (sku: string, qty: number) => ok('POST', 'orders', { lines: [{ sku, qty, uom: 'PCS' }] });
/** Writes and picks an order, as if `ago` days back and `seconds` long. */
async function picked(ago: number, seconds?: unknown, time?: string) {
  const { id, no } = await write('BOLT', 1);
  const plan = await ok('POST', `orders/${id}/pick`, {});
  await ok('POST', `orders/${id}/pick`, { save: true, plan: plan.key, seconds });
  await move(id, ago, time);
  return { id, no };
}
async function move(id: string, ago: number, time?: string) {
  await sql(`UPDATE pick_orders SET created_at = $2::timestamptz - interval '30 minutes', closed_at = $2 WHERE id = $1`, [id, at(ago, time)]);
  await sql('UPDATE pick_walks SET picked_at = $2 WHERE order_id = $1', [id, at(ago, time)]);
}

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  [{ today }] = await sql(`SELECT (now() AT TIME ZONE 'Asia/Bangkok')::date AS today`);
  // Nothing done by hand in this database may count, and the cells are old enough to have a past.
  for (const t of ['pick_orders', 'cycle_count_cells']) await sql(`UPDATE ${t} SET ${t === 'pick_orders' ? "closed_at = '2020-01-01' WHERE closed_at IS NOT NULL" : "counted_at = '2020-01-01' WHERE counted_at IS NOT NULL"}`);
  await sql("UPDATE pick_walks SET picked_at = '2020-01-01'");
  await sql("UPDATE stock_movements SET created_at = '2020-01-02'");
  await sql("UPDATE locations SET created_at = '2020-01-01'");
  cells = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty').map((l: any) => l.code);
  await call('POST', '/api/products', { sku: 'BOLT', name: 'สลัก', baseUom: 'PCS' });
});
after(close);

test('space at the end of each day is worked back through the ledger', async () => {
  const first = await kpi(6, 0);
  const { used, cells: all } = first.current;
  assert.ok(all > 10 && used < all);
  assert.deepEqual(first.series.map((s: any) => s.used), Array(7).fill(used), 'nothing moved');

  const receive = async (code: string, ago: number, time?: string) => {
    const { id } = (await call('POST', '/api/movements', { warehouseId, type: 'receive', sku: 'BOLT', qty: 20, uom: 'PCS', toCode: code }, OPERATOR)).body;
    await sql('UPDATE stock_movements SET created_at = $2 WHERE id = $1', [id, at(ago, time)]);
  };
  const [x, y, z] = cells;
  await receive(x, 5);
  await receive(y, 3, '23:59');
  const { id } = (await call('POST', '/api/movements', { warehouseId, type: 'transfer', sku: 'BOLT', qty: 20, uom: 'PCS', fromCode: x, toCode: y }, OPERATOR)).body;
  await sql('UPDATE stock_movements SET created_at = $2 WHERE id = $1', [id, at(1, '00:00')]);
  const later = await kpi(6, 0);
  assert.deepEqual(later.series.map((s: any) => s.used - used), [0, 1, 1, 2, 2, 1, 1], 'midnight in Bangkok starts the next day');
  assert.equal(later.previous.used, used);
  assert.equal((await kpi(4, 2)).current.used, used + 2, 'a span that ended earlier');

  // a cell that did not exist yet, and one that is gone, count only for the days they were there
  await sql("UPDATE locations SET created_at = $2 WHERE warehouse_id = $1 AND code = $3", [warehouseId, at(2), z]);
  assert.deepEqual((await kpi(6, 0)).series.map((s: any) => s.cells), [all - 1, all - 1, all - 1, all - 1, all, all, all]);
  await sql("UPDATE locations SET status = 'blocked' WHERE warehouse_id = $1 AND code = $2", [warehouseId, z]);
  const zones = (await kpi(6, 0)).zones;
  assert.deepEqual([zones.reduce((n: number, q: any) => n + q.cells, 0), zones.reduce((n: number, q: any) => n + q.closed, 0) > 0], [all, true]);
  await sql("UPDATE locations SET status = 'retired', rack_id = NULL WHERE warehouse_id = $1 AND code = $2", [warehouseId, z]);
  assert.deepEqual((await kpi(6, 0)).series.slice(-2).map((s: any) => s.cells), [all, all - 1], 'retired today');
  for (const q of zones) assert.ok(q.fill === null || (q.fill >= 0 && q.fill <= 1));
});

test('orders: right, short and wrong; a walk nobody can believe is left out of the speed', async () => {
  await picked(10, 60);            // the span before
  await picked(4, 120, '00:00');   // first moment of the span
  const wrong = await picked(3, 1);          // confirmed from a desk
  const slow = await picked(2, 5000);        // left open
  await picked(2);                           // a device that did not say
  for (const odd of ['60', 1.5, -4, 1e12]) await picked(1, odd);
  const cancelled = await write('BOLT', 1);
  await ok('DELETE', `orders/${cancelled.id}`);

  // the rest of a short order belongs to it
  const rest = await picked(2, 60);
  await sql('UPDATE pick_orders SET rest_of = $2 WHERE id = $1', [rest.id, slow.id]);

  await ok('PUT', `orders/${wrong.id}/error`, { kind: 'product', note: 'หยิบน็อตแทน' });
  await ok('PUT', `orders/${slow.id}/error`, { kind: 'quantity' }); // short and wrong is one faulty order
  const { current, previous, series, faults, timedSince } = await kpi(4, 0);
  const pick = ({ orders, faulty, short, wrong: w, picks, seconds, walks, leftOut, minutes }: any) => ({ orders, faulty, short, wrong: w, picks, seconds, walks, leftOut, minutes });
  assert.deepEqual(pick(current), { orders: 8, faulty: 2, short: 1, wrong: 2, picks: 2, seconds: 180, walks: 2, leftOut: 2, minutes: 30 });
  assert.deepEqual(series.map((s: any) => s.orders), [1, 1, 2, 4, 0]);
  assert.deepEqual([previous.orders, previous.faulty], [0, 0], 'ten days ago is before the span before');
  assert.equal((await kpi(9, 5)).previous.orders, 1);
  assert.ok(timedSince <= day(10));
  assert.deepEqual(faults.map((f: any) => [f.no, f.kind, f.note, f.restNo]), [[slow.no, 'quantity', null, rest.no], [wrong.no, 'product', 'หยิบน็อตแทน', null]]);

  // taken back
  await ok('PUT', `orders/${wrong.id}/error`, { kind: null });
  assert.equal((await kpi(4, 0)).current.faulty, 1);
  assert.equal((await ok('GET', `orders/${slow.id}`)).error.kind, 'quantity');
});

test('a wrong pick is said only of a picked order, with a reason, and is kept in the history', async () => {
  const open_ = await write('BOLT', 1);
  assert.equal((await api('PUT', `orders/${open_.id}/error`, { kind: 'product' })).status, 409);
  const { id } = await picked(0, 60);
  assert.equal((await api('PUT', `orders/${id}/error`, {})).status, 400);
  assert.equal((await api('PUT', `orders/${id}/error`, { kind: 'other' })).status, 400);
  await ok('PUT', `orders/${id}/error`, { kind: 'other', note: 'ป้ายสลับกัน' });
  await ok('PUT', `orders/${id}/error`, { kind: 'lot' });
  await ok('PUT', `orders/${id}/error`, { kind: null });
  await ok('PUT', `orders/${id}/error`, { kind: null });
  assert.deepEqual((await sql("SELECT action FROM audit_log WHERE entity_id = $1 AND action LIKE '%wrong' ORDER BY id", [id])).map((r) => r.action), ['wrong', 'wrong', 'not_wrong']);
});

test('a zone of a round is one walk', async () => {
  const [a, b] = [await write('BOLT', 2), await write('BOLT', 3)];
  const plan = await ok('POST', 'rounds', { orderIds: [a.id, b.id] });
  const round = await ok('POST', 'rounds', { orderIds: [a.id, b.id], save: true, plan: plan.key });
  const zone = `rounds/${round.id}/zones/${plan.zones[0].zone}`;
  await ok('POST', `${zone}/pick`, { plan: (await ok('GET', zone)).key, seconds: 40 });
  assert.deepEqual((await sql('SELECT picks, seconds, order_id FROM pick_walks WHERE round_id = $1', [round.id]))[0], { picks: 1, seconds: 40, order_id: null }, 'the same goods for two orders are taken out once');
});

test('stock accuracy counts cells of closed counts', async () => {
  const [{ id }] = await sql('SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2', [warehouseId, cells[4]]);
  const [{ id: right }] = await sql('SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2', [warehouseId, cells[5]]);
  const [product] = await sql("SELECT id FROM products WHERE sku = 'BOLT'");
  const [count] = await sql("INSERT INTO cycle_counts (warehouse_id, no, created_by) VALUES ($1, 9999, 'x') RETURNING id", [warehouseId]);
  const [cell] = await sql("INSERT INTO cycle_count_cells (count_id, location_id, counted_by, counted_at) VALUES ($1, $2, 'x', $3) RETURNING id", [count.id, id, at(1)]);
  await sql("INSERT INTO cycle_count_cells (count_id, location_id, counted_by, counted_at) VALUES ($1, $2, 'x', $3)", [count.id, right, at(1)]);
  await sql('INSERT INTO cycle_count_lines (cell_id, product_id, expected_qty, counted_qty) VALUES ($1, $2, 5, 4)', [cell.id, product.id]);
  assert.equal((await kpi(2, 0)).current.counted, 0, 'still open');
  await sql("UPDATE cycle_counts SET status = 'closed', closed_at = now(), closed_by = 'x' WHERE id = $1", [count.id]);
  const { current, series } = await kpi(2, 0);
  assert.deepEqual([current.counted, current.matched, series[1].counted], [2, 1, 2]);
});

test('spans that make no sense are refused, and other companies see nothing', async () => {
  const ask = (from: string, to: string, email = 'manager@test.local') => api('GET', `kpi?from=${from}&to=${to}`, undefined, email);
  for (const [from, to] of [['', ''], ['2026-02-30', day(0)], [day(0), day(1)], [day(-1), day(-2)], [day(400), day(0)]]) assert.equal((await ask(from, to)).status, 400, `${from} ${to}`);
  assert.equal((await ask(day(1), day(-5))).body.to, today, 'never beyond today');
  assert.equal((await ask(day(1), day(0), 'boss@test.local')).status, 404);
  assert.equal((await ask(day(1), day(0), OPERATOR)).status, 403);
  assert.equal((await kpi(365, 0)).grain, 'month');
});
