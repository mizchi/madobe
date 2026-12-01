// A syscall-only AArch64 guest client for OSS playback and capture on kwsnd.
// No libc, userspace sound server or audio utilities are needed in the image.
package pcm
import "core:sys/linux"

fail :: proc "contextless" (s: string) -> ! {linux.write(2, transmute([]u8)s); linux.exit_group(1)}
mode :: proc "contextless" () -> string {
	data: [1024]u8
	f, e := linux.open("/proc/self/cmdline", {})
	if e != nil do fail("open cmdline failed\n")
	n, err := linux.read(f, data[:]); linux.close(f)
	if err != nil || n <= 0 || n >= len(data) do fail("bad cmdline\n")
	for c, i in data[:n - 1] {
		if c == 0 {
			arg := string(data[i + 1:n - 1])
			switch arg {
			case "play8":
				return "play8"
			case "play16":
				return "play16"
			case "capture8":
				return "capture8"
			case "capture16":
				return "capture16"
			case "hold":
				return "hold"
			case:
				fail("usage: madobe-pcm [play8|play16|capture8|capture16|hold]\n")
			}
		}
	}
	return "play16"
}
set :: proc "contextless" (fd: linux.Fd, request: u32, wanted: i32) {
	v := wanted
	if linux.ioctl(fd, request, uintptr(&v)) < 0 || v != wanted do fail("unsupported OSS PCM format\n")
}
write_all :: proc "contextless" (fd: linux.Fd, bytes: []u8) {
	offset := 0
	for offset < len(bytes) {
		n, e := linux.write(fd, bytes[offset:]); if e == .EINTR do continue
		if e != nil || n <= 0 do fail("PCM write failed\n")
		offset += n
	}
}
@(export, link_name = "_start")
start :: proc "c" () -> ! {
	m := mode(

	); capture := m == "capture8" || m == "capture16"; eight := m == "play8" || m == "capture8"
	flags := linux.Open_Flags{}; if !capture do flags = {.WRONLY}
	fd, e := linux.open("/dev/dsp", flags)
	if e != nil do fail("open /dev/dsp failed\n")
	set(fd, 0xc0045005, 8 if eight else 16)
	set(fd, 0xc0045006, 1 if eight else 2)
	set(fd, 0xc0045002, 8000 if eight else 16000)
	buffer: [16384]u8
	n := 4096 if eight else len(buffer)
	if capture {
		read := 0
		for read < n {
			got, err := linux.read(fd, buffer[read:n])
			if err == .EINTR do continue
			if err != nil || got <= 0 do fail("PCM read failed\n")
			read += got
		}
		write_all(1, buffer[:n])
	} else {
		for i in 0 ..< 4096 {
			// 250 / 500 Hz triangle. In stereo the right channel is inverted.
			sample := (abs((i % 32) - 16) - 8) * 640
			if eight {buffer[i] = u8(128 + sample / 256)} else {for ch in 0 ..< 2 {
					v := sample if ch == 0 else -sample
					buffer[4 * i + ch * 2] = u8(v); buffer[4 * i + ch * 2 + 1] = u8(v >> 8)
				}}
		}
		if m == "hold" {
			write_all(1, transmute([]u8)string("PCM-OPEN\n"))
			trigger: [1]u8
			for {
				got, err := linux.read(0, trigger[:]); if err == .EINTR do continue
				if err != nil || got == 0 || trigger[0] == 'q' do break
				if trigger[0] != 'p' do continue
				write_all(fd, buffer[:n]); linux.ioctl(fd, 0x5001, 0)
				write_all(1, transmute([]u8)string("PCM-DRAIN\n"))
			}
		} else {write_all(fd, buffer[:n])
			if linux.ioctl(fd, 0x5001, 0) < 0 do fail("OSS drain failed\n")}
	}
	linux.close(fd); linux.exit_group(0)
}
