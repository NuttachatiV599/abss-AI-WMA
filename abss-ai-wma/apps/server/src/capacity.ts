// What a cell holds of a product. The capacity a person set counts wherever the product has the cell's unit; the
// sizes of the product and the cell say the rest (packages/location-core/src/capacity.ts does the arithmetic).

import { PALLETS, fitGoods, type Fit, type Size } from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';
import { httpError } from './errors.ts';
import { number, unit } from './fields.ts';
import { round, type Goods } from './goods.ts';

/** A product row, as far as space is concerned. Sizes and weight are of one base unit. */
export interface Sized { width_mm: number | null; depth_mm: number | null; height_mm: number | null; weight_kg: number | null; max_stack_layers: number | null }
interface Held extends Sized { product_id: string; qty: number; factor: number | null }
/** A cell with what is in it. `factor`: base units of the product in one of the cell's capacity units, null when it has no such unit. */
export interface Space {
  id: string; code: string; width_mm: number; depth_mm: number; height_mm: number; storage_mode: string;
  capacity_qty: number | null; capacity_uom: string | null; max_weight_kg: number | null; contents: Held[];
}

/** Reads `Space` rows: `SELECT ${SPACE_COLUMNS} FROM locations l ${SPACE_JOINS} WHERE …` */
export const SPACE_COLUMNS = 'l.id, l.code, l.width_mm, l.depth_mm, l.height_mm, lp.storage_mode, l.capacity_qty, l.capacity_uom, l.max_weight_kg, held.contents';
export const factorSql = (product: string, baseUom: string) =>
  `CASE WHEN l.capacity_uom = ${baseUom} THEN 1::numeric ELSE (SELECT u.factor_to_base FROM product_uoms u WHERE u.product_id = ${product} AND u.uom = l.capacity_uom) END`;
export const SPACE_JOINS = `JOIN location_profiles lp ON lp.id = l.profile_id
  LEFT JOIN LATERAL (
    SELECT coalesce(json_agg(json_build_object('product_id', p.id, 'qty', i.qty, 'factor', ${factorSql('p.id', 'p.base_uom')}, 'width_mm', p.width_mm,
             'depth_mm', p.depth_mm, 'height_mm', p.height_mm, 'weight_kg', p.weight_kg, 'max_stack_layers', p.max_stack_layers)), '[]') AS contents
      FROM inventory i JOIN products p ON p.id = i.product_id WHERE i.location_id = l.id AND i.qty > 0) held ON true`;

// ───────────────────────── limits, in base units of one product alone in the cell ─────────────────────────

const sizeOf = (r: Pick<Sized, 'width_mm' | 'depth_mm' | 'height_mm'>): Size | null =>
  (r.width_mm && r.depth_mm && r.height_mm ? { widthMm: r.width_mm, depthMm: r.depth_mm, heightMm: r.height_mm } : null);
export const hasSize = (product: Sized) => sizeOf(product) !== null;

const counted = (cell: Space, factor: number | null) => (cell.capacity_qty !== null && factor ? cell.capacity_qty * factor : null);
/** Filled wall to wall: more than this cannot be. */
function atMost(cell: Space, product: Sized): number | null {
  const goods = sizeOf(product);
  return goods && fitGoods(sizeOf(cell)!, goods, { maxLayers: product.max_stack_layers }).qty;
}
const ON_PALLETS = new Set(['pallet_rack', 'floor_block', 'deep_lane']);
/** What will probably stand there: on pallets where goods stand on pallets, if a common pallet fits the cell. */
function likely(cell: Space, product: Sized): number | null {
  const goods = sizeOf(product);
  const size = sizeOf(cell)!;
  const pallet = ON_PALLETS.has(cell.storage_mode) && PALLETS.find((p) => fitGoods(size, p).qty > 0);
  if (!goods || !pallet) return atMost(cell, product);
  return fitGoods(size, goods, { pallet, maxPallets: cell.capacity_uom === 'PALLET' ? cell.capacity_qty : null, maxLayers: product.max_stack_layers }).qty;
}

/** What more goes in than cannot be refused: the capacity set for the cell, or else the most its size allows. */
const strict = (cell: Space, product: Sized, factor: number | null) => counted(cell, factor) ?? atMost(cell, product);
/** What the system may suggest by itself: also within the size of the goods, and careful where nobody counted. */
export function suggested(cell: Space, product: Sized, factor: number | null): { limit: number; bySize: boolean } | null {
  const set = counted(cell, factor);
  const bySize = set === null ? likely(cell, product) : atMost(cell, product);
  if (set !== null && (bySize === null || bySize >= set)) return { limit: set, bySize: false };
  return bySize === null ? null : { limit: bySize, bySize: true };
}

/** What is left of `limit` with the goods already there. Other products take their share of the cell; what cannot be measured is left out. */
export function spaceLeft(cell: Space, productId: string, limit: number): number {
  let own = 0;
  let others = 0;
  for (const h of cell.contents) {
    if (h.product_id === productId) { own += h.qty; continue; }
    const most = strict(cell, h, h.factor);
    if (most !== null) others += most > 0 ? h.qty / most : 1;
  }
  return Math.max(0, round(limit * (1 - others) - own));
}

/** Base units until the weight limit of the cell. Infinity when the limit or the product's weight is not known. */
export function weightLeft(cell: Space, product: Sized): number {
  if (!cell.max_weight_kg || !product.weight_kg) return Infinity;
  const held = cell.contents.reduce((sum, h) => sum + h.qty * (h.weight_kg ?? 0), 0);
  return Math.max(0, round((cell.max_weight_kg - held) / product.weight_kg));
}

/** Goods for a cell the person named: refuses only what it can measure, and says how many would still go in. */
export async function assertFits(tx: Tx, goods: Goods, locationId: string): Promise<void> {
  const { product, baseQty } = goods;
  const cell: Space & { factor: number | null } = (await tx.query(
    `SELECT ${SPACE_COLUMNS}, ${factorSql('$2', '$3')} AS factor FROM locations l ${SPACE_JOINS} WHERE l.id = $1`, [locationId, product.id, product.base_uom])).rows[0];
  const limit = strict(cell, product, cell.factor);
  const bySpace = limit === null ? Infinity : spaceLeft(cell, product.id, limit);
  const byWeight = weightLeft(cell, product);
  if (baseQty <= Math.min(bySpace, byWeight)) return;
  const room = Math.min(bySpace, byWeight);
  const more = Number.isInteger(baseQty) ? Math.floor(room + 1e-9) : room; // whole cans in, whole cans offered
  const why = byWeight < bySpace ? `ช่องรับน้ำหนักได้ ${th(cell.max_weight_kg!)} กก. สินค้าหนัก ${th(product.weight_kg!)} กก./${product.base_uom}`
    : cell.factor && cell.capacity_qty ? `ความจุ ${th(cell.capacity_qty)} ${cell.capacity_uom}` : `คิดจากขนาดสินค้า เต็มช่องได้ ${th(limit!)} ${product.base_uom}`;
  throw httpError(409, `${cell.code} รับได้อีก ${th(more)} ${product.base_uom} จาก ${th(baseQty)} (${why})`);
}

/** How full the cells are whose goods do not count in the cell's unit, going by size: id → 1 for full. Cells with goods of unknown size are left out. */
export async function filledBySize(tx: Tx, locationIds: string[]): Promise<Map<string, number>> {
  if (locationIds.length === 0) return new Map();
  const cells: Space[] = (await tx.query(`SELECT ${SPACE_COLUMNS} FROM locations l ${SPACE_JOINS} WHERE l.id = ANY($1)`, [locationIds])).rows;
  const shares = new Map<string, number>();
  for (const cell of cells) {
    const limits = cell.contents.map((h) => suggested(cell, h, h.factor)?.limit ?? null);
    if (limits.some((l) => l === null)) continue;
    shares.set(cell.id, cell.contents.reduce((sum, h, i) => sum + h.qty / Math.max(limits[i]!, 1), 0));
  }
  return shares;
}
/** Gives rows whose occupancy the capacity unit cannot tell (`unknown`) one by size, with `fill_share`. */
export async function fillUnknown(tx: Tx, rows: { id: string; occupancy: string; fill_share?: number }[]): Promise<void> {
  const unknown = rows.filter((r) => r.occupancy === 'unknown');
  const shares = await filledBySize(tx, unknown.map((r) => r.id));
  for (const r of unknown) {
    const share = shares.get(r.id);
    if (share !== undefined) Object.assign(r, { fill_share: share, occupancy: share > 1 ? 'over' : share === 1 ? 'full' : 'partial' });
  }
}

// ───────────────────────── the calculator: capacity of a cell or template for one product ─────────────────────────

const MAX_CELLS = 26; // the parts of a split
const STACK_MAX = 99;
export interface CapacityInput {
  sku?: string; uom?: string;
  /** What the goods stand on: '1200x1200' and so on (PALLETS), or 'floor' for the floor or shelf itself. */
  on?: string;
  maxStackLayers?: unknown;
  cells?: { widthMm?: unknown; depthMm?: unknown; heightMm?: unknown; maxWeightKg?: unknown }[];
}
export interface CapacityAnswer { uom: string; cells: { qty: number; layers: number; text: string }[] }

export async function calculateCapacity(tx: Tx, input: CapacityInput): Promise<CapacityAnswer> {
  const sku = String(input.sku ?? '').trim().toUpperCase();
  if (!sku) throw httpError(400, 'เลือกสินค้าที่จะวาง');
  const product: Sized & { id: string; sku: string; base_uom: string } = (await tx.query('SELECT * FROM products WHERE sku = $1', [sku])).rows[0];
  if (!product) throw httpError(400, `ไม่พบสินค้า ${sku}`);
  const goods = sizeOf(product);
  if (!goods) throw httpError(409, `${sku} ยังไม่มีขนาดครบ กว้าง ลึก สูง ใส่ในหน้าสินค้าก่อน`);
  const uom = input.uom ? unit(input.uom, 'หน่วยความจุ') : product.base_uom;
  const factor: number | undefined = uom === product.base_uom ? 1
    : (await tx.query('SELECT factor_to_base FROM product_uoms WHERE product_id = $1 AND uom = $2', [product.id, uom])).rows[0]?.factor_to_base;
  if (!factor) throw httpError(409, `${sku} ไม่มีหน่วย ${uom} เพิ่มหน่วยแพ็กในหน้าสินค้าก่อน`);
  const pallet = input.on === 'floor' ? null : PALLETS.find((p) => `${p.widthMm}x${p.depthMm}` === input.on);
  if (pallet === undefined) throw httpError(400, 'เลือกว่าวางบนพาเลทหรือวางตรง');
  // the cell's own stacking limit counts things of the cell's unit: layers of pallets say nothing about cans
  const own = number(input.maxStackLayers, 'จำนวนชั้นที่ซ้อนได้', STACK_MAX, 0);
  const limits = [product.max_stack_layers, factor === 1 ? own : null].filter((n) => n !== null);
  const maxLayers = limits.length ? Math.min(...limits) : null;
  if (!Array.isArray(input.cells) || input.cells.length < 1 || input.cells.length > MAX_CELLS) throw httpError(400, `คำนวณได้ครั้งละ 1-${MAX_CELLS} ช่อง`);

  const cells = input.cells.map((c) => {
    const side = (v: unknown, what: string) => {
      const n = number(v, what, 100_000, 0);
      if (n === null) throw httpError(400, `ใส่${what}`);
      return n;
    };
    const size = { widthMm: side(c?.widthMm, 'กว้าง'), depthMm: side(c?.depthMm, 'ลึก'), heightMm: side(c?.heightMm, 'สูง') };
    const fit = fitGoods(size, goods, { pallet, maxLayers });
    const maxWeight = number(c?.maxWeightKg, 'น้ำหนักที่รับได้', 10_000_000, 2);
    const byWeight = maxWeight && product.weight_kg ? Math.floor(maxWeight / product.weight_kg + 1e-9) : Infinity;
    const base = Math.min(fit.qty, byWeight);
    const qty = Math.floor(base / factor + 1e-9);
    return { qty, layers: fit.layers, text: explain(fit, { pallet, base, qty, uom, factor, baseUom: product.base_uom, byWeight, maxWeight }) };
  });
  return { uom, cells };
}

interface Said { pallet: Size | null; base: number; qty: number; uom: string; factor: number; baseUom: string; byWeight: number; maxWeight: number | null }
/** The sum as a person would check it: "พาเลท 1,200 × 1,200: 5 × 5 = 25 CAN ต่อชั้น × 4 ชั้น = 100 CAN". */
function explain(fit: Fit, { pallet, base, qty, uom, factor, baseUom, byWeight, maxWeight }: Said): string {
  const on = pallet && `พาเลท ${th(pallet.widthMm)} × ${th(pallet.depthMm)} มม.`;
  if (fit.pallets === 0) return `${on} ใหญ่กว่าช่อง เลือกพาเลทอื่นหรือวางตรง`;
  if (fit.across * fit.deep === 0) return `สินค้าใหญ่กว่า${pallet ? 'พาเลท' : 'พื้นที่ช่อง'} วางไม่ได้`;
  if (fit.layers === 0) return `ช่องเตี้ยกว่าสินค้า${pallet ? `รวมพาเลทสูง ${pallet.heightMm} มม.` : ''} วางไม่ได้`;
  const said = [
    `${on ? `${on}${fit.pallets! > 1 ? ` ${fit.pallets} ใบ ใบละ` : ''} ` : ''}${fit.across} × ${fit.deep} = ${th(fit.across * fit.deep)} ${baseUom} ต่อชั้น × ${fit.layers} ชั้น = ${th(fit.qty)} ${baseUom}`,
  ];
  if (fit.layersByHeight > fit.layers) said.push(`ช่องสูงพอ ${fit.layersByHeight} ชั้น แต่กำหนดให้ซ้อนได้ ${fit.layers} ชั้น`);
  if (byWeight < fit.qty) said.push(`รับน้ำหนักได้ ${th(maxWeight!)} กก. จึงวางได้แค่ ${th(base)} ${baseUom}`);
  if (factor !== 1) said.push(qty > 0 ? `เท่ากับ ${th(qty)} ${uom} (1 ${uom} = ${th(factor)} ${baseUom})` : `ไม่ถึง 1 ${uom} (${th(factor)} ${baseUom})`);
  return said.join(' · ');
}
const th = (n: number) => n.toLocaleString('en', { maximumFractionDigits: 3 });
