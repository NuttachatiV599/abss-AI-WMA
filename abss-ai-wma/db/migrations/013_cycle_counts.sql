-- AWM · counting some cells at a time while the warehouse keeps working, and adjusting stock with a reason.
-- A count does not stop goods from moving. Each counted line remembers the balance it was compared with, down to its
-- row_version: a difference is only posted while that balance has not moved since, otherwise the cell is counted again.

BEGIN;
SET search_path = awm, public;

CREATE TABLE cycle_counts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  no            integer NOT NULL,                        -- the ledger refers to it as COUNT-<no>; never used again
  status        varchar(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','cancelled')),
  note          varchar(200),
  revision      integer NOT NULL DEFAULT 1,              -- up by one on every change: a manager closes what they saw
  created_by    varchar(254) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_by     varchar(254),
  closed_at     timestamptz,
  UNIQUE (warehouse_id, no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL))
);

CREATE TABLE cycle_count_cells (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  count_id      uuid NOT NULL,
  location_id   uuid NOT NULL,
  abc           char(1) CHECK (abc IN ('A','B','C')),    -- the cell's class when it was chosen; NULL = it was empty
  is_open       boolean NOT NULL DEFAULT true,           -- false once its count is closed or cancelled
  times         integer NOT NULL DEFAULT 0,              -- how often it was counted in this count
  counted_by    varchar(254),
  counted_at    timestamptz,                             -- NULL = not counted yet
  UNIQUE (count_id, location_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, count_id)    REFERENCES cycle_counts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id) REFERENCES locations    (tenant_id, id),
  CHECK ((counted_at IS NULL) = (counted_by IS NULL))
);
CREATE UNIQUE INDEX cycle_count_cells_one_open ON cycle_count_cells (location_id) WHERE is_open;
CREATE INDEX ON cycle_count_cells (location_id, counted_at DESC);

-- One balance of the cell, or goods the system did not know there (balance_id NULL). Base units.
CREATE TABLE cycle_count_lines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL DEFAULT current_tenant(),
  cell_id           uuid NOT NULL,
  product_id        uuid NOT NULL,
  handling_unit_id  uuid,
  lot_no            varchar(40) NOT NULL DEFAULT '',
  serial_no         varchar(60) NOT NULL DEFAULT '',
  stock_status      varchar(12) NOT NULL DEFAULT 'good',
  expiry_date       date,
  balance_id        uuid,                                -- inventory.id; no foreign key: a balance that runs out is deleted
  balance_version   integer,
  expected_qty      numeric(14,3) NOT NULL CHECK (expected_qty >= 0),   -- in the system at the moment of counting
  counted_qty       numeric(14,3) NOT NULL CHECK (counted_qty >= 0),
  UNIQUE NULLS NOT DISTINCT (cell_id, product_id, handling_unit_id, lot_no, serial_no, stock_status),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, cell_id)          REFERENCES cycle_count_cells (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id)       REFERENCES products          (tenant_id, id),
  FOREIGN KEY (tenant_id, handling_unit_id) REFERENCES handling_units    (tenant_id, id),
  CHECK ((balance_id IS NULL) = (balance_version IS NULL))
);
CREATE INDEX ON cycle_count_lines (product_id);

-- Why a movement of type 'adjust' was made, and which counted line asked for it, if any.
CREATE TABLE stock_adjustments (
  movement_id    uuid PRIMARY KEY REFERENCES stock_movements(id),
  tenant_id      uuid NOT NULL DEFAULT current_tenant(),
  reason         varchar(12) NOT NULL CHECK (reason IN ('unknown','lost','found','damaged','expired','entry','other')),
  note           varchar(200),
  count_line_id  uuid UNIQUE,
  FOREIGN KEY (tenant_id, count_line_id) REFERENCES cycle_count_lines (tenant_id, id),
  CHECK (reason <> 'other' OR note IS NOT NULL)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cycle_counts','cycle_count_cells','cycle_count_lines','stock_adjustments']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON stock_adjustments FROM awm_app;  -- append-only, like the ledger

COMMIT;
