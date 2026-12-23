#!/usr/bin/env bash
# Database backup: dump, prove the dump restores, encrypt.
# Runbook: docs/runbooks/backups.md. Run by .github/workflows/backup.yml.
#
#   backup-db.sh dump    <db-url> <dir>           database.dump and the lists beside it
#   backup-db.sh verify  <dir> <empty-db-url>     restores it there and compares row counts
#   backup-db.sh restore <dir> <new-project-url>  restores it into a new Supabase project
#   backup-db.sh encrypt <dir> <age-recipient>    prints the path of the encrypted file
#
# The dump holds every schema except the ones Supabase or Postgres manage
# (MANAGED below), so a schema added later is included without editing this
# file. Sign-in accounts (auth.users, auth.identities) are included; sessions,
# tokens and one-time codes are not: nobody should be able to sign in with a
# backup. The vault (server secrets) is never read.
#
# Prints counts only: Actions logs of this repository are public.
set -euo pipefail

MANAGED="'information_schema','extensions','vault','storage','realtime','_realtime','supabase_functions','supabase_migrations','_analytics','_supavisor','graphql','graphql_public','pgbouncer','net','cron','pgsodium','pgsodium_masks','pgmq','topology','tiger','tiger_data'"
# auth tables whose rows are worth restoring; the structure of all of them is dumped.
AUTH_ROWS="'users','identities'"

# Supabase's pooler answers on 6543 in transaction mode, where pg_dump does
# not work; the same host answers on 5432 in session mode.
session_url() { sed -E 's#(\.pooler\.supabase\.com):6543/#\1:5432/#' <<<"$1"; }

sql() { psql "$1" -X -At -F $'\t' -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate "${@:2}"; }

# "schema.table <tab> rows" for each table whose rows are in the dump.
table_counts() {
  sql "$1" <<SQL
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT n.nspname || '.' || c.relname,
       (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM ONLY %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'r'
   AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT IN ($MANAGED)
   AND (n.nspname <> 'auth' OR c.relname IN ($AUTH_ROWS))
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
 ORDER BY 1;
ROLLBACK;
SQL
}

# The extensions production has, where this server offers them; the
# Supabase-only ones (vault, pg_cron, pg_net, …) hold nothing we dump.
create_extensions() {
  local url="$1" dir="$2" ext schema
  while IFS=$'\t' read -r ext schema; do
    [ "$(sql "$url" -v e="$ext" <<<"SELECT count(*) FROM pg_available_extensions WHERE name = :'e'")" = 1 ] || continue
    case "$ext" in pg_cron|pg_net) continue ;; esac
    sql "$url" -q -v e="$ext" -v s="$schema" <<<'CREATE SCHEMA IF NOT EXISTS :"s"; CREATE EXTENSION IF NOT EXISTS :"e" SCHEMA :"s" CASCADE;' 2>/dev/null \
      || sql "$url" -q -v e="$ext" <<<'CREATE EXTENSION IF NOT EXISTS :"e" CASCADE;' 2>/dev/null \
      || { echo "::error::extension $ext could not be created"; exit 1; }
  done < "$dir/extensions.tsv"
}

# Restores the dump and names every object that did not make it (kinds and
# names only). Schemas that already exist are expected.
restore_objects() {
  local url="$1" dir="$2" status=0; shift 2
  # --verbose: only then does pg_restore say which object an error belongs to.
  pg_restore --verbose --no-owner "$@" --dbname="$url" "$dir/database.dump" 2> "$dir/restore.log" || status=$?
  grep -E '^pg_restore: from TOC entry' "$dir/restore.log" \
    | grep -vE ' SCHEMA (- )?(public|auth|extensions|archive)( |$)' > "$dir/restore.failed" || true
  if [ -s "$dir/restore.failed" ]; then
    echo "::error::$(wc -l < "$dir/restore.failed") objects did not restore:"
    sed -E 's/^pg_restore: from TOC entry [0-9]+; [0-9]+ [0-9]+ /  /' "$dir/restore.failed" | head -40
    exit 1
  fi
  if [ "$status" -ne 0 ] && ! grep -qE 'errors ignored on restore' "$dir/restore.log"; then
    echo "::error::pg_restore stopped (exit $status)"; exit 1
  fi
}

# Production keeps moving between the count and the dump, so a table may
# differ by 5 rows or 1 %, never by more, and none may be missing.
compare_counts() {
  local url="$1" dir="$2"
  table_counts "$url" | grep -vE '^(BEGIN|ROLLBACK)$' > "$dir/restored.tsv"
  awk -F'\t' '
    NR == FNR { got[$1] = $2; next }
    { want++; rows += $2
      if (!($1 in got)) { print "  " $1 ": missing"; bad++; next }
      d = $2 - got[$1]; if (d < 0) d = -d
      if (d > 5 && d > $2 * 0.01) { print "  " $1 ": " $2 " in production, " got[$1] " restored"; bad++ } }
    END { if (want == 0) { print "  no tables"; bad++ }
          if (bad) { exit 1 }
          print "restored " want " tables, " rows " rows: they match" }
  ' "$dir/restored.tsv" "$dir/tables.tsv" || { echo "::error::the restored copy does not match"; exit 1; }
}

cmd="${1:?usage: backup-db.sh dump|verify|restore|encrypt ...}"; shift
case "$cmd" in
  dump)
    url=$(session_url "${1:?db url}"); dir="${2:?directory}"
    mkdir -p "$dir"; umask 077
    schemas=$(sql "$url" -c "SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ($MANAGED) ORDER BY 1")
    grep -qx public <<<"$schemas" || { echo "::error::no public schema to back up"; exit 1; }
    args=()
    while IFS= read -r s; do args+=(-n "$s"); done <<<"$schemas"
    while IFS= read -r t; do [ -n "$t" ] && args+=(--exclude-table-data="auth.$t"); done < <(
      sql "$url" -c "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                      WHERE n.nspname = 'auth' AND c.relkind IN ('r','p') AND c.relname NOT IN ($AUTH_ROWS)")
    sql "$url" -c "SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1" > "$dir/extensions.tsv"
    sql "$url" -c "SELECT rolname FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY 1" > "$dir/roles.tsv"
    table_counts "$url" | grep -vE '^(BEGIN|ROLLBACK)$' > "$dir/tables.tsv"
    pg_dump "$url" --format=custom --compress=9 --no-owner "${args[@]}" --file="$dir/database.dump"
    echo "dumped $(wc -l <<<"$schemas") schemas, $(wc -l < "$dir/tables.tsv") tables, $(awk -F'\t' '{s+=$2} END {print s+0}' "$dir/tables.tsv") rows, $(stat -c %s "$dir/database.dump") bytes"
    ;;

  verify)
    dir="${1:?directory}"; url="${2:?empty database url}"
    # GitHub prints this server's log when the job ends, and an error in the
    # middle of a COPY quotes the row: keep it out of the log.
    db=$(sql "$url" -c "SELECT quote_ident(current_database())")
    sql "$url" -q -c "ALTER DATABASE $db SET log_min_messages = 'panic'" -c "ALTER DATABASE $db SET log_min_error_statement = 'panic'"
    # Policies name roles, so they must exist; without login or rights.
    while IFS= read -r role; do
      sql "$url" -q -v r="$role" <<<"SELECT format('CREATE ROLE %I NOLOGIN', :'r') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'r') \\gexec" > /dev/null
    done < "$dir/roles.tsv"
    create_extensions "$url" "$dir"
    restore_objects "$url" "$dir" --no-privileges
    compare_counts "$url" "$dir"
    ;;

  restore)
    # Into a new Supabase project, whose auth schema already exists: accounts
    # first (users before the identities that point at them), then the rest.
    dir="${1:?directory}"; url=$(session_url "${2:?database url of a new project}")
    if [ "$(sql "$url" -c "SELECT (SELECT count(*) FROM auth.users) + (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'spatial_ref_sys')")" != 0 ]; then
      echo "::error::that database is not empty: restore only into a new project"; exit 1
    fi
    create_extensions "$url" "$dir"
    for t in users identities; do
      pg_restore --exit-on-error --no-owner --data-only -n auth -t "$t" --dbname="$url" "$dir/database.dump"
    done
    restore_objects "$url" "$dir" --exclude-schema=auth
    compare_counts "$url" "$dir"
    echo "next: supabase-schema.sql, cron-schedules.sql and the steps in docs/runbooks/backups.md"
    ;;

  encrypt)
    dir="${1:?directory}"; recipient="${2:?age recipient}"
    out="$dir/rastrum-$(date -u +%Y-%m-%dT%H%M%SZ).tar.age"
    tar -C "$dir" -cf - database.dump tables.tsv extensions.tsv roles.tsv | age -r "$recipient" -o "$out"
    [ "$(head -c 21 "$out")" = "age-encryption.org/v1" ] || { echo "::error::the file is not encrypted" >&2; exit 1; }
    echo "$out"
    ;;

  *) echo "unknown command: $cmd" >&2; exit 2 ;;
esac
