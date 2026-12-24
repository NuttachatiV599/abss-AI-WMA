// AWM on Node: the API and the 3D twin from one process (local dev and Docker).
//   DATABASE_URL=postgresql://… PORT=3000 node apps/server/src/main.ts
// Login: behind Cloudflare Access set ACCESS_TEAM_DOMAIN + ACCESS_AUD; on your own machine set
// AWM_DEV_EMAIL=you@example.com (and AWM_ADMIN_EMAILS to the same when migrating) to be that person.
// On Cloudflare the same API runs from worker.ts, and the static files are served as Worker assets.

import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';
import { createApi } from './routes.ts';
import { identityFromEnv } from './identity.ts';

const here = dirname(fileURLToPath(import.meta.url));
const publicRoot = relative(process.cwd(), join(here, '..', 'public')) || '.';
const threeRoot = relative(process.cwd(), join(dirname(createRequire(import.meta.url).resolve('three')), '..')); // node_modules/three
const zxingRoot = relative(process.cwd(), join(dirname(createRequire(import.meta.url).resolve('zxing-wasm/reader')), '..', '..')); // node_modules/zxing-wasm/dist

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/awm_dev',
  max: 10,
});

const app = new Hono();
app.route('/', createApi(() => async () => {
  const client = await pool.connect();
  return { tx: client, release: () => client.release() };
}, identityFromEnv(process.env)));
app.use('/vendor/three/*', serveStatic({ root: threeRoot, rewriteRequestPath: (p) => p.replace(/^\/vendor\/three/, '') }));
app.use('/vendor/zxing/*', serveStatic({ root: zxingRoot, rewriteRequestPath: (p) => p.replace(/^\/vendor\/zxing/, '') }));
app.use('/*', serveStatic({ root: publicRoot }));

const port = Number(process.env.PORT ?? 3000);
const server = serve({ fetch: app.fetch, hostname: process.env.HOST ?? '0.0.0.0', port }, () => console.log(`AWM on http://localhost:${port}`));

const close = () => server.close(async () => { await pool.end(); process.exit(0); });
process.on('SIGINT', close);
process.on('SIGTERM', close);
