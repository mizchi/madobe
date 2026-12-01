#!/bin/sh
# The native renderer and layout engine use the same Japanese font on every platform.
set -eu
mkdir -p www/fonts
system_font=/usr/share/fonts/opentype/ipaexfont-gothic/ipaexg.ttf
if [ -f "$system_font" ]; then
  cp "$system_font" www/fonts/ipaexg.ttf
else
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  curl -fL --retry 3 -o "$archive" https://moji.or.jp/wp-content/ipafont/IPAexfont/ipaexg00401.zip
  echo "4ab6fee94bf6f94b3eeb31be2b73c559f738dc6b336d722d5301b1f3f592f850  $archive" | shasum -a 256 --check
  unzip -p "$archive" ipaexg00401/ipaexg.ttf > www/fonts/ipaexg.ttf
  unzip -p "$archive" ipaexg00401/IPA_Font_License_Agreement_v1.0.txt > www/fonts/IPA_Font_License_Agreement_v1.0.txt
fi
