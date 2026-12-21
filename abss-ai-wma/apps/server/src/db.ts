// One pool, and one rule: every request runs in a transaction that has its tenant set and runs as awm_app,
// so Row-Level Security decides what it can see. Nothing in the routes can forget it.

import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/awm_dev',
  max: 10,
});

// numeric → number (quantities are far below 2^53)
pg.types.setTypeParser(1700, (v) => Number(v));
// date → 'YYYY-MM-DD' string, never shifted by time zones
pg.types.setTypeParser(1082, (v) => v);

export type Tx = pg.PoolClient;

export async function withTenant<T>(tenantId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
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
    tx.release();
  }
}
