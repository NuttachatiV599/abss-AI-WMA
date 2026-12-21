// One rule for every request: it runs in a transaction that has its tenant set and runs as awm_app,
// so Row-Level Security decides what it can see. Nothing in the routes can forget it.
// Where the connection comes from is the host's business: a pg.Pool on Node, a Hyperdrive client on Workers.

import pg from 'pg';

// numeric → number (quantities are far below 2^53)
pg.types.setTypeParser(1700, (v) => Number(v));
// date → 'YYYY-MM-DD' string, never shifted by time zones
pg.types.setTypeParser(1082, (v) => v);

export type Tx = Pick<pg.PoolClient, 'query'>;

/** A connection for one request; `release` hands it back (to the pool, or closes it). */
export type Connect = () => Promise<{ tx: Tx; release: () => void | Promise<void> }>;

export async function withTenant<T>(connect: Connect, tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const { tx, release } = await connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SET LOCAL ROLE awm_app');
    await tx.query("SELECT set_config('search_path', 'awm, public', true), set_config('app.tenant_id', $1, true)", [tenantId]);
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
