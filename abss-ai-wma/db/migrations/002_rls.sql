-- AWM · tenant isolation (Row-Level Security)
-- The API connects as a role that is a member of awm_app and sets app.tenant_id per transaction.
-- Without app.tenant_id set, every tenant table reads as empty.

BEGIN;
SET search_path = awm, public;

DO $$ BEGIN
  CREATE ROLE awm_app NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

GRANT USAGE ON SCHEMA awm TO awm_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA awm TO awm_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA awm TO awm_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA awm TO awm_app;
REVOKE INSERT, UPDATE, DELETE ON tenants FROM awm_app;          -- tenants are created by the platform
REVOKE UPDATE, DELETE ON stock_movements, audit_log FROM awm_app; -- append-only

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = current_tenant());

-- Plain tenant tables
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['warehouses','zones','layouts','racks','locations','products','product_uoms',
                           'handling_units','inventory','stock_movements','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                      USING (tenant_id = current_tenant())
                      WITH CHECK (tenant_id = current_tenant())$p$, t);
  END LOOP;
END $$;

-- Catalog tables: built-in rows (tenant_id NULL) are readable by all, writable by none
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['location_profiles','rack_templates']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY catalog_read ON %I FOR SELECT USING (tenant_id IS NULL OR tenant_id = current_tenant())', t);
    EXECUTE format('CREATE POLICY catalog_insert ON %I FOR INSERT WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('CREATE POLICY catalog_update ON %I FOR UPDATE USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('CREATE POLICY catalog_delete ON %I FOR DELETE USING (tenant_id = current_tenant())', t);
  END LOOP;
END $$;

COMMIT;
