#!/usr/bin/env bash
# Proves scripts/backup-db.sh on the repository's own schema: the dump
# restores, a damaged one is refused, and nothing it must leave out is in it.
#   backup-selftest.sh <admin-db-url>   (a throwaway Postgres with PostGIS)
set -euo pipefail
admin="${1:?admin database url}"
base="${admin%/*}"
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
fresh() { psql "$admin" -q -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $1" -c "CREATE DATABASE $1" 2>/dev/null; }

fresh backup_src
for f in scripts/sql/ci-supabase-stub.sql docs/specs/infra/supabase-schema.sql docs/specs/infra/seed-badges.sql scripts/sql/backup-fixture.sql; do
  psql "$base/backup_src" -q -v ON_ERROR_STOP=1 -f "$f" > /dev/null 2> "$dir/err" || { grep ERROR "$dir/err"; exit 1; }
done

bash scripts/backup-db.sh dump "$base/backup_src" "$dir/b"
grep -qx $'backup_fixture.rows\t300' "$dir/b/tables.tsv" || { echo "FAIL: an unlisted schema was left out"; exit 1; }
# The fixture's 50 accounts plus any the schema itself adds (the former-member
# account): compare with the source, not a fixed number.
accounts=$(psql "$base/backup_src" -X -At -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM auth.users')
[ "$accounts" -ge 50 ] && grep -qx $'auth.users\t'"$accounts" "$dir/b/tables.tsv" || { echo "FAIL: accounts were left out"; exit 1; }
# To a file, then grep: piped under pipefail, grep -q's early exit on a match
# kills pg_restore with SIGPIPE and the check reads as "not found".
pg_restore -f "$dir/plain.sql" "$dir/b/database.dump"
if grep -q 'must-not-be-in-a-backup' "$dir/plain.sql"; then echo "FAIL: a session or vault row is in the dump"; exit 1; fi

fresh backup_dst
bash scripts/backup-db.sh verify "$dir/b" "$base/backup_dst"

# Encrypt for a throwaway key, open it with that key, restore what came out.
age-keygen -o "$dir/key" 2> /dev/null
file=$(bash scripts/backup-db.sh encrypt "$dir/b" "$(age-keygen -y "$dir/key")")
mkdir "$dir/opened"
age -d -i "$dir/key" "$file" | tar -C "$dir/opened" -xf -
fresh backup_dst
bash scripts/backup-db.sh verify "$dir/opened" "$base/backup_dst"

# A backup with rows missing must not pass.
fresh backup_dst
psql "$base/backup_src" -q -c "DELETE FROM backup_fixture.rows WHERE id > 100"
mkdir "$dir/damaged"; bash scripts/backup-db.sh dump "$base/backup_src" "$dir/damaged" > /dev/null
cp "$dir/b/tables.tsv" "$dir/damaged/tables.tsv"
if bash scripts/backup-db.sh verify "$dir/damaged" "$base/backup_dst" > "$dir/out" 2>&1; then echo "FAIL: a damaged backup passed"; exit 1; fi
grep -q 'backup_fixture.rows: 300 in production, 100 restored' "$dir/out" || { cat "$dir/out"; echo "FAIL: refused for another reason"; exit 1; }

# Nor one that leaves an object behind although every row is there.
fresh backup_dst
psql "$base/backup_dst" -q -c "CREATE FUNCTION public.assign_observation_to_project() RETURNS int LANGUAGE sql AS 'SELECT 1'"
if bash scripts/backup-db.sh verify "$dir/b" "$base/backup_dst" > "$dir/out" 2>&1; then echo "FAIL: a missing object passed"; exit 1; fi
grep -q 'FUNCTION assign_observation_to_project' "$dir/out" || { cat "$dir/out"; echo "FAIL: refused for another reason"; exit 1; }

# An error in the middle of a COPY quotes the row. The server's log is printed
# in a public place when the CI job ends, so it must not hold one, nor may the
# script's own output.
fresh backup_dst
psql "$base/backup_dst" -q -c "CREATE SCHEMA auth" -c "CREATE TABLE auth.users (id uuid, email text CHECK (email = 'none'))"
if bash scripts/backup-db.sh verify "$dir/b" "$base/backup_dst" > "$dir/out" 2>&1; then echo "FAIL: accounts did not restore and it passed"; exit 1; fi
if grep -q '@' "$dir/out"; then echo "FAIL: the output quotes a row"; exit 1; fi
[ "$(psql "$base/backup_dst" -At -c 'SHOW log_min_messages' -c 'SHOW log_min_error_statement' | sort -u)" = panic ] \
  || { echo "FAIL: the server's log would quote rows"; exit 1; }

# Into a new project: Supabase's own objects are there, none of ours.
fresh backup_dst
psql "$base/backup_dst" -q -v ON_ERROR_STOP=1 -f scripts/sql/ci-supabase-stub.sql > /dev/null 2>&1
psql "$base/backup_dst" -q -c "CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE)"
bash scripts/backup-db.sh restore "$dir/b" "$base/backup_dst"
psql "$base/backup_dst" -q -v ON_ERROR_STOP=1 -f docs/specs/infra/supabase-schema.sql > /dev/null 2>&1 || { echo "FAIL: the schema does not apply over a restored copy"; exit 1; }
if bash scripts/backup-db.sh restore "$dir/b" "$base/backup_dst" > "$dir/out" 2>&1; then echo "FAIL: restored over a database in use"; exit 1; fi
grep -q 'not empty' "$dir/out"

for d in backup_src backup_dst; do psql "$admin" -q -c "DROP DATABASE $d"; done
echo "backup self-test: ok"
