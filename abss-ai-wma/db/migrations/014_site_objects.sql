-- AWM · the plan shows what else is on site: RFID antennas over the goods, and machines, rooms and walls nothing can stand on.

BEGIN;
SET search_path = awm, public;

ALTER TABLE floor_areas DROP CONSTRAINT floor_areas_kind_check;
ALTER TABLE floor_areas ADD CONSTRAINT floor_areas_kind_check CHECK (kind IN ('zone', 'aisle', 'structure', 'antenna'));
-- How high an antenna hangs, or how tall a structure is. Tape and aisles are flat.
ALTER TABLE floor_areas ADD COLUMN height_mm integer NOT NULL DEFAULT 0 CHECK (height_mm >= 0);

COMMIT;
