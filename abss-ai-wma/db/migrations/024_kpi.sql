-- AWM · what the KPI page cannot read from the ledger: how long a walk took, and which picked orders turned out wrong.
-- Everything else on it (orders, counts, space) is worked out from what was already kept.

BEGIN;
SET search_path = awm, public;

-- One confirmed walk: a whole order, or one zone of a round. `seconds` is the picker's own device, from opening the walk
-- to confirming it. Kept as measured; src/kpi.ts decides which ones are believable.
CREATE TABLE pick_walks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  order_id      uuid,
  round_id      uuid,
  picks         integer NOT NULL CHECK (picks > 0),      -- times something was taken out of a cell
  seconds       integer NOT NULL CHECK (seconds > 0),
  picked_by     varchar(254) NOT NULL,
  picked_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses  (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id)     REFERENCES pick_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, round_id)     REFERENCES pick_rounds (tenant_id, id),
  CHECK ((order_id IS NULL) <> (round_id IS NULL))
);
CREATE INDEX ON pick_walks (warehouse_id, picked_at);

-- A picked order somebody found to be wrong: at the packing table, or because the customer called. It changes no stock.
CREATE TABLE pick_errors (
  order_id      uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  kind          varchar(10) NOT NULL CHECK (kind IN ('product','quantity','lot','damaged','other')),
  note          varchar(200),
  reported_by   varchar(254) NOT NULL,
  reported_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, order_id) REFERENCES pick_orders (tenant_id, id),
  CHECK (kind <> 'other' OR note IS NOT NULL)
);

CREATE INDEX ON pick_orders       (warehouse_id, closed_at) WHERE status = 'picked';
CREATE INDEX ON cycle_count_cells (tenant_id, counted_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pick_walks','pick_errors']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON pick_walks FROM awm_app;  -- append-only, like the ledger

COMMIT;
