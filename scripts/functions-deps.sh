#!/usr/bin/env bash
# Edge Function dependencies: versions live in supabase/functions/deno.json,
# integrity hashes in supabase/functions/deno.lock. Needs Deno 2.
#
#   scripts/functions-deps.sh lock    rewrite the lock after changing deno.json
#   scripts/functions-deps.sh check   fail if the lock is missing or out of date
#   scripts/functions-deps.sh boot    load every function entry point (frozen)
set -euo pipefail

cd "$(dirname "$0")/.."
CONFIG=supabase/functions/deno.json

entrypoints() {
  for f in supabase/functions/*/index.ts; do
    case "$(basename "$(dirname "$f")")" in _*) continue ;; esac
    echo "$f"
  done
}

graph() {
  entrypoints
  find supabase/functions -name '*.test.ts' | LC_ALL=C sort
}

case "${1:-}" in
  lock)
    rm -f supabase/functions/deno.lock
    graph | xargs deno cache --config "$CONFIG"
    ;;
  check)
    graph | xargs deno cache --config "$CONFIG" --frozen
    ;;
  boot)
    failed=0
    total=0
    while read -r f; do
      fn=$(basename "$(dirname "$f")")
      total=$((total + 1))
      if ! deno run --config "$CONFIG" --frozen --no-check --allow-read --allow-env \
          scripts/functions-boot-one.ts "$fn"; then
        failed=$((failed + 1))
      fi
    done < <(entrypoints)
    echo "booted $((total - failed))/$total functions"
    [ "$failed" -eq 0 ]
    ;;
  *)
    echo "usage: $0 lock|check|boot" >&2
    exit 2
    ;;
esac
