#!/usr/bin/env bash
# Container entry: bring the schema up to date (pilot data on an empty database when SEED_DEMO=1), then serve.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?set DATABASE_URL}"

until pg_isready -q -d "$DATABASE_URL"; do sleep 1; done
bash db/migrate.sh
exec node apps/server/src/main.ts
