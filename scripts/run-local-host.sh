#!/usr/bin/env bash
# Private local-runtime experiment. Not an internet-facing production server.
# Invoke from the repository root after npm ci and npm run build.
set -euo pipefail

if [[ "${OPENINSPECTION_RUNTIME_EXPERIMENT:-}" != "1" ]]; then
  echo "Local-runtime experiment requires explicit opt-in." >&2
  exit 2
fi

state="${OPENINSPECTION_STATE_DIR:-}"
if [[ "$state" != /* || "$state" == "/" || ! -d "$state" || ! -w "$state" ]]; then
  echo "OPENINSPECTION_STATE_DIR must be an existing writable absolute directory." >&2
  exit 2
fi
port="${OPENINSPECTION_LOCAL_PORT:-8787}"
if [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port < 1024 || port > 65535 )); then
  echo "OPENINSPECTION_LOCAL_PORT must be a valid nonprivileged port." >&2
  exit 2
fi

if [[ ! -f build/server/wrangler.json || ! -x node_modules/.bin/wrangler ]]; then
  echo "Install dependencies and build before starting the local runtime." >&2
  exit 2
fi

# Never bind the development worker to a public interface. The eventual
# hosting integration needs a separate audited HTTP ingress and TLS handling.
# Keep the persistence location independent of the build output.
export WRANGLER_SEND_METRICS=false
# The build has already bundled the worker. Compare skipping Wrangler's
# additional bundling pass, but only when explicitly requested.
bundle_args=()
case "${OPENINSPECTION_PREBUILT_ONLY:-0}" in
  0) ;;
  1) bundle_args+=(--no-bundle) ;;
  *) echo "OPENINSPECTION_PREBUILT_ONLY must be 0 or 1." >&2; exit 2 ;;
esac
exec ./node_modules/.bin/wrangler dev --local "${bundle_args[@]}" \
  -c build/server/wrangler.json --persist-to "$state" \
  --ip 127.0.0.1 --port "$port" \
  --var "APP_BASE_URL:http://127.0.0.1:$port"
