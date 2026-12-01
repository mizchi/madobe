// A freestanding Linux framebuffer client. Keyboard arrows, the relative
// mouse and the absolute tablet move a cursor. Space or a click changes it.
package fb_demo
import "core:sys/linux"

Input_Event :: struct {
	sec, usec:  i64,
	kind, code: u16,
	value:      i32,
}
Fixed_Info :: struct {
	id:                         [16]u8,
	smem_start:                 uintptr,
	smem_len, typ, aux, visual: u32,
	pan_x, pan_y, wrap:         u16,
	stride:                     u32,
	rest:                       [64]u8,
}
width, height, stride: i32
pixels: [^]u32
x, y: i32
phase: u32
ink := [4]u32{0x00f2b64e, 0x005adeb5, 0x00ef7992, 0x0076aafa}
draw :: proc "contextless" () {
	for row in i32(0) ..< height {for col in i32(0) ..< width {
			c := u32(0x00182130)
			if row % 32 == 0 || col % 32 == 0 do c = 0x00242f40
			if abs(col - x) <= 7 && abs(row - y) <= 7 do c = ink[phase & 3]
			if ((row == y && abs(col - x) < 3) || (col == x && abs(row - y) < 3)) do c = 0x00ffffff
			pixels[int(row) * int(stride) + int(col)] = c
		}}
}
handle :: proc "contextless" (device: int, ev: Input_Event) {
	switch ev.kind {
	case 1:
		if ev.value != 1 do return
		switch ev.code {
		case 105:
			x -= 8
		case 106:
			x += 8
		case 103:
			y -= 8
		case 108:
			y += 8
		case 57, 272:
			phase += 1
		}
	case 2:
		if device == 1 && ev.code == 0 do x += ev.value
		if device == 1 && ev.code == 1 do y += ev.value
		if ev.code == 8 && ev.value != 0 do phase += 1
	case 3:
		if ev.code == 0 do x = i32(i64(ev.value) * i64(width - 1) / 32767)
		if ev.code == 1 do y = i32(i64(ev.value) * i64(height - 1) / 32767)
	}
	x = clamp(x, 0, width - 1); y = clamp(y, 0, height - 1)
}
fail :: proc "contextless" (message: string) -> ! {
	linux.write(2, transmute([]u8)message); linux.exit_group(1)
}
@(export, link_name = "_start")
start :: proc "c" () -> ! {
	fd, e := linux.open("/dev/fb0", {.RDWR})
	if e != nil do fail("open /dev/fb0 failed\n")
	variable: [64]u32; fixed: Fixed_Info
	if linux.ioctl(fd, 0x4600, uintptr(&variable)) < 0 || linux.ioctl(fd, 0x4602, uintptr(&fixed)) < 0 do fail("framebuffer ioctl failed\n")
	width, height, stride = i32(variable[0]), i32(variable[1]), i32(fixed.stride / 4)
	if width < 1 || height < 1 || stride < width || variable[6] != 32 do fail("unsupported framebuffer geometry\n")
	address := linux.syscall(linux.SYS_mmap, 0, uintptr(stride) * uintptr(height) * 4, 3, 1, fd, 0)
	if address < 0 do fail("framebuffer mmap failed\n")
	pixels = cast([^]u32)uintptr(address)
	fds: [3]linux.Poll_Fd
	for path, i in ([3]cstring{"/dev/input/event0", "/dev/input/event1", "/dev/input/event2"}) {
		event, err := linux.open(path, {.NONBLOCK})
		if err != nil do fail("open evdev failed\n")
		fds[i] = {
			fd     = event,
			events = {.IN},
		}
	}
	x, y = width / 2, height / 2
	draw()
	linux.write(1, transmute([]u8)string("FBREADY\n"))
	for {
		_, err := linux.ppoll(fds[:], nil, nil)
		if err != nil {if err == .EINTR do continue; fail("evdev poll failed\n")}
		changed := false
		for f, dev in fds {
			if .IN not_in f.revents do continue
			batch: [32]Input_Event
			n := linux.syscall(linux.SYS_read, f.fd, &batch, size_of(batch))
			if n <= 0 do continue
			for ev in batch[:int(n) / size_of(Input_Event)] {handle(dev, ev)}
			changed = true
		}
		if changed {draw(); linux.write(1, transmute([]u8)string("FRAME\n"))}
	}
}
