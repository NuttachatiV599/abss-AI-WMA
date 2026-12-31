import { Hono, type Context } from 'hono';
import {
  generateLocations, planRegeneration, assertTemplate, locationCenter, toThree,
} from '../../../packages/location-core/src/index.ts';
import { RIGHTS, ROLES, differences, nameOf } from '../public/roles.js';
import { withLogin, type Connect, type Tx, type Role, type Login } from './db.ts';
import {
  loadProfiles, toTemplate, toRack, lockStoredLocations, lockStructure, applyPlan, audit,
} from './rows.ts';
import { loadEditor, saveDraft, discardDraft, publishDraft, publishedErrors, addZone } from './layouts.ts';
import { assertFits, calculateCapacity, fillUnknown } from './capacity.ts';
import { readGoods, requireTrace } from './goods.ts';
import { reachCells } from './in-front.ts';
import { listLots, pickFifo } from './pick.ts';
import { cancelOrder, createOrder, getOrder, listOrders, pickOrder, reportError, updateOrder } from './orders.ts';
import { cancelRound, createRound, getZoneWalk, listRounds, pickZone, reportMissing, takeZone } from './rounds.ts';
import { lockArrivals, putAway } from './putaway.ts';
import { cellEdits, cellsNow, editCell, editChoices, mergeCells, restoreCell, splitCell } from './site-edits.ts';
import { cancelPurchase, closePurchase, createPurchase, getPurchase, listPurchases, receivePurchase, updatePurchase } from './purchases.ts';
import { decide, listHeld } from './quality.ts';
import { cancelShipment, createCarrier, createShipment, getPacking, getShipment, listCarriers, listShipping, reopenPacking, savePacking, skipShipping, updateCarrier, updateShipment } from './shipping.ts';
import { emptyCells, type CellMove } from './stock.ts';
import { transfer } from './transfer.ts';
import { assertRows, createTemplate, deleteTemplate } from './templates.ts';
import { listWarehouses, createWarehouse, updateWarehouse } from './warehouses.ts';
import { deleteSite, listSites, searchElsewhere, updateSite } from './sites.ts';
import { importPlan } from './plan-file.ts';
import { listProducts, createProduct, updateProduct, deleteProduct, importProducts } from './products.ts';
import { getOpening, importOpening, addFoundLine, saveCounts, removeLine, confirmOpening, cancelOpening } from './opening.ts';
import { getEvent, listHistory } from './history.ts';
import { getHeat } from './heat.ts';
import { getKpi } from './kpi.ts';
import { listAlerts, saveAlertSettings } from './alerts.ts';
import { markBell, readBell } from './bell.ts';
import { getBackup, recordExport } from './backup.ts';
import { adjustBalance } from './adjust.ts';
import { askRecount, cancelCount, closeCount, countCell, createCount, getCount, listCounts, openCell, suggestCells } from './cycle-count.ts';
import { deleteReader, getRfid, getRound, listTags, registerTags, removeTags, saveReader } from './rfid.ts';
import { explain, httpError } from './errors.ts';
import { listFiles, getFile, getSettings, importByHand, importOptions, receiveFile, saveSettings } from './files.ts';
import { createKey, listKeys, revokeKey } from './keys.ts';
import { addPublicApi, fileOf } from './public-api.ts';
import { LOGOUT_PATH, type Identify } from './identity.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The company the browser is working in (x-tenant-id). It only chooses among the person's own companies. */
function wantedCompany(c: Context): string | undefined {
  const id = c.req.header('x-tenant-id') || undefined;
  if (id && !UUID_RE.test(id)) throw httpError(400, 'x-tenant-id must be a UUID');
  return id;
}

function uuidParam(c: Context, name: string): string {
  const id = c.req.param(name) ?? '';
  if (!UUID_RE.test(id)) throw httpError(400, `bad ${name}`);
  return id;
}

/** Lets in whoever has any one of the rights in `need`. */
function requireRight(login: Login, need: string[], wanted: string | undefined): void {
  if (!login.userId) throw httpError(403, `บัญชี ${login.email} ยังไม่ได้รับสิทธิ์ใช้งาน AWM ติดต่อผู้ดูแลระบบของบริษัท`);
  if (!login.company) throw httpError(403, 'บัญชีนี้ยังไม่ได้อยู่ในบริษัทใด ติดต่อผู้ดูแลระบบ');
  if (wanted && wanted !== login.company.id) throw httpError(403, 'คุณไม่ได้อยู่ในบริษัทนี้');
  if (!may(login, ...need)) throw httpError(403, `บัญชีนี้ไม่มีสิทธิ์ ${need.map((r) => `“${nameOf(r)}”`).join(' หรือ ')} ให้ผู้ดูแลระบบเปิดให้`);
}
const may = (login: Login, ...rights: string[]) => rights.some((r) => login.company!.rights.includes(r));

/**
 * The whole API as one Hono app. The same object runs on Node (main.ts) and on Cloudflare Workers (worker.ts);
 * each host only says how to get a database connection for the current request, who is asking, and (where it can count)
 * whether an outside system calls too often.
 */
export function createApi(connectFor: (c: Context) => Connect, identify: Identify, withinLimit: (c: Context) => Promise<boolean> = async () => true) {
  const app = new Hono();
  /**
   * Runs `work` as the signed-in person, in their company's transaction, if they have one of the rights in
   * `need` ('a' or 'a b', the ids in public/roles.js), and answers with its result as JSON.
   */
  const reply = async <T>(c: Context, need: string, work: (tx: Tx, login: Login) => Promise<T>) => {
    const email = await identify(c);
    const wanted = wantedCompany(c);
    return c.json(await withLogin(connectFor(c), email, wanted, (tx, login) => {
      requireRight(login, need.split(' '), wanted);
      return work(tx, login);
    }) as any);
  };
  const body = async <B>(c: Context): Promise<B> => (await c.req.json().catch(() => ({}))) as B;

  app.onError((err: any, c) => {
    const { status, message } = explain(err);
    if (status >= 500) console.error(err);
    return c.json({ error: message, details: err.details }, status as any);
  });
  app.notFound((c) => c.json({ error: 'not found' }, 404));

  app.get('/api/health', (c) => c.json({ ok: true }));

  // Who am I, which companies can I work in, and with which role. Answers even for an unregistered email,
  // so the page can say so instead of failing.
  app.get('/api/me', async (c) => {
    const email = await identify(c);
    const login = await withLogin(connectFor(c), email, wantedCompany(c), async (_tx, login) => login);
    return c.json({ ...login, logoutUrl: LOGOUT_PATH });
  });

  app.get('/api/warehouses', (c) => reply(c, 'view', listWarehouses));
  app.post('/api/warehouses', (c) => reply(c, 'layout', async (tx, me) => createWarehouse(tx, await body(c), me.email)));
  app.post('/api/warehouses/import', (c) => reply(c, 'layout', async (tx, me) => importPlan(tx, await body(c), me.email)));
  app.put('/api/warehouses/:id', (c) => reply(c, 'layout', async (tx, me) => updateWarehouse(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // Sites: warehouses that stand together. A new one comes with its first warehouse (newSiteName).
  app.get('/api/sites', (c) => reply(c, 'view', listSites));
  app.put('/api/sites/:id', (c) => reply(c, 'layout', async (tx, me) => updateSite(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.delete('/api/sites/:id', (c) => reply(c, 'layout', (tx, me) => deleteSite(tx, uuidParam(c, 'id'), me.email)));
  // The same search as below, in the other warehouses of the site: only how much is where.
  app.get('/api/warehouses/:id/elsewhere', (c) => reply(c, 'view', (tx) => searchElsewhere(tx, uuidParam(c, 'id'), c.req.query())));

  // Everything the 3D twin needs in one call: the published layout's racks and every live cell with its fill level.
  app.get('/api/warehouses/:id/scene', (c) => reply(c, 'view', async (tx) => {
    const wh = (await tx.query('SELECT id, code, name, width_mm, length_mm, height_mm FROM warehouses WHERE id = $1', [c.req.param('id')])).rows[0];
    if (!wh) throw httpError(404, 'warehouse not found');
    const zones = (await tx.query('SELECT id, code, name, zone_type FROM zones WHERE warehouse_id = $1 ORDER BY code', [wh.id])).rows;
    const racks = (await tx.query(
      `SELECT r.id, r.row_no, r.pos_x_mm, r.pos_y_mm, r.pos_z_mm, r.rotation_deg, z.code AS zone_code, t.code AS template_code, t.rack_type
         FROM racks r JOIN layouts l ON l.id = r.layout_id AND l.status = 'published'
         JOIN zones z ON z.id = r.zone_id JOIN rack_templates t ON t.id = r.template_id
        WHERE l.warehouse_id = $1 ORDER BY z.code, r.row_no`, [wh.id])).rows;
    const areas = (await tx.query(
      `SELECT a.id, a.kind, a.name, z.code AS zone_code, a.pos_x_mm, a.pos_y_mm, a.width_mm, a.length_mm, a.height_mm
         FROM floor_areas a JOIN layouts l ON l.id = a.layout_id AND l.status = 'published'
         LEFT JOIN zones z ON z.id = a.zone_id WHERE l.warehouse_id = $1`, [wh.id])).rows;
    const locations = (await tx.query(
      `SELECT l.id, l.code, l.rack_id, l.status, l.zone_code, l.row_no, l.bay_no, l.level_no, l.local_x_mm, l.local_y_mm, l.local_z_mm, l.width_mm, l.depth_mm, l.height_mm,
              l.capacity_qty, l.capacity_uom, l.max_stack_layers, l.is_customized, o.occupancy, o.qty_in_capacity_uom, o.sku_count
         FROM locations l JOIN v_location_occupancy o ON o.location_id = l.id
        WHERE l.warehouse_id = $1 AND l.status NOT IN ('retired', 'split', 'merged') ORDER BY l.pick_sequence NULLS LAST, l.code`, [wh.id])).rows;
    // World placement is computed here, by the same library that made the cells, so the browser only draws.
    const rackById = new Map(racks.map((r) => [r.id, toRack(r)]));
    for (const l of locations) {
      const rack = rackById.get(l.rack_id);
      if (!rack) continue;
      l.center = toThree(locationCenter(rack, {
        localXMm: l.local_x_mm, localYMm: l.local_y_mm, localZMm: l.local_z_mm,
        widthMm: l.width_mm, depthMm: l.depth_mm, heightMm: l.height_mm,
      }));
      l.rotation_deg = rack.rotationDeg;
    }
    await fillUnknown(tx, locations);
    return { warehouse: wh, zones, racks, areas, locations: locations.filter((l) => l.center) };
  }));

  // X-Ray search: a location code, a SKU, a product name or a lot.
  app.get('/api/warehouses/:id/search', (c) => reply(c, 'view', async (tx) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length === 0) return [];
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return (await tx.query(
      `SELECT l.id AS location_id, l.code, p.sku, p.name, i.lot_no, i.expiry_date, i.stock_status, i.qty, p.base_uom
         FROM locations l
         LEFT JOIN inventory i ON i.location_id = l.id
         LEFT JOIN products p ON p.id = i.product_id
        WHERE l.warehouse_id = $1 AND l.status NOT IN ('retired', 'split', 'merged')
          AND (l.code ILIKE $2 OR p.sku ILIKE $2 OR p.name ILIKE $2 OR i.lot_no ILIKE $2)
        ORDER BY l.pick_sequence, l.code LIMIT 500`, [c.req.param('id'), like])).rows;
  }));

  app.get('/api/locations/:id', (c) => reply(c, 'view', async (tx) => {
    const loc = (await tx.query(
      `SELECT l.*, o.occupancy, o.qty_in_capacity_uom, p.code AS profile_code, p.name AS profile_name
         FROM locations l JOIN v_location_occupancy o ON o.location_id = l.id
         JOIN location_profiles p ON p.id = l.profile_id WHERE l.id = $1`, [c.req.param('id')])).rows[0];
    if (!loc) throw httpError(404, 'location not found');
    await fillUnknown(tx, [loc]);
    const stock = (await tx.query(
      `SELECT i.id, p.sku, p.name, p.base_uom, i.lot_no, i.expiry_date, i.stock_status, i.qty, i.qty_reserved, i.received_at, i.row_version AS version
         FROM inventory i JOIN products p ON p.id = i.product_id WHERE i.location_id = $1 ORDER BY i.received_at, i.expiry_date NULLS LAST`,
      [loc.id])).rows;
    const history = (await tx.query(
      `SELECT m.movement_type, p.sku, m.qty, m.uom, m.lot_no, m.ref_doc, m.from_status, m.to_status, m.created_at, a.reason, a.note,
              CASE WHEN m.to_location_id = $1 THEN 'in' ELSE 'out' END AS direction, o.warehouse AS other_warehouse, o.code AS other_code
         FROM stock_movements m JOIN products p ON p.id = m.product_id LEFT JOIN stock_adjustments a ON a.movement_id = m.id
         LEFT JOIN LATERAL ( -- the other end, when it is in another warehouse
           SELECT w.code AS warehouse, x.code FROM locations x JOIN warehouses w ON w.id = x.warehouse_id
            WHERE x.id IN (m.from_location_id, m.to_location_id) AND x.warehouse_id <> $2) o ON true
        WHERE m.from_location_id = $1 OR m.to_location_id = $1 ORDER BY m.created_at DESC LIMIT 20`, [loc.id, loc.warehouse_id])).rows;
    const reach = (await reachCells(tx, loc.warehouse_id, [loc.id])).get(loc.id);
    return { ...loc, stock, history, edits: await cellEdits(tx, loc), inFront: reach?.inFront ?? [], noWay: reach?.noWay ?? false };
  }));

  // ───────────── the product register (everyone looks, manager edits) ─────────────
  app.get('/api/products', (c) => reply(c, 'view', listProducts));
  app.post('/api/products', (c) => reply(c, 'products', async (tx, me) => createProduct(tx, await body(c), me.email)));
  app.put('/api/products/:id', (c) => reply(c, 'products', async (tx, me) => updateProduct(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.delete('/api/products/:id', (c) => reply(c, 'products', (tx, me) => deleteProduct(tx, uuidParam(c, 'id'), me.email)));
  // Called twice by the page: first to preview the file, then with save = true.
  app.post('/api/products/import', (c) => reply(c, 'products', async (tx, me) => importProducts(tx, await body(c), me.email)));

  // Receive, pick, transfer: everything goes through post_stock_movement().
  app.post('/api/movements', (c) => reply(c, 'receive pick transfer', async (tx, me) => {
    const b = await body<{
      warehouseId: string; type: 'receive' | 'pick' | 'transfer'; sku: string; qty: number; uom: string;
      fromCode?: string; toCode?: string; toWarehouseId?: string; lotNo?: string; expiryDate?: string; refDoc?: string;
    }>(c);
    if (!['receive', 'pick', 'transfer'].includes(b.type)) throw httpError(400, 'type ต้องเป็น receive / pick / transfer'); // an adjustment needs a reason: /adjust
    requireRight(me, [b.type], undefined);
    if (b.type === 'transfer') return transfer(tx, b.warehouseId, b, me.email);
    const product = (await tx.query('SELECT id, sku, lot_control, expiry_control FROM products WHERE sku = $1', [b.sku])).rows[0];
    if (!product) throw httpError(400, `ไม่พบสินค้า ${b.sku}`);
    if (b.type === 'receive') {
      requireTrace(product, b.lotNo, b.expiryDate);
      await lockArrivals(tx, b.warehouseId);
    }
    // KEY SHARE: the cell cannot be retired by a layout publish or template edit until this movement commits.
    const locId = async (code?: string) => {
      if (!code) return null;
      const row = (await tx.query(
        "SELECT id FROM locations WHERE warehouse_id = $1 AND code = upper($2) AND status <> 'retired' FOR KEY SHARE", [b.warehouseId, code.trim()])).rows[0];
      if (!row) throw httpError(400, `ไม่พบ Location ${code}`);
      return row.id as string;
    };
    const from = await locId(b.fromCode);
    const to = await locId(b.toCode);
    if (b.type === 'receive' && to) await assertFits(tx, await readGoods(tx, b), to);
    const id = (await tx.query(
      `SELECT post_stock_movement($1, $2, $3, $4, $5, $6, $7, $8, '', $9, NULL, 'good', 'good', $10, $11) AS id`,
      [b.warehouseId, b.type, product.id, b.qty, b.uom, from, to, b.lotNo ?? '', b.expiryDate || null, b.refDoc ?? null, me.email])).rows[0].id;
    return { id };
  }));

  // Pick a quantity and let FIFO choose the cells. Called twice by the page: the plan, then the same plan with save = true.
  app.post('/api/warehouses/:id/pick', (c) => reply(c, 'pick', async (tx, me) => pickFifo(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // What the Lot box of a pick order suggests.
  app.get('/api/warehouses/:id/lots', (c) => reply(c, 'pick orders', (tx) => listLots(tx, uuidParam(c, 'id'), c.req.query('sku') ?? '')));

  // ───────────── pick orders: several products, one walk, one confirmation ─────────────
  app.get('/api/warehouses/:id/orders', (c) => reply(c, 'pick orders', (tx) => listOrders(tx, uuidParam(c, 'id'))));
  app.post('/api/warehouses/:id/orders', (c) => reply(c, 'orders', async (tx, me) => createOrder(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.get('/api/warehouses/:id/orders/:orderId', (c) => reply(c, 'pick orders', (tx) => getOrder(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'))));
  app.put('/api/warehouses/:id/orders/:orderId', (c) => reply(c, 'orders', async (tx, me) => updateOrder(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/orders/:orderId', (c) => reply(c, 'orders', (tx, me) => cancelOrder(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), me.email)));
  // Called twice, like the single pick: the plan, then the same plan with save = true.
  app.post('/api/warehouses/:id/orders/:orderId/pick', (c) => reply(c, 'pick', async (tx, me) => pickOrder(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));

  app.put('/api/warehouses/:id/orders/:orderId/error', (c) => reply(c, 'pick orders ship', async (tx, me) => reportError(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));

  // What the 3D floor's heatmap needs besides the scene.
  app.get('/api/warehouses/:id/heat', (c) => reply(c, 'view', (tx) => getHeat(tx, uuidParam(c, 'id'), c.req.query())));
  app.get('/api/warehouses/:id/kpi', (c) => reply(c, 'kpi', (tx) => getKpi(tx, uuidParam(c, 'id'), c.req.query())));

  // Receive a quantity and let the system choose the cells. Called twice too: the plan, then the same plan with save = true.
  app.post('/api/warehouses/:id/putaway', (c) => reply(c, 'receive', async (tx, me) => putAway(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // ───────────── pick rounds: several orders walked together, one zone per person ─────────────
  app.get('/api/warehouses/:id/rounds', (c) => reply(c, 'pick orders', (tx) => listRounds(tx, uuidParam(c, 'id'))));
  // Called twice: which zones and cells these orders come to, then the same plan with save = true reserves the goods.
  app.post('/api/warehouses/:id/rounds', (c) => reply(c, 'pick', async (tx, me) => createRound(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/rounds/:roundId', (c) => reply(c, 'pick', (tx, me) => cancelRound(tx, uuidParam(c, 'id'), uuidParam(c, 'roundId'), me.email)));
  const zonePath = '/api/warehouses/:id/rounds/:roundId/zones/:zone';
  const zoneOf = (c: Context) => [uuidParam(c, 'id'), uuidParam(c, 'roundId'), c.req.param('zone') ?? ''] as const;
  app.get(zonePath, (c) => reply(c, 'pick', (tx, me) => getZoneWalk(tx, ...zoneOf(c), me.email)));
  app.post(`${zonePath}/take`, (c) => reply(c, 'pick', (tx, me) => takeZone(tx, ...zoneOf(c), me.email)));
  app.post(`${zonePath}/pick`, (c) => reply(c, 'pick', async (tx, me) => pickZone(tx, ...zoneOf(c), await body(c), me.email)));
  app.post(`${zonePath}/missing`, (c) => reply(c, 'pick', async (tx, me) => reportMissing(tx, ...zoneOf(c), await body(c), me.email)));

  // ───────────── packing and shipping: picked order → packages → a carrier takes them ─────────────
  app.get('/api/warehouses/:id/shipping', (c) => reply(c, 'ship ship_manage', (tx) => listShipping(tx, uuidParam(c, 'id'))));
  const packing = '/api/warehouses/:id/packings/:orderId';
  app.get(packing, (c) => reply(c, 'ship', (tx) => getPacking(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'))));
  app.put(packing, (c) => reply(c, 'ship', async (tx, me) => savePacking(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  app.post(`${packing}/reopen`, (c) => reply(c, 'ship', async (tx, me) => reopenPacking(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  app.post(`${packing}/skip`, (c) => reply(c, 'ship', async (tx, me) => skipShipping(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  app.post('/api/warehouses/:id/shipments', (c) => reply(c, 'ship', async (tx, me) => createShipment(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.get('/api/warehouses/:id/shipments/:shipmentId', (c) => reply(c, 'ship ship_manage', (tx) => getShipment(tx, uuidParam(c, 'id'), uuidParam(c, 'shipmentId'))));
  app.put('/api/warehouses/:id/shipments/:shipmentId', (c) => reply(c, 'ship', async (tx, me) => updateShipment(tx, uuidParam(c, 'id'), uuidParam(c, 'shipmentId'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/shipments/:shipmentId', (c) => reply(c, 'ship_manage', (tx, me) => cancelShipment(tx, uuidParam(c, 'id'), uuidParam(c, 'shipmentId'), me.email)));
  app.get('/api/carriers', (c) => reply(c, 'ship ship_manage', listCarriers));
  app.post('/api/carriers', (c) => reply(c, 'ship_manage', async (tx, me) => createCarrier(tx, await body(c), me.email)));
  app.put('/api/carriers/:id', (c) => reply(c, 'ship_manage', async (tx, me) => updateCarrier(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // ───────────── purchase orders: written (manager) → received, one delivery at a time (operator) ─────────────
  app.get('/api/warehouses/:id/purchases', (c) => reply(c, 'receive purchases', (tx) => listPurchases(tx, uuidParam(c, 'id'))));
  app.post('/api/warehouses/:id/purchases', (c) => reply(c, 'purchases', async (tx, me) => createPurchase(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.get('/api/warehouses/:id/purchases/:orderId', (c) => reply(c, 'receive purchases', (tx) => getPurchase(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'))));
  app.put('/api/warehouses/:id/purchases/:orderId', (c) => reply(c, 'purchases', async (tx, me) => updatePurchase(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/purchases/:orderId', (c) => reply(c, 'purchases', (tx, me) => cancelPurchase(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), me.email)));
  app.post('/api/warehouses/:id/purchases/:orderId/close', (c) => reply(c, 'purchases', async (tx, me) => closePurchase(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  // Called twice: the plan, then the same plan with save = true.
  app.post('/api/warehouses/:id/purchases/:orderId/receive', (c) => reply(c, 'receive', async (tx, me) => receivePurchase(tx, uuidParam(c, 'id'), uuidParam(c, 'orderId'), await body(c), me.email)));
  // Goods nobody may pick, and what QC decides about them.
  app.get('/api/warehouses/:id/quality', (c) => reply(c, 'receive quality', (tx) => listHeld(tx, uuidParam(c, 'id'))));
  app.post('/api/warehouses/:id/quality', (c) => reply(c, 'quality', async (tx, me) => decide(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // Everything out of these cells and into others, in one go: clears the way for deleting cells from the layout.
  app.post('/api/warehouses/:id/empty-cells', (c) => reply(c, 'transfer', async (tx, me) =>
    emptyCells(tx, uuidParam(c, 'id'), (await body<{ moves?: CellMove[] }>(c)).moves, me.email)));

  // ───────────── opening stock: import (manager) → count on the floor (operator) → confirm (manager) ─────────────
  app.get('/api/warehouses/:id/opening', (c) => reply(c, 'count count_manage', (tx) => getOpening(tx, uuidParam(c, 'id'))));
  // Called twice by the page, like the product import: preview, then save = true.
  app.post('/api/warehouses/:id/opening/import', (c) => reply(c, 'count_manage', async (tx, me) => importOpening(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.post('/api/warehouses/:id/opening/lines', (c) => reply(c, 'count', async (tx, me) => addFoundLine(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.put('/api/warehouses/:id/opening/counts', (c) => reply(c, 'count', async (tx, me) => saveCounts(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/opening/lines/:lineId', (c) => reply(c, 'count_manage', (tx, me) => removeLine(tx, uuidParam(c, 'id'), uuidParam(c, 'lineId'), me.email)));
  app.post('/api/warehouses/:id/opening/confirm', (c) => reply(c, 'count_manage', async (tx, me) => confirmOpening(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/opening', (c) => reply(c, 'count_manage', (tx, me) => cancelOpening(tx, uuidParam(c, 'id'), me.email)));

  // ───────────── cycle counts: some cells (manager) → count on the floor (operator) → close (manager) ─────────────
  app.get('/api/warehouses/:id/counts', (c) => reply(c, 'count count_manage', (tx) => listCounts(tx, uuidParam(c, 'id'))));
  app.get('/api/warehouses/:id/counts/suggest', (c) => reply(c, 'count_manage', (tx) => suggestCells(tx, uuidParam(c, 'id'), c.req.query())));
  app.post('/api/warehouses/:id/counts', (c) => reply(c, 'count_manage', async (tx, me) => createCount(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.get('/api/warehouses/:id/counts/:countId', (c) => reply(c, 'count count_manage', (tx, me) =>
    getCount(tx, uuidParam(c, 'id'), uuidParam(c, 'countId'), { withLines: may(me, 'count_manage') })));
  app.delete('/api/warehouses/:id/counts/:countId', (c) => reply(c, 'count_manage', (tx, me) => cancelCount(tx, uuidParam(c, 'id'), uuidParam(c, 'countId'), me.email)));
  app.post('/api/warehouses/:id/counts/:countId/close', (c) => reply(c, 'count_manage', async (tx, me) => closeCount(tx, uuidParam(c, 'id'), uuidParam(c, 'countId'), await body(c), me.email)));
  app.get('/api/warehouses/:id/counts/:countId/cells/:cellId', (c) => reply(c, 'count', (tx) => openCell(tx, uuidParam(c, 'id'), uuidParam(c, 'countId'), uuidParam(c, 'cellId'))));
  app.put('/api/warehouses/:id/counts/:countId/cells/:cellId', (c) => reply(c, 'count', async (tx, me) =>
    countCell(tx, uuidParam(c, 'id'), uuidParam(c, 'countId'), uuidParam(c, 'cellId'), await body(c), me.email)));
  app.post('/api/warehouses/:id/counts/:countId/cells/:cellId/recount', (c) => reply(c, 'count_manage', (tx, me) =>
    askRecount(tx, uuidParam(c, 'id'), uuidParam(c, 'countId'), uuidParam(c, 'cellId'), me.email)));
  // One balance set right without a count, always with a reason.
  app.post('/api/warehouses/:id/adjust', (c) => reply(c, 'adjust', async (tx, me) => adjustBalance(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // ───────────── RFID: what the antennas read against what the system says; stock only changes through a count ─────────────
  app.get('/api/warehouses/:id/rfid', (c) => reply(c, 'rfid', (tx) => getRfid(tx, uuidParam(c, 'id'))));
  app.get('/api/warehouses/:id/rfid/rounds/:roundId', (c) => reply(c, 'rfid', (tx) => getRound(tx, uuidParam(c, 'id'), uuidParam(c, 'roundId'))));
  app.post('/api/warehouses/:id/rfid/readers', (c) => reply(c, 'rfid', async (tx, me) => saveReader(tx, uuidParam(c, 'id'), null, await body(c), me.email)));
  const reader = '/api/warehouses/:id/rfid/readers/:readerId';
  app.put(reader, (c) => reply(c, 'rfid', async (tx, me) => saveReader(tx, uuidParam(c, 'id'), uuidParam(c, 'readerId'), await body(c), me.email)));
  app.delete(reader, (c) => reply(c, 'rfid', (tx, me) => deleteReader(tx, uuidParam(c, 'id'), uuidParam(c, 'readerId'), me.email)));
  // Tags belong to the company, not to a warehouse: their goods move between them.
  app.get('/api/rfid/tags', (c) => reply(c, 'rfid', (tx) => listTags(tx, c.req.query())));
  app.post('/api/rfid/tags', (c) => reply(c, 'rfid', async (tx, me) => registerTags(tx, await body(c), me.email)));
  app.post('/api/rfid/tags/remove', (c) => reply(c, 'rfid', async (tx, me) => removeTags(tx, await body(c), me.email)));

  // ───────────── when the system is down: the warehouse as one document, and who last took it out ─────────────
  app.get('/api/warehouses/:id/backup', (c) => reply(c, 'view', (tx, me) =>
    getBackup(tx, uuidParam(c, 'id'), { withOrders: may(me, 'orders', 'pick') })));
  app.post('/api/warehouses/:id/backup/exported', (c) => reply(c, 'view', async (tx, me) => recordExport(tx, uuidParam(c, 'id'), await body(c), me.email)));

  app.get('/api/templates', (c) => reply(c, 'view', async (tx) =>
    (await tx.query(
      `SELECT t.*, (SELECT count(*) FROM racks r JOIN layouts l ON l.id = r.layout_id AND l.status = 'published'
                     WHERE r.template_id = t.id)::int AS rack_count
         FROM rack_templates t ORDER BY t.code`)).rows));

  app.post('/api/templates', (c) => reply(c, 'layout', async (tx, me) => createTemplate(tx, await body(c), me.email)));
  app.delete('/api/templates/:id', (c) => reply(c, 'layout', (tx, me) => deleteTemplate(tx, uuidParam(c, 'id'), me.email)));

  // Template edits apply at once (พี่ต้อย's decision): every placed rack regenerates in the same transaction,
  // unless a cell holding stock would disappear — then nothing changes and the conflicts come back.
  app.put('/api/templates/:id', (c) => reply(c, 'layout', async (tx, me) => {
      await lockStructure(tx);
      const before = (await tx.query('SELECT * FROM rack_templates WHERE id = $1 FOR UPDATE', [c.req.param('id')])).rows[0];
      if (!before) throw httpError(404, 'template not found');
      if (before.tenant_id === null) throw httpError(403, 'built-in templates are read-only: copy it first');
      const b = await body<{ bayWidthsMm?: number[]; levelHeightsMm?: number[]; depthMm?: number; positionsPerCell?: number; rows?: number; rowGapMm?: number }>(c);
      const template = toTemplate(before);
      if (b.bayWidthsMm) { template.bayWidthsMm = b.bayWidthsMm; template.bays = b.bayWidthsMm.length; }
      if (b.levelHeightsMm) { template.levelHeightsMm = b.levelHeightsMm; template.levels = b.levelHeightsMm.length; }
      if (b.depthMm) template.depthMm = b.depthMm;
      if (b.positionsPerCell) template.positionsPerCell = b.positionsPerCell;
      template.rows = b.rows ?? template.rows;
      template.rowGapMm = b.rowGapMm ?? template.rowGapMm;
      assertRows(template.rackType, template.rows, template.rowGapMm);
      try { assertTemplate(template); } catch (e) { throw httpError(400, (e as Error).message); }

      const knownErrors = await publishedErrors(tx, template.id);
      await tx.query(
        `UPDATE rack_templates SET bays = $2, levels = $3, bay_widths_mm = $4, level_heights_mm = $5, depth_mm = $6,
                positions_per_cell = $7, rows = $8, row_gap_mm = $9, version = version + 1 WHERE id = $1`,
        [template.id, template.bays, template.levels, template.bayWidthsMm, template.levelHeightsMm, template.depthMm, template.positionsPerCell, template.rows, template.rowGapMm]);
      // A block that grows a row may run into its neighbour, or take its row number: say where, change nothing.
      const newErrors = [...await publishedErrors(tx, template.id)].filter(([key]) => !knownErrors.has(key)).map(([, text]) => text);
      if (newErrors.length > 0) {
        throw httpError(409, `ขนาดใหม่ใช้กับผังที่เผยแพร่อยู่ไม่ได้ ${newErrors.slice(0, 3).join(' · ')}${newErrors.length > 3 ? ` และอีก ${newErrors.length - 3} จุด` : ''} ขยับโครงในหน้าวางผัง 2D ก่อน`);
      }

      const racks = (await tx.query(
        `SELECT r.*, z.code AS zone_code, l.warehouse_id FROM racks r JOIN zones z ON z.id = r.zone_id
           JOIN layouts l ON l.id = r.layout_id AND l.status = 'published' WHERE r.template_id = $1`, [template.id])).rows;
      const profiles = await loadProfiles(tx);
      const summary = { racks: racks.length, created: 0, updated: 0, retired: 0, unchanged: 0 };

      for (const r of racks) {
        const desired = generateLocations({ template, rack: toRack(r), zoneCode: r.zone_code, profiles });
        const plan = planRegeneration(await lockStoredLocations(tx, { rackIds: [r.id] }), desired);
        if (!plan.ok) {
          throw httpError(409, 'มีช่องที่ยังมีสินค้าและจะหายไป ย้ายสินค้าออกก่อน', plan.conflicts.map((c) => ({ code: c.code, stockQty: c.stockQty })));
        }
        await applyPlan(tx, r.warehouse_id, plan);
        summary.created += plan.create.length; summary.updated += plan.update.length;
        summary.retired += plan.retire.length; summary.unchanged += plan.unchanged;
      }
      await audit(tx, 'rack_template', template.id, 'edit', toTemplate(before), template, me.email);
      return summary;
    }));

  // ───────────── 2D Layout Editor (manager) ─────────────
  // The draft is one document: saved whole, checked on every save, and turned into cells only by publish.
  app.get('/api/warehouses/:id/layout', (c) => reply(c, 'layout', (tx) => loadEditor(tx, uuidParam(c, 'id'))));
  app.put('/api/warehouses/:id/layout/draft', (c) => reply(c, 'layout', async (tx, me) => saveDraft(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.delete('/api/warehouses/:id/layout/draft', (c) => reply(c, 'layout', (tx, me) => discardDraft(tx, uuidParam(c, 'id'), me.email)));
  app.post('/api/warehouses/:id/layout/publish', (c) => reply(c, 'layout', async (tx, me) =>
    publishDraft(tx, uuidParam(c, 'id'), (await body<{ revision?: number }>(c)).revision, me.email)));
  app.post('/api/warehouses/:id/zones', (c) => reply(c, 'layout', async (tx, me) => addZone(tx, uuidParam(c, 'id'), await body(c), me.email)));

  // ───────────── site edits: size, capacity, split, merge, and back again (manager) ─────────────
  // What cells of these sizes hold of a product. Only arithmetic: saving a capacity is up to the person.
  app.post('/api/capacity', (c) => reply(c, 'layout', async (tx) => calculateCapacity(tx, await body(c))));
  app.get('/api/locations/:id/edit', (c) => reply(c, 'layout', (tx) => editChoices(tx, uuidParam(c, 'id'))));
  // With preview = true, these two answer what the new sizes hold and change nothing.
  app.patch('/api/locations/:id', (c) => reply(c, 'layout', async (tx, me) => editCell(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.post('/api/locations/:id/split', (c) => reply(c, 'layout', async (tx, me) => splitCell(tx, uuidParam(c, 'id'), await body(c), me.email)));
  app.post('/api/locations/:id/restore', (c) => reply(c, 'layout', (tx, me) => restoreCell(tx, uuidParam(c, 'id'), me.email)));
  app.post('/api/locations/merge', (c) => reply(c, 'layout', async (tx, me) => mergeCells(tx, await body(c), me.email)));
  // Where a label leads whose cell was split or merged since it was printed.
  app.get('/api/warehouses/:id/moved', (c) => reply(c, 'view', (tx) => cellsNow(tx, uuidParam(c, 'id'), c.req.query('code') ?? '')));

  // ───────────── who changed what (manager; who may use the company: admin) ─────────────
  const withPeople = (me: Login) => ({ withPeople: may(me, 'people') });
  app.get('/api/history', (c) => reply(c, 'history', (tx, me) => listHistory(tx, c.req.query(), withPeople(me))));
  app.get('/api/history/event', (c) => reply(c, 'history', (tx, me) => getEvent(tx, c.req.query(), withPeople(me))));

  // ───────────── the company's people (admin) ─────────────
  app.get('/api/members', (c) => reply(c, 'people', async (tx) => (await tx.query('SELECT * FROM company_members()')).rows));

  const member = async (tx: Tx, key: 'email' | 'user_id', value: string) =>
    (await tx.query(`SELECT email, display_name AS "displayName", role, allow, deny FROM company_members() WHERE ${key} = $1`, [value])).rows[0] ?? null;

  // Add someone by email, change their role, or tick their own rights (same call: the email is the key).
  // `rights` is everything they should be able to do; left out, they follow their role, or keep their ticks if it stays the same.
  app.put('/api/members', (c) => reply(c, 'people', async (tx, me) => {
    const b = await body<{ email?: string; role?: string; displayName?: string; rights?: string[] }>(c);
    const email = (b.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw httpError(400, 'อีเมลไม่ถูกต้อง');
    if (!ROLES.includes(b.role as Role)) throw httpError(400, `role ต้องเป็น ${ROLES.join(' / ')}`);
    if (b.rights !== undefined && !(Array.isArray(b.rights) && b.rights.every((r) => RIGHTS.some((x) => x.id === r)))) throw httpError(400, 'มีสิทธิ์ที่ระบบไม่รู้จัก โหลดหน้าใหม่');
    if (b.rights?.includes('people') && b.role !== 'admin') throw httpError(400, 'จัดการผู้ใช้และสิทธิ์ได้เฉพาะผู้ดูแลระบบ เปลี่ยนบทบาทแทน');
    const own = b.rights ? differences(b.role as Role, b.rights) : { allow: null, deny: null };
    const before = await member(tx, 'email', email);
    const id = (await tx.query('SELECT set_company_member($1, $2, $3, $4, $5) AS id', [email, b.role, b.displayName ?? null, own.allow, own.deny])).rows[0].id;
    await audit(tx, 'membership', id, 'set', before, await member(tx, 'email', email), me.email);
    return { id };
  }));

  app.delete('/api/members/:userId', (c) => reply(c, 'people', async (tx, me) => {
    const id = c.req.param('userId');
    if (!UUID_RE.test(id)) throw httpError(400, 'bad user id');
    const before = await member(tx, 'user_id', id);
    if (!before) throw httpError(404, 'ไม่พบผู้ใช้นี้ในบริษัท');
    await tx.query('SELECT remove_company_member($1)', [id]);
    await audit(tx, 'membership', id, 'remove', before, null, me.email);
    return { ok: true };
  }));

  // ───────────── outside systems: their keys (admin), and what they call with them ─────────────
  app.get('/api/keys', (c) => reply(c, 'people', listKeys));
  app.post('/api/keys', (c) => reply(c, 'people', async (tx, me) => createKey(tx, await body(c), me.email)));
  app.delete('/api/keys/:id', (c) => reply(c, 'people', (tx, me) => revokeKey(tx, uuidParam(c, 'id'), me.email)));
  addPublicApi(app, connectFor, withinLimit);

  // ───────────── files an ERP drops in a folder: what came, what was refused, and what they must look like (admin) ─────────────
  app.get('/api/files', (c) => reply(c, 'files', (tx, me) => listFiles(tx, me.userId!)));
  // The same as the program at the customer's side does, by hand.
  app.post('/api/files', (c) => reply(c, 'files', async (tx, me) => receiveFile(tx, await fileOf(c), { actor: me.email, rights: me.company!.rights })));
  app.get('/api/files/:id', (c) => reply(c, 'files', (tx, me) => getFile(tx, uuidParam(c, 'id'), me.userId!)));
  // By hand, for people who export from SAP themselves: which plant is which warehouse; then twice, a look and save = true.
  app.get('/api/import/sap', (c) => reply(c, 'products purchases orders', importOptions));
  app.post('/api/import/sap', (c) => reply(c, 'products purchases orders', async (tx, me) => importByHand(tx, await body(c), { actor: me.email, rights: me.company!.rights })));
  app.get('/api/file-settings', (c) => reply(c, 'files people', getSettings));
  app.put('/api/file-settings', (c) => reply(c, 'people', async (tx, me) => saveSettings(tx, await body(c), me.email)));

  // ───────────── the bell: refused files, and what is wrong with the stock ─────────────
  app.get('/api/notifications', (c) => reply(c, 'files alerts', readBell));
  app.post('/api/notifications/seen', (c) => reply(c, 'files alerts', async (tx, me) => markBell(tx, await body(c), me)));
  app.get('/api/alerts', (c) => reply(c, 'alerts', (tx, me) => listAlerts(tx, me.userId!)));
  app.put('/api/alert-settings', (c) => reply(c, 'products', async (tx, me) => saveAlertSettings(tx, await body(c), me.email)));

  // ───────────── companies (platform admin) ─────────────
  const platformAdmin = async (c: Context, work: (tx: Tx, login: Login) => Promise<unknown>) => {
    const email = await identify(c);
    return c.json(await withLogin(connectFor(c), email, undefined, (tx, login) => {
      if (!login.isPlatformAdmin) throw httpError(403, 'ต้องเป็นผู้ดูแลแพลตฟอร์ม');
      return work(tx, login);
    }) as any);
  };
  app.get('/api/companies', (c) => platformAdmin(c, async (tx) => (await tx.query('SELECT * FROM all_companies()')).rows));
  app.post('/api/companies', (c) => platformAdmin(c, async (tx, me) => {
    const b = await body<{ code?: string; name?: string; adminEmail?: string }>(c);
    const code = (b.code ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,20}$/.test(code)) throw httpError(400, 'รหัสบริษัท 2-20 ตัว (A-Z, 0-9, - _)');
    if (!(b.name ?? '').trim()) throw httpError(400, 'ใส่ชื่อบริษัท');
    const adminEmail = (b.adminEmail ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(adminEmail)) throw httpError(400, 'อีเมลผู้ดูแลไม่ถูกต้อง');
    const { id } = (await tx.query('SELECT create_company($1, $2, $3) AS id', [code, b.name, adminEmail])).rows[0];
    await tx.query("SELECT set_config('app.tenant_id', $1, true)", [id]); // the first line of the new company's own history
    await audit(tx, 'company', id, 'create', null, { code, name: b.name!.trim(), adminEmail }, me.email);
    return { id };
  }));

  return app;
}
