#!/usr/bin/env bash
# On two connections, an admin deleting their account while the other admin
# deletes theirs, or while the other admin's role is revoked: one must be
# refused as the last admin, so one admin remains. Run by
# db-validate against its ephemeral database (it commits its fixture and
# removes it after). Usage: account-delete-admins.sh "$DATABASE_URL"
set -euo pipefail
DB="$1"
A1='ad000000-0000-4000-8000-0000000000a8'
A2='ad000000-0000-4000-8000-0000000000a9'
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

psql "$DB" -X -q -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'admin' AND revoked_at IS NULL
              AND user_id <> public.former_member_id()) THEN
    RAISE EXCEPTION 'FAIL [admins-2]: this check needs a database with no other admin';
  END IF;
END \$\$;
SQL

race() {  # $1: what the second connection runs while the first deletes A1
  psql "$DB" -X -q -v ON_ERROR_STOP=1 <<SQL
INSERT INTO auth.users (id, email) VALUES ('$A1', 'adm1@test.rastrum'), ('$A2', 'adm2@test.rastrum')
  ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users (id, username) VALUES ('$A1', 'race_admin_1'), ('$A2', 'race_admin_2')
  ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username;
INSERT INTO public.user_roles (user_id, role) VALUES ('$A1', 'admin'), ('$A2', 'admin')
  ON CONFLICT (user_id, role) DO UPDATE SET revoked_at = NULL, expires_at = NULL;
SQL
  # The first holds its transaction open; the second starts while it is open.
  psql "$DB" -X -q -c "BEGIN; SELECT public.delete_account('$A1', 'delete'); SELECT pg_sleep(2); COMMIT;" \
    > "$TMP/one" 2>&1 &
  local first=$!
  sleep 0.5
  local second_status=0
  psql "$DB" -X -q -v ON_ERROR_STOP=1 -c "$1" > "$TMP/two" 2>&1 || second_status=$?
  wait "$first" || true
  local left
  left="$(psql "$DB" -X -At -c "SELECT count(*) FROM public.user_roles WHERE role = 'admin' AND revoked_at IS NULL
                                  AND user_id IN ('$A1', '$A2')")"
  local refused=0
  grep -q 'last_admin' "$TMP/two" && refused=1
  psql "$DB" -X -q -v ON_ERROR_STOP=1 <<SQL
DELETE FROM public.account_deletion_queue WHERE value IN ('$A1', '$A2');
DELETE FROM public.user_roles WHERE user_id IN ('$A1', '$A2');
DELETE FROM public.users WHERE id IN ('$A1', '$A2');
DELETE FROM auth.users WHERE id IN ('$A1', '$A2');
SQL
  if [ "$left" != "1" ] || [ "$refused" != "1" ] || [ "$second_status" = "0" ]; then
    echo "FAIL [admins-3]: ($2) admins left=$left, second refused=$refused" >&2
    exit 1
  fi
  echo "admins: $2: one refused, one admin left"
}

race "SELECT public.delete_account('$A2', 'delete');" "two deletions at once"
race "SELECT public.revoke_role('$A2', 'admin');" "a deletion and a revoke at once"

