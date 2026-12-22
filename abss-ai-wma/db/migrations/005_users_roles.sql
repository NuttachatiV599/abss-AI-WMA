-- AWM · people, companies and roles.
-- Cloudflare Access proves who someone is (an email). This file decides what they may do:
--   users        one row per email, across all companies (platform-wide, never visible to awm_app directly)
--   memberships  which company (tenant) a user belongs to, and with which role
-- Roles, weakest first: viewer (look) < operator (receive / pick / transfer) < manager (edit cells and templates)
-- < admin (manage the company's people). A platform admin may also create companies.
--
-- awm_app can only READ its own company's memberships (RLS). Every write goes through the SECURITY DEFINER
-- functions below, which check that the person making the request (app.user_id) is an admin of the company
-- (app.tenant_id). So even a bug in the API cannot let an operator give themselves admin.

BEGIN;
SET search_path = awm, public;

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              varchar(254) NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND email LIKE '%_@_%'),
  display_name       varchar(120),
  is_platform_admin  boolean NOT NULL DEFAULT false,
  last_seen_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER users_touch BEFORE UPDATE OF email, display_name, is_platform_admin ON users
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE memberships (
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        varchar(10) NOT NULL CHECK (role IN ('viewer', 'operator', 'manager', 'admin')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  varchar(254),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX ON memberships (user_id);

-- A company always keeps at least one admin, so nobody can lock everyone out by mistake.
CREATE FUNCTION keep_one_admin() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.role = 'admin' AND (TG_OP = 'DELETE' OR NEW.role <> 'admin')
     AND NOT EXISTS (SELECT 1 FROM awm.memberships WHERE tenant_id = OLD.tenant_id AND role = 'admin') THEN
    RAISE EXCEPTION 'last admin of the company cannot be removed' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER memberships_keep_one_admin AFTER UPDATE OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION keep_one_admin();

-- Not FORCE: the owner (and so the SECURITY DEFINER functions) must see across companies to log people in.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;          -- no policy: awm_app sees nothing
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memberships USING (tenant_id = current_tenant());

REVOKE ALL ON users, memberships FROM awm_app;
GRANT SELECT ON memberships TO awm_app;

-- The user of the current request, set by the API next to app.tenant_id.
CREATE FUNCTION current_app_user() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- ───────────── login: email → the user and every company they belong to ─────────────
-- One row per membership; a known user with no company yet gets one row with tenant_id NULL.
-- No row at all = this email is not registered.
CREATE FUNCTION login(p_email text)
RETURNS TABLE (user_id uuid, email text, display_name text, is_platform_admin boolean,
               tenant_id uuid, tenant_code text, tenant_name text, role text)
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
           t.id, t.code::text, t.name::text, m.role::text
      FROM (SELECT 1) one
      LEFT JOIN awm.memberships m ON m.user_id = v_user.id
      LEFT JOIN awm.tenants t ON t.id = m.tenant_id AND t.is_active
     WHERE m.user_id IS NULL OR t.id IS NOT NULL
     ORDER BY t.name;
END $$;

-- ───────────── guards ─────────────
CREATE FUNCTION assert_company_admin() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  IF current_tenant() IS NULL OR NOT EXISTS (
       SELECT 1 FROM awm.memberships m
        WHERE m.tenant_id = current_tenant() AND m.user_id = current_app_user() AND m.role = 'admin') THEN
    RAISE EXCEPTION 'company admin role required' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE FUNCTION assert_platform_admin() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM awm.users u WHERE u.id = current_app_user() AND u.is_platform_admin) THEN
    RAISE EXCEPTION 'platform admin role required' USING ERRCODE = '42501';
  END IF;
END $$;

-- ───────────── the company's people (admin only) ─────────────
CREATE FUNCTION company_members()
RETURNS TABLE (user_id uuid, email text, display_name text, role text, last_seen_at timestamptz, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  PERFORM awm.assert_company_admin();
  RETURN QUERY
    SELECT u.id, u.email::text, u.display_name::text, m.role::text, u.last_seen_at, m.created_at
      FROM awm.memberships m JOIN awm.users u ON u.id = m.user_id
     WHERE m.tenant_id = current_tenant()
     ORDER BY m.role = 'admin' DESC, u.email;
END $$;

-- Adds a person to the current company, or changes their role. Creates the user on first sight of the email.
CREATE FUNCTION set_company_member(p_email text, p_role text, p_display_name text DEFAULT NULL) RETURNS uuid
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
  INSERT INTO awm.memberships (tenant_id, user_id, role, created_by) VALUES (current_tenant(), v_id, p_role, v_by)
  ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role;
  RETURN v_id;
END $$;

CREATE FUNCTION remove_company_member(p_user_id uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  PERFORM awm.assert_company_admin();
  DELETE FROM awm.memberships WHERE tenant_id = current_tenant() AND user_id = p_user_id;
END $$;

-- ───────────── companies (platform admin only) ─────────────
CREATE FUNCTION all_companies()
RETURNS TABLE (id uuid, code text, name text, is_active boolean, members bigint, created_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = awm, public AS $$
BEGIN
  PERFORM awm.assert_platform_admin();
  RETURN QUERY
    SELECT t.id, t.code::text, t.name::text, t.is_active, count(m.user_id), t.created_at
      FROM awm.tenants t LEFT JOIN awm.memberships m ON m.tenant_id = t.id
     GROUP BY t.id ORDER BY t.name;
END $$;

-- A new company with its first admin. The platform admin who creates it joins as admin too, to help set it up
-- (they can remove themselves later, as long as another admin remains).
CREATE FUNCTION create_company(p_code text, p_name text, p_admin_email text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = awm, public AS $$
DECLARE
  v_tenant uuid;
  v_admin  uuid;
  v_by     text := (SELECT u.email FROM awm.users u WHERE u.id = current_app_user());
BEGIN
  PERFORM awm.assert_platform_admin();
  INSERT INTO awm.tenants (code, name) VALUES (upper(btrim(p_code)), btrim(p_name)) RETURNING id INTO v_tenant;
  INSERT INTO awm.users (email) VALUES (lower(btrim(p_admin_email)))
  ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id INTO v_admin;
  INSERT INTO awm.memberships (tenant_id, user_id, role, created_by) VALUES
    (v_tenant, v_admin, 'admin', v_by),
    (v_tenant, current_app_user(), 'admin', v_by)
  ON CONFLICT DO NOTHING;
  RETURN v_tenant;
END $$;

-- Only awm_app may call these; nobody else needs to.
REVOKE ALL ON FUNCTION login(text), assert_company_admin(), assert_platform_admin(), company_members(),
  set_company_member(text, text, text), remove_company_member(uuid), all_companies(), create_company(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION current_app_user(), login(text), company_members(), set_company_member(text, text, text),
  remove_company_member(uuid), all_companies(), create_company(text, text, text) TO awm_app;

COMMIT;
