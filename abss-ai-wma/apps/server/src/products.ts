// The product register: what a company stores, how it is counted, and how it is packed.
// One product from the form and thousands from an Excel file take the same path: complete the record,
// check it, then write every change with one statement per table.

import type { Tx } from './db.ts';
import { httpError } from './errors.ts';

export interface Pack { uom: string; factor: number; barcode: string | null }
export interface Product {
  id: string; sku: string; name: string; category: string | null; baseUom: string; barcode: string | null;
  widthMm: number | null; depthMm: number | null; heightMm: number | null; weightKg: number | null;
  lotControl: boolean; expiryControl: boolean; packs: Pack[];
}
/** What the form sends: the whole product. Anything left out is empty. */
export type ProductInput = { [K in keyof Omit<Product, 'id' | 'packs'>]?: unknown } & { packs?: unknown };

/** One row of the import file, as text. An empty cell means "not said": an existing product keeps its value. */
export interface SheetRow {
  row: number; sku?: string; name?: string; category?: string; baseUom?: string; barcode?: string;
  widthMm?: string; depthMm?: string; heightMm?: string; weightKg?: string; lotControl?: string; expiryControl?: string;
  packs?: { uom?: string; factor?: string; barcode?: string }[];
}
export interface RowResult { row: number; sku: string; name: string; action: 'create' | 'update' | 'same' | 'error'; error?: string }

export const MAX_IMPORT_ROWS = 5000;
const MAX_PACKS = 10;

// Units are stored as codes, because a cell's capacity unit (CAN, PALLET) must match a product's unit exactly.
const THAI_UNITS: Record<string, string> = {
  ชิ้น: 'PCS', อัน: 'PCS', ปี๊บ: 'CAN', กระป๋อง: 'CAN', ขวด: 'BOTTLE', ถุง: 'BAG', กระสอบ: 'SACK', ม้วน: 'ROLL', ถัง: 'DRUM',
  กล่อง: 'BOX', แพ็ค: 'PACK', แพ็ก: 'PACK', โหล: 'DOZEN', ลัง: 'CASE', พาเลท: 'PALLET', พาเลต: 'PALLET', กก: 'KG', 'กก.': 'KG', กิโลกรัม: 'KG', ลิตร: 'L',
};

/** Every product with its stock across all warehouses. `used`: it has stock history, so it stays, and so does its base unit. */
export async function listProducts(tx: Tx) {
  return (await tx.query(
    `SELECT p.id, p.sku, p.name, p.category, p.base_uom, p.width_mm, p.depth_mm, p.height_mm, p.weight_kg, p.lot_control, p.expiry_control,
            (SELECT u.barcode FROM product_uoms u WHERE u.product_id = p.id AND u.uom = p.base_uom) AS barcode,
            coalesce(k.uoms, '[]') AS uoms, coalesce(k.packs, '[]') AS packs, coalesce(i.qty, 0) AS on_hand,
            EXISTS (SELECT 1 FROM stock_movements m WHERE m.product_id = p.id) AS used
       FROM products p
       LEFT JOIN (SELECT u.product_id, json_agg(u.uom ORDER BY u.factor_to_base, u.uom) AS uoms,
                         json_agg(json_build_object('uom', u.uom, 'factor', u.factor_to_base, 'barcode', u.barcode) ORDER BY u.factor_to_base, u.uom) AS packs
                    FROM product_uoms u JOIN products b ON b.id = u.product_id AND b.base_uom <> u.uom GROUP BY u.product_id) k ON k.product_id = p.id
       LEFT JOIN (SELECT product_id, sum(qty) AS qty FROM inventory GROUP BY product_id) i ON i.product_id = p.id
      ORDER BY p.sku`)).rows;
}

export async function createProduct(tx: Tx, input: ProductInput, actor: string) {
  const product = complete(input, crypto.randomUUID());
  await checkBarcodes(tx, [product]);
  await write(tx, [{ before: null, after: product }], actor);
  return { id: product.id, sku: product.sku };
}

export async function updateProduct(tx: Tx, id: string, input: ProductInput, actor: string) {
  const [before] = await load(tx, 'id', [id], true);
  if (!before) throw httpError(404, 'ไม่พบสินค้านี้');
  const after = complete(input, id);
  if (after.baseUom !== before.baseUom && (await usedIds(tx, [id])).has(id)) throw httpError(409, BASE_FIXED(before));
  await checkBarcodes(tx, [after]);
  if (!same(before, after)) await write(tx, [{ before, after }], actor);
  return { id, sku: after.sku };
}

/** Only a product that never moved: the others are part of the stock history. */
export async function deleteProduct(tx: Tx, id: string, actor: string) {
  const [product] = await load(tx, 'id', [id], true);
  if (!product) throw httpError(404, 'ไม่พบสินค้านี้');
  if ((await usedIds(tx, [id])).has(id)) throw httpError(409, `${product.sku} มีประวัติรับ-เบิกแล้ว ลบไม่ได้`);
  await tx.query('DELETE FROM products WHERE id = $1', [id]);
  await auditAll(tx, 'delete', [{ before: product, after: null }], actor);
  return { ok: true };
}

/**
 * Adds and updates products from a file, matched by SKU. With `save` false it only says what each row would do.
 * Saving is all or nothing: any bad row refuses the whole call, and the answer names the rows.
 */
export async function importProducts(tx: Tx, input: { rows?: SheetRow[]; save?: boolean }, actor: string): Promise<{ rows: RowResult[] }> {
  const { rows, save = false } = input;
  if (!Array.isArray(rows) || rows.length === 0) throw httpError(400, 'ไม่มีรายการสินค้าในไฟล์');
  if (rows.length > MAX_IMPORT_ROWS) throw httpError(400, `นำเข้าได้ครั้งละไม่เกิน ${MAX_IMPORT_ROWS.toLocaleString('en')} รายการ`);

  const skuOf = (r: SheetRow) => String(r?.sku ?? '').trim().toUpperCase();
  const existing = new Map((await load(tx, 'sku', rows.map(skuOf), save)).map((p) => [p.sku, p]));
  const used = await usedIds(tx, [...existing.values()].map((p) => p.id));
  const seen = new Map<string, number>();
  const changes: Change[] = [];
  const accepted: { product: Product; result: RowResult }[] = [];

  const results = rows.map((r): RowResult => {
    const sku = skuOf(r);
    const before = existing.get(sku) ?? null;
    const result: RowResult = { row: Number(r?.row), sku, name: String(r?.name ?? '').trim() || before?.name || '', action: before ? 'update' : 'create' };
    try {
      if (seen.has(sku) && sku) throw httpError(400, `SKU ซ้ำกับแถว ${seen.get(sku)}`);
      seen.set(sku, result.row);
      const after = complete(fromSheet(r, before), before?.id ?? crypto.randomUUID());
      if (before && after.baseUom !== before.baseUom && used.has(before.id)) throw httpError(409, BASE_FIXED(before));
      accepted.push({ product: after, result });
      if (before && same(before, after)) result.action = 'same';
      else changes.push({ before, after });
    } catch (e: any) {
      if (!e.statusCode) throw e;
      Object.assign(result, { action: 'error', error: e.message });
    }
    return result;
  });
  await checkBarcodes(tx, accepted.map((a) => a.product), (i, message) => Object.assign(accepted[i].result, { action: 'error', error: message }));

  if (save) {
    const bad = results.filter((r) => r.action === 'error');
    if (bad.length > 0) throw httpError(409, `มี ${bad.length} แถวที่นำเข้าไม่ได้ ยังไม่ได้บันทึกอะไร`, bad);
    await write(tx, changes, actor);
  }
  return { rows: results };
}

// ───────────────────────────── one record, checked ─────────────────────────────

const BASE_FIXED = (p: Product) => `${p.sku} มีประวัติสต็อกเป็น ${p.baseUom} แล้ว เปลี่ยนหน่วยนับหลักไม่ได้`;
const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';

/** The checked, normalised product, or an error that names the field. */
function complete(input: ProductInput, id: string): Product {
  const baseUom = unit(input.baseUom, 'หน่วยนับหลัก');
  const given = input.packs ?? [];
  if (!Array.isArray(given) || given.length > MAX_PACKS) throw httpError(400, `หน่วยแพ็กได้ไม่เกิน ${MAX_PACKS} หน่วย`);
  const packs = given.map((p: any): Pack => {
    const uom = unit(p?.uom, 'หน่วยแพ็ก');
    const factor = number(p?.factor, `จำนวนต่อ ${uom}`, 1_000_000, 4);
    if (factor === null) throw httpError(400, `ใส่จำนวนต่อ ${uom}`);
    if (factor <= 1) throw httpError(400, `1 ${uom} ต้องมีมากกว่า 1 ${baseUom}`);
    return { uom, factor, barcode: barcode(p?.barcode) };
  }).sort(byFactor);
  const uoms = [baseUom, ...packs.map((p) => p.uom)];
  const twice = uoms.find((u, i) => uoms.indexOf(u) !== i);
  if (twice) throw httpError(400, `หน่วย ${twice} ซ้ำกัน`);
  return {
    id, sku: text(input.sku, 'SKU', 40)!.toUpperCase(), name: text(input.name, 'ชื่อสินค้า', 200)!, category: text(input.category, 'หมวด', 80, false),
    baseUom, barcode: barcode(input.barcode),
    widthMm: number(input.widthMm, 'กว้าง', 100_000, 0), depthMm: number(input.depthMm, 'ลึก', 100_000, 0), heightMm: number(input.heightMm, 'สูง', 100_000, 0),
    weightKg: number(input.weightKg, 'น้ำหนัก', 100_000, 3), lotControl: flag(input.lotControl, 'คุม Lot'), expiryControl: flag(input.expiryControl, 'คุมวันหมดอายุ'), packs,
  };
}

/** A file row laid over the product it matches: filled cells win, empty cells keep what is there, packs are added or updated by unit. */
function fromSheet(row: SheetRow, before: Product | null): ProductInput {
  const { row: _, packs: rowPacks = [], ...fields } = row;
  const said = Object.fromEntries(Object.entries(fields).filter(([, v]) => !blank(v)));
  const packs = new Map((before?.packs ?? []).map((p) => [p.uom, p as { uom: unknown; factor: unknown; barcode: unknown }]));
  const inRow = new Set<string>();
  for (const p of Array.isArray(rowPacks) ? rowPacks : []) {
    if (blank(p?.uom) && blank(p?.factor) && blank(p?.barcode)) continue;
    const uom = unit(p?.uom, 'หน่วยแพ็ก');
    if (inRow.has(uom)) throw httpError(400, `หน่วย ${uom} ซ้ำกัน`);
    inRow.add(uom);
    const old = packs.get(uom);
    packs.set(uom, { uom, factor: blank(p?.factor) ? old?.factor : p!.factor, barcode: blank(p?.barcode) ? old?.barcode : p!.barcode });
  }
  return { ...before, ...said, packs: [...packs.values()] };
}

function text(v: unknown, what: string, max: number, required = true): string | null {
  const s = String(v ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!s && required) throw httpError(400, `ใส่${what === 'SKU' ? ' ' : ''}${what}`);
  if (s.length > max) throw httpError(400, `${what}ยาวเกิน ${max} ตัวอักษร`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw httpError(400, `${what}มีอักขระที่ใช้ไม่ได้`);
  return s || null;
}
function unit(v: unknown, what: string): string {
  const s = String(v ?? '').normalize('NFC').trim();
  const code = THAI_UNITS[s] ?? s.toUpperCase();
  if (!code) throw httpError(400, `ใส่${what}`);
  if (!/^[A-Z0-9]{1,12}$/.test(code)) throw httpError(400, `${what} "${s.slice(0, 20)}" ใช้ไม่ได้ ใช้ A-Z, 0-9 ไม่เกิน 12 ตัว เช่น PCS, CASE, PALLET`);
  return code;
}
function barcode(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^[\x21-\x7e]{1,60}$/.test(s)) throw httpError(400, 'บาร์โค้ดใช้ได้เฉพาะตัวเลข อังกฤษ และสัญลักษณ์ ไม่เกิน 60 ตัว ไม่มีช่องว่าง');
  return s;
}
function number(v: unknown, what: string, max: number, decimals: number): number | null {
  if (blank(v)) return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(/,(?=\d{3}(\D|$))/g, ''));
  const rounded = Math.round(n * 10 ** decimals) / 10 ** decimals;
  if (!(rounded > 0 && rounded <= max)) throw httpError(400, `${what} ต้องเป็นตัวเลขมากกว่า 0 ไม่เกิน ${max.toLocaleString('en')}`);
  return rounded;
}
function flag(v: unknown, what: string): boolean {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (['ใช่', 'มี', 'y', 'yes', 'true', '1', 'x', '✓'].includes(s)) return true;
  if (['', 'ไม่', 'ไม่ใช่', 'ไม่มี', 'n', 'no', 'false', '0', '-'].includes(s)) return false;
  throw httpError(400, `${what}ให้ใส่ ใช่ หรือ ไม่`);
}
const byFactor = (a: Pack, b: Pack) => a.factor - b.factor || (a.uom < b.uom ? -1 : 1);

// ───────────────────────────── database ─────────────────────────────

interface Change { before: Product | null; after: Product | null }
const same = (a: Product, b: Product) => JSON.stringify(a) === JSON.stringify(b);

/** Products by id or SKU, in the same shape complete() makes. `lock` holds them still until the change commits. */
async function load(tx: Tx, key: 'id' | 'sku', values: string[], lock: boolean): Promise<Product[]> {
  const { rows } = await tx.query(`SELECT * FROM products WHERE ${key} = ANY($1) ORDER BY id ${lock ? 'FOR UPDATE' : ''}`, [values]);
  const uoms = (await tx.query('SELECT product_id, uom, factor_to_base, barcode FROM product_uoms WHERE product_id = ANY($1)', [rows.map((r) => r.id)])).rows;
  const byProduct = new Map<string, any[]>();
  for (const u of uoms) byProduct.set(u.product_id, [...(byProduct.get(u.product_id) ?? []), u]);
  return rows.map((r) => {
    const own = byProduct.get(r.id) ?? [];
    return {
      id: r.id, sku: r.sku, name: r.name, category: r.category, baseUom: r.base_uom, barcode: own.find((u) => u.uom === r.base_uom)?.barcode ?? null,
      widthMm: r.width_mm, depthMm: r.depth_mm, heightMm: r.height_mm, weightKg: r.weight_kg, lotControl: r.lot_control, expiryControl: r.expiry_control,
      packs: own.filter((u) => u.uom !== r.base_uom).map((u) => ({ uom: u.uom, factor: u.factor_to_base, barcode: u.barcode })).sort(byFactor),
    };
  });
}

async function usedIds(tx: Tx, ids: string[]): Promise<Set<string>> {
  const { rows } = await tx.query('SELECT p.id FROM products p WHERE p.id = ANY($1) AND EXISTS (SELECT 1 FROM stock_movements m WHERE m.product_id = p.id)', [ids]);
  return new Set(rows.map((r) => r.id));
}

const codes = (p: Product) => [p.barcode, ...p.packs.map((k) => k.barcode)].filter((b) => b !== null);

/** One barcode, one product and unit: among these products and against the rest of the register. */
async function checkBarcodes(tx: Tx, products: Product[], report?: (index: number, message: string) => void) {
  const fail = report ?? ((_: number, message: string) => { throw httpError(409, message); });
  const taken = new Map((await tx.query(
    `SELECT u.barcode, p.sku FROM product_uoms u JOIN products p ON p.id = u.product_id WHERE u.barcode = ANY($1) AND p.id <> ALL($2)`,
    [products.flatMap(codes), products.map((p) => p.id)])).rows.map((r) => [r.barcode, r.sku]));
  products.forEach((p, i) => {
    const own = codes(p);
    const clash = own.find((b, k) => taken.has(b) || own.indexOf(b) !== k);
    if (clash) fail(i, `บาร์โค้ด ${clash} ใช้อยู่แล้วกับ ${taken.get(clash) ?? 'หน่วยอื่นของสินค้านี้'}`);
    for (const b of own) taken.set(b, p.sku);
  });
}

async function write(tx: Tx, changes: Change[], actor: string) {
  if (changes.length === 0) return;
  const products = changes.map((c) => c.after!);
  await tx.query(
    `INSERT INTO products (id, sku, name, category, base_uom, width_mm, depth_mm, height_mm, weight_kg, lot_control, expiry_control)
     SELECT "id", "sku", "name", "category", "baseUom", "widthMm", "depthMm", "heightMm", "weightKg", "lotControl", "expiryControl"
       FROM jsonb_to_recordset($1::jsonb) AS x("id" uuid, "sku" text, "name" text, "category" text, "baseUom" text, "widthMm" int, "depthMm" int,
                                               "heightMm" int, "weightKg" numeric, "lotControl" boolean, "expiryControl" boolean)
     ON CONFLICT (id) DO UPDATE SET sku = EXCLUDED.sku, name = EXCLUDED.name, category = EXCLUDED.category, base_uom = EXCLUDED.base_uom,
       width_mm = EXCLUDED.width_mm, depth_mm = EXCLUDED.depth_mm, height_mm = EXCLUDED.height_mm, weight_kg = EXCLUDED.weight_kg,
       lot_control = EXCLUDED.lot_control, expiry_control = EXCLUDED.expiry_control`, [JSON.stringify(products)]);
  // the base unit needs a row of its own only to carry a barcode
  const uoms = JSON.stringify(products.flatMap((p) =>
    [...(p.barcode ? [{ uom: p.baseUom, factor: 1, barcode: p.barcode }] : []), ...p.packs].map((u) => ({ product: p.id, ...u }))));
  await tx.query(
    `DELETE FROM product_uoms u WHERE u.product_id = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS x(product uuid, uom text) WHERE x.product = u.product_id AND x.uom = u.uom)`,
    [products.map((p) => p.id), uoms]);
  await tx.query(
    `INSERT INTO product_uoms (product_id, uom, factor_to_base, barcode)
     SELECT product, uom, factor, barcode FROM jsonb_to_recordset($1::jsonb) AS x(product uuid, uom text, factor numeric, barcode text)
     ON CONFLICT (product_id, uom) DO UPDATE SET factor_to_base = EXCLUDED.factor_to_base, barcode = EXCLUDED.barcode`, [uoms]);
  await auditAll(tx, 'create', changes.filter((c) => !c.before), actor);
  await auditAll(tx, 'edit', changes.filter((c) => c.before), actor);
}

async function auditAll(tx: Tx, action: string, changes: Change[], actor: string) {
  if (changes.length === 0) return;
  await tx.query(
    `INSERT INTO audit_log (entity, entity_id, action, before, after, actor)
     SELECT 'product', id, $1, before, after, $2 FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, before jsonb, after jsonb)`,
    [action, actor, JSON.stringify(changes.map((c) => ({ id: (c.after ?? c.before)!.id, ...c })))]);
}
