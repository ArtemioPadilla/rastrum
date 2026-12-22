#!/usr/bin/env bash
# Judge one enrich-taxon batch response (JSON on stdin), for enrich-taxa.yml.
# A 200 is not enough: the run must report its counts, and a batch of 10 or
# more must have enriched a taxon or heard back from GBIF. Zero attempted is
# fine (nothing left to enrich). Prints counts only.
#
#   echo "$body" | scripts/enrich-taxa-verdict.sh
set -uo pipefail

body=$(cat)
read -r ok attempted enriched < <(jq -r '[(if has("ok") then .ok else "missing" end), (.attempted // "missing"), (.enriched // "missing")] | @tsv' <<<"$body" 2>/dev/null || echo "unreadable unreadable unreadable")

if [ "$ok" != "true" ]; then
  echo "::error::enrich-taxon did not report ok (ok=$ok)"
  exit 1
fi
case "$attempted$enriched" in *[!0-9]*|'')
  echo "::error::enrich-taxon did not report its counts (attempted=$attempted enriched=$enriched)"
  exit 1 ;;
esac
# A taxon GBIF answered with nothing new is not a failure ("nothing found
# for ..."). Only a batch where no taxon was enriched and GBIF answered none
# (all "GBIF unavailable" or a database error) is.
answered=$(jq '[.errors[]? | select(type == "string" and startswith("nothing found"))] | length' <<<"$body" 2>/dev/null || echo 0)
echo "::notice::enrich-taxon: enriched $enriched of $attempted attempted ($answered answered with nothing new)"
if [ "$attempted" -ge 10 ] && [ "$enriched" -eq 0 ] && [ "$answered" -eq 0 ]; then
  echo "::error::enrich-taxon attempted $attempted taxa, enriched none, and GBIF answered none (GBIF unreachable or the update failing?)"
  exit 1
fi
