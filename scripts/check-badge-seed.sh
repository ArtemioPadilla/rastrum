#!/usr/bin/env bash
# Checks that a database holds every badge key defined in
# docs/specs/infra/seed-badges.sql. The keys come from the seed itself, so
# adding a badge to the file is enough.
#
#   scripts/check-badge-seed.sh --list            print the seed's keys
#   scripts/check-badge-seed.sh <db-url>          every key is present
#   scripts/check-badge-seed.sh --exact <db-url>  ... and nothing else (a
#                                                 fresh database seeded only
#                                                 from the file)
#
# Prints counts and badge keys only.
set -euo pipefail

SEED="${SEED_FILE:-docs/specs/infra/seed-badges.sql}"

# Only the INSERT's VALUES list, up to its ON CONFLICT: statements after it
# (the hidden flag, a rule fix from docs/runbooks/badges.md) add no badges.
values=$(sed '/^ON CONFLICT/q' "$SEED")
# One row per badge: a line that opens a VALUES tuple with the quoted key.
keys=$(grep -oE "^\('[a-z0-9_]+'" <<<"$values" | cut -c3- | tr -d "'" | sort)
# Every row carries one rule_json literal; the two counts must agree, or the
# key pattern above missed a row.
rules=$(grep -cE "'\{\"type\":" <<<"$values" || true)
nkeys=$(grep -c . <<<"$keys" || true)
if [ "$nkeys" -eq 0 ] || [ "$nkeys" != "$rules" ]; then
  echo "::error::seed parse: $nkeys keys but $rules rule literals in $SEED" >&2
  exit 2
fi
dups=$(uniq -d <<<"$keys")
if [ -n "$dups" ]; then
  echo "::error::duplicate keys in $SEED: $(echo $dups)" >&2
  exit 2
fi

exact=false
case "${1:-}" in
  --list) printf '%s\n' "$keys"; exit 0 ;;
  --exact) exact=true; shift ;;
esac
db="${1:?usage: check-badge-seed.sh [--list | [--exact] <db-url>]}"

csv=$(paste -sd, <<<"$keys")
out=$(psql "$db" -v ON_ERROR_STOP=1 -At -F '|' -v keys="$csv" <<'SQL'
WITH want AS (SELECT unnest(string_to_array(:'keys', ',')) AS key)
SELECT
  (SELECT count(*) FROM want),
  (SELECT count(*) FROM public.badges),
  (SELECT coalesce(string_agg(w.key, ' ' ORDER BY w.key), '')
     FROM want w WHERE NOT EXISTS (SELECT 1 FROM public.badges b WHERE b.key = w.key)),
  (SELECT coalesce(string_agg(b.key, ' ' ORDER BY b.key), '')
     FROM public.badges b WHERE b.key NOT IN (SELECT key FROM want));
SQL
)
IFS='|' read -r want have missing extra <<<"$out"
echo "badges in seed: $want, in database: $have"
status=0
if [ -n "$missing" ]; then
  echo "::error::badges missing from the database: $missing"
  status=1
fi
if [ -n "$extra" ]; then
  if $exact; then
    echo "::error::badges in the database but not in the seed: $extra"
    status=1
  else
    echo "badges in the database but not in the seed: $extra"
  fi
fi
[ "$status" -eq 0 ] && echo "every seed badge is present"
exit "$status"
