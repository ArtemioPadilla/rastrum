#!/usr/bin/env bash
#
# check-static-request-reads.sh — fail when an Astro page, layout or
# component reads the request: Astro.url.searchParams / Astro.url.search,
# Astro.request, Astro.cookies or Astro.clientAddress.
#
# Why: the site is built with `output: 'static'`. Each page is rendered
# once at build time, with no visitor and no query string, so all of these
# are empty. A page that routed on `?slug=` that way shipped only its "no
# slug" state: PIT QR codes, trail links, list links and Wrapped years all
# showed the empty page in production. Read parameters in the browser with
# src/lib/page-params.ts instead.
#
# Usage:  bash scripts/check-static-request-reads.sh [dir…]   (default: src/pages src/layouts src/components)
# Exits 0 with no hits, 1 with the hits listed.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

dirs=("$@")
[ ${#dirs[@]} -gt 0 ] || dirs=(src/pages src/layouts src/components)

pattern='Astro\.(url\.search(Params)?\b|request\b|cookies\b|clientAddress\b)'
if hits=$(grep -rnE --include='*.astro' --include='*.ts' --include='*.mdx' "$pattern" "${dirs[@]}"); then
  echo "Static build: these read the request, which is empty when the page is built." >&2
  echo "Read query parameters in the browser (src/lib/page-params.ts)." >&2
  printf '%s\n' "$hits" >&2
  exit 1
fi
echo "check-static-request-reads: no request reads in ${dirs[*]}"
