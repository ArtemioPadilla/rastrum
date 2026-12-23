#!/usr/bin/env bash
# Smoke-test the on-device model assets are reachable + CORS-open.
#
# Each PUBLIC_*_URL env var is checked when set; missing vars are
# treated as "operator hasn't configured this asset yet" and skipped
# (the project ships gracefully without any of them — the plugins
# report `model_not_bundled` and the cascade falls through). The point
# of this script is to catch the case where an env var IS configured
# but the file behind it is unreachable, has the wrong content-length,
# or returns no `access-control-allow-origin` header.
#
# SMOKE_CDN_IMAGE_PROBE_URL (optional) additionally probes the
# Cloudflare Image Transformations endpoint — see check_cdn_image below.
#
# Wired into:
#   - .github/workflows/deploy.yml (post-build, after `npm run build`)
#   - .github/workflows/nightly-smoke.yml (09:17 UTC daily)
#
# Usage (locally):
#   PUBLIC_MEGADETECTOR_WEIGHTS_URL=https://media.rastrum.org/models \
#     bash infra/smoke-model-assets.sh
set -euo pipefail

failed=0
checked=0

# $1=label  $2=full URL  $3=min content-length bytes (0 = no minimum)
check() {
  local label="$1"
  local url="$2"
  local min_size="${3:-0}"

  if [[ -z "$url" ]]; then
    printf "  skip  %-22s (env var not configured)\n" "$label"
    return 0
  fi

  checked=$((checked + 1))
  printf "  ▶     %-22s → %s\n" "$label" "$url"

  local headers
  if ! headers=$(curl -fsSI --max-time 30 -H 'Origin: https://rastrum.org' "$url" 2>&1); then
    printf "        ✗ unreachable: %s\n" "$headers"
    failed=$((failed + 1))
    return 1
  fi

  # Strip carriage returns for cleaner parsing.
  headers=${headers//$'\r'/}

  local status_line
  status_line=$(printf "%s" "$headers" | head -n1)

  local len
  len=$(printf "%s" "$headers" | grep -i '^content-length:' | head -1 | awk '{print $2}')
  local cors
  cors=$(printf "%s" "$headers" | grep -i '^access-control-allow-origin:' | head -1 | awk '{print $2}')

  if [[ -z "$cors" ]]; then
    printf "        ✗ missing access-control-allow-origin header (browser will reject the fetch)\n"
    failed=$((failed + 1))
    return 1
  fi

  if [[ -n "$len" && "$min_size" -gt 0 && "$len" -lt "$min_size" ]]; then
    printf "        ✗ content-length=%s is below min=%s — wrong file?\n" "$len" "$min_size"
    failed=$((failed + 1))
    return 1
  fi

  printf "        ✓ %s%s, CORS=%s\n" "$status_line" "${len:+, $len bytes}" "$cors"
}

# Cloudflare Image Transformations probe (cdn-cgi 503 incident, PBI 2.1).
# SMOKE_CDN_IMAGE_PROBE_URL is a known-stable observation photo on
# media.rastrum.org; we request the exact width=320 AVIF variant the
# explore cards emit (same source + options combo = no extra unique
# transformation against the 5,000/month quota) and assert HTTP 200 +
# an image content-type. Catches the feature being disabled or the
# quota exhausted before users see degraded cards. No CORS assertion —
# variants load via <img>/<picture>, not fetch().
check_cdn_image() {
  local label="cdn-cgi image"
  local url="${SMOKE_CDN_IMAGE_PROBE_URL:-}"

  if [[ -z "$url" ]]; then
    printf "  skip  %-22s (env var not configured)\n" "$label"
    return 0
  fi

  local path="${url#*://*/}"
  local probe="${SMOKE_MEDIA_ORIGIN:-https://media.rastrum.org}/cdn-cgi/image/width=320,format=avif,fit=cover,quality=80/${path}"

  checked=$((checked + 1))
  # The probe's path is an observation's media key: neither it nor curl's
  # error text is printed (Actions logs are public). Status and type only.
  printf "  ▶     %-22s → (probe URL not printed)\n" "$label"

  local out code ctype
  out=$(curl -sI -o /dev/null --max-time 30 -w '%{http_code} %{content_type}' "$probe" 2>/dev/null) || true
  code=${out%% *}
  ctype=${out#* }
  ctype=$(printf '%s' "$ctype" | grep -oiE '^[a-z]+/[a-z0-9.+-]+' | head -1 || true)
  [[ "$code" =~ ^[0-9]{3}$ ]] || code=000

  if [[ "$code" == 000 || "$code" -ge 400 ]]; then
    printf "        ✗ HTTP %s — transformations disabled or quota exhausted?\n" "$code"
    failed=$((failed + 1))
    return 1
  fi

  if [[ "$ctype" != image/* ]]; then
    printf "        ✗ HTTP %s, content-type=%s is not an image — transformation not applied?\n" "$code" "${ctype:-<missing>}"
    failed=$((failed + 1))
    return 1
  fi

  printf "        ✓ HTTP %s, content-type=%s\n" "$code" "$ctype"
}

echo "Smoke-testing on-device model assets…"
echo

# BirdNET-Lite ONNX (operator-hosted, optional). Cornell Lab v2.4 is ~50 MB.
check "BirdNET ONNX"     "${PUBLIC_BIRDNET_WEIGHTS_URL:+${PUBLIC_BIRDNET_WEIGHTS_URL%/}/birdnet_v2.4.onnx}" 30000000
check "BirdNET labels"   "${PUBLIC_BIRDNET_WEIGHTS_URL:+${PUBLIC_BIRDNET_WEIGHTS_URL%/}/BirdNET_GLOBAL_6K_V2.4_Labels.txt}" 50000

# EfficientNet-Lite0 ONNX (operator-hosted, optional). ~2.8 MB INT8.
check "EfficientNet ONNX" "${PUBLIC_ONNX_BASE_URL:+${PUBLIC_ONNX_BASE_URL%/}/efficientnet_lite0.onnx}" 1000000
check "ImageNet labels"   "${PUBLIC_ONNX_BASE_URL:+${PUBLIC_ONNX_BASE_URL%/}/imagenet_labels.txt}" 5000

# Offline map (Mexico pmtiles archive). The env var IS the file URL,
# unlike the others that point at a directory.
check "pmtiles MX"       "${PUBLIC_PMTILES_MX_URL:-}" 30000000

# MegaDetector v5a INT8 ONNX. ~134 MB — the wire format the on-device
# camera-trap plugin expects.
check "MegaDetector v5a" "${PUBLIC_MEGADETECTOR_WEIGHTS_URL:+${PUBLIC_MEGADETECTOR_WEIGHTS_URL%/}/megadetector_v5a.onnx}" 100000000

# Cloudflare Image Transformations (explore-card AVIF variants).
check_cdn_image

echo
if [[ "$failed" -eq 0 ]]; then
  echo "✓ All $checked configured model asset(s) reachable."
  exit 0
fi
echo "✗ $failed of $checked configured asset(s) failed. Affected identifiers"
echo "  will report \`model_not_bundled\` and the cascade will fall through."
echo "  Investigate the URLs above; once fixed, re-run the workflow."
exit 1
