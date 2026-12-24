// Integration test: editing a published layout cell by cell, and floor blocks of several rows. All rolled back.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DEMO, addPeople, call, close, open, sql } from './api.ts';

let wh = '';
let url = '';
const live = () => sql(`SELECT l.code, l.id, l.rack_id, coalesce((SELECT sum(qty) FROM inventory i WHERE i.location_id = l.id), 0)::int AS qty
  FROM locations l WHERE warehouse_id = $1 AND status <> 'retired' ORDER BY code`, [wh]);
const cell = async (code: string) => (await live()).find((c) => c.code === code);
/** The published layout as the page opens it: a copy with its own ids. */
async function opened() {
  const { racks, areas, templates, zones, stock } = (await call('GET', url)).body;
  return { doc: { revision: null as number | null, racks: racks.map((r: any) => ({ ...r, id: randomUUID() })), areas }, templates, zones, stock };
}
async function save(doc: any) {
  const r = await call('PUT', `${url}/draft`, doc);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
const publish = (revision: number) => call('POST', `${url}/publish`, { revision });

before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO]]);
  await sql("DELETE FROM layouts WHERE status = 'draft'");
  wh = (await sql("SELECT id FROM warehouses WHERE code = 'BKK1'"))[0].id;
  url = `/api/warehouses/${wh}/layout`;
});
after(close);

test('delete one published cell: refused while it holds stock, done once the goods are moved', async () => {
  const { doc, templates, stock } = await opened();
  assert.equal(stock.find((s: any) => s.zone === 'F1' && s.row === 1 && s.bay === 3).qty, 63);
  const floor = templates.find((t: any) => t.code === 'FLOOR-3B');
  const row1 = doc.racks.find((r: any) => r.templateId === floor.id && r.rowNo === 1);
  row1.cellFilter = { mode: 'except', cells: ['1.3.1'] };
  const saved = await save(doc);
  assert.deepEqual(saved.check.changes.conflicts, [{ code: 'F1-01-03', stockQty: 63 }]);
  assert.equal((await publish(saved.revision)).status, 409);

  const empty = (moves: unknown, email?: string) => call('POST', `/api/warehouses/${wh}/empty-cells`, { moves }, email);
  assert.equal((await empty([{ fromCode: 'F1-01-03', toCode: 'F1-03-03' }], 'viewer@test.local')).status, 403);
  assert.equal((await empty([{ fromCode: 'F1-01-03', toCode: 'F1-01-03' }])).status, 400);
  assert.equal((await empty([{ fromCode: 'F1-01-03', toCode: 'F1-03-03' }, { fromCode: 'F1-01-02', toCode: 'X-99-99' }])).status, 400);
  assert.equal((await cell('F1-01-03'))!.qty, 63, 'all of the moves or none');
  const [lot] = await sql("SELECT lot_no, expiry_date FROM inventory i JOIN locations l ON l.id = i.location_id WHERE l.code = 'F1-01-03'");
  assert.deepEqual((await empty([{ fromCode: 'f1-01-03', toCode: 'F1-03-03' }], 'operator@test.local')).body, { moved: 1, lines: 1 });
  assert.equal((await cell('F1-03-03'))!.qty, 63);
  assert.deepEqual((await sql("SELECT lot_no, expiry_date FROM inventory i JOIN locations l ON l.id = i.location_id WHERE l.code = 'F1-03-03'"))[0], lot);

  const again = await save({ ...doc, revision: saved.revision });
  assert.deepEqual([again.check.canPublish, again.check.changes.retired], [true, ['F1-01-03']]);
  assert.equal((await publish(again.revision)).status, 200);
  assert.equal(await cell('F1-01-03'), undefined);
  assert.ok(await cell('F1-01-02'));
  assert.deepEqual((await opened()).doc.racks.find((r: any) => r.cellFilter)?.cellFilter, { mode: 'except', cells: ['1.3.1'] });
});

test('take a stocked cell out of its rack and place it elsewhere: same id, same stock, new spot', async () => {
  const before = (await cell('F1-02-01'))!;
  assert.equal(before.qty, 100);
  const { doc, templates } = await opened();
  const row2 = doc.racks.find((r: any) => r.templateId === templates.find((t: any) => t.code === 'FLOOR-3B').id && r.rowNo === 2);
  doc.racks.push({ ...row2, id: randomUUID(), posXMm: 20_000, cellFilter: { mode: 'only', cells: ['1.1.1'] } });
  row2.cellFilter = { mode: 'except', cells: ['1.1.1'] };
  const saved = await save(doc);
  assert.deepEqual([saved.check.canPublish, saved.check.changes.create, saved.check.changes.retire, saved.check.changes.movedWithStock], [true, 0, 0, ['F1-02-01']]);
  assert.equal((await publish(saved.revision)).status, 200);
  const now = (await cell('F1-02-01'))!;
  assert.deepEqual([now.id, now.qty], [before.id, 100]);
  assert.notEqual(now.rack_id, (await cell('F1-02-02'))!.rack_id);
  const scene = (await call('GET', `/api/warehouses/${wh}/scene`)).body;
  assert.equal(scene.locations.find((l: any) => l.code === 'F1-02-01').center.x, 20 + 1.933 / 2);
});

test('a floor template of several rows: created, placed, published, then grown until it hits its neighbour', async () => {
  const input = { code: 'FLOOR-BLOCK', rackType: 'floor_bulk', bayWidthsMm: [1200, 1200], levelHeightsMm: [1400], depthMm: 1000, rows: 3, rowGapMm: 800, capacityQty: 80, capacityUom: 'CAN' };
  for (const bad of [{ rows: 0 }, { rows: 51 }, { rows: 1.5 }, { rowGapMm: -1 }, { rackType: 'selective' }]) {
    assert.equal((await call('POST', '/api/templates', { ...input, ...bad })).status, 400, JSON.stringify(bad));
  }
  const made = (await call('POST', '/api/templates', input)).body;
  assert.deepEqual([made.rows, made.rowGapMm, made.depthMm], [3, 800, 1000]);

  const { doc, zones } = await opened();
  const zoneId = zones.find((z: any) => z.code === 'F1').id;
  const at = (rowNo: number, posYMm: number) => ({ id: randomUUID(), zoneId, templateId: made.id, rowNo, bayStart: 1, posXMm: 26_000, posYMm, posZMm: 0, rotationDeg: 0 });
  doc.racks.push(at(10, 1000), at(20, 6000));
  const saved = await save(doc);
  assert.equal(saved.check.changes.create, 12);
  assert.equal((await publish(saved.revision)).status, 200);
  assert.deepEqual((await live()).filter((c) => /^F1-1\d/.test(c.code)).map((c) => c.code), ['F1-10-01', 'F1-10-02', 'F1-11-01', 'F1-11-02', 'F1-12-01', 'F1-12-02']);

  const clash = await call('PUT', `/api/templates/${made.id}`, { rows: 4 });
  assert.equal(clash.status, 409);
  assert.match(clash.body.error, /BKK1: แถว F1-10 และ แถว F1-20 วางทับกัน/);
  assert.equal((await sql('SELECT rows FROM rack_templates WHERE id = $1', [made.id]))[0].rows, 3, 'nothing changed');
  const tighter = await call('PUT', `/api/templates/${made.id}`, { rows: 4, rowGapMm: 0 });
  assert.deepEqual([tighter.status, tighter.body.created], [200, 4], JSON.stringify(tighter.body));
});

test('a broken cell list is refused', async () => {
  const { doc } = await opened();
  for (const cellFilter of [{ mode: 'only', cells: [] }, { mode: 'none', cells: ['1.1.1'] }, { mode: 'except', cells: ['1.1'] }, { mode: 'except' }]) {
    const racks = [{ ...doc.racks[0], cellFilter }, ...doc.racks.slice(1)];
    assert.equal((await call('PUT', `${url}/draft`, { ...doc, racks })).status, 400, JSON.stringify(cellFilter));
  }
});
