-- AWM · checking stock by RFID with fixed readers. Readers talk MQTT to a broker on site; a small program there
-- (apps/rfid-bridge) sends one round of reading at a time to /api/v1. Nothing here changes stock: a round is compared
-- with the ledger as it was when the round ended, and a difference is for a person to count.

BEGIN;
SET search_path = awm, public;

ALTER TABLE api_keys DROP CONSTRAINT api_keys_rights_check;
ALTER TABLE api_keys ADD CONSTRAINT api_keys_rights_check CHECK (cardinality(rights) > 0
  AND rights <@ ARRAY['view', 'products', 'orders', 'purchases', 'rfid'] AND array_position(rights, NULL) IS NULL);

-- A reader and what each of its antenna ports looks at. A round from an unknown reader adds it, without ports.
CREATE TABLE rfid_readers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  code          varchar(40) NOT NULL,
  -- [{ port, covers: ['F1', 'S1-01-02'], tagged: 'item' | 'pallet' }]: codes of zones and cells, not ids, so that
  -- publishing a new layout does not cut the link
  ports         jsonb NOT NULL DEFAULT '[]',
  -- as the last round said
  status        varchar(10) CHECK (status IN ('ok', 'silent', 'refused')),
  antennas      jsonb NOT NULL DEFAULT '{}',             -- { "1": "connected" }
  seen_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, code),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);

-- What a tag is stuck on. Not where: stock is kept per cell and Lot, and no movement names a tag.
CREATE TABLE rfid_tags (
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  epc           varchar(128) NOT NULL CHECK (epc ~ '^[0-9A-F]+$'),
  product_id    uuid NOT NULL,
  lot_no        varchar(40) NOT NULL DEFAULT '',
  qty           numeric(14,3) CHECK (qty > 0),           -- base units; NULL = a pallet, however much is left on it
  registered_by varchar(254) NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, epc),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);
CREATE INDEX ON rfid_tags (tenant_id, product_id);

-- One reading by all readers of a bridge. The bridge makes the id, so one sent again is known.
CREATE TABLE rfid_rounds (
  id            uuid NOT NULL,
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  sent_by       varchar(254) NOT NULL,
  tags          integer NOT NULL,                        -- different tags read
  unknown       integer NOT NULL,                        -- of these: not registered
  unplaced      integer NOT NULL,                        -- of these: at a port nobody said what it looks at
  different     integer NOT NULL,                        -- areas that do not agree with the system
  unsure        integer NOT NULL,                        -- areas that were not read properly
  readers       jsonb NOT NULL,                          -- [{ code, status, tags }]
  areas         jsonb NOT NULL,                          -- what src/rfid.ts made of it
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK (started_at <= ended_at)
);
CREATE INDEX ON rfid_rounds (warehouse_id, ended_at DESC);

-- Where each tag was last read: one row per tag, however many rounds there are.
CREATE TABLE rfid_sightings (
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  epc           varchar(128) NOT NULL,
  reader_id     uuid NOT NULL,
  port          smallint NOT NULL,
  reads         integer NOT NULL,
  rssi          numeric(6,1),
  seen_at       timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, epc),
  FOREIGN KEY (tenant_id, reader_id) REFERENCES rfid_readers (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON rfid_sightings (reader_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rfid_readers','rfid_tags','rfid_rounds','rfid_sightings']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON rfid_rounds FROM awm_app;

-- History by warehouse (019): the same list, and readers.
CREATE OR REPLACE FUNCTION audit_warehouse(p_entity text, p_id uuid) RETURNS uuid
LANGUAGE sql STABLE SET search_path = awm, public AS $$
  SELECT CASE p_entity
    WHEN 'warehouse'      THEN p_id
    WHEN 'location'       THEN (SELECT warehouse_id FROM locations       WHERE id = p_id)
    WHEN 'layout'         THEN (SELECT warehouse_id FROM layouts         WHERE id = p_id)
    WHEN 'zone'           THEN (SELECT warehouse_id FROM zones           WHERE id = p_id)
    WHEN 'opening_count'  THEN (SELECT warehouse_id FROM opening_counts  WHERE id = p_id)
    WHEN 'cycle_count'    THEN (SELECT warehouse_id FROM cycle_counts    WHERE id = p_id)
    WHEN 'purchase_order' THEN (SELECT warehouse_id FROM purchase_orders WHERE id = p_id)
    WHEN 'pick_order'     THEN (SELECT warehouse_id FROM pick_orders     WHERE id = p_id)
    WHEN 'packing'        THEN (SELECT warehouse_id FROM pick_orders     WHERE id = p_id)
    WHEN 'pick_round'     THEN (SELECT warehouse_id FROM pick_rounds     WHERE id = p_id)
    WHEN 'shipment'       THEN (SELECT warehouse_id FROM shipments       WHERE id = p_id)
    WHEN 'rfid_reader'    THEN (SELECT warehouse_id FROM rfid_readers    WHERE id = p_id)
  END
$$;

COMMIT;
