// Guest end of the v9fs transport. Linux keeps its own references to the
// connected socket after mount(2), so the helper can exit immediately.
package mount9p

import "core:sys/linux"

Sockaddr_VM :: struct {
	family, reserved: u16,
	port, cid:        u32,
	zero:             [4]u8,
}
Buffer :: struct {
	data: [512]u8,
	used: int,
}
add :: proc "contextless" (b: ^Buffer, text: string) {
	for c in transmute([]u8)text {
		if b.used + 1 >= len(b.data) do linux.exit_group(2)
		b.data[b.used] = c
		b.used += 1
	}
}
number :: proc "contextless" (b: ^Buffer, value: u32) {
	if value >= 10 do number(b, value / 10)
	b.data[b.used] = u8('0' + value % 10)
	b.used += 1
}
fail :: proc "contextless" (step: string, code: u32) -> ! {
	b: Buffer; add(&b, step); add(&b, " (errno "); number(&b, code); add(&b, ")\n")
	linux.write(2, b.data[:b.used]); linux.exit_group(1)
}
mkdir_one :: proc "contextless" (path: cstring) {
	e := linux.mkdir(path, transmute(linux.Mode)u32(0o755))
	if e != nil && e != .EEXIST do fail("mkdir", u32(e))
}
@(export, link_name = "_start")
start :: proc "c" () -> ! {
	// This syscall-only executable has no CRT. procfs exposes the original
	// NUL-separated argv without assumptions about the compiler's stack frame.
	fd, e := linux.open("/proc/self/cmdline", {.CLOEXEC})
	if e != nil do fail("read arguments", u32(e))
	buf: [8192]u8
	used, err := linux.read(fd, buf[:]); linux.close(fd)
	if err != nil || used <= 0 || used >= len(buf) || buf[used - 1] != 0 do fail("invalid arguments", 22)
	args: [4]string
	count, at := 0, 0
	for i in 0 ..< used {
		if buf[i] != 0 do continue
		if count >= len(args) do fail("too many arguments", 22)
		args[count] = string(buf[at:i]); count += 1; at = i + 1
	}
	if (count != 3 && count != 4) || (count == 4 && args[3] != "ro") do fail("expected NAME /path [ro]", 22)
	name, path := args[1], args[2]
	if len(name) == 0 || len(name) > 64 || len(path) < 2 || len(path) > 4092 || path[0] != '/' do fail("bad mount point or export", 22)
	for c in transmute([]u8)name {if c == ',' do fail("invalid export", 22)}
	location: [4096]u8; copy(location[:], transmute([]u8)path)
	target := cstring(&location[0])
	for i in 1 ..< len(path) {
		if location[i] == '/' {location[i] = 0; mkdir_one(target); location[i] = '/'}
	}
	mkdir_one(target)
	st, parent: linux.Stat
	if e := linux.stat(target, &st); e != nil do fail("stat mount point", u32(e))
	copy(location[len(path):], transmute([]u8)string("/.."))
	if e := linux.stat(target, &parent); e != nil do fail("stat parent", u32(e))
	location[len(path)] = 0
	if st.dev != parent.dev || st.ino == parent.ino do fail("already a mount point", 16)
	sock, se := linux.socket(linux.Address_Family(40), .STREAM, {.CLOEXEC}, {})
	if se != nil do fail("AF_VSOCK", u32(se))
	addr := Sockaddr_VM {
		family = 40,
		port   = 564,
		cid    = 2,
	}
	if r := linux.syscall(linux.SYS_connect, sock, &addr, size_of(addr)); r < 0 do fail("connect 9P", u32(-r))
	opts, source: Buffer
	add(
		&opts,
		"trans=fd,rfdno=",
	); number(&opts, u32(sock)); add(&opts, ",wfdno="); number(&opts, u32(sock))
	add(&opts, ",version=9p2000.L,aname="); add(&opts, name)
	add(&opts, ",cache=readahead,metatimeout=1000,noxattr,access=client,msize=131072")
	add(&source, "kw9p:"); add(&source, name)
	ro := transmute(linux.Mount_Flags)uint(count == 4)
	if e := linux.mount(cstring(&source.data[0]), target, "9p", ro, &opts.data[0]); e != nil do fail("mount 9p", u32(e))
	linux.exit_group(0)
}
