-- AWM · purchase orders received in one or more deliveries, and goods that may not be picked until they are inspected.
-- What has arrived is never stored on the order: it is the sum of the ledger rows its receipts point to.

BEGIN;
SET search_path = awm, public;

CREATE TABLE purchase_orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id   uuid NOT NULL,
  code           varchar(60) NOT NULL,                    -- the number on the paper: PO-0001; the ledger refers to it
  supplier       varchar(120),
  expected_date  date,
  inspect        boolean NOT NULL DEFAULT false,          -- true: nothing on it comes in as good, QC decides
  note           varchar(200),
  status         varchar(10) NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open','received','closed','cancelled')),  -- closed = the rest will not come
  revision       integer NOT NULL DEFAULT 1,              -- up by one on every edit and receipt: nobody receives twice by pressing twice
  created_by     varchar(254) NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  closed_by      varchar(254),
  closed_at      timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL))
);
CREATE UNIQUE INDEX purchase_orders_live_code ON purchase_orders (warehouse_id, upper(code)) WHERE status <> 'cancelled';
CREATE INDEX ON purchase_orders (warehouse_id, status, closed_at DESC);

CREATE TABLE purchase_order_lines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL DEFAULT current_tenant(),
  order_id    uuid NOT NULL,
  line_no     integer NOT NULL,
  product_id  uuid NOT NULL,
  qty         numeric(14,3) NOT NULL CHECK (qty > 0),     -- in uom
  uom         varchar(12) NOT NULL,
  qty_base    numeric(14,3) NOT NULL CHECK (qty_base > 0),-- as the pack was when the order was written
  UNIQUE (order_id, product_id, uom),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id)   REFERENCES purchase_orders (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products        (tenant_id, id)
);
CREATE INDEX ON purchase_order_lines (product_id);

-- One delivery: a truck at the door, all of it saved at once.
CREATE TABLE purchase_receipts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL DEFAULT current_tenant(),
  order_id     uuid NOT NULL,
  ref_doc      varchar(60),                               -- the supplier's delivery note
  received_by  varchar(254) NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES purchase_orders (tenant_id, id)
);
CREATE INDEX ON purchase_receipts (order_id);

CREATE TABLE purchase_receipt_moves (
  movement_id  uuid PRIMARY KEY REFERENCES stock_movements(id),
  tenant_id    uuid NOT NULL DEFAULT current_tenant(),
  receipt_id   uuid NOT NULL,
  line_id      uuid NOT NULL,
  FOREIGN KEY (tenant_id, receipt_id) REFERENCES purchase_receipts    (tenant_id, id),
  FOREIGN KEY (tenant_id, line_id)    REFERENCES purchase_order_lines (tenant_id, id)
);
CREATE INDEX ON purchase_receipt_moves (line_id);
CREATE INDEX ON purchase_receipt_moves (receipt_id);

-- A decision about the condition of goods. From, to, who and when are on the ledger row.
CREATE TABLE quality_decisions (
  movement_id  uuid PRIMARY KEY REFERENCES stock_movements(id),
  tenant_id    uuid NOT NULL DEFAULT current_tenant(),
  note         varchar(200)
);

-- Damaged goods also leave by going back to who sold them.
ALTER TABLE stock_adjustments DROP CONSTRAINT stock_adjustments_reason_check;
ALTER TABLE stock_adjustments ADD CONSTRAINT stock_adjustments_reason_check
  CHECK (reason IN ('unknown','lost','found','damaged','expired','returned','entry','other'));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['purchase_orders','purchase_order_lines','purchase_receipts','purchase_receipt_moves','quality_decisions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON purchase_receipts, purchase_receipt_moves, quality_decisions FROM awm_app;  -- append-only, like the ledger

COMMIT;
