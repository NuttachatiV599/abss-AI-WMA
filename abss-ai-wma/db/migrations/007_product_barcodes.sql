-- AWM · product register: a barcode names exactly one product and unit within a company,
-- so scanning it can never be ambiguous. The base unit's barcode is its product_uoms row with factor 1.

BEGIN;
SET search_path = awm, public;

CREATE UNIQUE INDEX product_uoms_barcode_key ON product_uoms (tenant_id, barcode) WHERE barcode IS NOT NULL;

COMMIT;
