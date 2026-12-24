#!/usr/bin/env bash
# PlantNet's quota route still exists (plantnet-monitor reads it nightly).
#
# plantnet-monitor called /v2/usage, a route that never existed, and got a
# 404 on every run (ops-alert issue 1293). This asks the route it reads
# now, GET /v2/quota/daily, with a dummy key. A route that exists rejects
# the key: 401 (or 403), and 429 when rate limited, all pass. 404 means
# the route is gone or renamed. A 5xx, or a 2xx for a key that cannot be
# valid, is a failure too (after the retries below). Needs no secret.
#
# No answer at all is a warning, not a failure: some GitHub runners cannot
# connect to PlantNet (4 of 14 runs on 2026-12-22..24, while it answered
# everywhere else), and that says nothing about the route. PlantNet being
# down is watched from where the site uses it: plantnet-monitor, on
# Supabase, records plantnet_usage_failed for a network failure, which the
# heartbeat alerts on, and a reading older than 2 days alerts too
# (scripts/sql/heartbeat-stale-artefacts.sql).
#
# Usage: check-plantnet-route.sh [API base URL]   (default PlantNet's)
# Prints the status code only (Actions logs are public).
set -euo pipefail

base="${1:-https://my-api.plantnet.org}"
# Up to 3 retries 5 s apart, so one runner-to-PlantNet blip (no answer, a
# reset, a 5xx) does not fail the heartbeat; a 404 is not retried by curl
# and still fails at once. The verdict is on the last answer. The whole
# chain is capped at 60 s: a long Retry-After on a 429 cannot stall the job.
code=$(curl -s -o /dev/null -w '%{http_code}' --retry 3 --retry-delay 5 --retry-all-errors \
  --retry-max-time 60 --connect-timeout 10 --max-time 20 \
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
  000)
    echo "::warning::PlantNet could not be reached from this runner; its quota route was not checked"
    echo "### ⚠️ PlantNet could not be reached from this runner: quota route not checked" >> "$summary"
    ;;
  *)
    echo "::error::PlantNet /v2/quota/daily answered $code for a dummy key (expected 401)"
    echo "### ❌ PlantNet /v2/quota/daily answered $code (expected 401)" >> "$summary"
    exit 1
    ;;
esac
