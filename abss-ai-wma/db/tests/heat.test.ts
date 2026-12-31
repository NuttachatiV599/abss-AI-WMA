// Integration test: the numbers behind the heatmap through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/heat.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string, today: string, cells: any[];
const OPERATOR = 'operator@test.local';
const ok = async (method: string, path: string, body?: unknown, email = OPERATOR) => {
  const res = await call(method, path, body, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const heat = (days = 30) => ok('GET', `/api/warehouses/${warehouseId}/heat?days=${days}`, undefined, 'viewer@test.local');
const day = (ago: number) => new Date(Date.parse(today) - ago * 86_400_000).toISOString().slice(0, 10);
/** A movement as if saved `ago` days back. */
async function move(type: string, sku: string, cell: any, ago: number, { qty = 1, time = '10:00', ...more } = {} as any) {
  const { id } = await ok('POST', '/api/movements', { warehouseId, type, sku, qty, uom: 'PCS', [type === 'receive' ? 'toCode' : 'fromCode']: cell.code, ...more });
  await sql('UPDATE stock_movements SET created_at = $2 WHERE id = $1', [id, `${day(ago)} ${time}+07`]);
}
const received = (cell: any, ago: number) => sql('UPDATE inventory SET received_at = $2 WHERE location_id = $1', [cell.id, `${day(ago)} 10:00+07`]);

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  [{ today }] = await sql(`SELECT (now() AT TIME ZONE 'Asia/Bangkok')::date::text AS today`);
  await sql("UPDATE stock_movements SET created_at = '2020-01-02'");
  cells = (await ok('GET', `/api/warehouses/${warehouseId}/scene`)).locations.filter((l: any) => l.occupancy === 'empty' && l.status === 'active');
  for (const sku of ['BOLT', 'NUT']) assert.equal((await call('POST', '/api/products', { sku, name: `ของ ${sku}`, baseUom: 'PCS' })).status, 200);
});
after(close);

test('one visit to a cell is one pick, inside the days asked for', async () => {
  const [x, y] = cells;
  await move('receive', 'BOLT', x, 50, { qty: 50, lotNo: 'L1' });
  await move('receive', 'BOLT', x, 50, { qty: 50, lotNo: 'L2' });
  await received(x, 50);
  await move('pick', 'BOLT', x, 29, { lotNo: 'L1', time: '00:00' });
  await move('pick', 'BOLT', x, 30, { lotNo: 'L1', time: '23:59' });
  // two Lots saved together
  await move('pick', 'BOLT', x, 3, { lotNo: 'L1' });
  await move('pick', 'BOLT', x, 3, { lotNo: 'L2' });
  await move('transfer', 'BOLT', x, 2, { lotNo: 'L2', toCode: y.code, qty: 5 });
  assert.equal((await heat(30)).cells[x.id].picks, 2);
  assert.equal((await heat(31)).cells[x.id].picks, 3);
  assert.equal((await heat(30)).cells[y.id].picks, 0, 'a transfer is not a pick');
  assert.deepEqual([(await heat(30)).from, (await heat(30)).since], [day(29), '2020-01-02']);
});

test('goods are idle since the product was last picked anywhere here, or since they came', async () => {
  const [x, y, z] = cells;
  let now = (await heat()).cells;
  assert.deepEqual([now[x.id].idle, now[y.id].idle], [3, 3], 'waiting behind older goods is not idle');
  await move('receive', 'NUT', z, 40, { qty: 5 });
  await received(z, 40);
  assert.deepEqual((await heat()).cells[z.id], { picks: 0, idle: 40, sku: 'NUT', name: 'ของ NUT' });
  await move('receive', 'BOLT', z, 1, { qty: 5 });
  assert.equal((await heat()).cells[z.id].sku, 'NUT', 'the one that has been lying longest');
  await move('pick', 'NUT', z, 5, { qty: 5 });
  now = (await heat()).cells;
  assert.deepEqual([now[z.id].sku, now[z.id].picks], ['BOLT', 1]);
});

test('picks follow a cell that was merged, or split and made whole; the rest are counted as gone', async () => {
  const { gone } = await heat();
  const [x] = cells, target = cells[3], id = async (code: string) => (await sql("SELECT id FROM locations WHERE warehouse_id = $1 AND code = $2 AND status <> 'retired'", [warehouseId, code]))[0].id;
  await move('receive', 'BOLT', target, 9, { qty: 3 });
  await move('pick', 'BOLT', target, 8);
  await move('pick', 'BOLT', target, 7, { qty: 2 });
  await ok('POST', `/api/locations/${target.id}/split`, { count: 2 }, 'manager@test.local');
  assert.equal((await heat()).gone, gone + 2, 'nobody knows which part they came from');
  const part = { code: `${target.code}-A`, id: await id(`${target.code}-A`) };
  await move('receive', 'BOLT', part, 6);
  await move('pick', 'BOLT', part, 5);
  assert.equal((await heat()).cells[part.id].picks, 1);
  await ok('POST', `/api/locations/${part.id}/restore`, {}, 'manager@test.local');
  const after = await heat();
  assert.deepEqual([after.cells[target.id].picks, after.gone], [3, gone]);
  await sql("UPDATE locations SET status = 'merged', parent_location_id = $2 WHERE id = $1", [target.id, x.id]);
  assert.equal((await heat()).cells[x.id].picks, 2 + 3);
});

test('what is refused', async () => {
  for (const days of ['0', '367', '1.5', 'x']) assert.equal((await call('GET', `/api/warehouses/${warehouseId}/heat?days=${days}`)).status, 400, days);
  assert.equal((await call('GET', `/api/warehouses/${warehouseId}/heat`, undefined, 'boss@test.local')).status, 404);
});
