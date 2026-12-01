#!/usr/bin/env bash
set -euo pipefail
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-amd64; sha=65c9f6e97d6f8a30930e151f270ce5aeaa98fe8b2ba49fe067394e2af04f7618 ;;
  Darwin-arm64) platform=macos-arm64; sha=fa10eee280c8786758e3ff0b8fdd9355e1c9447b1f0b8c72764e25ee4ebc3e22 ;;
  *) echo 'Unsupported Odin build platform' >&2; exit 1 ;;
esac
mkdir -p "$RUNNER_TEMP/odin"
curl -fL --retry 3 --retry-all-errors -o "$RUNNER_TEMP/odin.tar.gz" "https://github.com/odin-lang/Odin/releases/download/dev-2026-11/odin-$platform-dev-2026-11.tar.gz"
echo "$sha  $RUNNER_TEMP/odin.tar.gz" | shasum -a 256 --check
tar -xzf "$RUNNER_TEMP/odin.tar.gz" -C "$RUNNER_TEMP/odin" --strip-components=1
echo "$RUNNER_TEMP/odin" >> "$GITHUB_PATH"
