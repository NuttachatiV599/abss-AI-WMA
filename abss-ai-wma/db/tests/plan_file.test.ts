// Integration test: a warehouse brought in from a plan file, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/plan_file.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, addPeople, call, close, open } from './api.ts';

const plan = {
  format: 'awm-plan-1',
  warehouse: { code: 'PLAN1', name: 'จากแบบแปลน', widthMm: 20_000, lengthMm: 12_000, heightMm: 6000 },
  zones: [{ code: 'F1', name: 'On Floor', zoneType: 'bulk' }],
  templates: [{ code: 'BLOCK-2X2', rackType: 'floor_bulk', bayWidthsMm: [1200, 1200], levelHeightsMm: [1200], depthMm: 1200, rows: 2, capacityQty: 48, capacityUom: 'CAN', maxStackLayers: 3 }],
  areas: [
    { kind: 'zone', zone: 'F1', posXMm: 1000, posYMm: 1000, widthMm: 8000, lengthMm: 4000 },
    { kind: 'structure', name: 'เครื่องจักร', posXMm: 12_000, posYMm: 1000, widthMm: 6000, lengthMm: 3000, heightMm: 2500 },
    { kind: 'antenna', name: 'F1-A1', posXMm: 3050, posYMm: 3050, widthMm: 300, lengthMm: 300, heightMm: 1900 },
  ],
  racks: [
    { zone: 'F1', template: 'BLOCK-2X2', rowNo: 1, posXMm: 2000, posYMm: 2000 },
    { zone: 'F1', template: 'BLOCK-2X2', rowNo: 3, posXMm: 5000, posYMm: 2000 },
  ],
};
const send = (body: unknown, email?: string) => call('POST', '/api/warehouses/import', body, email);

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO]]);
});
after(close);

test('a bad file leaves nothing behind', async () => {
  assert.equal((await send(plan, 'operator@test.local')).status, 403);
  for (const bad of [{ format: 'x' }, { racks: undefined }, { areas: [{ ...plan.areas[1], kind: 'wall' }] }, { areas: [{ ...plan.areas[2], heightMm: -1 }] }, { zones: [null] }, { racks: [{ ...plan.racks[0], zone: 'Z9' }] }, { racks: [{ ...plan.racks[0], template: 'NONE' }] }]) {
    assert.equal((await send({ ...plan, ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.ok(!(await call('GET', '/api/warehouses')).body.some((w: any) => w.code === 'PLAN1'));
  assert.ok(!(await call('GET', '/api/templates')).body.some((t: any) => t.code === 'BLOCK-2X2'));
});

test('file → draft → corrected file → published cells', async () => {
  const first = await send(plan);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.check.issues, first.body.check.changes.create, first.body.check.canPublish], [[], 8, true]);
  const url = `/api/warehouses/${first.body.warehouse.id}`;
  assert.deepEqual((await call('GET', `${url}/scene`)).body.locations, [], 'no cell before a person publishes');

  const again = await send({ ...plan, warehouse: { ...plan.warehouse, widthMm: 25_000 }, racks: plan.racks.slice(0, 1) });
  assert.deepEqual([again.body.warehouse.id, again.body.warehouse.width_mm, again.body.check.changes.create], [first.body.warehouse.id, 25_000, 4]);

  const { draft } = (await call('GET', `${url}/layout`)).body;
  assert.equal((await call('POST', `${url}/layout/publish`, { revision: draft.revision })).status, 200);
  const cells = (await call('GET', `${url}/scene`)).body.locations;
  cells.sort((a: any, b: any) => a.code.localeCompare(b.code));
  assert.deepEqual(cells.map((l: any) => [l.code, Number(l.capacity_qty), l.max_stack_layers]), ['F1-01-01', 'F1-01-02', 'F1-02-01', 'F1-02-02'].map((c) => [c, 48, 3]));

  const { areas } = (await call('GET', `${url}/scene`)).body;
  assert.deepEqual(areas.map((a: any) => [a.kind, a.name, a.height_mm]).sort(), [['antenna', 'F1-A1', 1900], ['structure', 'เครื่องจักร', 2500], ['zone', '', 0]]);

  const late = await send(plan);
  assert.equal(late.status, 409);
  assert.match(late.body.error, /เผยแพร่ผังแล้ว/);
});

test('a template of the same code must be the same template', async () => {
  const other = { ...plan, warehouse: { ...plan.warehouse, code: 'PLAN2' }, templates: [{ ...plan.templates[0], capacityQty: 75 }] };
  const refused = await send(other);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /BLOCK-2X2/);
  assert.equal((await send({ ...other, templates: plan.templates })).status, 200);
});
