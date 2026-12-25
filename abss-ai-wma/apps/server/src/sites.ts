// A site: the warehouses of one customer that stand at one place. A site is made together with its first warehouse
// (warehouses.ts), so there is no empty one to begin with.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { text } from './fields.ts';
import { audit } from './rows.ts';

const COLUMNS = 'id, name, address';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface SiteInput { name?: unknown; address?: unknown }

export const listSites = async (tx: Tx) => (await tx.query(`SELECT ${COLUMNS} FROM sites ORDER BY name`)).rows;

export async function createSite(tx: Tx, input: SiteInput, actor: string) {
  const site = (await tx.query(`INSERT INTO sites (name, address) VALUES ($1, $2) RETURNING ${COLUMNS}`, parse(input))).rows[0];
  await audit(tx, 'site', site.id, 'create', null, site, actor);
  return site;
}

export async function updateSite(tx: Tx, id: string, input: SiteInput, actor: string) {
  const values = parse(input);
  const before = await lockSite(tx, id);
  const site = (await tx.query(`UPDATE sites SET name = $1, address = $2 WHERE id = $3 RETURNING ${COLUMNS}`, [...values, id])).rows[0];
  await audit(tx, 'site', id, 'edit', before, site, actor);
  return site;
}

export async function deleteSite(tx: Tx, id: string, actor: string) {
  const before = await lockSite(tx, id);
  const { rows } = await tx.query('SELECT code FROM warehouses WHERE site_id = $1 ORDER BY code', [id]);
  if (rows.length > 0) throw httpError(409, `ยังมีคลังในไซต์นี้: ${rows.map((w) => w.code).join(', ')} ย้ายคลังออกจากไซต์ก่อน`);
  await tx.query('DELETE FROM sites WHERE id = $1', [id]);
  await audit(tx, 'site', id, 'delete', before, null, actor);
  return { id };
}

/** The id, once it is known to be a site of this company. */
export async function requireSite(tx: Tx, id: unknown): Promise<string> {
  const site = UUID_RE.test(String(id)) && (await tx.query('SELECT id FROM sites WHERE id = $1', [id])).rows[0];
  if (!site) throw httpError(400, 'ไม่พบไซต์นี้ โหลดหน้าใหม่');
  return site.id;
}

/** Goods in the other warehouses of the same site, one row for each warehouse that has any: what a search `q` matches, or exactly one `sku`. */
export async function searchElsewhere(tx: Tx, warehouseId: string, { q = '', sku = '' }: { q?: string; sku?: string }) {
  const words = q.trim();
  if (!words && !sku) return [];
  return (await tx.query(
    `SELECT w.id, w.code, w.name, count(DISTINCT i.location_id)::int AS cells,
            CASE WHEN count(DISTINCT p.id) = 1 THEN sum(i.qty) END AS qty, CASE WHEN count(DISTINCT p.id) = 1 THEN min(p.base_uom) END AS uom
       FROM warehouses here JOIN warehouses w ON w.site_id = here.site_id AND w.id <> here.id
       JOIN inventory i ON i.warehouse_id = w.id JOIN products p ON p.id = i.product_id
      WHERE here.id = $1 AND i.qty > 0 AND CASE WHEN $3 <> '' THEN p.sku = $3 ELSE p.sku ILIKE $2 OR p.name ILIKE $2 OR i.lot_no ILIKE $2 END
      GROUP BY w.id ORDER BY w.code`, [warehouseId, `%${words.replace(/[%_\\]/g, (c) => `\\${c}`)}%`, sku])).rows;
}

async function lockSite(tx: Tx, id: string) {
  const site = (await tx.query(`SELECT ${COLUMNS} FROM sites WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!site) throw httpError(404, 'ไม่พบไซต์นี้');
  return site;
}

const parse = (input: SiteInput) => [text(input.name, 'ชื่อไซต์', 120), text(input.address, 'ที่อยู่', 300, false)];
