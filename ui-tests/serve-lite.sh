#!/usr/bin/env bash
# Start a local JupyterLite for manual testing.
#
# Usage: ./ui-tests/serve-lite.sh [--build]
#   --build   rebuild the site even if ui-tests/dist already exists
#
# Environment: PORT (default 8000), HOST (default 127.0.0.1)
#
# Open http://127.0.0.1:8000/lab/index.html and use the file browser to open
# pyjs-repro.ipynb (the manual checks for the %%pyjs fixes).

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-8000}"
HOST="${HOST:-127.0.0.1}"
SITE="$HERE/dist"

if [[ "${1:-}" == "--build" || ! -f "$SITE/lab/index.html" ]]; then
  echo "Building the JupyterLite site (this takes a few minutes)..."
  (cd "$HERE" && yarn build)
fi

echo "Serving $SITE at http://$HOST:$PORT/lab/index.html (Ctrl+C to stop)"
exec python3 -m http.server -b "$HOST" "$PORT" --directory "$SITE"
