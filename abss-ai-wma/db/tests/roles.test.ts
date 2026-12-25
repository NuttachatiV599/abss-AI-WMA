// Integration test: every route of the API, asked by every role and by people with rights of their own.
// The list it is held to is the check boxes people see (public/roles.js).
//   DATABASE_URL=… node --test db/tests/roles.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { RIGHTS, defaultsOf, differences, rightsOf } from '../../apps/server/public/roles.js';
import { DEMO, OTHER, addPeople, call, close, open, routes, sql } from './api.ts';

const ROLES = ['viewer', 'operator', 'manager', 'admin'] as const;
const NOBODY = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
/** Answers to anyone (health), to the person about themselves, or to platform admins, whatever their role in a company. */
const OUTSIDE = ['GET /api/health', 'GET /api/me', 'GET /api/companies', 'POST /api/companies'];
/** Route → the rights that open it, any one of them. */
const needed = new Map<string, string[]>();
for (const { id, api } of RIGHTS) for (const route of api) needed.set(route, [...needed.get(route) ?? [], id]);
const FREE = RIGHTS.filter((r) => !r.locked).map((r) => r.id);

/** Things that do not exist: whoever is let in is told so, and nothing changes. */
async function refuses(route: string, email: string, body: unknown = {}) {
  const [method, path] = route.split(' ');
  const answer = await call(method, path.replace(/:zone/, 'A').replace(/:\w+/g, NOBODY), method === 'GET' ? undefined : body, email);
  assert.ok(answer.status < 500, `${route} as ${email}: ${answer.status}`);
  return answer.status === 403 && /^บัญชีนี้ไม่มีสิทธิ์/.test(answer.body.error);
}
const admin = (method: string, path: string, body?: unknown) => call(method, path, body, 'admin@test.local');
const rightsNow = async (email: string) => (await call('GET', '/api/me', undefined, email)).body.company.rights as string[];

before(async () => {
  await open();
  await addPeople([...ROLES.map((r): [string, string, string] => [`${r}@test.local`, r, DEMO]), ['both@test.local', 'viewer', DEMO]]);
});
after(close);

test('the list names every route and no route that is gone', () => {
  for (const { id, api } of RIGHTS) assert.equal(new Set(api).size, api.length, `${id} lists a route twice`);
  // /api/v1 is for keys, not people: public_api.test.ts
  assert.deepEqual([...needed.keys(), ...OUTSIDE].sort(), routes.filter((r) => !/ \/api\/v1(\/|$)/.test(r)).sort());
});

test('differences and rightsOf undo each other, for every role', () => {
  for (const role of ROLES) {
    assert.deepEqual(differences(role, defaultsOf(role)), { allow: [], deny: [] });
    for (const id of FREE) {
      const wanted = RIGHTS.map((r) => r.id).filter((r) => (r === id ? !defaultsOf(role).includes(id) : defaultsOf(role).includes(r)));
      assert.deepEqual(rightsOf({ role, ...differences(role, wanted) }), wanted);
    }
  }
  assert.deepEqual(rightsOf({ role: 'viewer', allow: ['people', 'gone'], deny: ['view'] }), ['view'], 'locked rights follow the role, unknown ones do nothing');
});

test('every route lets in exactly the roles whose defaults open it', async () => {
  for (const [route, rights] of needed) {
    for (const role of ROLES) {
      assert.equal(await refuses(route, `${role}@test.local`), !rights.some((r) => defaultsOf(role).includes(r)), `${route} as ${role}`);
    }
  }
});

test('each right, ticked alone for a viewer, opens its own routes and no others', async () => {
  for (const id of FREE) {
    assert.equal((await admin('PUT', '/api/members', { email: 'one@test.local', role: 'viewer', rights: ['view', id] })).status, 200, id);
    for (const [route, rights] of needed) {
      assert.equal(await refuses(route, 'one@test.local'), !rights.includes(id) && !rights.includes('view'), `${route} with ${id}`);
    }
  }
});

test('each right, taken from an admin, closes the routes nothing else opens', async () => {
  for (const id of FREE) {
    await admin('PUT', '/api/members', { email: 'less@test.local', role: 'admin', rights: RIGHTS.map((r) => r.id).filter((r) => r !== id) });
    for (const [route, rights] of needed) assert.equal(await refuses(route, 'less@test.local'), rights.every((r) => r === id), `${route} without ${id}`);
  }
});

test('one route, three rights: what is posted decides which one it takes', async () => {
  await admin('PUT', '/api/members', { email: 'one@test.local', role: 'viewer', rights: ['view', 'pick'] });
  for (const type of ['receive', 'pick', 'transfer']) {
    assert.equal(await refuses('POST /api/movements', 'one@test.local', { type, warehouseId: NOBODY, sku: 'none', qty: 1, uom: 'PCS' }), type !== 'pick', type);
  }
});

test('ticks stay while the role stays, and a new role starts from its defaults', async () => {
  const email = 'ticks@test.local';
  const wanted = defaultsOf('operator').filter((r) => r !== 'pick').concat('history');
  await admin('PUT', '/api/members', { email, role: 'operator', rights: wanted });
  assert.deepEqual(await rightsNow(email), wanted);
  const [stored] = await sql('SELECT allow, deny FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1', [email]);
  assert.deepEqual(stored, { allow: ['history'], deny: ['pick'] });

  await admin('PUT', '/api/members', { email, role: 'operator', displayName: 'คนนับ' });
  assert.deepEqual(await rightsNow(email), wanted, 'a new name changes no right');
  await admin('PUT', '/api/members', { email, role: 'manager' });
  assert.deepEqual(await rightsNow(email), defaultsOf('manager'));
  await admin('PUT', '/api/members', { email, role: 'manager', rights: defaultsOf('operator') });
  await admin('PUT', '/api/members', { email, role: 'manager', rights: defaultsOf('manager') });
  assert.deepEqual((await admin('GET', '/api/members')).body.filter((m: any) => m.email === email).map((m: any) => [m.allow, m.deny]), [[[], []]], 'back to the defaults leaves nothing behind');
});

test('nobody can be ticked into managing people, and only an admin ticks', async () => {
  const email = 'climber@test.local';
  assert.equal((await admin('PUT', '/api/members', { email, role: 'manager', rights: ['view', 'people'] })).status, 400);
  assert.equal((await admin('PUT', '/api/members', { email, role: 'manager', rights: ['view', 'everything'] })).status, 400);
  assert.equal((await admin('PUT', '/api/members', { email, role: 'manager', rights: 'people' })).status, 400);
  assert.equal((await call('PUT', '/api/members', { email: 'manager@test.local', role: 'admin', rights: FREE }, 'manager@test.local')).status, 403);
  // and past the API: the database refuses too
  await sql('SAVEPOINT past_the_api');
  await assert.rejects(sql("UPDATE memberships SET allow = '{people}' WHERE tenant_id = $1", [DEMO]), /memberships_rights/);
  await sql('ROLLBACK TO SAVEPOINT past_the_api');
});

test('ticks belong to one company', async () => {
  await sql("INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'viewer' FROM users WHERE email = 'both@test.local'", [OTHER]);
  await admin('PUT', '/api/members', { email: 'both@test.local', role: 'viewer', rights: ['view', 'products'] });
  const { companies } = (await call('GET', '/api/me', undefined, 'both@test.local')).body;
  assert.deepEqual(new Map(companies.map((c: any) => [c.id, c.rights])), new Map([[DEMO, ['view', 'products']], [OTHER, ['view']]]));
});

test('history says which rights were given and taken', async () => {
  const email = 'told@test.local';
  await admin('PUT', '/api/members', { email, role: 'operator' });
  await admin('PUT', '/api/members', { email, role: 'operator', rights: defaultsOf('operator').filter((r) => r !== 'ship').concat('adjust') });
  const [row] = await sql("SELECT before, after FROM audit_log WHERE entity = 'membership' AND after->>'email' = $1 ORDER BY id DESC LIMIT 1", [email]);
  assert.deepEqual([row.before.allow, row.before.deny, row.after.allow, row.after.deny], [[], [], ['adjust'], ['ship']]);
});

test('someone without a company, or unknown, gets nothing', async () => {
  for (const [route] of needed) {
    const [method, path] = route.split(' ');
    assert.equal((await call(method, path.replace(/:\w+/g, NOBODY), method === 'GET' ? undefined : {}, 'stranger@test.local')).status, 403, route);
  }
  for (const method of ['GET', 'POST']) assert.equal((await call(method, '/api/companies', method === 'GET' ? undefined : {}, 'admin@test.local')).status, 403);
});
