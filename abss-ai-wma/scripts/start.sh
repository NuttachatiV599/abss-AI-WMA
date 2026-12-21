#!/usr/bin/env bash
# Container entry: build the schema on first start, load the pilot data if asked, then serve.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL}"

until pg_isready -q -d "$DATABASE_URL"; do sleep 1; done

if [ "$(psql -tA "$DATABASE_URL" -c "SELECT to_regclass('awm.locations') IS NOT NULL")" != "t" ]; then
  echo "AWM: first start, building schema"
  bash db/reset.sh
  if [ "${SEED_DEMO:-0}" = "1" ]; then
    echo "AWM: loading pilot data"
    node scripts/seed-demo.ts | psql -v ON_ERROR_STOP=1 -q "$DATABASE_URL"
  fi
fi

exec node apps/server/src/main.ts
