-- AWM · how many layers of a product may stand on each other, whatever the height of the cell. NULL = only the height decides.

BEGIN;
SET search_path = awm, public;

ALTER TABLE products ADD COLUMN max_stack_layers smallint CHECK (max_stack_layers > 0);

COMMIT;
