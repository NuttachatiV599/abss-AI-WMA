// Integration test: what has to be moved before a pick, through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/in_front.test.ts      (part of `npm run db:test`)
// The seed's F1 block, 3 × 3 stacks on open floor. Row 3 has the higher y:
//   F1-01  100 100  63      F1-02  100  40  63      F1-03  100  80   0

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
const idOf = new Map<string, string>();
const wh = (method: string, path: string, body?: unknown) => call(method, `/api/warehouses/${warehouseId}/${path}`, body);
const front = (cells: any[]) => cells.map((c) => [c.code, ...c.goods.map((g: any) => `${g.sku} ${g.lotNo} ${g.qty} ${g.uom}`)]);
const detail = async (code: string) => (await call('GET', `/api/locations/${idOf.get(code)}`)).body;
const receive = async (sku: string, qty: number, toCode: string, lotNo: string) => {
  const res = await call('POST', '/api/movements', { warehouseId, type: 'receive', sku, qty, uom: 'CAN', toCode, lotNo, expiryDate: '2090-01-01' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const order = async (lines: object[]) => {
  const made = await wh('POST', 'orders', { lines });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return { id: made.body.id, plan: (await wh('POST', `orders/${made.body.id}/pick`, {})).body };
};

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  for (const l of (await wh('GET', 'scene')).body.locations) idOf.set(l.code, l.id);
  assert.equal((await call('POST', '/api/products', { sku: 'WAX', name: 'แว็กซ์', baseUom: 'CAN' })).status, 200);
});
after(close);

test('only the middle stack is behind another: the lightest of its neighbours', async () => {
  const middle = await detail('F1-02-02');
  assert.deepEqual([front(middle.inFront), middle.noWay], [[['F1-02-03', 'PIP-18L L2612-01 63 CAN']], false]);
  assert.deepEqual((await detail('F1-01-01')).inFront, []);
  assert.deepEqual((await detail('A-01-02-03')).inFront, [], 'a rack cell is taken from its front');
});

test('an aisle along the block is the side people come from', async () => {
  const [{ id: layoutId }] = await sql("SELECT id FROM layouts WHERE warehouse_id = $1 AND status = 'published'", [warehouseId]);
  await sql("INSERT INTO floor_areas (layout_id, kind, pos_x_mm, pos_y_mm, width_mm, length_mm) VALUES ($1, 'aisle', 0, 0, 12000, 1900)", [layoutId]);
  // in front of row 1 now. Straight on is 100 + 40; over bay 3 and the empty F1-03-03 it is 63 + 63.
  const overBay3 = [['F1-01-03', 'PIP-18L L2611-02 63 CAN'], ['F1-02-03', 'PIP-18L L2612-01 63 CAN']];
  assert.deepEqual(front((await detail('F1-03-02')).inFront), overBay3);
  await receive('WAX', 60, 'F1-03-03', 'W1');
  assert.deepEqual(front((await detail('F1-03-02')).inFront), [['F1-01-02', 'PIP-18L L2611-01 100 CAN'], ['F1-02-02', 'PIP-18L L2612-01 40 CAN']]);
  assert.deepEqual(front((await detail('F1-03-03')).inFront).map(([code]) => code), ['F1-01-03', 'F1-02-03']);
});

test('an order visits the front stack first, and what it takes there is not moved', async () => {
  // The order empties bays 1 and 2 of row 1, then F1-02-03 and F1-02-02. The walk would come to F1-02-03 first, behind the
  // 63 cans of F1-01-03; F1-02-02 stands behind a stack that is gone by then, and opens the way to the other two.
  const { id, plan } = await order([{ sku: 'WAX', qty: 4 }, { sku: 'PIP-18L', qty: 200, lotNo: 'L2611-01' }, { sku: 'PIP-18L', qty: 103, lotNo: 'L2612-01' }]);
  assert.deepEqual(plan.stops.map((s: any) => [s.code, ...front(s.inFront)]), [['F1-01-01'], ['F1-01-02'], ['F1-02-02'], ['F1-02-03'], ['F1-03-03']]);
  const done = await wh('POST', `orders/${id}/pick`, { save: true, plan: plan.key });
  assert.equal(done.status, 200, JSON.stringify(done.body));
});

test('other goods in the same stack may lie on top', async () => {
  await receive('WAX', 5, 'F1-01-01', 'W2');
  await receive('PIP-18L', 7, 'F1-01-01', 'W3');
  const { plan } = await order([{ sku: 'WAX', qty: 2, lotNo: 'W2' }]);
  assert.deepEqual(plan.stops[0].sameStack, [{ sku: 'PIP-18L', lotNo: 'W3', qty: 7, uom: 'CAN' }]);
  const fifo = (await wh('POST', 'pick', { sku: 'WAX', qty: 2, lotNo: 'W2' })).body;
  assert.deepEqual(fifo.reach.map((r: any) => [r.locationId, r.inFront, r.sameStack.length]), [[idOf.get('F1-01-01'), [], 1]]);
});
