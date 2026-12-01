#!/bin/sh
# Rebuild the AArch64 library used by the browser's Wayland terminal.
set -eu
output=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
version=11.2.1
curl --fail --location --retry 3 "https://github.com/harfbuzz/harfbuzz/releases/download/$version/harfbuzz-$version.tar.xz" -o "$work/source.tar.xz"
(cd "$work" && echo '093714c8548a285094685f0bdc999e202d666b59eeb3df2ff921ab68b8336a49  source.tar.xz' | shasum -a 256 -c -)
mkdir "$work/out"
# Same Alpine series, FreeType and Graphite2 ABIs as foot-packages.json.
docker run --rm --platform linux/arm64 -v "$work/source.tar.xz:/source.tar.xz:ro" -v "$work/out:/out" \
  alpine@sha256:e233f2058b0628266762f745a2c17e623b418e0090f47d223909d1f9a7d4367e sh -eu -c '
    apk add --no-cache g++=14.2.0-r6 binutils=2.44-r3 musl-dev=1.2.5-r13 meson=1.8.1-r0 samurai=1.2-r7 pkgconf=2.4.3-r0 freetype-dev=2.13.3-r0 graphite2-dev=1.3.14-r6
    cd /tmp
    tar -xf /source.tar.xz
    export LC_ALL=C SOURCE_DATE_EPOCH=0 LDFLAGS=-Wl,--build-id=none
    meson setup build harfbuzz-11.2.1 --buildtype=minsize --wrap-mode=nofallback \
      -Dauto_features=disabled -Dfreetype=enabled -Dgraphite=enabled -Db_ndebug=true
    ninja -C build src/libharfbuzz.so.0.61121.0
    strip --strip-unneeded build/src/libharfbuzz.so.0.61121.0
    readelf -d build/src/libharfbuzz.so.0.61121.0 | grep NEEDED
    gzip -nc9 build/src/libharfbuzz.so.0.61121.0 > /out/libharfbuzz.so.0.gz
    cp harfbuzz-11.2.1/COPYING /out/COPYING
  '
install -m 0644 "$work/out/libharfbuzz.so.0.gz" "$work/out/COPYING" "$output/"
