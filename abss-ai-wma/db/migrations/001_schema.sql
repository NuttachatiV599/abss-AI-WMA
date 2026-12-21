-- AWM (AI WMS) · core warehouse schema · v0.2
-- Units: millimetres (integer) and kilograms. Origin = warehouse floor corner, Z up.
-- Every business table carries tenant_id (multi-company SaaS). Isolation lives in 002_rls.sql.
-- Composite FKs (tenant_id, id) make cross-tenant references impossible even for code that bypasses RLS.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS awm;
SET search_path = awm, public;

-- The tenant of the current request: the API sets it per transaction with
--   SELECT set_config('app.tenant_id', '<uuid>', true);
CREATE FUNCTION current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE FUNCTION touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ───────────────────────────── tenants ─────────────────────────────
CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        varchar(20)  NOT NULL UNIQUE,
  name        varchar(160) NOT NULL,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────────── warehouses ──────────────────────────
CREATE TABLE warehouses (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL DEFAULT current_tenant() REFERENCES tenants(id),
  code                   varchar(10)  NOT NULL,                 -- BKK1
  name                   varchar(120) NOT NULL,
  address                text,
  width_mm               integer NOT NULL CHECK (width_mm  > 0), -- X
  length_mm              integer NOT NULL CHECK (length_mm > 0), -- Y
  height_mm              integer NOT NULL CHECK (height_mm > 0), -- Z
  timezone               varchar(40) NOT NULL DEFAULT 'Asia/Bangkok',
  track_handling_units   boolean NOT NULL DEFAULT false,         -- config: track pallets / LPN
  is_active              boolean NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code),
  UNIQUE (tenant_id, id)
);

-- ───────────────────────────── zones ───────────────────────────────
CREATE TABLE zones (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  code          varchar(2) NOT NULL CHECK (code ~ '^[A-HJ-NP-Z][A-HJ-NP-Z0-9]?$'), -- A, CL, F1 (no I/O)
  name          varchar(80) NOT NULL,
  zone_type     varchar(16) NOT NULL DEFAULT 'storage'
                CHECK (zone_type IN ('storage','picking','bulk','staging','dock','qc_hold','returns')),
  temp_min_c    numeric(5,1),
  temp_max_c    numeric(5,1),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, code),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);

-- ───────────────────────────── location_profiles ───────────────────
-- Reusable cell sizes: "standard pallet", "floor stack of 100 cans", "small bin".
-- tenant_id NULL = built-in profile visible to every tenant (read-only).
CREATE TABLE location_profiles (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid DEFAULT current_tenant() REFERENCES tenants(id),
  code              varchar(30)  NOT NULL,
  name              varchar(120) NOT NULL,
  storage_mode      varchar(16)  NOT NULL
                    CHECK (storage_mode IN ('pallet_rack','floor_block','bin','shelf','cantilever','deep_lane')),
  width_mm          integer NOT NULL CHECK (width_mm  > 0),
  depth_mm          integer NOT NULL CHECK (depth_mm  > 0),
  height_mm         integer NOT NULL CHECK (height_mm > 0),
  max_weight_kg     numeric(10,2) CHECK (max_weight_kg > 0),
  capacity_qty      numeric(14,3) CHECK (capacity_qty > 0),   -- e.g. 100
  capacity_uom      varchar(12),                               -- e.g. CAN, PALLET
  max_stack_layers  smallint CHECK (max_stack_layers > 0),
  location_type     varchar(12) NOT NULL DEFAULT 'reserve'
                    CHECK (location_type IN ('pick_face','reserve','bulk','staging','dock')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, code)
);

-- ───────────────────────────── rack_templates ──────────────────────
-- Code pattern tokens: {ZONE} {ROW} {BAY} {LEVEL} {LEVEL:alpha} {POS}
-- Rack default: {ZONE}-{ROW}-{BAY}-{LEVEL}   ·   floor block: {ZONE}-{ROW}-{BAY}
-- {POS} is appended automatically when positions_per_cell > 1.
CREATE TABLE rack_templates (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid DEFAULT current_tenant() REFERENCES tenants(id),  -- NULL = built-in
  code                    varchar(30)  NOT NULL,
  name                    varchar(120) NOT NULL,
  rack_type               varchar(16)  NOT NULL
                          CHECK (rack_type IN ('selective','drive_in','drive_through','carton_flow',
                                               'shelving','cantilever','mezzanine','floor_bulk')),
  bays                    smallint NOT NULL CHECK (bays   BETWEEN 1 AND 99),
  levels                  smallint NOT NULL CHECK (levels BETWEEN 1 AND 20),
  positions_per_cell      smallint NOT NULL DEFAULT 1 CHECK (positions_per_cell BETWEEN 1 AND 99),
  bay_widths_mm           integer[] NOT NULL,      -- one per bay, may differ
  level_heights_mm        integer[] NOT NULL,      -- one per level, may differ
  depth_mm                integer NOT NULL CHECK (depth_mm > 0),
  default_profile_id      uuid NOT NULL REFERENCES location_profiles(id),
  cell_overrides          jsonb NOT NULL DEFAULT '[]'
                          CHECK (jsonb_typeof(cell_overrides) = 'array'),
                          -- [{ "bay": 2, "level": 1, "profileId": "...", "positions": 2 }]
  max_weight_per_bay_kg   numeric(10,2),
  location_code_pattern   varchar(60) NOT NULL DEFAULT '{ZONE}-{ROW}-{BAY}-{LEVEL}',
  render_config           jsonb NOT NULL DEFAULT '{}',
  version                 integer NOT NULL DEFAULT 1,  -- bumped on every edit; racks regenerate at once
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, code),
  CHECK (array_length(bay_widths_mm, 1)    = bays),
  CHECK (array_length(level_heights_mm, 1) = levels),
  CHECK (0 < ALL (bay_widths_mm) AND 0 < ALL (level_heights_mm)),
  CHECK (location_code_pattern LIKE '%{ZONE}%{ROW}%{BAY}%')
);

-- ───────────────────────────── layouts ─────────────────────────────
-- A floor plan version. Edit a draft, then publish: exactly one published layout per warehouse.
CREATE TABLE layouts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id       uuid NOT NULL,
  version            integer NOT NULL,
  name               varchar(120) NOT NULL,
  status             varchar(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  based_on_layout_id uuid REFERENCES layouts(id),
  published_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, version),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  CHECK ((status = 'published') = (published_at IS NOT NULL) OR status = 'archived')
);
CREATE UNIQUE INDEX layouts_one_published ON layouts (warehouse_id) WHERE status = 'published';

-- ───────────────────────────── racks ───────────────────────────────
-- One physical rack run (ROW = a rack row, not an aisle). Several racks may share a row: bay_start continues numbering.
CREATE TABLE racks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  layout_id     uuid NOT NULL,
  zone_id       uuid NOT NULL,
  template_id   uuid NOT NULL REFERENCES rack_templates(id),
  row_no        smallint NOT NULL CHECK (row_no BETWEEN 1 AND 99),
  bay_start     smallint NOT NULL DEFAULT 1 CHECK (bay_start BETWEEN 1 AND 99),
  pos_x_mm      integer NOT NULL,
  pos_y_mm      integer NOT NULL,
  pos_z_mm      integer NOT NULL DEFAULT 0,      -- > 0 on a mezzanine
  rotation_deg  numeric(5,2) NOT NULL DEFAULT 0 CHECK (rotation_deg >= 0 AND rotation_deg < 360),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, layout_id) REFERENCES layouts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, zone_id)   REFERENCES zones   (tenant_id, id)
);
CREATE INDEX ON racks (layout_id);
CREATE INDEX ON racks (template_id);

-- ───────────────────────────── locations ───────────────────────────
-- Generated from rack × template × profile (packages/location-core). Never typed by hand.
-- Live locations follow the published layout; their id survives layout publishes and template edits
-- as long as the code survives, so stock and history never move.
CREATE TABLE locations (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id        uuid NOT NULL,
  rack_id             uuid REFERENCES racks(id) ON DELETE SET NULL,   -- NULL once retired
  profile_id          uuid NOT NULL REFERENCES location_profiles(id),
  parent_location_id  uuid REFERENCES locations(id),                  -- split child → parent · merged cell → the cell it joined
  code                varchar(24) NOT NULL,                           -- A-01-02-01, F1-02-03, F1-02-03-A
  zone_code           varchar(2)  NOT NULL,
  row_no              smallint NOT NULL,
  bay_no              smallint NOT NULL,
  level_no            smallint NOT NULL DEFAULT 1,
  position_no         smallint NOT NULL DEFAULT 1,
  sub_code            char(1) CHECK (sub_code ~ '^[A-Z]$'),
  location_type       varchar(12) NOT NULL DEFAULT 'reserve'
                      CHECK (location_type IN ('pick_face','reserve','bulk','staging','dock')),
  status              varchar(10) NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','blocked','damaged','split','merged','retired')),
  is_customized       boolean NOT NULL DEFAULT false,  -- edited on site: keeps size/capacity on regeneration
  local_x_mm          integer NOT NULL,                -- relative to the rack corner, before rotation
  local_y_mm          integer NOT NULL,
  local_z_mm          integer NOT NULL,
  width_mm            integer NOT NULL CHECK (width_mm  > 0),
  depth_mm            integer NOT NULL CHECK (depth_mm  > 0),
  height_mm           integer NOT NULL CHECK (height_mm > 0),
  max_weight_kg       numeric(10,2),
  capacity_qty        numeric(14,3) CHECK (capacity_qty > 0),
  capacity_uom        varchar(12),
  max_stack_layers    smallint,
  pick_sequence       integer,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id)
);
CREATE UNIQUE INDEX locations_live_code ON locations (warehouse_id, code) WHERE status <> 'retired';
CREATE INDEX ON locations (warehouse_id, zone_code, row_no, bay_no, level_no, position_no);
CREATE INDEX ON locations (rack_id);

-- ───────────────────────────── products & units ────────────────────
CREATE TABLE products (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL DEFAULT current_tenant() REFERENCES tenants(id),
  sku          varchar(40)  NOT NULL,
  name         varchar(200) NOT NULL,
  category     varchar(80),
  base_uom     varchar(12)  NOT NULL,          -- smallest unit counted: CAN, PCS
  width_mm     integer,
  depth_mm     integer,
  height_mm    integer,
  weight_kg    numeric(10,3),
  lot_control  boolean NOT NULL DEFAULT false,
  expiry_control boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sku),
  UNIQUE (tenant_id, id)
);

-- Pack sizes: 1 CASE = 12 PCS, 1 PALLET = 100 CAN. The base unit has factor 1.
CREATE TABLE product_uoms (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL DEFAULT current_tenant(),
  product_id      uuid NOT NULL,
  uom             varchar(12) NOT NULL,
  factor_to_base  numeric(14,4) NOT NULL CHECK (factor_to_base > 0),
  barcode         varchar(60),
  width_mm        integer,
  depth_mm        integer,
  height_mm       integer,
  weight_kg       numeric(10,3),
  UNIQUE (product_id, uom),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id) ON DELETE CASCADE
);

-- ───────────────────────────── handling units (pallet / LPN) ───────
-- Used only when warehouses.track_handling_units = true. Scanning an HU moves everything on it.
CREATE TABLE handling_units (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id  uuid NOT NULL,
  hu_code       varchar(40) NOT NULL,             -- printed LPN barcode
  hu_type       varchar(12) NOT NULL DEFAULT 'pallet' CHECK (hu_type IN ('pallet','carton','tote')),
  location_id   uuid,
  status        varchar(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (warehouse_id, hu_code),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, warehouse_id) REFERENCES warehouses (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id)  REFERENCES locations  (tenant_id, id)
);

-- ───────────────────────────── inventory ───────────────────────────
-- Current balance. Mixed SKUs per location are allowed. Written only by post_stock_movement().
CREATE TABLE inventory (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id      uuid NOT NULL,
  location_id       uuid NOT NULL,
  product_id        uuid NOT NULL,
  handling_unit_id  uuid,
  lot_no            varchar(40) NOT NULL DEFAULT '',
  serial_no         varchar(60) NOT NULL DEFAULT '',
  mfg_date          date,
  expiry_date       date,
  received_at       timestamptz NOT NULL DEFAULT now(),   -- FIFO / LIFO
  stock_status      varchar(12) NOT NULL DEFAULT 'good'
                    CHECK (stock_status IN ('good','damaged','qc_pending','on_hold')),
  qty               numeric(14,3) NOT NULL CHECK (qty >= 0),        -- base unit
  qty_reserved      numeric(14,3) NOT NULL DEFAULT 0 CHECK (qty_reserved >= 0 AND qty_reserved <= qty),
  row_version       integer NOT NULL DEFAULT 1,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_balance_key
    UNIQUE NULLS NOT DISTINCT (location_id, product_id, handling_unit_id, lot_no, serial_no, stock_status),
  FOREIGN KEY (tenant_id, warehouse_id)     REFERENCES warehouses     (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id)      REFERENCES locations      (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id)       REFERENCES products       (tenant_id, id),
  FOREIGN KEY (tenant_id, handling_unit_id) REFERENCES handling_units (tenant_id, id)
);
CREATE INDEX ON inventory (product_id);
CREATE INDEX ON inventory (location_id);
CREATE INDEX ON inventory (lot_no)      WHERE lot_no <> '';
CREATE INDEX ON inventory (expiry_date) WHERE expiry_date IS NOT NULL;

-- ───────────────────────────── stock_movements ─────────────────────
-- Append-only ledger. Every change to inventory is one row here.
CREATE TABLE stock_movements (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL DEFAULT current_tenant(),
  warehouse_id      uuid NOT NULL,
  movement_type     varchar(10) NOT NULL
                    CHECK (movement_type IN ('receive','putaway','transfer','pick','adjust','count','status')),
  product_id        uuid NOT NULL,
  handling_unit_id  uuid,
  lot_no            varchar(40) NOT NULL DEFAULT '',
  serial_no         varchar(60) NOT NULL DEFAULT '',
  expiry_date       date,
  from_location_id  uuid,
  to_location_id    uuid,
  from_status       varchar(12),
  to_status         varchar(12),
  qty               numeric(14,3) NOT NULL CHECK (qty > 0),   -- in uom below
  uom               varchar(12)   NOT NULL,
  qty_base          numeric(14,3) NOT NULL CHECK (qty_base > 0),
  ref_doc           varchar(60),                               -- PO / order / count sheet
  actor             varchar(80),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (from_location_id IS NOT NULL OR to_location_id IS NOT NULL),
  FOREIGN KEY (tenant_id, warehouse_id)     REFERENCES warehouses (tenant_id, id),
  FOREIGN KEY (tenant_id, product_id)       REFERENCES products   (tenant_id, id),
  FOREIGN KEY (tenant_id, from_location_id) REFERENCES locations  (tenant_id, id),
  FOREIGN KEY (tenant_id, to_location_id)   REFERENCES locations  (tenant_id, id)
);
CREATE INDEX ON stock_movements (warehouse_id, created_at DESC);
CREATE INDEX ON stock_movements (product_id, created_at DESC);

-- ───────────────────────────── audit_log ───────────────────────────
-- Layout publishes, template edits, split / merge / resize on site.
CREATE TABLE audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL DEFAULT current_tenant(),
  entity      varchar(30) NOT NULL,
  entity_id   uuid NOT NULL,
  action      varchar(30) NOT NULL,
  before      jsonb,
  after       jsonb,
  actor       varchar(80),
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_log (tenant_id, entity, entity_id, at DESC);

-- updated_at triggers
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants','warehouses','zones','location_profiles','rack_templates','layouts',
                           'racks','locations','products','handling_units','inventory']
  LOOP
    EXECUTE format('CREATE TRIGGER %I_touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t, t);
  END LOOP;
END $$;

COMMIT;
