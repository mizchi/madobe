#!/usr/bin/env bash
# Start a private display with a software output, without connecting to the user's desktop.
set -euo pipefail
if [[ ${1:-} == --xwayland ]]; then
  xwayland=1
  shift
else
  xwayland=0
fi
runtime=$(mktemp -d)
export XDG_RUNTIME_DIR="$runtime" XDG_SESSION_TYPE=wayland SDL_VIDEO_DRIVER=wayland
export XDG_CONFIG_HOME="$runtime/config" XDG_CACHE_HOME="$runtime/cache" XDG_DATA_HOME="$runtime/data"
export XDG_CURRENT_DESKTOP=sway
export WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_HEADLESS_OUTPUTS=1 WLR_LIBINPUT_NO_DEVICES=1
unset DISPLAY WAYLAND_DISPLAY SWAYSOCK I3SOCK IBUS_ADDRESS SDL_IM_MODULE
mkdir -p "$XDG_CONFIG_HOME/fcitx5" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
cat > "$XDG_CONFIG_HOME/fcitx5/profile" <<'PROFILE'
[Groups/0]
Name=Test
Default Layout=us
DefaultIM=mozc

[Groups/0/Items/0]
Name=keyboard-us

[Groups/0/Items/1]
Name=mozc

[GroupOrder]
0=Test
PROFILE
cat > "$runtime/sway.conf" <<'CONF'
output * mode 1440x900
default_border none
CONF
if ((xwayland)); then
  cat >> "$runtime/sway.conf" <<'CONF'
xwayland force
exec /bin/sh -c 'printenv DISPLAY > "$XDG_RUNTIME_DIR/xwayland-display"'
CONF
else
  echo 'xwayland disable' >> "$runtime/sway.conf"
fi
sway -c "$runtime/sway.conf" >"$runtime/sway.log" 2>&1 &
compositor=$!
ime=
cleanup() {
  if [[ -n "$ime" ]]; then
    kill "$ime" 2>/dev/null || true
    wait "$ime" 2>/dev/null || true
  fi
  kill "$compositor" 2>/dev/null || true
  wait "$compositor" 2>/dev/null || true
  rm -rf -- "$runtime"
}
trap cleanup EXIT
for ((i = 0; i < 120; i++)); do
  kill -0 "$compositor" 2>/dev/null || break
  for socket in "$runtime"/wayland-*; do
    if [[ -S "$socket" ]]; then
      export WAYLAND_DISPLAY="${socket##*/}"
      if ((xwayland)); then
        [[ -s "$runtime/xwayland-display" ]] || break
        DISPLAY="$(<"$runtime/xwayland-display")"
        export DISPLAY SDL_VIDEO_DRIVER=x11
        xdpyinfo >/dev/null 2>&1 || break
      else
        fcitx5 -D --disable all --enable wayland,waylandim,dbus,keyboard,mozc >"$runtime/fcitx.log" 2>&1 &
        ime=$!
        if ! gdbus wait --session --timeout 10 org.fcitx.Fcitx5; then
          cat "$runtime/fcitx.log" >&2
          exit 1
        fi
      fi
      "$@"
      exit
    fi
  done
  sleep 0.05
done
cat "$runtime/sway.log" >&2
exit 1
