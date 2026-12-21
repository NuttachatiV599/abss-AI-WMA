-- Integration test against a seeded database (node scripts/seed-demo.ts | psql).
-- Runs as the API role awm_app, inside a transaction that is rolled back: the seed is left untouched.
\set ON_ERROR_STOP 1
BEGIN;
SET search_path = awm, public;
SET LOCAL ROLE awm_app;

CREATE TEMP TABLE IF NOT EXISTS t (k text PRIMARY KEY, v uuid);

-- helper: expect a statement to fail
CREATE FUNCTION pg_temp.expect_error(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE stmt;
  RAISE EXCEPTION 'FAIL: % should have been refused', label;
EXCEPTION WHEN raise_exception THEN RAISE;
          WHEN OTHERS THEN RAISE NOTICE 'ok  · % refused (%)', label, SQLERRM;
END $$;

CREATE FUNCTION pg_temp.check(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', label; END IF;
  RAISE NOTICE 'ok  · %', label;
END $$;

-- ── no tenant set: nothing is visible ──
SELECT pg_temp.check((SELECT count(*) FROM locations) = 0, 'no tenant → no rows');

-- ── tenant DEMO ──
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000001', true);
SELECT pg_temp.check((SELECT count(*) FROM locations WHERE status <> 'retired') = 59, 'DEMO sees 9 floor cells + 50 rack cells');
SELECT pg_temp.check(EXISTS (SELECT 1 FROM locations WHERE code = 'F1-02-03' AND capacity_qty = 100 AND capacity_uom = 'CAN'),
                     'F1-02-03 holds 100 cans');

-- start from empty cells (the seed has opening stock; everything here is rolled back)
DELETE FROM inventory;
SELECT count(*) AS base_movements FROM stock_movements \gset
INSERT INTO t SELECT 'wh', id FROM warehouses WHERE code = 'BKK1';
INSERT INTO t SELECT 'sku', id FROM products WHERE sku = 'PIP-18L';
INSERT INTO t SELECT 'f123', id FROM locations WHERE code = 'F1-02-03';
INSERT INTO t SELECT 'f111', id FROM locations WHERE code = 'F1-01-01';
INSERT INTO t SELECT 'f112', id FROM locations WHERE code = 'F1-01-02';

-- receive 63 cans
SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'receive', (SELECT v FROM t WHERE k='sku'), 63, 'CAN',
       p_to_location => (SELECT v FROM t WHERE k='f123'), p_lot_no => 'L2612-01', p_expiry_date => '2027-06-30', p_ref_doc => 'PO-0001');
SELECT pg_temp.check((SELECT occupancy = 'partial' AND qty_in_capacity_uom = 63 FROM v_location_occupancy WHERE code = 'F1-02-03'),
                     'F1-02-03 shows 63/100 cans, partial');

-- receive 1 pallet = 100 cans through the unit conversion
SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'receive', (SELECT v FROM t WHERE k='sku'), 1, 'PALLET',
       p_to_location => (SELECT v FROM t WHERE k='f111'), p_lot_no => 'L2612-02');
SELECT pg_temp.check((SELECT occupancy FROM v_location_occupancy WHERE code = 'F1-01-01') = 'full', '1 PALLET → 100 CAN → full');

-- mixed SKUs in one cell are allowed
INSERT INTO products (sku, name, base_uom) VALUES ('PIP-20L', 'ปี๊บ 20 ลิตร', 'CAN');
SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'receive', (SELECT id FROM products WHERE sku='PIP-20L'), 10, 'CAN',
       p_to_location => (SELECT v FROM t WHERE k='f123'));
SELECT pg_temp.check((SELECT sku_count = 2 AND qty_in_capacity_uom = 73 FROM v_location_occupancy WHERE code = 'F1-02-03'),
                     'two SKUs share F1-02-03 (73/100)');

-- pick and transfer
SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'pick', (SELECT v FROM t WHERE k='sku'), 13, 'CAN',
       p_from_location => (SELECT v FROM t WHERE k='f123'), p_lot_no => 'L2612-01', p_ref_doc => 'SO-0001');
SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'transfer', (SELECT v FROM t WHERE k='sku'), 50, 'CAN',
       p_from_location => (SELECT v FROM t WHERE k='f123'), p_to_location => (SELECT v FROM t WHERE k='f112'), p_lot_no => 'L2612-01');
SELECT pg_temp.check(NOT EXISTS (SELECT 1 FROM inventory WHERE location_id = (SELECT v FROM t WHERE k='f123') AND lot_no = 'L2612-01'),
                     'emptied balance row is removed');
SELECT pg_temp.check((SELECT qty FROM inventory WHERE location_id = (SELECT v FROM t WHERE k='f112')) = 50, 'transfer moved 50 cans to F1-01-02');
SELECT pg_temp.check((SELECT count(*) FROM stock_movements) = :base_movements + 5, 'every change has a ledger row');

SELECT pg_temp.expect_error($$SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'pick', (SELECT v FROM t WHERE k='sku'), 999, 'CAN',
       p_from_location => (SELECT v FROM t WHERE k='f112'), p_lot_no => 'L2612-01')$$, 'picking more than is there');
SELECT pg_temp.expect_error($$SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'receive', (SELECT v FROM t WHERE k='sku'), 1, 'BOX',
       p_to_location => (SELECT v FROM t WHERE k='f112'))$$, 'a unit the product does not have');

UPDATE locations SET status = 'blocked' WHERE code = 'F1-03-03';
SELECT pg_temp.expect_error($$SELECT post_stock_movement((SELECT v FROM t WHERE k='wh'), 'receive', (SELECT v FROM t WHERE k='sku'), 1, 'CAN',
       p_to_location => (SELECT id FROM locations WHERE code = 'F1-03-03'))$$, 'receiving into a blocked location');
SELECT pg_temp.expect_error($$UPDATE stock_movements SET qty = 1$$, 'editing the ledger');
SELECT pg_temp.expect_error($$INSERT INTO locations (warehouse_id, profile_id, code, zone_code, row_no, bay_no, local_x_mm, local_y_mm, local_z_mm, width_mm, depth_mm, height_mm)
       SELECT warehouse_id, profile_id, 'F1-02-03', 'F1', 2, 3, 0, 0, 0, 1, 1, 1 FROM locations WHERE code = 'F1-02-03'$$, 'a second live F1-02-03');
SELECT pg_temp.expect_error($$INSERT INTO zones (warehouse_id, code, name) VALUES ((SELECT v FROM t WHERE k='wh'), 'IO', 'bad')$$, 'zone code with I/O');
SELECT pg_temp.expect_error($$INSERT INTO layouts (warehouse_id, version, name, status, published_at)
       VALUES ((SELECT v FROM t WHERE k='wh'), 2, 'second live plan', 'published', now())$$, 'two published layouts');
INSERT INTO layouts (warehouse_id, version, name) VALUES ((SELECT v FROM t WHERE k='wh'), 2, 'ร่างผังใหม่');
SELECT pg_temp.check(true, 'a draft layout sits beside the published one');

-- ── tenant OTHER: sees none of DEMO, cannot reach into it ──
SELECT set_config('app.tenant_id', '00000000-0000-4000-8000-000000000002', true);
SELECT pg_temp.check((SELECT count(*) FROM locations) = 0 AND (SELECT count(*) FROM inventory) = 0, 'OTHER sees no DEMO data');
SELECT pg_temp.check((SELECT count(*) FROM tenants) = 1, 'OTHER sees only itself in tenants');
SELECT pg_temp.expect_error($$INSERT INTO zones (warehouse_id, code, name) VALUES ((SELECT v FROM t WHERE k='wh'), 'X', 'steal')$$,
                            'OTHER adding a zone to DEMO''s warehouse');
SELECT pg_temp.expect_error($$INSERT INTO warehouses (tenant_id, code, name, width_mm, length_mm, height_mm)
       VALUES ('00000000-0000-4000-8000-000000000001', 'HACK', 'x', 1, 1, 1)$$, 'OTHER writing a row for DEMO');

ROLLBACK;
\echo 'stock_and_rls: all checks passed'
