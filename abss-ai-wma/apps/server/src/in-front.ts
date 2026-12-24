// What a picker has to move before the wanted goods can be reached: whole stacks standing in front of a floor stack
// (location-core works out the way in from the plan), and other goods in the same stack.

import { areaBox, cellBox, waysIn } from '../../../packages/location-core/src/index.ts';
import type { Tx } from './db.ts';
import { round } from './goods.ts';
import { toRack } from './rows.ts';

/** `qty` in the product's base unit. */
export interface Goods { sku: string; lotNo: string; qty: number; uom: string }
export interface Reach {
  /** Stacks to move away, in the order to move them. What this pick itself takes from them is already gone. */
  inFront: { locationId: string; code: string; goods: Goods[] }[];
  /** Other goods in the same stack. The system does not know the layers, so this is the most that can lie on top. */
  sameStack: Goods[];
  /** Racks stand all around it: the plan shows no way in. */
  noWay: boolean;
}

/** Taken from one balance (inventory row). */
export interface Take { id: string; location_id: string; qty: number }
interface Balance { id: string; location_id: string; sku: string; lot_no: string; qty: number; uom: string; share: number | null }

/**
 * For each cell in `walk`, what is in the way. The answer is in walking order: as given, except that a cell this pick
 * takes goods from comes before the cells behind it, so nothing is moved that leaves anyway.
 */
export async function reachCells(tx: Tx, warehouseId: string, walk: string[], taken: Take[] = []): Promise<Map<string, Reach>> {
  if (walk.length === 0) return new Map();
  // Racks count with their lowest level only: that is what stands on the floor.
  const cells = (await tx.query(
    `SELECT l.id, l.code, l.local_x_mm, l.local_y_mm, l.local_z_mm, l.width_mm, l.depth_mm, l.height_mm, l.max_stack_layers,
            r.pos_x_mm, r.pos_y_mm, r.pos_z_mm, r.rotation_deg, t.rack_type = 'floor_bulk' AS is_stack
       FROM locations l JOIN racks r ON r.id = l.rack_id JOIN rack_templates t ON t.id = r.template_id
      WHERE l.warehouse_id = $1 AND l.status NOT IN ('retired', 'split', 'merged') AND (l.level_no = 1 OR l.id = ANY($2))
      ORDER BY l.code`, [warehouseId, walk])).rows;
  const byId = new Map(cells.map((c) => [c.id as string, c]));
  const onFloor = walk.filter((id) => byId.get(id)?.is_stack);

  const held: Balance[] = (await tx.query(
    `SELECT i.id, i.location_id, p.sku, i.lot_no, i.qty, p.base_uom AS uom,
            1 / l.capacity_qty / CASE WHEN p.base_uom = l.capacity_uom THEN 1::numeric
              ELSE (SELECT u.factor_to_base FROM product_uoms u WHERE u.product_id = p.id AND u.uom = l.capacity_uom) END AS share
       FROM inventory i JOIN products p ON p.id = i.product_id JOIN locations l ON l.id = i.location_id
      WHERE i.location_id = ANY($1) AND i.qty > 0 ORDER BY p.sku, i.received_at, i.lot_no`,
    [cells.filter((c) => (onFloor.length > 0 && c.is_stack) || walk.includes(c.id)).map((c) => c.id)])).rows;
  const gone = new Map<string, number>();
  for (const t of taken) gone.set(t.id, (gone.get(t.id) ?? 0) + t.qty);
  const stays = new Map<string, Balance[]>();
  const takenHere = new Map<string, Set<string>>();
  const nameOf = (b: Balance) => JSON.stringify([b.sku, b.lot_no]);
  for (const b of held) {
    if (gone.has(b.id)) takenHere.set(b.location_id, (takenHere.get(b.location_id) ?? new Set()).add(nameOf(b)));
    const qty = round(b.qty - (gone.get(b.id) ?? 0));
    if (qty > 0) stays.set(b.location_id, [...(stays.get(b.location_id) ?? []), { ...b, qty }]);
  }

  let ways = new Map<string, string[] | null>();
  if (onFloor.length > 0) {
    const floor = (await tx.query('SELECT width_mm, length_mm FROM warehouses WHERE id = $1', [warehouseId])).rows[0];
    const aisles = (await tx.query(
      `SELECT a.pos_x_mm, a.pos_y_mm, a.width_mm, a.length_mm FROM floor_areas a JOIN layouts y ON y.id = a.layout_id
        WHERE y.warehouse_id = $1 AND y.status = 'published' AND a.kind = 'aisle'`, [warehouseId])).rows;
    ways = waysIn({
      floor: { widthMm: floor.width_mm, lengthMm: floor.length_mm },
      cells: cells.map((c) => ({
        id: c.id, isStack: c.is_stack,
        box: cellBox(toRack(c), { xMm: c.local_x_mm, yMm: c.local_y_mm, zMm: c.local_z_mm, widthMm: c.width_mm, depthMm: c.depth_mm, heightMm: c.height_mm }),
      })),
      aisles: aisles.map((a) => areaBox({ posXMm: a.pos_x_mm, posYMm: a.pos_y_mm, widthMm: a.width_mm, lengthMm: a.length_mm })),
      // Cans and pallets compare as "so much of a full stack"; goods without that measure count as a full one.
      load: (id) => (stays.get(id) ?? []).reduce((sum, b) => sum + (b.share === null ? 1 : b.qty * b.share), 0),
    }, onFloor);
  }

  const wanted = new Set(walk);
  const order = new Set<string>();
  for (const id of walk) for (const step of [...(ways.get(id) ?? []), id]) if (wanted.has(step)) order.add(step);
  return new Map([...order].map((id) => {
    const mine = takenHere.get(id);
    const isPile = (byId.get(id)?.max_stack_layers ?? 1) > 1;
    return [id, {
      inFront: (ways.get(id) ?? []).filter((step) => stays.has(step))
        .map((step) => ({ locationId: step, code: byId.get(step)!.code, goods: total(stays.get(step)!) })),
      sameStack: mine && isPile ? total((stays.get(id) ?? []).filter((b) => !mine.has(nameOf(b)))) : [],
      noWay: ways.get(id) === null,
    }];
  }));
}

/** One line per product and Lot. */
function total(balances: Balance[]): Goods[] {
  const goods = new Map<string, Goods>();
  for (const b of balances) {
    const key = JSON.stringify([b.sku, b.lot_no]);
    const line = goods.get(key) ?? { sku: b.sku, lotNo: b.lot_no, qty: 0, uom: b.uom };
    line.qty = round(line.qty + b.qty);
    goods.set(key, line);
  }
  return [...goods.values()];
}
