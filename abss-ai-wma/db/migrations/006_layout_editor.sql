-- AWM · 2D Layout Editor: floor markings (zone tape, aisles) and safe draft editing.

BEGIN;
SET search_path = awm, public;

-- Goes up by one on every save: a browser that saves an old copy of the draft is refused, not merged.
ALTER TABLE layouts ADD COLUMN revision integer NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX layouts_one_draft ON layouts (warehouse_id) WHERE status = 'draft';

-- What is painted or taped on the floor. Belongs to a layout version, like racks, so it is drafted and
-- published with them. Upright rectangles: corner (x, y), width along X, length along Y.
CREATE TABLE floor_areas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  layout_id     uuid NOT NULL,
  kind          varchar(10) NOT NULL CHECK (kind IN ('zone','aisle')),
  zone_id       uuid,                                   -- which zone the tape marks; none for an aisle
  name          varchar(80) NOT NULL DEFAULT '',
  pos_x_mm      integer NOT NULL,
  pos_y_mm      integer NOT NULL,
  width_mm      integer NOT NULL CHECK (width_mm  > 0),
  length_mm     integer NOT NULL CHECK (length_mm > 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'zone') = (zone_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, layout_id) REFERENCES layouts (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, zone_id)   REFERENCES zones   (tenant_id, id)
);
CREATE INDEX ON floor_areas (layout_id);

ALTER TABLE floor_areas ENABLE ROW LEVEL SECURITY;
ALTER TABLE floor_areas FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON floor_areas
  USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON floor_areas TO awm_app;

COMMIT;
