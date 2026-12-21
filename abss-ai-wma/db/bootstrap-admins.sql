-- AWM · make sure the platform owners can always get in.
--   psql -v emails='a@x.com, b@y.co.th' -f db/bootstrap-admins.sql
-- Each email becomes a platform admin (may create companies) and an admin of the pilot company DEMO, if it exists.
-- Safe to run on every deploy: it only adds, never removes or demotes anyone.
\set ON_ERROR_STOP 1
BEGIN;
SET search_path = awm, public;
CREATE TEMP TABLE boot ON COMMIT DROP AS
  SELECT DISTINCT lower(btrim(e)) AS email FROM unnest(string_to_array(:'emails', ',')) e WHERE btrim(e) <> '';
INSERT INTO users (email, is_platform_admin) SELECT email, true FROM boot
ON CONFLICT (email) DO UPDATE SET is_platform_admin = true;
INSERT INTO memberships (tenant_id, user_id, role, created_by)
  SELECT t.id, u.id, 'admin', 'bootstrap' FROM boot b JOIN users u USING (email) JOIN tenants t ON t.code = 'DEMO'
ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = 'admin';
SELECT format('AWM: %s platform admin(s) ready', count(*)) AS msg FROM boot \gset
\echo :msg
COMMIT;
