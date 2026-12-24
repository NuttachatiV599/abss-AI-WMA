-- AWM · opening stock: what a file says is in each cell, counted on the floor before it becomes stock.
-- Nothing here is inventory. Confirming the count posts the counted quantities through post_stock_movement(),
-- so the ledger starts with what people saw, and a wrong file can still be thrown away.

BEGIN;
SET search_path = awm, public;

CREATE TABLE opening_counts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  no            integer NOT NULL,                        -- the ledger refers to it as OPENING-<no>
  status        varchar(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','posted')),
  revision      integer NOT NULL DEFAULT 1,              -- up by one on every change: a manager confirms what they saw
  created_by    varchar(254) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  posted_by     varchar(254),
  posted_at     timestamptz,
  UNIQUE (warehouse_id, no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL))
);
CREATE UNIQUE INDEX opening_counts_one_open ON opening_counts (warehouse_id) WHERE status = 'open';

CREATE TABLE opening_count_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  count_id      uuid NOT NULL,
  location_id   uuid NOT NULL,
  product_id    uuid NOT NULL,
  lot_no        varchar(40) NOT NULL DEFAULT '',
  expiry_date   date,
  uom           varchar(12) NOT NULL,
  expected_qty  numeric(14,3) NOT NULL DEFAULT 0 CHECK (expected_qty >= 0),   -- from the file; 0 = found while counting
  counted_qty   numeric(14,3) CHECK (counted_qty >= 0),                       -- NULL = not counted yet
  counted_by    varchar(254),
  counted_at    timestamptz,
  UNIQUE (count_id, location_id, product_id, lot_no, uom),
  FOREIGN KEY (tenant_id, count_id)    REFERENCES opening_counts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id) REFERENCES locations (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id)  REFERENCES products  (tenant_id, id)
);
CREATE INDEX ON opening_count_lines (location_id);
CREATE INDEX ON opening_count_lines (product_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['opening_counts','opening_count_lines']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;

-- Goods received into a cell while it is being counted would be counted, and then posted, twice.
CREATE FUNCTION refuse_cell_under_count() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_code text;
BEGIN
  SELECT l.code INTO v_code
    FROM opening_count_lines n
    JOIN opening_counts c ON c.id = n.count_id AND c.status = 'open'
    JOIN locations l ON l.id = n.location_id
   WHERE n.location_id = NEW.to_location_id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'location % is under an opening count', v_code USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_movements_not_under_count BEFORE INSERT ON stock_movements
  FOR EACH ROW WHEN (NEW.to_location_id IS NOT NULL) EXECUTE FUNCTION refuse_cell_under_count();
GRANT EXECUTE ON FUNCTION refuse_cell_under_count TO awm_app;

COMMIT;
