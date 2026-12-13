#!/usr/bin/env bash
# Disposable database for the SQL suites. Creates a throwaway PostgreSQL
# cluster, adds the few Supabase objects the migrations reference (roles,
# auth.role(), storage.buckets), applies every migration in order, runs every
# supabase/tests/*.sql file, then deletes the cluster.
#
# Never point this at a real project. The suites truncate tables.
#
#   supabase/tests/run-local.sh             # all suites
#   supabase/tests/run-local.sh google_budget.sql
#   KEEP_DB=1 supabase/tests/run-local.sh   # leave it running, print the URL
#
# Needs PostgreSQL 15+ server binaries (initdb, pg_ctl). On a Mac with the
# Supabase CLI you can instead run `supabase db reset` and point psql at it.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
BIN=${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}
[ -x "$BIN/initdb" ] || BIN=$(dirname "$(command -v initdb)")
PORT=${PGPORT_LOCAL:-$((55000 + RANDOM % 4000))}
DATA=$(mktemp -d "${TMPDIR:-/tmp}/bec-pg.XXXXXX")
RUN_AS=()
if [ "$(id -u)" = 0 ]; then
  chown postgres "$DATA"
  RUN_AS=(runuser -u postgres --)
fi

cleanup() {
  if [ "${KEEP_DB:-}" != 1 ]; then
    "${RUN_AS[@]}" "$BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
    rm -rf "$DATA"
  fi
}
trap cleanup EXIT

# UTF8 like a Supabase database, so char_length, normalize() and regex
# classes treat accented names as production does. Override the locale with
# PG_TEST_LOCALE where C.UTF-8 is missing (for example en_US.UTF-8).
"${RUN_AS[@]}" "$BIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 \
  --locale="${PG_TEST_LOCALE:-C.UTF-8}" >/dev/null
"${RUN_AS[@]}" "$BIN/pg_ctl" -D "$DATA" -l "$DATA/log" \
  -o "-p $PORT -k $DATA -c listen_addresses=''" -w start >/dev/null
URL="postgresql://postgres@/postgres?host=$DATA&port=$PORT"
PSQL=(psql "$URL" -X -q -v ON_ERROR_STOP=1)

# Minimal stand-ins for objects Supabase provides. Real projects already have them.
"${PSQL[@]}" <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema auth;
create function auth.role() returns text language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.role', true), '') $$;
create schema extensions;
create schema storage;
create table storage.buckets (
  id text primary key, name text not null, public boolean default false,
  file_size_limit bigint, allowed_mime_types text[]
);
SQL

for migration in "$ROOT"/supabase/migrations/*.sql; do
  "${PSQL[@]}" -f "$migration"
done
echo "Applied $(ls "$ROOT"/supabase/migrations/*.sql | wc -l) migrations"

if [ "$#" -gt 0 ]; then
  suites=("$@")
else
  suites=($(cd "$ROOT/supabase/tests" && ls *.sql))
fi
for suite in "${suites[@]}"; do
  "${PSQL[@]}" -f "$ROOT/supabase/tests/$suite"
  echo "ok  $suite"
done

if [ "${KEEP_DB:-}" = 1 ]; then
  echo "Database left running: $URL"
fi
