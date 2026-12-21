// Makes sure the Hyperdrive config "awm-db" exists, points at DATABASE_URL, and has query caching OFF,
// then writes its id into wrangler.jsonc. Run by the deploy workflow before `wrangler deploy`.
//
// Why caching must stay off: the tenant is chosen with set_config() inside the transaction, so two
// companies send the very same SELECT text. A cached answer for one would be served to the other.
//
//   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… DATABASE_URL=postgresql://… node scripts/cloudflare-hyperdrive.ts

import { readFileSync, writeFileSync } from 'node:fs';

const NAME = 'awm-db';
const CONFIG_FILE = new URL('../wrangler.jsonc', import.meta.url);

const env = (name: string): string => {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const token = env('CLOUDFLARE_API_TOKEN');
const account = env('CLOUDFLARE_ACCOUNT_ID');
const db = new URL(env('DATABASE_URL'));

const origin = {
  scheme: 'postgres',
  host: db.hostname,
  port: Number(db.port || 5432),
  database: decodeURIComponent(db.pathname.slice(1)),
  user: decodeURIComponent(db.username),
  password: decodeURIComponent(db.password),
};
if (db.hostname.includes('-pooler.')) {
  console.warn('DATABASE_URL uses the Neon pooler; Hyperdrive pools by itself, the direct (non -pooler) host is better.');
}

async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/hyperdrive/configs${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json() as { success: boolean; result: T; errors: { message: string }[] };
  if (!json.success) {
    throw new Error(`Cloudflare API ${method} hyperdrive${path}: ${json.errors.map((e) => e.message).join('; ') || res.status}`);
  }
  return json.result;
}

type Config = { id: string; name: string };
const desired = { name: NAME, origin, caching: { disabled: true } };
const existing = (await cf<Config[]>('GET', '')).find((c) => c.name === NAME);

const id = existing
  ? (await cf<Config>('PUT', `/${existing.id}`, desired)).id // keeps password and caching in step with the secrets
  : (await cf<Config>('POST', '', desired)).id;
console.log(`Hyperdrive ${NAME}: ${existing ? 'updated' : 'created'} (${id}), caching off`);

const config = readFileSync(CONFIG_FILE, 'utf8');
const updated = config.replace(/("binding":\s*"HYPERDRIVE",\s*"id":\s*")[^"]*(")/, `$1${id}$2`);
if (updated === config && !config.includes(id)) throw new Error('could not find the HYPERDRIVE binding in wrangler.jsonc');
writeFileSync(CONFIG_FILE, updated);
