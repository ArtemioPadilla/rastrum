#!/usr/bin/env bash
# Fails when a domain's registration expires within MIN_DAYS (default 60).
#
# rastrum.org expires 2027-04-26; nothing else watches it, and a lapsed
# domain takes the site, auth redirects and media.rastrum.org down at once.
# Reads the RDAP `expiration` event (rdap.org redirects to the registry).
#
# Usage: check-domain-expiry.sh <domain> [min_days]
# Test hooks: RDAP_FILE=<json> reads RDAP from a file; NOW=<ISO date> fixes
# the clock.
set -euo pipefail

domain="${1:?usage: check-domain-expiry.sh <domain> [min_days]}"
min_days="${2:-60}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

if [ -n "${RDAP_FILE:-}" ]; then
  rdap=$(cat "$RDAP_FILE")
else
  rdap=$(curl -fsSL --retry 3 --retry-all-errors --max-time 30 \
    -H 'Accept: application/rdap+json' "https://rdap.org/domain/$domain") || {
    echo "::error::RDAP lookup for $domain failed"
    exit 1
  }
fi

expires=$(jq -r '[.events[]? | select(.eventAction == "expiration") | .eventDate][0] // empty' <<<"$rdap" 2>/dev/null || true)
if [ -z "$expires" ]; then
  echo "::error::RDAP for $domain has no expiration event"
  exit 1
fi

now_s=$(date -u -d "${NOW:-now}" +%s)
exp_s=$(date -u -d "$expires" +%s)
days=$(( (exp_s - now_s) / 86400 ))
msg="$domain expires ${expires%%T*} (${days} days; limit ${min_days})"
if [ "$days" -lt "$min_days" ]; then
  echo "::error::$msg — renew it or confirm auto-renew"
  echo "### ❌ $msg" >> "$summary"
  exit 1
fi
echo "$msg"
echo "### ✅ $msg" >> "$summary"
