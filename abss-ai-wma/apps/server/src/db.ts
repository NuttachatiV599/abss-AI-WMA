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
export async function withLogin<T>(connect: Connect, email: string, wantedCompany: string | undefined,
                                   work: (tx: Tx, login: Login) => Promise<T>): Promise<T> {
  const { tx, release } = await connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SET LOCAL ROLE awm_app');
    await tx.query("SELECT set_config('search_path', 'awm, public', true)");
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
    const result = await work(tx, login);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await release();
  }
}
