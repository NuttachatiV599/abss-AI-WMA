// The keys outside systems sign in with. A key is shown once, when it is made; only its SHA-256 is kept.
// It is 256 random bits, so a plain hash is enough: there is nothing to guess.

import { KEY_RIGHTS } from '../public/roles.js';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { text } from './fields.ts';
import { audit } from './rows.ts';

const KEY_RE = /^awm_[A-Za-z0-9_-]{43}$/;
const HINT = 9;

/** What identifies a key, as Postgres reads bytea; null when it cannot be one of ours. */
export async function hashKey(key: string): Promise<string | null> {
  if (!KEY_RE.test(key)) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return `\\x${[...digest].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export const listKeys = async (tx: Tx) => (await tx.query(
  `SELECT id, name, hint, rights, created_by AS "createdBy", created_at AS "createdAt", last_used_at AS "lastUsedAt" FROM company_api_keys()`)).rows;

export async function createKey(tx: Tx, input: { name?: unknown; rights?: unknown }, actor: string) {
  const name = text(input.name, 'ชื่อระบบ', 60)!;
  const given = input.rights;
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'เลือกสิทธิ์อย่างน้อย 1 ข้อ');
  if (!given.every((r) => KEY_RIGHTS.includes(r))) throw httpError(400, 'มีสิทธิ์ที่ให้ระบบภายนอกไม่ได้');
  const rights = KEY_RIGHTS.filter((r) => given.includes(r));
  const random = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  const key = `awm_${random}`;
  const { id } = (await tx.query('SELECT create_api_key($1, $2, $3, $4) AS id', [name, key.slice(0, HINT), await hashKey(key), rights])).rows[0];
  await audit(tx, 'api_key', id, 'create', null, { name, rights }, actor);
  return { id, name, key };
}

export async function revokeKey(tx: Tx, id: string, actor: string) {
  const key = (await listKeys(tx)).find((k) => k.id === id);
  if (!key || !(await tx.query('SELECT revoke_api_key($1) AS done', [id])).rows[0].done) throw httpError(404, 'ไม่พบคีย์นี้ หรือยกเลิกไปแล้ว');
  await audit(tx, 'api_key', id, 'revoke', { name: key.name, rights: key.rights }, null, actor);
  return { id };
}
