// Integration test: resizing, splitting and merging cells through the API, and going back, as awm_app, all rolled back.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, addPeople, call, close, open, sql } from './api.ts';

let wh: string;
type Cell = { id: string; code: string; capacity_qty: number; width_mm: number; local_x_mm: number; is_customized: boolean };
const cells = async (): Promise<Cell[]> => (await call('GET', `/api/warehouses/${wh}/scene`)).body.locations;
const at = async (code: string) => (await cells()).find((c) => c.code === code)!;
const codes = async (prefix: string) => (await cells()).map((c) => c.code).filter((c) => c.startsWith(prefix)).sort();
const patch = async (code: string, body: object, email?: string) => call('PATCH', `/api/locations/${(await at(code)).id}`, body, email);
const split = async (code: string, body: object, email?: string) => call('POST', `/api/locations/${(await at(code)).id}/split`, body, email);
const merge = async (a: string, b: string) => call('POST', '/api/locations/merge', { a: (await at(a)).id, b: (await at(b)).id });
const restore = async (code: string) => call('POST', `/api/locations/${(await at(code)).id}/restore`, {});
const now = async (code: string) => (await call('GET', `/api/warehouses/${wh}/moved?code=${code}`)).body;
const edits = async (code: string) => (await call('GET', `/api/locations/${(await at(code)).id}`)).body.edits.map((e: any) => e.text);
const ok = (r: { status: number; body: any }) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO]]);
  await call('GET', '/api/warehouses');
  wh = (await sql("SELECT id FROM warehouses WHERE code = 'BKK1'"))[0].id;
  // row F1-02 of the floor is emptied, and 63 cans stay in F1-01-03
  await sql("DELETE FROM inventory WHERE location_id IN (SELECT id FROM locations WHERE code LIKE 'F1-02-%')");
});
beforeEach(() => sql('SAVEPOINT one_test'));
after(close);
const undo = () => sql('ROLLBACK TO SAVEPOINT one_test');

test('a new size gets a capacity in proportion; the preview changes nothing', async () => {
  const width = (await at('F1-02-03')).width_mm;
  assert.deepEqual(ok(await patch('F1-02-03', { widthMm: 1450, preview: true })), { capacityQty: 75, capacityUom: 'CAN' });
  assert.equal((await at('F1-02-03')).width_mm, width);
  ok(await patch('F1-02-03', { widthMm: 1450 }));
  assert.deepEqual([(await at('F1-02-03')).capacity_qty, (await at('F1-02-03')).is_customized], [75, true]);
  assert.deepEqual(await edits('F1-02-03'), ['กว้าง 1,934 → 1,450 มม. · ความจุ 100 → 75 CAN']);
  ok(await patch('F1-02-03', { widthMm: width, capacityQty: 100 }));
  assert.equal((await at('F1-02-03')).is_customized, false, 'back to what the template makes it');
  await undo();
});

test('never smaller than what is in it, never over a neighbour, never by staff', async () => {
  const less = await patch('F1-01-03', { capacityQty: 60 });
  assert.equal(less.status, 409);
  assert.match(less.body.error, /มีของอยู่ 63 CAN.*อย่างน้อย 3 CAN/);
  assert.equal((await patch('F1-01-03', { widthMm: 967 })).status, 409, 'half the width holds 50');
  ok(await patch('F1-01-03', { capacityQty: 63 }));
  assert.match((await patch('F1-02-01', { widthMm: 2000 })).body.error, /ชนกับช่อง F1-02-02/);
  assert.match((await patch('F1-02-03', { widthMm: 2500 })).body.error, /ไม่เกิน 1,934 มม/);
  assert.equal((await patch('F1-02-03', { widthMm: 0 })).status, 400);
  assert.equal((await patch('F1-02-03', { capacityQty: 50 }, 'operator@test.local')).status, 403);
  // only sizes, capacity and status can be written
  ok(await patch('F1-02-03', { code: 'X', rackId: null, stockQty: 5 }));
  assert.ok(await at('F1-02-03'));
  await undo();
});

test('split by size, merge parts, and the whole cell comes back with its own code', async () => {
  const plan = ok(await split('F1-02-02', { count: 3, preview: true }));
  assert.deepEqual(plan.parts.map((p: any) => p.capacityQty), [33, 33, 33]);
  assert.deepEqual(await codes('F1-02-02'), ['F1-02-02']);
  const parts = [{ sizeMm: 900, capacityQty: 45 }, { sizeMm: 500, capacityQty: 25 }, { sizeMm: 533, capacityQty: 25 }];
  const made = ok(await split('F1-02-02', { parts }));
  assert.deepEqual(made.cells.map((c: any) => c.code), ['F1-02-02-A', 'F1-02-02-B', 'F1-02-02-C']);
  assert.equal((await now('f1-02-02')).why, 'split');
  assert.deepEqual((await now('F1-02-02')).cells, made.cells);
  assert.deepEqual(await edits('F1-02-02-B'), ['แบ่ง F1-02-02 เป็น F1-02-02-A, F1-02-02-B, F1-02-02-C']);
  assert.match((await split('F1-02-02-A', {})).body.error, /รวมกลับก่อน/);
  assert.equal((await merge('F1-02-02-A', 'F1-02-01')).status, 409);

  ok(await merge('F1-02-02-B', 'F1-02-02-A'));
  assert.deepEqual([(await at('F1-02-02-A')).width_mm, (await at('F1-02-02-A')).capacity_qty], [1400, 70]);
  assert.deepEqual((await now('F1-02-02-B')).cells.map((c: any) => c.code), ['F1-02-02-A']);
  assert.deepEqual(ok(await merge('F1-02-02-A', 'F1-02-02-C')).cells.map((c: any) => c.code), ['F1-02-02'], 'the last two parts are the whole cell');
  assert.deepEqual(await codes('F1-02-02'), ['F1-02-02']);
  assert.equal((await at('F1-02-02')).capacity_qty, 100);
  for (const old of ['F1-02-02-A', 'F1-02-02-B']) assert.deepEqual((await now(old)).cells.map((c: any) => c.code), ['F1-02-02']);
  ok(await split('F1-02-02', {})); // the same letters can be used again
  await undo();
});

test('goods in one part keep the cell split', async () => {
  ok(await split('F1-02-02', { count: 2 }));
  ok(await call('POST', '/api/movements', { warehouseId: wh, type: 'receive', sku: 'PIP-18L', qty: 5, uom: 'CAN', toCode: 'F1-02-02-B', lotNo: 'T', expiryDate: '2090-01-01' }));
  const choices = ok(await call('GET', `/api/locations/${(await at('F1-02-02-A')).id}/edit`));
  assert.deepEqual([choices.restore.inTheWay, choices.merges, choices.beside.width], [['F1-02-02-B'], [], ['F1-02-01', 'F1-02-02-B']]);
  assert.match((await restore('F1-02-02-A')).body.error, /F1-02-02-B ยังมีของอยู่/);
  assert.equal((await split('F1-01-01', {})).status, 409);
  await undo();
});

test('merge neighbours and take them apart again; a template edit does not bring the merged one back', async () => {
  const kept = ok(await merge('F1-02-02', 'F1-02-01'));
  assert.deepEqual(kept.cells.map((c: any) => c.code), ['F1-02-01']);
  assert.deepEqual([(await at('F1-02-01')).width_mm, (await at('F1-02-01')).capacity_qty], [3866, 200]);
  assert.equal((await now('F1-02-02')).why, 'merged');
  const template = (await call('GET', '/api/templates')).body.find((t: any) => t.code === 'FLOOR-3B');
  ok(await call('PUT', `/api/templates/${template.id}`, { levelHeightsMm: [1500] }));
  assert.deepEqual(await codes('F1-02'), ['F1-02-01', 'F1-02-03']);

  assert.deepEqual(ok(await restore('F1-02-01')).cells.map((c: any) => c.code), ['F1-02-01', 'F1-02-02']);
  assert.deepEqual([(await at('F1-02-01')).width_mm, (await at('F1-02-01')).capacity_qty, (await at('F1-02-01')).is_customized], [1933, 100, false]);
  assert.equal((await edits('F1-02-02'))[0], 'แยกกลับเป็น F1-02-01, F1-02-02');
  assert.equal((await restore('F1-02-01')).status, 409);
  await undo();
});

test('a cell on an open count sheet is neither split nor merged', async () => {
  ok(await call('POST', `/api/warehouses/${wh}/opening/import`, { save: true, rows: [{ code: 'F1-02-02', sku: 'PIP-18L', qty: 5, uom: 'CAN', lotNo: 'T', expiryDate: '2090-01-01' }] }));
  assert.match((await split('F1-02-02', {})).body.error, /ใบนับ/);
  assert.match((await merge('F1-02-01', 'F1-02-02')).body.error, /ใบนับ/);
  await undo();
});
