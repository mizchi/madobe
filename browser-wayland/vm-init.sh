#!/bin/busybox sh
# Outer VM init. Select the guest VSOCK service via the kernel rdinit path.
set -eu
export PATH=/bin:/usr/bin
mount -t devtmpfs devtmpfs /dev
mount -t proc -o nosuid,nodev,noexec proc /proc
mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts
ip link set lo up
case "$0" in
  */vm-init-odin) service=/opt/wayland/madobe-agent ;;
  *) service='/usr/bin/kwbox tty serve' ;;
esac
printf '::respawn:%s\n' "$service" > /etc/inittab
exec /bin/busybox init
