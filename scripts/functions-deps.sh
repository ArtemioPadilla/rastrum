#!/usr/bin/env bash
# Edge Function dependencies: versions live in supabase/functions/deno.json.
# npm packages are built into supabase/functions/_vendor/ (local files, see
# scripts/build-functions-vendor.mjs); deno.land std stays remote. The hash
# of every remote module, and of every npm package whose types deno check
# reads, is in supabase/functions/deno.lock. deno.json sets "lock": false so
# the deploy bundler does not read it (it would download every npm package
# in it); these commands use a copy of deno.json with the lock switched on.
# Needs Deno 2 and node.
#
#   scripts/functions-deps.sh lock    rewrite the lock after changing deno.json
#   scripts/functions-deps.sh check   fail if the lock is missing or out of date
#   scripts/functions-deps.sh boot    load every function entry point
set -euo pipefail

cd "$(dirname "$0")/.."
CONFIG=supabase/functions/deno.json
LOCKED_CONFIG=supabase/functions/.deno.locked.json

# deno.json with the lock on, next to it so relative imports resolve alike.
with_lock() {
  node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    cfg.lock = { path: "./deno.lock", frozen: process.argv[3] === "frozen" };
    fs.writeFileSync(process.argv[2], JSON.stringify(cfg, null, 2));
  ' "$CONFIG" "$LOCKED_CONFIG" "$1"
  trap 'rm -f "$LOCKED_CONFIG"' EXIT
}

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
    with_lock write
    graph | xargs deno cache --config "$LOCKED_CONFIG"
    ;;
  check)
    with_lock frozen
    graph | xargs deno cache --config "$LOCKED_CONFIG"
    ;;
  boot)
    failed=0
    total=0
    while read -r f; do
      fn=$(basename "$(dirname "$f")")
      total=$((total + 1))
      if ! deno run --config "$CONFIG" --no-check --allow-read --allow-env \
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
