-- AWM · what the bell says about stock: goods running out, goods about to expire, cells that carry too much.
-- An alert is not stored: it is worked out from the stock each time (src/alerts.ts) and is gone when its cause is.
-- Kept here is only what people set, and who has looked at which alert.

BEGIN;
SET search_path = awm, public;

-- In base units, for all warehouses together. NULL: nobody wants to be told.
ALTER TABLE products ADD COLUMN min_stock numeric(14,3) CHECK (min_stock > 0);

-- No row: the default in src/alerts.ts.
CREATE TABLE alert_settings (
  tenant_id     uuid PRIMARY KEY DEFAULT current_tenant() REFERENCES tenants(id),
  expiry_days   integer NOT NULL CHECK (expiry_days BETWEEN 1 AND 730)
);

-- Who has looked at an alert; the row goes when the alert does, so the same trouble coming back is news again.
CREATE TABLE alert_views (
  tenant_id     uuid NOT NULL DEFAULT current_tenant() REFERENCES tenants(id),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alert         text NOT NULL,                           -- its id, as src/alerts.ts makes it
  seen_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, alert)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['alert_settings','alert_views']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE DELETE ON alert_settings FROM awm_app;

COMMIT;
