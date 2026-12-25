// Calls the API in-process as awm_app, inside one database transaction that is always rolled back.

import pg from 'pg';
import { createApi } from '../../apps/server/src/routes.ts';
import type { Tx } from '../../apps/server/src/db.ts';

export const DEMO = '00000000-0000-4000-8000-000000000001';
export const OTHER = '00000000-0000-4000-8000-000000000002';
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

// Each request's own transaction becomes a savepoint inside one that never commits.
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT request', COMMIT: 'RELEASE SAVEPOINT request', ROLLBACK: 'ROLLBACK TO SAVEPOINT request',
};
const tx = { query: (text: string, params?: unknown[]) => db.query(NESTED[text] ?? text, params) } as unknown as Tx;
const app = createApi(() => async () => ({ tx, release: async () => { await db.query('RESET ROLE'); } }), async (c) => c.req.header('x-dev-email') ?? '');

/** Every route of the API, as 'METHOD /path/:id'. */
export const routes = [...new Set(app.routes.map((r) => `${r.method} ${r.path}`))];

export async function call(method: string, path: string, body?: unknown, email = 'manager@test.local') {
  const res = await app.request(path, { method, headers: { 'x-dev-email': email }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
/** The same as an outside system does: with a key, and no login. */
export async function callWithKey(key: string | null, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api/v1${path}`, { method, headers: key === null ? {} : { authorization: `Bearer ${key}` }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
/** A file, as the program at the customer's side sends it. */
export async function sendFile(key: string, name: string, content: string | Uint8Array<ArrayBuffer>, extra = '') {
  const res = await app.request(`/api/v1/files?name=${encodeURIComponent(name)}${extra}`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: content });
  return { status: res.status, body: await res.json() as any };
}
/** As the database owner, seeing the company of the last call. */
export const sql = async (text: string, params: unknown[] = []) => (await db.query(text, params)).rows;

export async function open() {
  await db.connect();
  await db.query('BEGIN');
  await db.query('SET LOCAL search_path = awm, public');
  // the owner is not a superuser on Neon either: it reads tenant tables through RLS like everyone else
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO]);
}
export async function addPeople(people: [email: string, role: string, tenant: string][]) {
  for (const [email, role, tenant] of people) {
    await db.query('WITH u AS (INSERT INTO users (email) VALUES ($1) RETURNING id) INSERT INTO memberships (tenant_id, user_id, role) SELECT $3, id, $2 FROM u', [email, role, tenant]);
  }
}
export async function close() {
  await db.query('ROLLBACK');
  await db.end();
}
