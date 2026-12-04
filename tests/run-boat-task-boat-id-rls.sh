#!/usr/bin/env bash
# Apply supabase_schema.sql and run the boat_tasks boat_id RLS cases.
# Exits non-zero while a member of two boats can move another crew's task.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DB="${BOAT_TASK_RLS_DB:-delebaad_boat_task_rls}"

if psql -d postgres -c 'SELECT 1' >/dev/null 2>&1; then
  PSQL=(psql -v ON_ERROR_STOP=1)
else
  PSQL=(sudo -u postgres psql -v ON_ERROR_STOP=1)
fi

cleanup() {
  "${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS \"${DB}\";" >/dev/null 2>&1 || true
}
trap cleanup EXIT

cleanup
"${PSQL[@]}" -d postgres -c "CREATE DATABASE \"${DB}\";"
"${PSQL[@]}" -d "$DB" -f "$ROOT/tests/sql/boat_task_rls_bootstrap.sql"
"${PSQL[@]}" -d "$DB" -f "$ROOT/supabase_schema.sql"
"${PSQL[@]}" -d "$DB" -f "$ROOT/tests/sql/boat_task_rls_cases.sql"
