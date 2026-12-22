-- Integration test: login, roles and company admin, as the API role awm_app. Rolled back afterwards.
\set ON_ERROR_STOP 1
BEGIN;
SET search_path = awm, public;

-- as the owner (like db/bootstrap-admins.sql): start from nobody, then one platform admin, admin of DEMO
ALTER TABLE memberships DISABLE TRIGGER memberships_keep_one_admin;
DELETE FROM memberships;
ALTER TABLE memberships ENABLE TRIGGER memberships_keep_one_admin;
INSERT INTO users (email, is_platform_admin) VALUES ('boss@test.local', true);
INSERT INTO memberships (tenant_id, user_id, role) SELECT '00000000-0000-4000-8000-000000000001', id, 'admin' FROM users WHERE email = 'boss@test.local';

SET LOCAL ROLE awm_app;
CREATE TEMP TABLE t (k text PRIMARY KEY, v uuid);

CREATE FUNCTION pg_temp.expect_error(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE stmt;
  RAISE EXCEPTION 'FAIL: % should have been refused', label;
EXCEPTION WHEN raise_exception THEN RAISE;
          WHEN OTHERS THEN RAISE NOTICE 'ok  · % refused (%)', label, SQLERRM;
END $$;
CREATE FUNCTION pg_temp.check(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'FAIL: %', label; END IF;
  RAISE NOTICE 'ok  · %', label;
END $$;
-- act as someone, in a company (what apps/server/src/db.ts does per request)
CREATE FUNCTION pg_temp.act(p_email text, p_tenant uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('app.user_id', coalesce((SELECT user_id::text FROM awm.login(p_email) LIMIT 1), ''), true),
         set_config('app.tenant_id', coalesce(p_tenant::text, ''), true);
$$;

-- ── who is who ──
SELECT pg_temp.check(NOT EXISTS (SELECT 1 FROM login('stranger@gmail.com')), 'unknown email → no login rows');
SELECT pg_temp.check((SELECT count(*) = 1 AND bool_and(tenant_code = 'DEMO' AND role = 'admin' AND is_platform_admin)
                        FROM login('  BOSS@test.local ')), 'login is case- and space-insensitive, returns DEMO admin');
SELECT pg_temp.expect_error('SELECT * FROM users', 'awm_app reading users directly');
SELECT pg_temp.expect_error($$INSERT INTO memberships (tenant_id, user_id, role) VALUES ('00000000-0000-4000-8000-000000000001', gen_random_uuid(), 'admin')$$,
                            'awm_app writing memberships directly');

-- ── an admin manages people ──
SELECT pg_temp.act('boss@test.local', '00000000-0000-4000-8000-000000000001');
INSERT INTO t SELECT 'op', set_company_member('Op@Test.local', 'operator', 'พนักงาน A');
SELECT pg_temp.check((SELECT role FROM company_members() WHERE email = 'op@test.local') = 'operator', 'admin added an operator');
SELECT pg_temp.check((SELECT count(*) FROM memberships) = 2, 'admin sees the 2 DEMO memberships');
SELECT pg_temp.expect_error($$SELECT set_company_member('x@test.local', 'owner')$$, 'an unknown role');
SELECT pg_temp.expect_error($$SELECT remove_company_member(current_app_user())$$, 'removing the last admin');
SELECT pg_temp.expect_error($$SELECT set_company_member('boss@test.local', 'viewer')$$, 'demoting the last admin');

-- ── an operator cannot ──
SELECT pg_temp.act('op@test.local', '00000000-0000-4000-8000-000000000001');
SELECT pg_temp.check((SELECT role FROM login('op@test.local')) = 'operator', 'operator logs in as operator');
SELECT pg_temp.expect_error($$SELECT * FROM company_members()$$, 'operator listing members');
SELECT pg_temp.expect_error($$SELECT set_company_member('op@test.local', 'admin')$$, 'operator promoting self');
SELECT pg_temp.expect_error($$SELECT * FROM all_companies()$$, 'operator listing companies');
SELECT pg_temp.expect_error($$SELECT create_company('X', 'X', 'op@test.local')$$, 'operator creating a company');

-- ── an admin of DEMO pointing app.tenant_id at OTHER gets nothing ──
SELECT pg_temp.act('boss@test.local', '00000000-0000-4000-8000-000000000002');
SELECT pg_temp.expect_error($$SELECT * FROM company_members()$$, 'DEMO admin managing OTHER');
SELECT pg_temp.check((SELECT count(*) FROM memberships) = 0, 'OTHER memberships invisible to DEMO admin');

-- ── platform admin creates a company ──
SELECT pg_temp.act('boss@test.local', NULL);
INSERT INTO t SELECT 'abss', create_company('abss', 'ABSS Co., Ltd.', 'it@abss.test');
SELECT pg_temp.check((SELECT count(*) FROM all_companies() WHERE code = 'ABSS' AND members = 2) = 1, 'ABSS created with 2 admins');
SELECT pg_temp.check((SELECT role FROM login('it@abss.test')) = 'admin', 'first admin of ABSS can log in');
SELECT pg_temp.check((SELECT count(*) FROM login('boss@test.local')) = 2, 'creator now sees DEMO and ABSS');
SELECT pg_temp.expect_error($$SELECT create_company('ABSS', 'dup', 'a@b.c')$$, 'a duplicate company code');

-- the new admin removes the creator; the creator cannot then come back on their own
SELECT pg_temp.act('it@abss.test', (SELECT v FROM t WHERE k = 'abss'));
SELECT remove_company_member((SELECT user_id FROM login('boss@test.local') WHERE tenant_code = 'ABSS'));
SELECT pg_temp.check((SELECT count(*) FROM company_members()) = 1, 'ABSS admin removed the platform admin');
SELECT pg_temp.act('boss@test.local', (SELECT v FROM t WHERE k = 'abss'));
SELECT pg_temp.expect_error($$SELECT set_company_member('boss@test.local', 'admin')$$, 'removed admin re-adding self');

\echo users_roles: all checks passed
ROLLBACK;
