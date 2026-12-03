#!/bin/sh
set -eu
tool=/root/.madobe-tools/moonbit
if [ ! -f "$tool/moonc.js" ]; then
  result=$(madobe-ui load moonbit) || { printf '%s\n' "$result" >&2; exit 1; }
fi
exec node --stack-size=4096 "$tool/moonc.js" "$@"
