-- AWM · pick orders: several products that leave the warehouse together.
-- An order is only a request: it reserves nothing and is not stock. Confirming it posts every pick through
-- post_stock_movement() in one transaction, with PICK-<no> as the reference, and closes it.

BEGIN;
SET search_path = awm, public;

CREATE TABLE pick_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  no            integer NOT NULL,                        -- the ledger refers to it as PICK-<no>; never used again
  status        varchar(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','picked','cancelled')),
  ref_doc       varchar(60),                             -- the customer's or sales document: SO-0001
  note          varchar(200),
  revision      integer NOT NULL DEFAULT 1,              -- up by one on every edit: nobody overwrites or picks what they did not see
  created_by    varchar(254) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_by     varchar(254),
  closed_at     timestamptz,
  UNIQUE (warehouse_id, no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL))
);
CREATE INDEX ON pick_orders (warehouse_id, status, no DESC);

CREATE TABLE pick_order_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL DEFAULT current_tenant(),
  order_id    uuid NOT NULL,
  line_no     integer NOT NULL,
  product_id  uuid NOT NULL,
  lot_no      varchar(40) NOT NULL DEFAULT '',           -- '' = any Lot, FIFO decides
  qty         numeric(14,3) NOT NULL CHECK (qty > 0),    -- in uom
  uom         varchar(12) NOT NULL,
  UNIQUE (order_id, line_no),
  UNIQUE (order_id, product_id, uom, lot_no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id)   REFERENCES pick_orders (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products    (tenant_id, id)
);
CREATE INDEX ON pick_order_lines (product_id);

-- Which ledger rows filled which line. A typed reference could say PICK-7 too; this cannot be typed.
CREATE TABLE pick_order_picks (
  movement_id  uuid PRIMARY KEY REFERENCES stock_movements(id),
  tenant_id    uuid NOT NULL DEFAULT current_tenant(),
  line_id      uuid NOT NULL,
  FOREIGN KEY (tenant_id, line_id) REFERENCES pick_order_lines (tenant_id, id)
);
CREATE INDEX ON pick_order_picks (line_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pick_orders','pick_order_lines','pick_order_picks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON pick_order_picks FROM awm_app;  -- append-only, like the ledger

COMMIT;
