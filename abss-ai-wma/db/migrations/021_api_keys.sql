-- AWM · keys for outside systems (ERP, accounting, online shops) that call /api/v1.
-- Only the SHA-256 of a key is kept, so nobody can read a key back, not even from a copy of the database.
-- awm_app cannot touch the table: it goes through the functions below, which ask for the company's admin, as for people.

BEGIN;
SET search_path = awm, public;

CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          varchar(60) NOT NULL,                    -- the system it is for; history names it
  hint          varchar(12) NOT NULL,                    -- how the key starts, to tell keys apart
  hash          bytea NOT NULL UNIQUE CHECK (length(hash) = 32),
  rights        text[] NOT NULL CHECK (cardinality(rights) > 0 AND rights <@ ARRAY['view', 'products', 'orders', 'purchases']
                                       AND array_position(rights, NULL) IS NULL),
  created_by    varchar(254) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_by    varchar(254),
  revoked_at    timestamptz
);
CREATE UNIQUE INDEX api_keys_live_name ON api_keys (tenant_id, lower(name)) WHERE revoked_at IS NULL;

-- Not FORCE, like users and memberships: a key is looked up before the company is known.
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;          -- no policy: awm_app sees nothing
REVOKE ALL ON api_keys FROM awm_app;

-- A live key of an active company, or no row.
CREATE FUNCTION api_login(p_hash bytea)
RETURNS TABLE (key_id uuid, name text, rights text[], tenant_id uuid, tenant_code text, tenant_name text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
#variable_conflict use_column
BEGIN
  UPDATE awm.api_keys k SET last_used_at = now()
   WHERE k.hash = p_hash AND k.revoked_at IS NULL AND (k.last_used_at IS NULL OR k.last_used_at < now() - interval '5 minutes');
  RETURN QUERY
    SELECT k.id, k.name::text, k.rights, t.id, t.code::text, t.name::text
      FROM awm.api_keys k JOIN awm.tenants t ON t.id = k.tenant_id AND t.is_active
     WHERE k.hash = p_hash AND k.revoked_at IS NULL;
END $$;

CREATE FUNCTION company_api_keys()
RETURNS TABLE (id uuid, name text, hint text, rights text[], created_by text, created_at timestamptz, last_used_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = awm, public AS $$
#variable_conflict use_column
BEGIN
  PERFORM awm.assert_company_admin();
  RETURN QUERY
    SELECT k.id, k.name::text, k.hint::text, k.rights, k.created_by::text, k.created_at, k.last_used_at
      FROM awm.api_keys k WHERE k.tenant_id = current_tenant() AND k.revoked_at IS NULL ORDER BY k.created_at;
END $$;

CREATE FUNCTION create_api_key(p_name text, p_hint text, p_hash bytea, p_rights text[]) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
DECLARE
  v_id uuid;
BEGIN
  PERFORM awm.assert_company_admin();
  INSERT INTO awm.api_keys (tenant_id, name, hint, hash, rights, created_by)
  VALUES (current_tenant(), p_name, p_hint, p_hash, p_rights, (SELECT u.email FROM awm.users u WHERE u.id = current_app_user()))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Works from the next request on. The row stays: history refers to it. False = no such live key.
CREATE FUNCTION revoke_api_key(p_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  PERFORM awm.assert_company_admin();
  UPDATE awm.api_keys SET revoked_at = now(), revoked_by = (SELECT u.email FROM awm.users u WHERE u.id = current_app_user())
   WHERE id = p_id AND tenant_id = current_tenant() AND revoked_at IS NULL;
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION api_login(bytea), company_api_keys(), create_api_key(text, text, bytea, text[]), revoke_api_key(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_login(bytea), company_api_keys(), create_api_key(text, text, bytea, text[]), revoke_api_key(uuid) TO awm_app;

-- Outside systems find a pick order by their own document number.
CREATE INDEX ON pick_orders (warehouse_id, ref_doc) WHERE ref_doc IS NOT NULL;

COMMIT;
