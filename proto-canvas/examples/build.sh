#!/bin/sh
# Build an installable Madobe package with the repository's gui-app WIT.
set -eu
cd "$(dirname "$0")/.."
root=$PWD
wit="$root/component/wit"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

case "${1:-}" in
  odin)
    example="$root/examples/counter-odin"
    wit-bindgen c "$wit" --world gui-app --out-dir "$tmp"
    odin build "$example/counter.odin" -file -target:freestanding_wasm32 \
      -build-mode:obj -no-entry-point -o:speed -out:"$tmp/counter.o"
    zig cc -target wasm32-wasi -mexec-model=reactor -O2 -Wl,--strip-debug -I"$tmp" \
      "$tmp/gui_app.c" "$tmp/gui_app_component_type.o" "$tmp/counter.o" \
      "$example/bridge.c" -o "$tmp/core.wasm"
    wasm-tools component new "$tmp/core.wasm" -o "$tmp/counter.wasm"
    ;;
  moonbit)
    example="$root/examples/counter-moonbit"
    wit-bindgen moonbit "$wit" --world gui-app --out-dir "$tmp"
    app_dir="$tmp/gen/interface/gui/app/app"
    cp "$example/counter.mbt" "$app_dir/"
    # The export package imports the host's emit binding in addition to WIT types.
    printf '\nimport { "gui/app/interface/gui/app/host" @host }\n' >> "$app_dir/moon.pkg"
    (cd "$tmp" && moon build --target wasm --release --target-dir "$tmp/build")
    wasm-tools component embed "$wit" --world gui-app --encoding utf16 \
      "$tmp/build/wasm/release/build/gen/gen.wasm" -o "$tmp/core.wasm"
    wasm-tools component new "$tmp/core.wasm" -o "$tmp/counter.wasm"
    ;;
  rust)
    example="$root/examples/counter-rust"
    cargo build --manifest-path "$example/Cargo.toml" --locked --release \
      --target wasm32-wasip2 --target-dir "$tmp/build"
    cp "$tmp/build/wasm32-wasip2/release/counter_rust.wasm" "$tmp/counter.wasm"
    ;;
  *)
    echo "Usage: sh examples/build.sh odin|moonbit|rust" >&2
    exit 2
    ;;
esac

wasm-tools validate "$tmp/counter.wasm"
out="$root/www/examples/$(basename "$example")"
mkdir -p "$out"
cp "$tmp/counter.wasm" "$example/app.json" "$out/"
printf '%s\n' "$out/app.json"
