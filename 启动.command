#!/bin/sh
# macOS double-click entry (same job as the Windows .bat launcher).
# Kept ASCII-only and LF so that tools/check_launcher.mjs can guard it:
#   pass = ASCII every byte + LF only + shebang first line + really starts server.mjs
set -eu

cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found."
  echo "Install Node 18 or newer first: https://nodejs.org/"
  echo
  printf "Press Enter to close this window..."
  read -r _ || true
  exit 1
fi

echo "Starting CET Vocab Trainer ..."
echo "Keep this window open; press Ctrl+C to stop the server."
exec node server.mjs "$@"
