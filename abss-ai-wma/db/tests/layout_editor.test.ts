// Integration test: the Layout Editor's API against a seeded database, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/layout_editor.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createApi } from '../../apps/server/src/routes.ts';
import type { Tx } from '../../apps/server/src/db.ts';

const DEMO = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

// Each request's own transaction becomes a savepoint inside one that never commits.
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT request', COMMIT: 'RELEASE SAVEPOINT request', ROLLBACK: 'ROLLBACK TO SAVEPOINT request',
};
const tx = { query: (sql: string, params?: unknown[]) => db.query(NESTED[sql] ?? sql, params) } as unknown as Tx;
const app = createApi(() => async () => ({ tx, release: async () => { await db.query('RESET ROLE'); } }), async (c) => c.req.header('x-dev-email') ?? '');

async function call(method: string, path: string, body?: unknown, email = 'manager@test.local') {
  const res = await app.request(path, { method, headers: { 'x-dev-email': email }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
const sql = async (text: string, params: unknown[] = []) => (await db.query(text, params)).rows;

let wh = '';
let url = '';
let editor: any;
/** The document as the page sends it when it starts from the published layout: a copy with its own ids. */
const copy = () => ({
  revision: null as number | null,
  racks: editor.racks.map((r: any) => ({ ...r, id: randomUUID() })),
  areas: editor.areas.map((a: any) => ({ ...a, id: randomUUID() })),
});

before(async () => {
  await db.connect();
  await db.query('BEGIN');
  await db.query('SET LOCAL search_path = awm, public');
  for (const [email, role, tenant] of [['manager@test.local', 'manager', DEMO], ['operator@test.local', 'operator', DEMO], ['stranger@test.local', 'admin', OTHER]]) {
    await db.query('WITH u AS (INSERT INTO users (email) VALUES ($1) RETURNING id) INSERT INTO memberships (tenant_id, user_id, role) SELECT $3, id, $2 FROM u', [email, role, tenant]);
  }
  // the owner is not a superuser on Neon either: it reads tenant tables through RLS like everyone else
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO]);
  await db.query("DELETE FROM layouts WHERE status = 'draft'");
  wh = (await sql("SELECT id FROM warehouses WHERE code = 'BKK1'"))[0].id;
  url = `/api/warehouses/${wh}/layout`;
});
after(async () => { await db.query('ROLLBACK'); await db.end(); });

test('only a manager of the company gets in', async () => {
  assert.equal((await call('GET', url, undefined, 'operator@test.local')).status, 403);
  assert.equal((await call('GET', url, undefined, 'stranger@test.local')).status, 404);
  const r = await call('GET', url);
  assert.equal(r.status, 200);
  editor = r.body;
  assert.equal(editor.draft, null);
  assert.equal(editor.racks.length, 4);
});

test('saving a draft does not touch the live cells, and an old copy is refused', async () => {
  const doc = copy();
  doc.areas.push({ id: randomUUID(), kind: 'aisle', zoneId: null, name: 'ทางเดินหลัก', posXMm: 0, posYMm: 8000, widthMm: 32_000, lengthMm: 2000 });
  const saved = await call('PUT', `${url}/draft`, doc);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.check.issues, []);
  assert.deepEqual([saved.body.check.changes.create, saved.body.check.changes.retire, saved.body.check.changes.moved], [0, 0, 0]);
  assert.equal((await sql("SELECT count(*)::int AS n FROM locations l JOIN racks r ON r.id = l.rack_id JOIN layouts y ON y.id = r.layout_id WHERE y.status = 'draft'"))[0].n, 0);

  assert.equal((await call('PUT', `${url}/draft`, doc)).status, 409, 'a second page that started from the published layout');
  const again = await call('PUT', `${url}/draft`, { ...doc, revision: saved.body.revision });
  assert.equal(again.body.revision, saved.body.revision + 1, 'the same ids can be saved again');
  assert.equal((await call('POST', `${url}/publish`, { revision: saved.body.revision })).status, 409, 'publishing a revision nobody reviewed');
});

test('a plan that would lose stock or collide cannot be published', async () => {
  const { draft, racks, areas } = (await call('GET', url)).body;
  const withoutF1 = racks.filter((r: any) => !(r.rowNo === 1 && r.templateId === racks.find((x: any) => x.rowNo === 2).templateId));
  const lost = await call('PUT', `${url}/draft`, { revision: draft.revision, racks: withoutF1, areas });
  assert.equal(lost.body.check.canPublish, false);
  assert.deepEqual(lost.body.check.changes.conflicts.map((c: any) => c.code).sort(), ['F1-01-01', 'F1-01-02', 'F1-01-03']);
  const refused = await call('POST', `${url}/publish`, { revision: lost.body.revision });
  assert.equal(refused.status, 409);
  assert.equal((await sql("SELECT status FROM layouts WHERE warehouse_id = $1 AND version = 1", [wh]))[0].status, 'published', 'nothing changed');

  const clash = racks.map((r: any) => ({ ...r, rowNo: 1 }));
  const same = await call('PUT', `${url}/draft`, { revision: lost.body.revision, racks: clash, areas });
  assert.ok(same.body.check.issues.some((i: any) => i.kind === 'same_bays'));
  assert.equal(same.body.check.changes, null);
  await call('PUT', `${url}/draft`, { revision: same.body.revision, racks, areas });
});

test('publish moves, creates and keeps cells, with their ids and stock', async () => {
  const cells = () => sql("SELECT code, id, (SELECT coalesce(sum(qty), 0) FROM inventory i WHERE i.location_id = l.id) AS qty FROM locations l WHERE status <> 'retired' ORDER BY code");
  const before = await cells();
  // split an empty cell first: its children must follow the rack into the new layout version
  const empty = before.find((c) => Number(c.qty) === 0)!;
  assert.equal((await call('POST', `/api/locations/${empty.id}/split`, { count: 2 })).status, 200);

  const { draft, racks, areas } = (await call('GET', url)).body;
  const rackA = racks.find((r: any) => r.templateId !== racks.find((x: any) => x.rowNo === 2).templateId);
  const next = racks.map((r: any) => (r === rackA ? { ...r, posYMm: r.posYMm + 1000 } : r));
  next.push({ ...rackA, id: randomUUID(), rowNo: 2, posXMm: 31_000, posYMm: 18_000, rotationDeg: 180 });
  const saved = await call('PUT', `${url}/draft`, { revision: draft.revision, racks: next, areas });
  assert.equal(saved.body.check.canPublish, true, JSON.stringify(saved.body.check.issues));
  assert.equal(saved.body.check.changes.create, 50);
  assert.ok(saved.body.check.changes.movedWithStockCount > 0);

  const done = await call('POST', `${url}/publish`, { revision: saved.body.revision });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const now = new Map((await cells()).map((c) => [c.code, c]));
  for (const c of before) assert.deepEqual([now.get(c.code)?.id, now.get(c.code)?.qty], [c.id, c.qty], c.code);
  assert.equal(now.size, before.length + 50 + 2);

  const scene = (await call('GET', `/api/warehouses/${wh}/scene`)).body;
  assert.equal(scene.locations.length, before.length + 50 + 1, 'every live cell is drawn, the split pair included');
  assert.equal(scene.areas.length, 1);
  assert.equal((await sql("SELECT count(*)::int AS n FROM layouts WHERE warehouse_id = $1 AND status = 'published'", [wh]))[0].n, 1);
  assert.equal((await sql("SELECT actor FROM audit_log WHERE entity = 'layout' AND action = 'publish'"))[0].actor, 'manager@test.local');
});

test('template edits still regenerate the racks of the new layout', async () => {
  const { templates } = (await call('GET', url)).body;
  const t = templates.find((x: any) => x.code === 'SEL-5L-10B');
  const r = await call('PUT', `/api/templates/${t.id}`, { levelHeightsMm: [1500, 1500, 1500, 1500, 1500, 1500] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.racks, r.body.created], [2, 20]);
});

test('zones: added once, with a readable code', async () => {
  const post = (code: string) => call('POST', `/api/warehouses/${wh}/zones`, { code, name: 'โซนทดสอบ' });
  assert.equal((await post('zz')).body.code, 'ZZ');
  assert.equal((await post('ZZ')).status, 409);
  assert.equal((await post('O1')).status, 400);
});

test('bad input and unknown zones are refused', async () => {
  const doc = { revision: null, racks: [], areas: [] as any[] };
  assert.equal((await call('PUT', `${url}/draft`, { ...doc, racks: [{ ...editor.racks[0], rotationDeg: 45 }] })).status, 400);
  assert.equal((await call('PUT', `${url}/draft`, { ...doc, racks: [{ ...editor.racks[0], zoneId: randomUUID() }] })).status, 400);
  assert.equal((await call('PUT', `${url}/draft`, { ...doc, areas: [{ id: 'x', kind: 'zone' }] })).status, 400);
  assert.equal((await call('DELETE', `${url}/draft`)).status, 200);
});

test('a template made on site: created with its capacity, placed, published, then no longer deletable', async () => {
  const input = {
    code: 'floor-4x', rackType: 'floor_bulk', bayWidthsMm: [1200, 1200, 900], levelHeightsMm: [1400], depthMm: 1000,
    capacityQty: 80, capacityUom: 'can', maxStackLayers: 4,
  };
  assert.equal((await call('POST', '/api/templates', input, 'operator@test.local')).status, 403);
  const made = await call('POST', '/api/templates', input);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([made.body.code, made.body.bays, made.body.levels, made.body.deletable], ['FLOOR-4X', 3, 1, true]);
  assert.match((await call('POST', '/api/templates', input)).body.error, /มีรหัสแบบช่องนี้อยู่แล้ว/);

  const start = (await call('GET', url)).body;
  assert.ok(start.uoms.includes('CAN'));
  const racks = start.racks.map((r: any) => ({ ...r, id: randomUUID() }));
  const zone = start.zones.find((z: any) => z.code === 'F1');
  racks.push({ id: randomUUID(), zoneId: zone.id, templateId: made.body.id, rowNo: 9, bayStart: 1, posXMm: 20_000, posYMm: 2000, posZMm: 0, rotationDeg: 0 });
  const saved = await call('PUT', `${url}/draft`, { revision: null, racks, areas: [] });
  assert.equal((await call('DELETE', `/api/templates/${made.body.id}`)).status, 409, 'used by the draft');
  assert.equal((await call('POST', `${url}/publish`, { revision: saved.body.revision })).status, 200, JSON.stringify(saved.body));
  const cells = await sql("SELECT code, width_mm, capacity_qty::int AS qty, capacity_uom FROM locations WHERE code LIKE 'F1-09-%' ORDER BY code");
  assert.deepEqual(cells.map((c) => [c.code, c.width_mm, c.qty, c.capacity_uom]),
    [['F1-09-01', 1200, 80, 'CAN'], ['F1-09-02', 1200, 80, 'CAN'], ['F1-09-03', 900, 80, 'CAN']]);
});

test('an unused template can be deleted, and its code used again; bad sizes are refused', async () => {
  const input = { code: 'SHELF-1', rackType: 'shelving', bayWidthsMm: [900], levelHeightsMm: [400, 400], depthMm: 450, capacityQty: 40, capacityUom: 'PCS' };
  const made = await call('POST', '/api/templates', input);
  assert.equal((await call('DELETE', `/api/templates/${made.body.id}`)).status, 200);
  assert.equal((await call('POST', '/api/templates', input)).status, 200);
  for (const bad of [{ bayWidthsMm: [] }, { bayWidthsMm: [0] }, { depthMm: 1.5 }, { capacityQty: 0 }, { capacityUom: '' }, { rackType: 'toString' }, { rackType: 'floor_bulk' }, { code: 'ก' }]) {
    assert.equal((await call('POST', '/api/templates', { ...input, code: 'SHELF-2', ...bad })).status, 400, JSON.stringify(bad));
  }
});
