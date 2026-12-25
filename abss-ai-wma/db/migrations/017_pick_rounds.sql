-- AWM · pick rounds: several pick orders walked together, split by zone so several people can pick at once.
-- Zones finish at different times, so unlike a single order a round fixes its cells when it starts and reserves the goods
-- (inventory.qty_reserved) until they are picked, found missing, or the round is cancelled.

BEGIN;
SET search_path = awm, public;

CREATE TABLE pick_rounds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  no            integer NOT NULL,                        -- ROUND-<no>; never used again
  status        varchar(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  note          varchar(200),
  created_by    varchar(254) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_by     varchar(254),
  closed_at     timestamptz,
  UNIQUE (warehouse_id, no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL))
);

-- One zone of a round is one person's walk. It is finished when none of its picks waits any more.
CREATE TABLE pick_round_zones (
  round_id    uuid NOT NULL,
  zone_code   varchar(2) NOT NULL,
  tenant_id   uuid NOT NULL DEFAULT current_tenant(),
  picker      varchar(254),                              -- who said they walk it; a note to the others, not a lock
  PRIMARY KEY (round_id, zone_code),
  FOREIGN KEY (tenant_id, round_id) REFERENCES pick_rounds (tenant_id, id)
);

ALTER TABLE pick_orders
  ADD COLUMN round_id uuid,                              -- while set on an open order, only the round picks it
  ADD COLUMN rest_of  uuid,                              -- this order asks for what could not be found for that one
  ADD FOREIGN KEY (tenant_id, round_id) REFERENCES pick_rounds (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, rest_of)  REFERENCES pick_orders (tenant_id, id);
CREATE INDEX ON pick_orders (round_id) WHERE round_id IS NOT NULL;
CREATE INDEX ON pick_orders (rest_of)  WHERE rest_of IS NOT NULL;
ALTER TABLE pick_order_lines ADD COLUMN qty_base numeric(14,3) CHECK (qty_base > 0);  -- what it came to when its round started

-- So much of one balance for one order line. Waiting (movement_id NULL) means reserved.
CREATE TABLE pick_round_picks (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL DEFAULT current_tenant(),
  round_id          uuid NOT NULL,
  zone_code         varchar(2) NOT NULL,
  line_id           uuid NOT NULL,
  balance_id        uuid NOT NULL,                       -- inventory.id; no foreign key: a balance that runs out is deleted
  location_id       uuid NOT NULL,
  product_id        uuid NOT NULL,
  handling_unit_id  uuid,
  lot_no            varchar(40) NOT NULL DEFAULT '',
  serial_no         varchar(60) NOT NULL DEFAULT '',
  qty               numeric(14,3) NOT NULL CHECK (qty > 0),  -- base units
  movement_id       uuid UNIQUE REFERENCES stock_movements(id),
  FOREIGN KEY (round_id, zone_code)          REFERENCES pick_round_zones (round_id, zone_code),
  FOREIGN KEY (tenant_id, round_id)          REFERENCES pick_rounds      (tenant_id, id),
  FOREIGN KEY (tenant_id, line_id)           REFERENCES pick_order_lines (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id)       REFERENCES locations        (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id)        REFERENCES products         (tenant_id, id),
  FOREIGN KEY (tenant_id, handling_unit_id)  REFERENCES handling_units   (tenant_id, id)
);
CREATE INDEX ON pick_round_picks (round_id, zone_code);
CREATE INDEX ON pick_round_picks (line_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pick_rounds','pick_round_zones','pick_round_picks']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;

COMMIT;
