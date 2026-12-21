// AWM on Cloudflare Workers. Static files (the 3D twin and three.js) are Worker assets, served before this
// code runs, so only /api/* reaches it. Postgres is reached through Hyperdrive, which keeps the real pool
// warm near the database: each request opens a cheap client and closes it after the response is sent.
// Who is asking comes from the Cloudflare Access JWT (identity.ts); ACCESS_TEAM_DOMAIN and ACCESS_AUD are
// set by the deploy workflow. For `npm run cf:dev`, put AWM_DEV_EMAIL=you@example.com in .dev.vars instead.

import pg from 'pg';
import { createApi } from './routes.ts';
import { identityFromEnv, type AuthEnv } from './identity.ts';

interface Env extends AuthEnv {
  HYPERDRIVE: { connectionString: string };
}

export default createApi((c) => async () => {
  const client = new pg.Client({ connectionString: (c.env as Env).HYPERDRIVE.connectionString });
  await client.connect();
  return { tx: client, release: () => c.executionCtx.waitUntil(client.end()) };
}, (c) => identityFromEnv(c.env as Env)(c));
