#!/bin/sh
set -eu
tool=$HOME/.madobe-tools/node
if [ ! -x "$tool/bin/node" ]; then
  result=$(madobe-ui load node) || { printf '%s\n' "$result" >&2; exit 1; }
fi
export LD_LIBRARY_PATH="$tool/lib"
exec "$tool/bin/node" "$@"
