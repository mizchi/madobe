#!/bin/busybox sh
# Outer VM init. The SDK uses kwbox to spawn the namespaced application over vsock.
set -eu
export PATH=/bin:/usr/bin
mount -t devtmpfs devtmpfs /dev
mount -t proc -o nosuid,nodev,noexec proc /proc
mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts
ip link set lo up
printf '%s\n' '::respawn:/usr/bin/kwbox tty serve' > /etc/inittab
exec /bin/busybox init
