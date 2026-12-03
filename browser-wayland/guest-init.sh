# Run as PID 1 inside the demo rootfs.
set -eu
export XDG_RUNTIME_DIR=/run/wayland
export WAYLAND_DISPLAY=wayland-0
# wland supplies a complete keymap. libxkbcommon still needs an existing include directory.
export XKB_CONFIG_ROOT=/lib
bb=/bin/busybox
$bb mount -t proc proc /proc
$bb hostname wayland-demo
printf 'container pid=%s host=%s pidns=%s mntns=%s\n' "$$" "$($bb hostname)" "$($bb readlink /proc/self/ns/pid)" "$($bb readlink /proc/self/ns/mnt)"
$bb mkdir -p -m 700 "$XDG_RUNTIME_DIR"
$bb mount -t tmpfs tmpfs /dev
$bb mkdir -p /dev/shm
if [ "${3:-}" = sound ]; then
  $bb mknod /dev/dsp c 14 3
  $bb mkdir -p /dev/snd
  $bb mknod /dev/snd/controlC0 c 116 0
  $bb mknod /dev/snd/pcmC0D0p c 116 16
fi
$bb mknod /dev/null c 1 3
$bb mknod /dev/urandom c 1 9
if [ "${2:-session}" = kwshm ]; then
  minor=$($bb awk '$2=="kwshm" {print $1}' /proc/misc)
  [ -n "$minor" ] || { echo "kwshm is unavailable" >&2; exit 1; }
  $bb mknod /dev/kwshm c 10 "$minor"
  /wlandr --link vsock:2:1023 --buffers kwshm --display "$WAYLAND_DISPLAY" &
elif [ "${2:-session}" = copy ]; then
  /wlandr --link vsock:2:1023 --buffers copy --display "$WAYLAND_DISPLAY" &
else
  /wlandr --link vsock:2:1023 --profile session --display "$WAYLAND_DISPLAY" &
fi
relay=$!
app=${1:-wev}
if [ "$app" = foot ]; then
  $bb mkdir -p /dev/pts /root
  $bb mount -t devpts devpts /dev/pts
  $bb ln -s pts/ptmx /dev/ptmx
  $bb --install -s /bin
  export HOME=/root SHELL=/bin/sh ENV=/etc/profile-foot
  export XCOMPOSEFILE=/usr/share/X11/locale/en_US.UTF-8/Compose
  cd "$HOME"
fi
i=0
while [ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]; do
  kill -0 "$relay"
  i=$((i + 1))
  [ "$i" -le 1000 ] || exit 1
  $bb sleep 0.01
done
case "$app" in
  foot)
    # The relay keeps running while it has a managed session. Standalone
    # terminals share this launcher while their original shell is open.
    $bb mkfifo /run/madobe-launch
    (
      exec 3<>/run/madobe-launch
      while IFS= read -r id <&3; do
        case "$id" in madobe-terminal-*|madobe-editor-*) ;; *) continue ;; esac
        case "$id" in *[!a-z0-9-]*) continue ;; esac
        config="/run/$id.ini"
        pathfile="/run/$id.path"
        [ -f "$config" ] || continue
        (
          if [ -f "$pathfile" ]; then
            path=$($bb cat "$pathfile")
            set -- /bin/busybox vi "$path"
            title="vi · ${path##*/}"
          else
            set -- /bin/sh -i
            title="Linux shell"
          fi
          /foot --app-id="$id" --title="$title" --config="$config" --override="font=DejaVu Sans Mono:size=11,M PLUS 1 Code:size=11" \
            --override=tweak.font-monospace-warn=no --override=workers=0 "$@" || :
          $bb rm -f "$config" "$pathfile"
        ) 3>&- &
      done
    ) &
    if [ "${4:-}" = managed ]; then
      wait "$relay"
      exit
    fi
    /foot --maximized --config=/dev/null --override="font=DejaVu Sans Mono:size=11,M PLUS 1 Code:size=11" \
      --override=tweak.font-monospace-warn=no --override=workers=0 /bin/sh -i
    ;;
  wev) /wev ;;
esac
