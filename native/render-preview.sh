#!/usr/bin/env bash
# Isolated, disposable Render preview. Never use for real inspection data.
set -euo pipefail
umask 077
[[ "${RENDER_SMOKE_ONLY:-}" == 1 || "${RENDER_SMOKE_ONLY:-}" == true ]] || exit 1
[[ "${RENDER_EXTERNAL_URL:-}" == https://home-guard-inspection-smoke.onrender.com ]] || exit 1
dir=$(mktemp -d)
# Allowlist configuration so production mail, imports and credentials cannot be inherited.
exec env -i PATH="$PATH" HOME="$dir" HOST=0.0.0.0 PORT="${PORT:-10000}" \
  OI_NATIVE_DB="$dir/preview.sqlite" OI_NATIVE_TENANT=home-guard \
  OI_NATIVE_BRAND_NAME="Home Guard Inspections" OI_NATIVE_ORIGIN="$RENDER_EXTERNAL_URL" \
  node --import tsx native/start.ts serve
