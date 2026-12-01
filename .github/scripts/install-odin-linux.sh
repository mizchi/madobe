#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$RUNNER_TEMP/odin"
curl --fail --location --retry 3 --output "$RUNNER_TEMP/odin.tar.gz" https://github.com/odin-lang/Odin/releases/download/dev-2026-11/odin-linux-amd64-dev-2026-11.tar.gz
echo "65c9f6e97d6f8a30930e151f270ce5aeaa98fe8b2ba49fe067394e2af04f7618  $RUNNER_TEMP/odin.tar.gz" | sha256sum --check
tar -xzf "$RUNNER_TEMP/odin.tar.gz" -C "$RUNNER_TEMP/odin" --strip-components=1
echo "$RUNNER_TEMP/odin" >> "$GITHUB_PATH"
