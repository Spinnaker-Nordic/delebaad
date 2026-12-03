#!/usr/bin/env bash
# Apply supabase_schema.sql on a throwaway database and run the boat_tasks
# creator-authorization spec. Exits non-zero while the vulnerability is present.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DB_NAME="delebaad_task_auth_test"

cd "$ROOT"

sudo -u postgres psql -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists ${DB_NAME};"
sudo -u postgres psql -v ON_ERROR_STOP=1 -d postgres -c "create database ${DB_NAME};"
sudo -u postgres psql -v ON_ERROR_STOP=1 -d "${DB_NAME}" -f tests/boat_task_creator_auth/setup.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 -d "${DB_NAME}" -f supabase_schema.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 -d "${DB_NAME}" -f tests/boat_task_creator_auth/attack.sql

echo "boat_task_creator_auth: passed"
