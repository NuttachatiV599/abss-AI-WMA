-- AWM · rights ticked per person, on top of their role.
-- A role gives defaults (apps/server/public/roles.js). `allow` and `deny` keep only how one person differs from them,
-- so nothing is stored for people who simply follow their role. Managing people is never among them: the functions
-- below keep asking for the admin role itself, so nobody can be ticked into giving rights.

BEGIN;
SET search_path = awm, public;

ALTER TABLE memberships
  ADD COLUMN allow text[] NOT NULL DEFAULT '{}',
  ADD COLUMN deny  text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT memberships_rights CHECK (NOT allow && deny AND NOT (allow || deny) && ARRAY['people', 'view']
    AND array_position(allow, NULL) IS NULL AND array_position(deny, NULL) IS NULL);

-- The same three functions with the new columns at the end. The version of the API that runs while this is applied
-- reads columns by name and calls set_company_member with three values, so it keeps working.
DROP FUNCTION login(text);
CREATE FUNCTION login(p_email text)
RETURNS TABLE (user_id uuid, email text, display_name text, is_platform_admin boolean,
               tenant_id uuid, tenant_code text, tenant_name text, role text, allow text[], deny text[])
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
DECLARE
  v_user awm.users;
BEGIN
  SELECT * INTO v_user FROM awm.users u WHERE u.email = lower(btrim(p_email));
  IF NOT FOUND THEN RETURN; END IF;
  -- once a minute is plenty, and keeps most requests read-only
  UPDATE awm.users u SET last_seen_at = now()
   WHERE u.id = v_user.id AND (u.last_seen_at IS NULL OR u.last_seen_at < now() - interval '1 minute');
  RETURN QUERY
    SELECT v_user.id, v_user.email::text, v_user.display_name::text, v_user.is_platform_admin,
           t.id, t.code::text, t.name::text, m.role::text, m.allow, m.deny
      FROM (SELECT 1) one
      LEFT JOIN awm.memberships m ON m.user_id = v_user.id
      LEFT JOIN awm.tenants t ON t.id = m.tenant_id AND t.is_active
     WHERE m.user_id IS NULL OR t.id IS NOT NULL
     ORDER BY t.name;
END $$;

DROP FUNCTION company_members();
CREATE FUNCTION company_members()
RETURNS TABLE (user_id uuid, email text, display_name text, role text, last_seen_at timestamptz, created_at timestamptz, allow text[], deny text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  PERFORM awm.assert_company_admin();
  RETURN QUERY
    SELECT u.id, u.email::text, u.display_name::text, m.role::text, u.last_seen_at, m.created_at, m.allow, m.deny
      FROM awm.memberships m JOIN awm.users u ON u.id = m.user_id
     WHERE m.tenant_id = current_tenant()
     ORDER BY m.role = 'admin' DESC, u.email;
END $$;

-- Adds a person to the current company, or changes their role, their own rights, or both.
-- Without p_allow and p_deny, someone who keeps their role keeps their rights, and a new role starts from its defaults.
DROP FUNCTION set_company_member(text, text, text);
CREATE FUNCTION set_company_member(p_email text, p_role text, p_display_name text DEFAULT NULL,
                                   p_allow text[] DEFAULT NULL, p_deny text[] DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
DECLARE
  v_email text := lower(btrim(p_email));
  v_id    uuid;
  v_by    text := (SELECT u.email FROM awm.users u WHERE u.id = current_app_user());
BEGIN
  PERFORM awm.assert_company_admin();
  INSERT INTO awm.users (email, display_name) VALUES (v_email, nullif(btrim(p_display_name), ''))
  ON CONFLICT (email) DO UPDATE SET display_name = coalesce(nullif(btrim(p_display_name), ''), awm.users.display_name)
  RETURNING id INTO v_id;
  INSERT INTO awm.memberships AS m (tenant_id, user_id, role, created_by, allow, deny)
  VALUES (current_tenant(), v_id, p_role, v_by, coalesce(p_allow, '{}'), coalesce(p_deny, '{}'))
  ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role,
    allow = coalesce(p_allow, CASE WHEN m.role = EXCLUDED.role THEN m.allow ELSE '{}' END),
    deny  = coalesce(p_deny,  CASE WHEN m.role = EXCLUDED.role THEN m.deny  ELSE '{}' END);
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION login(text), company_members(), set_company_member(text, text, text, text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION login(text), company_members(), set_company_member(text, text, text, text[], text[]) TO awm_app;

COMMIT;
