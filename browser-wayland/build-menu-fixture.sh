#!/usr/bin/env bash
# Build the matching upstream test client. The client is only used by the menu smoke test.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
output="$(python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "${1:?Specify the output path}")"
source_dir="$(mktemp -d)"
trap 'rm -rf "$source_dir"' EXIT
git -c advice.detachedHead=false clone --quiet --depth 1 --branch v0.1.0-261125-0023837 https://github.com/pithings/wland.git "$source_dir"
test "$(git -C "$source_dir" rev-parse HEAD)" = 002383796c74597894915157484431dd4afdf1f0
git -C "$source_dir" apply "$here/menu-fixture.patch"
"${ZIG:-zig}" build-exe -target aarch64-linux-musl -O ReleaseSmall --dep core \
  -Mroot="$source_dir/test/fixture/main.zig" -target aarch64-linux-musl -O ReleaseSmall \
  -Mcore="$source_dir/core/src/root.zig" -femit-bin="$output"
