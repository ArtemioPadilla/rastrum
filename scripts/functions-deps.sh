#!/usr/bin/env bash
# Edge Function dependencies: names in supabase/functions/deno.json. npm
# packages are built into supabase/functions/_vendor/ (local files, see
# scripts/build-functions-vendor.mjs); deno.land std stays remote.
#
# Two locks:
#   deno.lock        std only. deno.json enables it (frozen), so the deploy
#                    bundler checks std against it and downloads nothing else.
#   deno.types.lock  std plus the npm packages deno check reads types from.
#                    Used through a temporary config; the bundler never sees
#                    it (a lock with npm entries makes it download all of them).
# Needs Deno 2 and node.
#
#   scripts/functions-deps.sh lock          rewrite both locks after a change
#   scripts/functions-deps.sh check         fail if either is out of date
#   scripts/functions-deps.sh types-config  write the config deno check uses
#                                           (supabase/functions/.deno.types.json)
#   scripts/functions-deps.sh boot          load every function entry point
set -euo pipefail

cd "$(dirname "$0")/.."
CONFIG=supabase/functions/deno.json
TYPES_CONFIG=supabase/functions/.deno.types.json

# deno.json with the types lock, next to it so relative imports resolve alike.
types_config() {
  node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    cfg.lock = { path: "./deno.types.lock", frozen: process.argv[3] === "frozen" };
    fs.writeFileSync(process.argv[2], JSON.stringify(cfg, null, 2));
  ' "$CONFIG" "$TYPES_CONFIG" "$1"
}

# deno.lock is the std part of deno.types.lock: write it, or compare.
std_lock() {
  node -e '
    const fs = require("fs");
    const full = JSON.parse(fs.readFileSync("supabase/functions/deno.types.lock", "utf8"));
    const std = { version: full.version, remote: full.remote ?? {} };
    if (full.redirects) std.redirects = full.redirects;
    const text = JSON.stringify(std, null, 2) + "\n";
    if (process.argv[1] === "write") { fs.writeFileSync("supabase/functions/deno.lock", text); process.exit(0); }
    if (fs.readFileSync("supabase/functions/deno.lock", "utf8") !== text) {
      console.error("supabase/functions/deno.lock is not the std part of deno.types.lock: run scripts/functions-deps.sh lock");
      process.exit(1);
    }
  ' "$1"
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
    rm -f supabase/functions/deno.types.lock
    types_config write
    trap 'rm -f "$TYPES_CONFIG"' EXIT
    graph | xargs deno cache --config "$TYPES_CONFIG"
    std_lock write
    ;;
  check)
    types_config frozen
    trap 'rm -f "$TYPES_CONFIG"' EXIT
    graph | xargs deno cache --config "$TYPES_CONFIG"
    std_lock compare
    ;;
  types-config)
    types_config frozen
    echo "$TYPES_CONFIG"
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
    echo "usage: $0 lock|check|types-config|boot" >&2
    exit 2
    ;;
esac
