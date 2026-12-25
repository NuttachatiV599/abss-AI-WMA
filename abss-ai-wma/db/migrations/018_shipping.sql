-- AWM · packing and shipping. The goods of a picked order have already left stock; from here on they are followed as
-- packages: what is in each, whom they go to, and which carrier took them away. Nothing here changes stock.

BEGIN;
SET search_path = awm, public;

CREATE TABLE carriers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant() REFERENCES tenants(id),
  name          varchar(120) NOT NULL,
  phone         varchar(60),
  tracking_url  varchar(300),                            -- {no} stands for the tracking number; NULL = asked by phone
  is_active     boolean NOT NULL DEFAULT true,           -- false: no longer offered, but still named on old shipments
  UNIQUE (tenant_id, name),
  UNIQUE (tenant_id, id)
);

-- One truck that left: one carrier, one or more packed orders.
CREATE TABLE shipments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  no            integer NOT NULL,                        -- SHIP-<no>; never used again
  status        varchar(10) NOT NULL DEFAULT 'shipped' CHECK (status IN ('shipped','cancelled')),
  carrier_id    uuid NOT NULL,
  plate         varchar(40),
  driver        varchar(120),                            -- name, and phone if there is one
  tracking_no   varchar(80),
  note          varchar(200),
  revision      integer NOT NULL DEFAULT 1,
  shipped_by    varchar(254) NOT NULL,
  shipped_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  FOREIGN KEY (tenant_id, carrier_id)   REFERENCES carriers   (tenant_id, id)
);

-- How a picked order is packed. No row = nobody has started.
CREATE TABLE packings (
  order_id      uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  status        varchar(12) NOT NULL DEFAULT 'open' CHECK (status IN ('open','packed','not_shipped')),
  recipient     varchar(160),
  address       varchar(400),
  phone         varchar(60),
  carrier_id    uuid,                                    -- the one it is meant for; the shipment says who took it
  shipment_id   uuid,
  revision      integer NOT NULL DEFAULT 1,              -- up by one on every change: nobody overwrites or ships what they did not see
  updated_by    varchar(254) NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, order_id),
  FOREIGN KEY (tenant_id, order_id)    REFERENCES pick_orders (tenant_id, id),
  FOREIGN KEY (tenant_id, carrier_id)  REFERENCES carriers    (tenant_id, id),
  FOREIGN KEY (tenant_id, shipment_id) REFERENCES shipments   (tenant_id, id),
  CHECK (status <> 'packed' OR recipient IS NOT NULL),
  CHECK (shipment_id IS NULL OR status = 'packed')
);
CREATE INDEX ON packings (shipment_id) WHERE shipment_id IS NOT NULL;

CREATE TABLE packages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  order_id      uuid NOT NULL,
  package_no    integer NOT NULL CHECK (package_no > 0), -- 1, 2, 3 …; its label says "2/3"
  kind          varchar(10) NOT NULL CHECK (kind IN ('box','pallet','loose')),
  weight_kg     numeric(10,2) CHECK (weight_kg > 0),     -- as weighed, with the packaging
  UNIQUE (order_id, package_no),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES packings (tenant_id, order_id) ON DELETE CASCADE
);
CREATE TABLE package_lines (
  package_id    uuid NOT NULL,
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  product_id    uuid NOT NULL,
  qty           numeric(14,3) NOT NULL CHECK (qty > 0),  -- base units
  PRIMARY KEY (package_id, product_id),
  FOREIGN KEY (tenant_id, package_id) REFERENCES packages (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['carriers','shipments','packings','packages','package_lines']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE DELETE ON carriers, shipments FROM awm_app;

-- The pilot customer's carriers, named by them. On an empty database the seed brings the same two.
DO $$ BEGIN PERFORM set_config('app.tenant_id', id::text, true) FROM tenants WHERE code = 'DEMO'; END $$;
INSERT INTO carriers (tenant_id, name)
SELECT t.id, c.name FROM tenants t, (VALUES ('Blue & White Logistics'), ('สยาม นิปปอน แลบบอราทอรี่')) AS c(name) WHERE t.code = 'DEMO';

COMMIT;
