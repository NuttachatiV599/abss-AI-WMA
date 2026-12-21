import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  generateLocations, planRegeneration, splitLocation, mergeLocations, resizeLocation, SiteEditError, assertTemplate,
  locationCenter, toThree,
} from '../../../packages/location-core/src/index.ts';
import { withTenant, type Tx } from './db.ts';
import {
  loadProfiles, toTemplate, toRack, loadStoredLocations, loadStoredLocation, insertLocation, updateLocation, audit,
} from './rows.ts';

const DEMO_TENANT = '00000000-0000-4000-8000-000000000001';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Until login exists, the tenant comes from a header (dev default: the pilot tenant). */
function tenantOf(req: FastifyRequest): string {
  const h = req.headers['x-tenant-id'];
  const id = typeof h === 'string' ? h : DEMO_TENANT;
  if (!UUID_RE.test(id)) throw httpError(400, 'x-tenant-id must be a UUID');
  return id;
}

export function httpError(statusCode: number, message: string, details?: unknown) {
  return Object.assign(new Error(message), { statusCode, details });
}

export async function routes(app: FastifyInstance) {
  const db = <T>(req: FastifyRequest, work: (tx: Tx) => Promise<T>) => withTenant(tenantOf(req), work);

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/warehouses', (req) => db(req, async (tx) =>
    (await tx.query('SELECT id, code, name, width_mm, length_mm, height_mm, track_handling_units FROM warehouses ORDER BY code')).rows));

  // Everything the 3D twin needs in one call: the published layout's racks and every live cell with its fill level.
  app.get<{ Params: { id: string } }>('/api/warehouses/:id/scene', (req) => db(req, async (tx) => {
    const wh = (await tx.query('SELECT id, code, name, width_mm, length_mm, height_mm FROM warehouses WHERE id = $1', [req.params.id])).rows[0];
    if (!wh) throw httpError(404, 'warehouse not found');
    const zones = (await tx.query('SELECT id, code, name, zone_type FROM zones WHERE warehouse_id = $1 ORDER BY code', [wh.id])).rows;
    const racks = (await tx.query(
      `SELECT r.id, r.row_no, r.pos_x_mm, r.pos_y_mm, r.pos_z_mm, r.rotation_deg, z.code AS zone_code, t.code AS template_code, t.rack_type
         FROM racks r JOIN layouts l ON l.id = r.layout_id AND l.status = 'published'
         JOIN zones z ON z.id = r.zone_id JOIN rack_templates t ON t.id = r.template_id
        WHERE l.warehouse_id = $1 ORDER BY z.code, r.row_no`, [wh.id])).rows;
    const locations = (await tx.query(
      `SELECT l.id, l.code, l.rack_id, l.status, l.local_x_mm, l.local_y_mm, l.local_z_mm, l.width_mm, l.depth_mm, l.height_mm,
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
    return { warehouse: wh, zones, racks, locations: locations.filter((l) => l.center) };
  }));

  // X-Ray search: a location code, a SKU, a product name or a lot.
  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/warehouses/:id/search', (req) => db(req, async (tx) => {
    const q = (req.query.q ?? '').trim();
    if (q.length === 0) return [];
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return (await tx.query(
      `SELECT l.id AS location_id, l.code, p.sku, p.name, i.lot_no, i.expiry_date, i.qty, p.base_uom
         FROM locations l
         LEFT JOIN inventory i ON i.location_id = l.id
         LEFT JOIN products p ON p.id = i.product_id
        WHERE l.warehouse_id = $1 AND l.status NOT IN ('retired', 'split', 'merged')
          AND (l.code ILIKE $2 OR p.sku ILIKE $2 OR p.name ILIKE $2 OR i.lot_no ILIKE $2)
        ORDER BY l.pick_sequence, l.code LIMIT 500`, [req.params.id, like])).rows;
  }));

  app.get<{ Params: { id: string } }>('/api/locations/:id', (req) => db(req, async (tx) => {
    const loc = (await tx.query(
      `SELECT l.*, o.occupancy, o.qty_in_capacity_uom, p.code AS profile_code, p.name AS profile_name
         FROM locations l JOIN v_location_occupancy o ON o.location_id = l.id
         JOIN location_profiles p ON p.id = l.profile_id WHERE l.id = $1`, [req.params.id])).rows[0];
    if (!loc) throw httpError(404, 'location not found');
    const stock = (await tx.query(
      `SELECT i.id, p.sku, p.name, p.base_uom, i.lot_no, i.expiry_date, i.stock_status, i.qty, i.qty_reserved, i.received_at
         FROM inventory i JOIN products p ON p.id = i.product_id WHERE i.location_id = $1 ORDER BY i.expiry_date NULLS LAST, i.received_at`,
      [loc.id])).rows;
    const history = (await tx.query(
      `SELECT m.movement_type, p.sku, m.qty, m.uom, m.lot_no, m.ref_doc, m.created_at,
              CASE WHEN m.to_location_id = $1 THEN 'in' ELSE 'out' END AS direction
         FROM stock_movements m JOIN products p ON p.id = m.product_id
        WHERE m.from_location_id = $1 OR m.to_location_id = $1 ORDER BY m.created_at DESC LIMIT 20`, [loc.id])).rows;
    return { ...loc, stock, history };
  }));

  app.get('/api/products', (req) => db(req, async (tx) =>
    (await tx.query(
      `SELECT p.id, p.sku, p.name, p.base_uom, coalesce(json_agg(u.uom) FILTER (WHERE u.uom IS NOT NULL), '[]') AS uoms
         FROM products p LEFT JOIN product_uoms u ON u.product_id = p.id GROUP BY p.id ORDER BY p.sku`)).rows));

  // Receive, pick, transfer: everything goes through post_stock_movement().
  app.post<{ Body: {
    warehouseId: string; type: 'receive' | 'pick' | 'transfer' | 'adjust'; sku: string; qty: number; uom: string;
    fromCode?: string; toCode?: string; lotNo?: string; expiryDate?: string; refDoc?: string;
  } }>('/api/movements', (req) => db(req, async (tx) => {
    const b = req.body;
    const product = (await tx.query('SELECT id FROM products WHERE sku = $1', [b.sku])).rows[0];
    if (!product) throw httpError(400, `ไม่พบสินค้า ${b.sku}`);
    const locId = async (code?: string) => {
      if (!code) return null;
      const row = (await tx.query(
        "SELECT id FROM locations WHERE warehouse_id = $1 AND code = upper($2) AND status <> 'retired'", [b.warehouseId, code.trim()])).rows[0];
      if (!row) throw httpError(400, `ไม่พบ Location ${code}`);
      return row.id as string;
    };
    const from = await locId(b.fromCode);
    const to = await locId(b.toCode);
    const id = (await tx.query(
      `SELECT post_stock_movement($1, $2, $3, $4, $5, $6, $7, $8, '', $9, NULL, 'good', 'good', $10, 'web') AS id`,
      [b.warehouseId, b.type, product.id, b.qty, b.uom, from, to, b.lotNo ?? '', b.expiryDate || null, b.refDoc ?? null])).rows[0].id;
    return { id };
  }));

  app.get('/api/templates', (req) => db(req, async (tx) =>
    (await tx.query(
      `SELECT t.*, (SELECT count(*) FROM racks r JOIN layouts l ON l.id = r.layout_id AND l.status = 'published'
                     WHERE r.template_id = t.id)::int AS rack_count
         FROM rack_templates t ORDER BY t.code`)).rows));

  // Template edits apply at once (พี่ต้อย's decision): every placed rack regenerates in the same transaction,
  // unless a cell holding stock would disappear — then nothing changes and the conflicts come back.
  app.put<{ Params: { id: string }; Body: { bayWidthsMm?: number[]; levelHeightsMm?: number[]; depthMm?: number; positionsPerCell?: number } }>(
    '/api/templates/:id', (req) => db(req, async (tx) => {
      const before = (await tx.query('SELECT * FROM rack_templates WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!before) throw httpError(404, 'template not found');
      if (before.tenant_id === null) throw httpError(403, 'built-in templates are read-only: copy it first');
      const b = req.body;
      const template = toTemplate(before);
      if (b.bayWidthsMm) { template.bayWidthsMm = b.bayWidthsMm; template.bays = b.bayWidthsMm.length; }
      if (b.levelHeightsMm) { template.levelHeightsMm = b.levelHeightsMm; template.levels = b.levelHeightsMm.length; }
      if (b.depthMm) template.depthMm = b.depthMm;
      if (b.positionsPerCell) template.positionsPerCell = b.positionsPerCell;
      try { assertTemplate(template); } catch (e) { throw httpError(400, (e as Error).message); }

      await tx.query(
        `UPDATE rack_templates SET bays = $2, levels = $3, bay_widths_mm = $4, level_heights_mm = $5, depth_mm = $6,
                positions_per_cell = $7, version = version + 1 WHERE id = $1`,
        [template.id, template.bays, template.levels, template.bayWidthsMm, template.levelHeightsMm, template.depthMm, template.positionsPerCell]);

      const racks = (await tx.query(
        `SELECT r.*, z.code AS zone_code, l.warehouse_id FROM racks r JOIN zones z ON z.id = r.zone_id
           JOIN layouts l ON l.id = r.layout_id AND l.status = 'published' WHERE r.template_id = $1`, [template.id])).rows;
      const profiles = await loadProfiles(tx);
      const summary = { racks: racks.length, created: 0, updated: 0, retired: 0, unchanged: 0 };

      for (const r of racks) {
        const desired = generateLocations({ template, rack: toRack(r), zoneCode: r.zone_code, profiles });
        const plan = planRegeneration(await loadStoredLocations(tx, [r.id]), desired);
        if (!plan.ok) {
          throw httpError(409, 'มีช่องที่ยังมีสินค้าและจะหายไป ย้ายสินค้าออกก่อน', plan.conflicts.map((c) => ({ code: c.code, stockQty: c.stockQty })));
        }
        for (const spec of plan.create) await insertLocation(tx, r.warehouse_id, spec);
        for (const u of plan.update) await updateLocation(tx, u.id, u.changes);
        for (const loc of plan.retire) await updateLocation(tx, loc.id, { status: 'retired', rackId: null });
        summary.created += plan.create.length; summary.updated += plan.update.length;
        summary.retired += plan.retire.length; summary.unchanged += plan.unchanged;
      }
      await audit(tx, 'rack_template', template.id, 'edit', toTemplate(before), template);
      return summary;
    }));

  // Site edits on one cell.
  app.patch<{ Params: { id: string }; Body: { capacityQty?: number; widthMm?: number; depthMm?: number; status?: 'active' | 'blocked' } }>(
    '/api/locations/:id', (req) => db(req, async (tx) => {
      const loc = await loadStoredLocation(tx, req.params.id);
      if (!loc) throw httpError(404, 'location not found');
      const { status, ...size } = req.body;
      if (status) {
        if (!['active', 'blocked'].includes(status) || !['active', 'blocked'].includes(loc.status)) throw httpError(409, `เปลี่ยนสถานะ ${loc.code} ไม่ได้`);
        await updateLocation(tx, loc.id, { status });
      }
      if (Object.keys(size).length > 0) {
        const { changes } = siteEdit(() => resizeLocation(loc, size));
        await updateLocation(tx, loc.id, changes);
      }
      await audit(tx, 'location', loc.id, 'edit', loc, req.body);
      return { ok: true };
    }));

  app.post<{ Params: { id: string }; Body: { count: number; axis?: 'width' | 'depth' } }>('/api/locations/:id/split', (req) => db(req, async (tx) => {
    const loc = await loadStoredLocation(tx, req.params.id);
    if (!loc) throw httpError(404, 'location not found');
    const { parent, children } = siteEdit(() => splitLocation(loc, req.body.count, req.body.axis));
    const wh = (await tx.query('SELECT warehouse_id FROM locations WHERE id = $1', [loc.id])).rows[0].warehouse_id;
    await updateLocation(tx, parent.id, parent.changes);
    const ids = [];
    for (const c of children) ids.push(await insertLocation(tx, wh, c));
    await audit(tx, 'location', loc.id, 'split', loc, children.map((c) => c.code));
    return { codes: children.map((c) => c.code), ids };
  }));

  app.post<{ Body: { a: string; b: string } }>('/api/locations/merge', (req) => db(req, async (tx) => {
    const [a, b] = await Promise.all([loadStoredLocation(tx, req.body.a), loadStoredLocation(tx, req.body.b)]);
    if (!a || !b) throw httpError(404, 'location not found');
    const { keep, absorbed } = siteEdit(() => mergeLocations(a, b));
    await updateLocation(tx, keep.id, keep.changes);
    await updateLocation(tx, absorbed.id, absorbed.changes);
    await audit(tx, 'location', keep.id, 'merge', [a.code, b.code], keep.changes);
    return { keptId: keep.id };
  }));
}

function siteEdit<T>(edit: () => T): T {
  try {
    return edit();
  } catch (e) {
    if (e instanceof SiteEditError) throw httpError(409, e.message);
    throw e;
  }
}
