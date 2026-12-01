#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x86_64; sha=95a4d90c071005a98d03eab348beaa6b07e16eb00d1dcdb9f8348f75eb97ec5a; sdl_option=-DSDL_WAYLAND=OFF ;;
  Darwin-arm64) platform=macos-aarch64; sha=a5797a37b1adf720bcd5dcffb291edbbd5b7b14be0a3874c28e6393a655a7a3e; sdl_option=-DSDL_FRAMEWORK=OFF ;;
  *) echo 'Unsupported renderer platform' >&2; exit 1 ;;
esac
curl -fL --retry 3 -o SDL3.tar.gz https://github.com/libsdl-org/SDL/releases/download/release-3.2.22/SDL3-3.2.22.tar.gz
echo 'f29d00cbcee273c0a54f3f32f86bf5c595e8823a96b1d92a145aac40571ebfcc  SDL3.tar.gz' | shasum -a 256 --check
tar -xzf SDL3.tar.gz
cmake -S SDL3-3.2.22 -B sdl-build -G Ninja -DCMAKE_BUILD_TYPE=Release "$sdl_option" -DSDL_TEST_LIBRARY=OFF -DSDL_TESTS=OFF -DSDL_EXAMPLES=OFF
cmake --build sdl-build
echo "SDL3_LIB=$RUNNER_TEMP/sdl-build" >> "$GITHUB_ENV"

asset="wgpu-$platform-release"
curl -fL --retry 3 -o wgpu.zip "https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/$asset.zip"
echo "$sha  wgpu.zip" | shasum -a 256 --check
unzip -q -o wgpu.zip -d "$RUNNER_TEMP/odin/vendor/wgpu/lib/$asset"
if [[ "$platform" == linux-* ]]; then
  cd "$RUNNER_TEMP/odin/vendor/stb/src"
  sh build_stb.sh
fi

if [[ "$platform" == macos-* ]]; then
  for license in LICENSE.MIT LICENSE.APACHE; do
    curl -fL --retry 3 -o "$RUNNER_TEMP/$license" "https://raw.githubusercontent.com/gfx-rs/wgpu-native/v29.0.1.1/$license"
  done
fi
