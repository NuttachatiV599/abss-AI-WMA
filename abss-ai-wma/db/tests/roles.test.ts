// Integration test: every route of the API, asked as every role. The list it is held to is the table people see (public/roles.js).
//   DATABASE_URL=… node --test db/tests/roles.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error browser code, no types
import { RIGHTS } from '../../apps/server/public/roles.js';
import { DEMO, addPeople, call, close, open, routes } from './api.ts';

const ROLES = ['viewer', 'operator', 'manager', 'admin'];
const NOBODY = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
/** Answers to anyone (health), to the person about themselves, or to platform admins, whatever their role in a company. */
const OUTSIDE = ['GET /api/health', 'GET /api/me', 'GET /api/companies', 'POST /api/companies'];
const needed = new Map<string, string>(RIGHTS.flatMap((r: any) => r.api.map((route: string) => [route, r.role])));

before(async () => {
  await open();
  await addPeople(ROLES.map((r) => [`${r}@test.local`, r, DEMO]));
});
after(close);

test('the table names every route, once, and no route that is gone', () => {
  const listed = RIGHTS.flatMap((r: any) => r.api);
  assert.equal(new Set(listed).size, listed.length, 'a route is listed twice');
  assert.deepEqual([...listed, ...OUTSIDE].sort(), [...routes].sort());
});

test('every route refuses every role below the one in the table, and no role from it on', async () => {
  for (const [route, need] of needed) {
    const [method, path] = route.split(' ');
    for (const role of ROLES) {
      // things that do not exist: whoever is let in is told so, and nothing changes
      const { status, body } = await call(method, path.replace(/:zone/, 'A').replace(/:\w+/g, NOBODY), method === 'GET' ? undefined : {}, `${role}@test.local`);
      const refused = status === 403 && /^ต้องเป็น/.test(body.error);
      assert.equal(refused, ROLES.indexOf(role) < ROLES.indexOf(need), `${route} as ${role}: ${status} ${body.error ?? ''}`);
      assert.ok(status < 500, `${route} as ${role}: ${status}`);
    }
  }
});

test('someone without a company, or unknown, gets nothing', async () => {
  for (const [route] of needed) {
    const [method, path] = route.split(' ');
    assert.equal((await call(method, path.replace(/:\w+/g, NOBODY), method === 'GET' ? undefined : {}, 'stranger@test.local')).status, 403, route);
  }
  for (const method of ['GET', 'POST']) assert.equal((await call(method, '/api/companies', method === 'GET' ? undefined : {}, 'admin@test.local')).status, 403);
});
