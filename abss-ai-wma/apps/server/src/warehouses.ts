// A company's warehouses: a code, a name, the site it stands on, and the floor every layout is drawn on.
// A new one starts with no zones and no layout; the Layout Editor takes it from there.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { outsideFloor } from './layouts.ts';
import { audit, lockStructure } from './rows.ts';
import { createSite, requireSite } from './sites.ts';

const COLUMNS = 'id, code, name, width_mm, length_mm, height_mm, track_handling_units, site_id, (SELECT name FROM sites WHERE sites.id = site_id) AS site_name';
const MIN_SIDE_MM = 1000;
const MAX_SIDE_MM = 500_000;
const MAX_HEIGHT_MM = 60_000;

export interface WarehouseInput {
  code?: string; name?: string; widthMm?: number; lengthMm?: number; heightMm?: number;
  /** null = no site; left out = as it was. */
  siteId?: string | null;
  /** Makes a new site for this warehouse; goes before `siteId`. */
  newSiteName?: string;
}

export const listWarehouses = async (tx: Tx) => (await tx.query(`SELECT ${COLUMNS} FROM warehouses ORDER BY code`)).rows;

export async function createWarehouse(tx: Tx, input: WarehouseInput, actor: string) {
  const warehouse = (await tx.query(
    `INSERT INTO warehouses (code, name, width_mm, length_mm, height_mm, site_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
    [...parse(input), await siteOf(tx, input, null, actor)])).rows[0];
  await audit(tx, 'warehouse', warehouse.id, 'create', null, warehouse, actor);
  return warehouse;
}

/** Every field is sent, except that the site may be left out. The floor cannot shrink under racks or markings that are in use; a draft only gets a warning in the editor. */
export async function updateWarehouse(tx: Tx, id: string, input: WarehouseInput, actor: string) {
  const values = parse(input);
  await lockStructure(tx); // a publish must not check its racks against the old floor meanwhile
  const before = (await tx.query(`SELECT ${COLUMNS} FROM warehouses WHERE id = $1 FOR UPDATE`, [id])).rows[0];
  if (!before) throw httpError(404, 'ไม่พบคลังนี้');
  const warehouse = (await tx.query(
    `UPDATE warehouses SET code = $1, name = $2, width_mm = $3, length_mm = $4, height_mm = $5, site_id = $6 WHERE id = $7 RETURNING ${COLUMNS}`,
    [...values, await siteOf(tx, input, before.site_id, actor), id])).rows[0];
  const outside = await outsideFloor(tx, warehouse);
  if (outside.length > 0) {
    throw httpError(409, `ลดขนาดไม่ได้ ผังที่ใช้อยู่จะล้นพื้นที่: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ` และอีก ${outside.length - 5} รายการ` : ''}`);
  }
  await audit(tx, 'warehouse', id, 'edit', before, warehouse, actor);
  return warehouse;
}

async function siteOf(tx: Tx, input: WarehouseInput, current: string | null, actor: string): Promise<string | null> {
  if (input.newSiteName !== undefined) return (await createSite(tx, { name: input.newSiteName }, actor)).id;
  if (input.siteId === undefined) return current;
  return input.siteId === null ? null : requireSite(tx, input.siteId);
}

function parse(input: WarehouseInput): [string, string, number, number, number] {
  const code = String(input.code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,9}$/.test(code)) throw httpError(400, 'รหัสคลัง 2-10 ตัว ใช้ A-Z, 0-9 และขีดกลาง');
  const name = String(input.name ?? '').trim();
  if (!name || name.length > 120) throw httpError(400, 'ใส่ชื่อคลัง ไม่เกิน 120 ตัวอักษร');
  return [
    code, name, side(input.widthMm, MAX_SIDE_MM, 'ความกว้าง'), side(input.lengthMm, MAX_SIDE_MM, 'ความยาว'), side(input.heightMm, MAX_HEIGHT_MM, 'ความสูง'),
  ];
}

function side(v: number | undefined, max: number, what: string): number {
  if (!Number.isInteger(v) || v! < MIN_SIDE_MM || v! > max) throw httpError(400, `${what}ต้องอยู่ระหว่าง ${MIN_SIDE_MM / 1000}-${max / 1000} เมตร`);
  return v!;
}
