// AWM web app: the API and the 3D twin, served from one process.
//   DATABASE_URL=postgresql://… PORT=3000 node apps/server/src/main.ts

import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { routes } from './routes.ts';
import { pool } from './db.ts';

const here = dirname(fileURLToPath(import.meta.url));
const threeRoot = join(dirname(createRequire(import.meta.url).resolve('three')), '..'); // node_modules/three

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });

// Database errors become answers a person can act on.
const PG_STATUS: Record<string, number> = { '23514': 409, '23505': 409, '23503': 400, '22P02': 400, '42501': 403 };
const PG_MESSAGE: [RegExp, string][] = [
  [/^insufficient free stock/, 'สต็อกที่ว่างให้เบิกไม่พอ (Lot / สถานะต้องตรงกัน)'],
  [/^location .* is not active \((\w+)\)/, 'ช่องนี้ไม่ได้เปิดใช้งาน ($1)'],
  [/^unknown unit (\S+)/, 'สินค้านี้ไม่มีหน่วย $1'],
  [/locations_live_code/, 'มีรหัส Location นี้อยู่แล้ว'],
];
function translate(message: string): string {
  for (const [re, thai] of PG_MESSAGE) {
    const m = re.exec(message);
    if (m) return thai.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '');
  }
  return message;
}
app.setErrorHandler((err: any, _req, reply) => {
  const status = err.statusCode ?? PG_STATUS[err.code] ?? 500;
  if (status >= 500) app.log.error(err);
  const message = translate(String(err.message));
  reply.status(status).send({ error: status >= 500 ? 'internal error' : message, details: err.details });
});

await app.register(fastifyStatic, { root: join(here, '..', 'public') });
await app.register(fastifyStatic, { root: threeRoot, prefix: '/vendor/three/', decorateReply: false });
await app.register(routes);

const close = async () => { await app.close(); await pool.end(); process.exit(0); };
process.on('SIGINT', close);
process.on('SIGTERM', close);

await app.listen({ host: process.env.HOST ?? '0.0.0.0', port: Number(process.env.PORT ?? 3000) });
