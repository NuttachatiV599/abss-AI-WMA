// Integration test: pick rounds through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/rounds.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
let zoneA: string[], zoneF: string[]; // empty cells
const OPERATOR = 'operator@test.local', SECOND = 'second@test.local';
const api = (method: string, path: string, body?: unknown, email = OPERATOR) => call(method, `/api/warehouses/${warehouseId}/${path}`, body, email);
const ok = async (method: string, path: string, body?: unknown, email = OPERATOR) => {
  const res = await api(method, path, body, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const order = (lines: object[], more: object = {}): Promise<{ id: string; no: number }> => ok('POST', 'orders', { lines, ...more });
const start = async (...ids: string[]) => {
  const plan = await ok('POST', 'rounds', { orderIds: ids });
  return ok('POST', 'rounds', { orderIds: ids, save: true, plan: plan.key });
};
const zone = (id: string, code: string) => `rounds/${id}/zones/${code}`;
const pick = async (id: string, code: string, email = OPERATOR) => ok('POST', `${zone(id, code)}/pick`, { plan: (await ok('GET', zone(id, code))).key }, email);
const stock = async (sku: string) => {
  const [r] = await sql(`SELECT coalesce(sum(qty) FILTER (WHERE stock_status = 'good'), 0) AS good, coalesce(sum(qty) FILTER (WHERE stock_status = 'on_hold'), 0) AS held,
                                coalesce(sum(qty_reserved), 0) AS reserved FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = $1`, [sku]);
  return [Number(r.good), Number(r.held), Number(r.reserved)];
};
const orderNo = async (no: number) => { const { open: o, closed } = await ok('GET', 'orders'); return [...o, ...closed].find((x: any) => x.no === no); };

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], [SECOND, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  const empty = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty').map((l: any) => l.code as string);
  zoneA = empty.filter((c: string) => c.startsWith('A-'));
  zoneF = empty.filter((c: string) => c.startsWith('F1-'));
  await call('POST', '/api/products', { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS', packs: [{ uom: 'BOX', factor: 10 }] });
  await call('POST', '/api/products', { sku: 'GLUE', name: 'กาว', baseUom: 'PCS' });
  const row = (code: string, sku: string, qty: number, lotNo: string, receivedDate: string) => ({ row: 2, code, sku, qty, lotNo, receivedDate });
  const rows = [row(zoneA[0], 'NAIL', 30, 'N1', '2026-08-01'), row(zoneF[0], 'NAIL', 50, 'N2', '2026-09-01'), row(zoneA[1], 'NAIL', 20, 'N3', '2026-10-01'), row(zoneF[0], 'GLUE', 40, 'G1', '2026-08-01')];
  await call('POST', `/api/warehouses/${warehouseId}/opening/import`, { rows, save: true });
  const { count } = (await call('GET', `/api/warehouses/${warehouseId}/opening`)).body;
  const saved = await call('PUT', `/api/warehouses/${warehouseId}/opening/counts`, { counts: count.lines.map((l: any) => ({ id: l.id, qty: l.expected ?? rows.find((r) => r.code === l.code && r.sku === l.sku)!.qty })) });
  assert.equal((await call('POST', `/api/warehouses/${warehouseId}/opening/confirm`, { revision: saved.body.revision })).status, 200);
  assert.deepEqual([await stock('NAIL'), await stock('GLUE')], [[100, 0, 0], [40, 0, 0]]);
});
after(close);

test('several orders, one visit per cell, one walk per zone; the goods wait for the round', async () => {
  const one = await order([{ sku: 'NAIL', qty: 2, uom: 'BOX' }, { sku: 'GLUE', qty: 5 }], { refDoc: 'SO-1' });
  const two = await order([{ sku: 'NAIL', qty: 25 }]);
  const plan = await ok('POST', 'rounds', { orderIds: [two.id, one.id] });
  assert.equal(plan.visits, 4);
  assert.deepEqual(plan.zones, [
    { zone: 'A', cells: 1, orders: [one.no, two.no], goods: [{ sku: 'NAIL', qty: 30, uom: 'PCS' }] },
    { zone: 'F1', cells: 1, orders: [one.no, two.no], goods: plan.zones[1].goods }]);
  assert.deepEqual(new Map(plan.zones[1].goods.map((g: any) => [g.sku, g.qty])), new Map([['NAIL', 15], ['GLUE', 5]]));
  assert.deepEqual((await stock('NAIL'))[2], 0, 'a plan reserves nothing');
  const round = await start(one.id, two.id);
  assert.deepEqual(await stock('NAIL'), [100, 0, 45]);

  // nobody else gets them, and the orders cannot be walked, edited or put in another round
  assert.equal((await ok('GET', 'orders')).free.NAIL, 55);
  for (const [method, path, body] of [['POST', `orders/${one.id}/pick`, {}], ['DELETE', `orders/${one.id}`], ['PUT', `orders/${one.id}`, { revision: 1, lines: [{ sku: 'GLUE', qty: 1 }] }], ['POST', 'rounds', { orderIds: [one.id] }]] as const) {
    assert.equal((await api(method, path, body)).status, 409, `${method} ${path}`);
  }
  assert.equal((await api('POST', 'pick', { sku: 'NAIL', qty: 56 })).status, 409);

  const walk = await ok('POST', `${zone(round.id, 'A')}/take`, {});
  assert.equal(walk.picker, OPERATOR);
  assert.deepEqual(walk.stops.map((s: any) => [s.code, s.picks.map((p: any) => [p.qty, p.orderUom, p.orders])]),
    [[zoneA[0], [[30, 'PCS', [{ no: one.no, qty: 20 }, { no: two.no, qty: 10 }]]]]]);

  const first = await pick(round.id, 'A');
  assert.deepEqual([first.picked, first.roundClosed], [[], false], 'both still wait for F1');
  assert.deepEqual(await stock('NAIL'), [70, 0, 15]);
  assert.deepEqual((await ok('GET', 'orders')).open.find((o: any) => o.no === one.no).taken, [{ sku: 'NAIL', qty: 20, uom: 'PCS' }], 'on paper too, this has left');
  assert.equal((await api('POST', `${zone(round.id, 'A')}/pick`, { plan: walk.key })).status, 409, 'twice takes once');
  const [open] = await ok('GET', 'rounds');
  assert.deepEqual(open.zones.map((z: any) => [z.zone, z.left, z.cells]), [['A', 0, 1], ['F1', 1, 1]]);
  assert.deepEqual(open.orders.map((o: any) => o.zonesLeft), [['F1'], ['F1']]);

  const last = await pick(round.id, 'F1', SECOND);
  assert.deepEqual([last.picked, last.split, last.roundClosed], [[one.no, two.no], [], true]);
  assert.deepEqual([await stock('NAIL'), await stock('GLUE')], [[55, 0, 0], [35, 0, 0]]);
  const kept = await ok('GET', `orders/${one.id}`);
  assert.deepEqual([kept.status, kept.roundNo, kept.picks.map((p: any) => [p.sku, p.qty]).sort()], ['picked', round.no, [['GLUE', 5], ['NAIL', 20]]]);
  assert.deepEqual((await sql('SELECT DISTINCT actor FROM stock_movements WHERE ref_doc = $1 ORDER BY 1', [`PICK-${one.no}`])).map((r) => r.actor), [OPERATOR, SECOND]);
  assert.deepEqual(await ok('GET', 'rounds'), []);
});

// left: NAIL N2 35 in F1, N3 20 in A; GLUE 35 in F1
test('goods that are not there: held for the manager, found elsewhere, also in a zone that was finished', async () => {
  const one = await order([{ sku: 'NAIL', qty: 10, lotNo: 'N3' }]), two = await order([{ sku: 'NAIL', qty: 30 }]);
  const round = await start(one.id, two.id);
  await pick(round.id, 'A');
  const walk = await ok('GET', zone(round.id, 'F1'));
  const [p] = walk.stops[0].picks;
  const missing = (body: object, email = OPERATOR) => api('POST', `${zone(round.id, 'F1')}/missing`, { plan: walk.key, balanceId: p.balanceId, ...body }, email);
  assert.equal((await missing({ found: 30 })).status, 400, 'nothing is missing');
  assert.equal((await missing({ found: '' })).status, 400);
  assert.equal((await missing({ found: 1, plan: 'old' })).status, 409);
  const res = await missing({ found: 24 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.missing, res.body.nowhere, res.body.instead], [6, 0, [{ code: zoneA[1], zone: 'A', qty: 6 }]]);
  assert.deepEqual(await stock('NAIL'), [34, 11, 30], '35 in the system, 24 on the floor');
  assert.match((await ok('GET', 'quality', undefined, 'manager@test.local')).recent[0].note, new RegExp(`ROUND-${round.no}`));
  assert.deepEqual((await ok('GET', 'rounds'))[0].zones.map((z: any) => [z.zone, z.left]), [['A', 1], ['F1', 1]]);
  await pick(round.id, 'F1');
  assert.deepEqual((await pick(round.id, 'A')).picked, [two.no]);
  assert.deepEqual(await stock('NAIL'), [4, 11, 0]);
});

// left: NAIL N3 4 in A; GLUE 35 in F1
test('goods that are nowhere wait as a new order; an order with nothing goes back', async () => {
  const both = await order([{ sku: 'NAIL', qty: 4 }, { sku: 'GLUE', qty: 1 }], { refDoc: 'SO-9' });
  const round = await start(both.id);
  const walk = await ok('GET', zone(round.id, 'A'));
  const res = await ok('POST', `${zone(round.id, 'A')}/missing`, { plan: walk.key, balanceId: walk.stops[0].picks[0].balanceId, found: 0 });
  assert.deepEqual([res.nowhere, res.instead, res.split, res.roundClosed], [4, [], [], false]);
  const done = await pick(round.id, 'F1');
  assert.equal(done.roundClosed, true);
  assert.equal(done.split[0].no, both.no);
  const rest = await orderNo(done.split[0].restNo);
  assert.deepEqual([rest.status, rest.refDoc, rest.restOfNo, rest.lines.map((l: any) => [l.sku, l.qty, l.uom])], ['open', 'SO-9', both.no, [['NAIL', 4, 'PCS']]]);
  assert.equal((await orderNo(both.no)).restNo, rest.no);
  assert.equal((await api('POST', 'rounds', { orderIds: [rest.id], save: true, plan: 'x' })).status, 409, 'too little stock');

  const glue = await order([{ sku: 'GLUE', qty: 3 }]);
  const again = await start(glue.id);
  const f1 = await ok('GET', zone(again.id, 'F1'));
  const none = await ok('POST', `${zone(again.id, 'F1')}/missing`, { plan: f1.key, balanceId: f1.stops[0].picks[0].balanceId, found: 0 });
  assert.deepEqual([none.returned, none.roundClosed], [[glue.no], true]);
  assert.deepEqual([(await orderNo(glue.no)).roundNo, await stock('GLUE')], [null, [0, 34, 0]]);
});

test('cancelling lets go of what was not picked and keeps what was', async () => {
  await call('POST', '/api/movements', { warehouseId, type: 'receive', sku: 'GLUE', qty: 20, uom: 'PCS', toCode: zoneA[2] });
  await call('POST', '/api/movements', { warehouseId, type: 'receive', sku: 'NAIL', qty: 20, uom: 'PCS', toCode: zoneF[0] });
  const whole = await order([{ sku: 'NAIL', qty: 5 }]), part = await order([{ sku: 'GLUE', qty: 2 }, { sku: 'NAIL', qty: 1, uom: 'BOX' }]);
  const round = await start(whole.id, part.id);
  await pick(round.id, 'A');
  const res = await ok('DELETE', `rounds/${round.id}`);
  assert.deepEqual([res.returned, res.split.map((s: any) => s.no), res.roundClosed], [[whole.no], [part.no], true]);
  assert.deepEqual((await orderNo(res.split[0].restNo)).lines.map((l: any) => [l.sku, l.qty, l.uom]), [['NAIL', 1, 'BOX']]);
  assert.deepEqual([(await stock('NAIL')).filter((_, i) => i !== 1), (await stock('GLUE'))[0]], [[20, 0], 18]);
  assert.equal((await api('DELETE', `rounds/${round.id}`)).status, 409);
  assert.equal((await ok('POST', `orders/${whole.id}/pick`, {})).short.length, 0, 'waits as before');
});

test('a closed cell, an adjustment below what is reserved, and a full look at who may', async () => {
  const o = await order([{ sku: 'NAIL', qty: 5 }]);
  const round = await start(o.id);
  const walk = await ok('GET', zone(round.id, 'F1'));
  const cell = walk.stops[0];
  const balance = (await call('GET', `/api/locations/${cell.locationId}`)).body.stock.find((s: any) => s.id === cell.picks[0].balanceId);
  assert.equal(balance.qty_reserved, 5);
  const adjust = await api('POST', 'adjust', { balanceId: balance.id, version: balance.version, qty: 2, reason: 'lost' }, 'manager@test.local');
  assert.deepEqual([adjust.status, /จองไว้/.test(adjust.body.error)], [409, true], JSON.stringify(adjust.body));

  assert.equal((await api('GET', 'rounds', undefined, 'viewer@test.local')).status, 403);
  assert.equal((await api('GET', zone(round.id, 'F1'), undefined, 'boss@test.local')).status, 404, 'another company');
  assert.equal((await api('GET', zone(round.id, 'Z9'))).status, 404);
  assert.equal((await api('POST', 'rounds', { orderIds: [] })).status, 400);

  await call('PATCH', `/api/locations/${cell.locationId}`, { status: 'blocked' });
  assert.match((await api('POST', `${zone(round.id, 'F1')}/pick`, { plan: walk.key })).body.error, /ปิดอยู่/);
  const res = await ok('POST', `${zone(round.id, 'F1')}/missing`, { plan: walk.key, balanceId: cell.picks[0].balanceId });
  assert.deepEqual([res.returned, (await stock('NAIL'))[0]], [[o.no], 20], 'the goods in it stay good');
});
