#!/usr/bin/env bash
# PlantNet's quota route still exists (plantnet-monitor reads it nightly).
#
# plantnet-monitor called /v2/usage, a route that never existed, and got a
# 404 on every run (ops-alert issue 1293). This asks the route it reads
# now, GET /v2/quota/daily, with a dummy key. A route that exists rejects
# the key: 401 (or 403), and 429 when rate limited, all pass. 404 means
# the route is gone or renamed. Anything else is a failure too: no answer,
# a 5xx, or a 2xx for a key that cannot be valid. Needs no secret.
#
# Usage: check-plantnet-route.sh [API base URL]   (default PlantNet's)
# Prints the status code only (Actions logs are public).
set -euo pipefail

base="${1:-https://my-api.plantnet.org}"
code=$(curl -s -o /dev/null -w '%{http_code}' --retry 1 --retry-all-errors --max-time 15 \
  "${base%/}/v2/quota/daily?api-key=rastrum-heartbeat-dummy-key" || true)
code="${code:-000}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

case "$code" in
  401|403|429)
    echo "PlantNet /v2/quota/daily $code"
    echo "### ✅ PlantNet /v2/quota/daily exists (HTTP $code for a dummy key)" >> "$summary"
    ;;
  404)
    echo "::error::PlantNet /v2/quota/daily answered 404: the route plantnet-monitor reads is gone or renamed"
    echo "### ❌ PlantNet /v2/quota/daily answered 404" >> "$summary"
    exit 1
    ;;
  *)
    echo "::error::PlantNet /v2/quota/daily answered $code for a dummy key (expected 401)"
    echo "### ❌ PlantNet /v2/quota/daily answered $code (expected 401)" >> "$summary"
    exit 1
    ;;
esac
