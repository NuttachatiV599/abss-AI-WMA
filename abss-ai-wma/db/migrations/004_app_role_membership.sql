-- AWM · let the API's login role switch to awm_app.
-- On a self-hosted superuser this is a no-op. On managed Postgres (Neon, Supabase) the owner role is not a
-- superuser: since PostgreSQL 16 the role that creates awm_app only gets ADMIN on it, not SET, so
-- `SET LOCAL ROLE awm_app` (apps/server/src/db.ts) would be refused without this grant.

DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    IF NOT pg_has_role(current_user, 'awm_app', 'SET') THEN
      EXECUTE format('GRANT awm_app TO %I WITH INHERIT FALSE, SET TRUE', current_user);
    END IF;
  ELSIF NOT pg_has_role(current_user, 'awm_app', 'MEMBER') THEN
    EXECUTE format('GRANT awm_app TO %I', current_user);
  END IF;
END $$;
