#!/usr/bin/env bash
# Every Edge Function in supabase/functions/ answers a CORS preflight.
#
# Supabase can stop serving a function while the dashboard still lists it as
# ACTIVE (docs/runbooks/ef-serving-layer-recovery.md). OPTIONS is answered
# before auth and touches no data, so a 404 (not deployed / not served) or a
# 5xx (gateway or boot failure) is the signal. 2xx-4xx other than 404 pass:
# a function without an OPTIONS handler answering 405 is still being served.
#
# Usage: check-ef-serving.sh <functions base URL> [function ...]
#   With no names, every directory under supabase/functions/ not starting
#   with "_" is checked, so the list cannot drift from disk.
# Prints names and status codes only (Actions logs are public).
set -euo pipefail

base="${1:?usage: check-ef-serving.sh <functions base URL> [function ...]}"
shift
root="$(cd "$(dirname "$0")/.." && pwd)"

if [ "$#" -gt 0 ]; then
  names=("$@")
else
  names=()
  for d in "$root"/supabase/functions/*/; do
    n="$(basename "$d")"
    case "$n" in _*) continue ;; esac
    names+=("$n")
  done
fi
if [ "${#names[@]}" -eq 0 ]; then
  echo "::error::no Edge Functions found to check"
  exit 1
fi

failed=()
for n in "${names[@]}"; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS \
    -H 'Origin: https://rastrum.org' -H 'Access-Control-Request-Method: POST' \
    --retry 2 --retry-all-errors --max-time 20 "${base%/}/$n" || true)
  code="${code:-000}"
  if [ "$code" = 404 ] || [ "$code" = 000 ] || [ "$code" -ge 500 ]; then
    failed+=("$n $code")
  fi
  echo "$n $code"
done

summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
if [ "${#failed[@]}" -gt 0 ]; then
  echo "::error::${#failed[@]} of ${#names[@]} Edge Functions not served: ${failed[*]}"
  { echo "### ❌ Edge Functions not served (${#failed[@]}/${#names[@]})"; echo '```'; printf '%s\n' "${failed[@]}"; echo '```'; } >> "$summary"
  exit 1
fi
echo "### ✅ All ${#names[@]} Edge Functions answer OPTIONS" >> "$summary"
