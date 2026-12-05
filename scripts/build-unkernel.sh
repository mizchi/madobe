#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source_dir="$root/vendor/unkernel"
if [[ ! -f "$source_dir/kernel/build.sh" ]]; then
  echo 'Initialize the unkernel source with git submodule update --init vendor/unkernel.' >&2
  exit 1
fi

cd "$source_dir"
export KW_SMP=0 KW_RELEASE=1
export KW_BUILD="$(realpath -m "${KW_BUILD:-vendor/build}")"
export KW_BASE_OUT="$KW_BUILD/madobe-base"
export UNKERNEL_BUNDLE="$KW_BASE_OUT/unkernel.wasm"
export UNKERNEL_GL="$KW_BUILD/gl-wasm"
pnpm_version="$(node -p 'require("./package.json").packageManager.match(/^pnpm@([^+]+)/)[1]')"

(
  source guest/lib/env.sh
  source guest/base/pins.sh
  fetch_verified "$BUSYBOX_STATIC_URL" "$dl/$BUSYBOX_STATIC_APK" "$BUSYBOX_STATIC_SHA256"
)
npm exec --yes --package="pnpm@$pnpm_version" -- pnpm install --frozen-lockfile
bash kernel/build.sh kernel
bash kernel/build.sh datadisk
export KW_SMP=1
bash kernel/build.sh smp
bash kernel/build.sh base
bash gl/wasm/build.sh
npm exec --yes --package="pnpm@$pnpm_version" -- pnpm run build
