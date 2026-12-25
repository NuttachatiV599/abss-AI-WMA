// One rule for every request: it runs in a transaction that knows WHO is asking (app.user_id) and for WHICH
// company (app.tenant_id), and runs as awm_app, so Row-Level Security decides what it can see.
// Nothing in the routes can forget it.
// Where the connection comes from is the host's business: a pg.Pool on Node, a Hyperdrive client on Workers.

import pg from 'pg';
import { rightsOf, type RoleName as Role } from '../public/roles.js';

// numeric → number (quantities are far below 2^53)
pg.types.setTypeParser(1700, (v) => Number(v));
// date → 'YYYY-MM-DD' string, never shifted by time zones
pg.types.setTypeParser(1082, (v) => v);

export type Tx = Pick<pg.PoolClient, 'query'>;

/** A connection for one request; `release` hands it back (to the pool, or closes it). */
export type Connect = () => Promise<{ tx: Tx; release: () => void | Promise<void> }>;

export type { Role };

/** `rights`: what this person may do here, by their role and their own ticks (public/roles.js). */
export interface Company { id: string; code: string; name: string; role: Role; rights: string[] }

/** The person behind the request. `userId` is null when the email is not registered in AWM. */
export interface Login {
  email: string;
  userId: string | null;
  displayName: string | null;
  isPlatformAdmin: boolean;
  companies: Company[];
  /** The company this request works in: the one asked for, else the first. Null if they belong to none. */
  company: Company | null;
}

/**
 * Opens the request's transaction, looks the email up (awm.login), picks the company and sets both
 * app.user_id and app.tenant_id before `work` runs. `wantedCompany` comes from the x-tenant-id header:
 * it can only choose among the person's own companies.
 */
export function withLogin<T>(connect: Connect, email: string, wantedCompany: string | undefined,
                             work: (tx: Tx, login: Login) => Promise<T>): Promise<T> {
  return asApp(connect, async (tx) => {
    const rows = (await tx.query('SELECT * FROM login($1)', [email])).rows;
    const first = rows[0];
    const companies: Company[] = rows.filter((r) => r.tenant_id)
      .map((r) => ({ id: r.tenant_id, code: r.tenant_code, name: r.tenant_name, role: r.role, rights: rightsOf(r) }));
    const company = (wantedCompany && companies.find((c) => c.id === wantedCompany)) || companies[0] || null;
    const login: Login = {
      email, userId: first?.user_id ?? null, displayName: first?.display_name ?? null,
      isPlatformAdmin: first?.is_platform_admin ?? false, companies, company,
    };
    await tx.query("SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)",
      [login.userId ?? '', company?.id ?? '']);
    return work(tx, login);
  });
}

/** An outside system, signed in with a key instead of a person's email. `actor` is its name in the history. */
export interface KeyLogin { name: string; actor: string; rights: string[]; company: { code: string; name: string } }

/**
 * The same for a key (src/keys.ts): its company is the only one it can see, and with no app.user_id set
 * the database refuses it everything that asks for an admin. `null` = no such key.
 */
export function withKey<T>(connect: Connect, hash: string, work: (tx: Tx, login: KeyLogin | null) => Promise<T>): Promise<T> {
  return asApp(connect, async (tx) => {
    const key = (await tx.query('SELECT * FROM api_login($1)', [hash])).rows[0];
    await tx.query("SELECT set_config('app.user_id', '', true), set_config('app.tenant_id', $1, true)", [key?.tenant_id ?? '']);
    return work(tx, key ? { name: key.name, actor: `API · ${key.name}`, rights: key.rights, company: { code: key.tenant_code, name: key.tenant_name } } : null);
  });
}

/** One transaction as awm_app, which sees no company until app.tenant_id is set. */
async function asApp<T>(connect: Connect, work: (tx: Tx) => Promise<T>): Promise<T> {
  const { tx, release } = await connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SET LOCAL ROLE awm_app');
    await tx.query("SELECT set_config('search_path', 'awm, public', true)");
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await release();
  }
}
