#!/usr/bin/env bash
# Applies new migrations, once each, in file order. Safe to run on every deploy: never drops anything.
# Each file brings its own BEGIN/COMMIT; it is recorded in public.awm_schema_migrations only after it succeeds.
#   DATABASE_URL=postgresql://… bash db/migrate.sh            schema only
#   SEED_DEMO=1 DATABASE_URL=… bash db/migrate.sh             + pilot data, if the database has no tenants yet
#   AWM_ADMIN_EMAILS='a@x.com' …                               + these people are platform admins (db/bootstrap-admins.sql)
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL}"
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
psql_() { psql -v ON_ERROR_STOP=1 -q -X "$DATABASE_URL" "$@"; }

psql_ -c 'CREATE TABLE IF NOT EXISTS public.awm_schema_migrations (file text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())'

# A database built earlier by db/reset.sh has the schema but no record of it: take 001-003 as applied.
if [ "$(psql_ -tA -c "SELECT to_regclass('awm.locations') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.awm_schema_migrations)")" = "t" ]; then
  echo "AWM: existing schema found, recording 001-003 as applied"
  psql_ -c "INSERT INTO public.awm_schema_migrations (file) VALUES ('001_schema.sql'), ('002_rls.sql'), ('003_stock.sql')"
fi

applied=$(psql_ -tA -c 'SELECT file FROM public.awm_schema_migrations')
for path in db/migrations/*.sql; do
  file=$(basename "$path")
  if grep -qxF "$file" <<<"$applied"; then continue; fi
  echo "→ $file"
  psql_ -f "$path" -c "INSERT INTO public.awm_schema_migrations (file) VALUES ('$file')"
done

if [ "${SEED_DEMO:-0}" = "1" ] && [ "$(psql_ -tA -c 'SELECT count(*) FROM awm.tenants')" = "0" ]; then
  echo "AWM: empty database, loading pilot data"
  node scripts/seed-demo.ts | psql_
fi
if [ -n "${AWM_ADMIN_EMAILS:-}" ]; then
  psql_ -v emails="$AWM_ADMIN_EMAILS" -f db/bootstrap-admins.sql
fi
echo "AWM: database is up to date"
