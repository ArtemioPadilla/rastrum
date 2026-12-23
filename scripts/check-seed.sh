#!/usr/bin/env bash
# Checks that a database holds every row a seed file under
# docs/specs/infra/ defines. The keys come from the seed itself, so adding a
# row to the file is enough. db-apply.yml and db-validate.yml loop over
# `--names`, so a new seed needs only a case below.
#
#   scripts/check-seed.sh --names                    the seeds, one per line
#   scripts/check-seed.sh <seed> --file              its SQL file
#   scripts/check-seed.sh <seed> --list              its keys
#   scripts/check-seed.sh <seed> <db-url>            every key is present
#   scripts/check-seed.sh <seed> --exact <db-url>    ... and nothing else (a
#                                                    fresh database seeded
#                                                    only from the file)
#
# Prints counts and keys only.
set -euo pipefail

NAMES="badges taxon-traits"

if [ "${1:-}" = "--names" ]; then printf '%s\n' $NAMES; exit 0; fi
seed="${1:?usage: check-seed.sh --names | <seed> [--file | --list | [--exact] <db-url>]}"; shift

# FILE: the seed. KEY: sed -E expression printing one key per row line.
# ROW: a pattern each row has exactly once (cross-checks KEY). TABLE and
# KEY_SQL: where the rows land. GAP_SQL (optional): keys that should have
# been carried further and were not.
case "$seed" in
  badges)
    FILE=docs/specs/infra/seed-badges.sql
    KEY="s/^\('([a-z0-9_]+)'.*/\1/p"
    ROW="'\{\"type\":"
    TABLE=public.badges
    KEY_SQL="key"
    GAP_SQL=""
    ;;
  taxon-traits)
    FILE=docs/specs/infra/taxon-traits-seed.sql
    KEY="s/^[[:space:]]*\('([^']+)', '(en|es)', ARRAY\[.*/\1\/\2/p"
    ROW="ARRAY\["
    TABLE=public.taxon_traits_curated
    KEY_SQL="scientific_name || '/' || lang"
    # A curated entry whose taxon exists must be in taxon_traits.
    GAP_SQL="SELECT c.scientific_name || '/' || c.lang FROM public.taxon_traits_curated c
               JOIN public.taxa t ON t.scientific_name = c.scientific_name
              WHERE NOT EXISTS (SELECT 1 FROM public.taxon_traits x WHERE x.taxon_id = t.id AND x.lang = c.lang)"
    ;;
  *) echo "::error::unknown seed: $seed (known: $NAMES)" >&2; exit 2 ;;
esac
FILE="${SEED_FILE:-$FILE}"

case "${1:-}" in --file) echo "$FILE"; exit 0 ;; esac

# Only the INSERT's VALUES list, up to its ON CONFLICT: statements after it
# (a flag update, a rule fix) add no rows.
values=$(sed '/^ON CONFLICT/q' "$FILE")
keys=$(sed -nE "$KEY" <<<"$values" | sort)
rows=$(grep -cE "$ROW" <<<"$values" || true)
nkeys=$(grep -c . <<<"$keys" || true)
if [ "$nkeys" -eq 0 ] || [ "$nkeys" != "$rows" ]; then
  echo "::error::$seed: read $nkeys keys but $rows rows in $FILE" >&2
  exit 2
fi
dups=$(uniq -d <<<"$keys")
if [ -n "$dups" ]; then
  echo "::error::$seed: duplicate keys in $FILE: $(echo $dups)" >&2
  exit 2
fi

exact=false
case "${1:-}" in
  --list) printf '%s\n' "$keys"; exit 0 ;;
  --exact) exact=true; shift ;;
esac
db="${1:?usage: check-seed.sh <seed> [--exact] <db-url>}"

out=$(psql "$db" -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -At -F '|' -v keys="$keys" <<SQL
WITH want AS (SELECT unnest(string_to_array(:'keys', E'\n')) AS key),
     have AS (SELECT $KEY_SQL AS key FROM $TABLE)
SELECT
  (SELECT count(*) FROM want),
  (SELECT count(*) FROM have),
  (SELECT coalesce(string_agg(w.key, ', ' ORDER BY w.key), '')
     FROM want w WHERE w.key NOT IN (SELECT key FROM have)),
  (SELECT coalesce(string_agg(h.key, ', ' ORDER BY h.key), '')
     FROM have h WHERE h.key NOT IN (SELECT key FROM want)),
  (SELECT coalesce(string_agg(g, ', ' ORDER BY g), '') FROM (${GAP_SQL:-SELECT NULL::text WHERE false}) gap(g));
SQL
)
IFS='|' read -r want have missing extra gap <<<"$out"
echo "$seed: $want in the seed, $have in $TABLE"
status=0
if [ -n "$missing" ]; then
  echo "::error::$seed: missing from the database: $missing"
  status=1
fi
if [ -n "$extra" ]; then
  if $exact; then
    echo "::error::$seed: in the database but not in the seed: $extra"
    status=1
  else
    echo "$seed: in the database but not in the seed: $extra"
  fi
fi
if [ -n "$gap" ]; then
  echo "::error::$seed: not carried into place: $gap"
  status=1
fi
[ "$status" -eq 0 ] && echo "$seed: every row is present"
exit "$status"
