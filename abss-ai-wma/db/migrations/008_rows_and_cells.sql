-- AWM · floor blocks of several rows, and layouts edited one cell at a time.

BEGIN;
SET search_path = awm, public;

-- A floor block may be several rows deep. depth_mm stays the depth of ONE row; row_gap_mm is the walkway left
-- between two rows. Each row takes the next row number, so codes stay ZONE-ROW-BAY.
ALTER TABLE rack_templates
  ADD COLUMN rows       smallint NOT NULL DEFAULT 1 CHECK (rows BETWEEN 1 AND 50),
  ADD COLUMN row_gap_mm integer  NOT NULL DEFAULT 0 CHECK (row_gap_mm BETWEEN 0 AND 20000),
  ADD CONSTRAINT rack_templates_rows_on_floor CHECK (rows = 1 OR rack_type = 'floor_bulk');

-- Which of the template's cells this rack really has; NULL = all of them. Cells are "row.bay.level" in the template.
--   { "mode": "except", "cells": ["1.3.1"] }   all but these: cells deleted from the plan, or placed elsewhere
--   { "mode": "only",   "cells": ["1.3.1"] }   just these: a piece taken out of a rack and placed on its own
-- Both keep the row and bay numbers of the rack, so a cell placed elsewhere keeps its code, id and stock.
ALTER TABLE racks
  ADD COLUMN cell_filter jsonb CHECK (cell_filter IS NULL OR (
    jsonb_typeof(cell_filter) = 'object' AND cell_filter->>'mode' IN ('except', 'only') AND jsonb_typeof(cell_filter->'cells') = 'array'));

COMMIT;
