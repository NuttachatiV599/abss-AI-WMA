#!/usr/bin/env bash
# Drops and rebuilds the awm schema from migrations. Dev only.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL}"
psql -v ON_ERROR_STOP=1 -q "$DATABASE_URL" -c 'DROP SCHEMA IF EXISTS awm CASCADE'
for f in "$(dirname "$0")"/migrations/*.sql; do
  echo "→ $(basename "$f")"
  psql -v ON_ERROR_STOP=1 -q "$DATABASE_URL" -f "$f"
done
