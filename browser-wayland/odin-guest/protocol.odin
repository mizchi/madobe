// kwtty v1 on one AF_VSOCK connection. All storage belongs to the session's
// forked process and stays valid until it exits or the child calls execve.
package guest_agent

import "core:sys/linux"

OPEN :: 1
DATA :: 2
RESIZE :: 3
EXIT :: 4
ERROR :: 5
SIGNAL :: 6
EOF_FRAME :: 7
STDERR :: 8
MAX_FRAME :: 65535

Command :: struct {
	args, env: [257]cstring,
	argc, envc: int,
	storage: [MAX_FRAME + 512]u8,
	used: int,
	cwd, user: cstring,
	account: Account,
	pipes: bool,
	tcp_port: u16,
	session_id: cstring,
	detach_ms: u32,
	attach, replay: bool,
	size: [4]u16,
}

read16 :: proc "contextless" (p: []u8) -> u16 { return u16(p[0]) | u16(p[1]) << 8 }
put32 :: proc "contextless" (p: []u8, n: u32) {
	for i in 0..<4 { p[i] = u8(n >> (8*u32(i))) }
}

read_all :: proc "contextless" (fd: linux.Fd, dst: []u8) -> bool {
	offset := 0
	for offset < len(dst) {
		n, err := linux.read(fd, dst[offset:])
		if err == .EINTR do continue
		if err != nil || n == 0 do return false
		offset += n
	}
	return true
}

write_all :: proc "contextless" (fd: linux.Fd, data: []u8) -> bool {
	offset := 0
	for offset < len(data) {
		n, err := linux.write(fd, data[offset:])
		if err == .EINTR do continue
		if err != nil || n == 0 do return false
		offset += n
	}
	return true
}

send_frame :: proc "contextless" (fd: linux.Fd, kind: u8, data: []u8) -> bool {
	header := [4]u8{kind, 0, u8(len(data)), u8(len(data) >> 8)}
	return write_all(fd, header[:]) && write_all(fd, data)
}

fail :: proc "contextless" (fd: linux.Fd, message: string) -> ! {
	send_frame(fd, ERROR, transmute([]u8)message)
	linux.exit_group(1)
}

// Make a C string from one or two pieces without overwriting another option.
stash :: proc "contextless" (cmd: ^Command, prefix, value: string) -> cstring {
	n := len(prefix)+len(value)
	if n+1 > len(cmd.storage)-cmd.used do return nil
	dst := cmd.storage[cmd.used:cmd.used+n+1]
	copy(dst, transmute([]u8)prefix)
	copy(dst[len(prefix):], transmute([]u8)value)
	dst[n] = 0
	cmd.used += n+1
	return cstring(raw_data(dst))
}

env_key :: proc "contextless" (value: string) -> string {
	for i in 0..<len(value) {
		if value[i] == '=' do return value[:i]
	}
	return ""
}

set_env :: proc "contextless" (cmd: ^Command, value: cstring) -> bool {
	key := env_key(string(value))
	if len(key) == 0 do return false
	for i in 0..<cmd.envc {
		if env_key(string(cmd.env[i])) == key {
			cmd.env[i] = value
			return true
		}
	}
	if cmd.envc == len(cmd.env)-1 do return false
	cmd.env[cmd.envc] = value
	cmd.envc += 1
	return true
}

parse_open :: proc "contextless" (cmd: ^Command, payload: []u8) -> string {
	if len(payload) < 10 || read16(payload) < 1 do return "invalid kwtty OPEN"
	for i in 0..<4 { cmd.size[i] = read16(payload[2+i*2:]) }
	i := 10
	for i < len(payload) {
		if len(payload)-i < 3 do return "incomplete OPEN option"
		tag := payload[i]
		n := int(read16(payload[i+1:]))
		i += 3
		if n > len(payload)-i do return "incomplete OPEN value"
		value := string(payload[i:i+n])
		i += n
		switch tag & 0x7f {
		case 1, 2, 3, 4, 7:
			for c in transmute([]u8)value {
				if c == 0 do return "NUL in OPEN value"
			}
		}
		switch tag & 0x7f {
		case 1, 2:
			v := stash(cmd, "TERM=" if tag & 0x7f == 1 else "", value)
			if v == nil || !set_env(cmd, v) do return "invalid environment"
		case 3:
			if cmd.argc == len(cmd.args)-1 do return "too many arguments"
			v := stash(cmd, "", value)
			if v == nil do return "arguments too large"
			cmd.args[cmd.argc] = v
			cmd.argc += 1
		case 4:
			cmd.cwd = stash(cmd, "", value)
			if n == 0 || cmd.cwd == nil do return "invalid working directory"
		case 5:
			if n != 0 do return "invalid pipes option"
			cmd.pipes = true
		case 6:
			if n != 2 || cmd.tcp_port != 0 do return "invalid CONNECT option"
			cmd.tcp_port = read16(transmute([]u8)value)
			if cmd.tcp_port == 0 do return "invalid TCP port"
		case 7:
			if n > 64 do return "invalid guest user"
			cmd.user = stash(cmd, "",value)
			if cmd.user == nil do return "invalid guest user"
		case 8,9:
			id := value
			if tag & 0x7f == 8 {
				if n <= 4 do return "invalid DETACH option"
				raw := transmute([]u8)value
				cmd.detach_ms = u32(read16(raw)) | (u32(read16(raw[2:])) << 16)
				id = value[4:]
			} else { cmd.attach = true }
			if cmd.session_id != nil || !valid_id(id) do return "invalid terminal session ID"
			cmd.session_id = stash(cmd,"",id)
			if cmd.session_id == nil do return "terminal session ID too large"
		case 10:
			if n != 0 do return "invalid REPLAY option"
			cmd.replay = true
		case:
			if tag & 0x80 != 0 do return "unsupported critical OPEN option"
		}
	}
	if cmd.session_id != nil && (cmd.pipes || cmd.tcp_port != 0) do return "detachable sessions need a PTY"
	if cmd.tcp_port != 0 && (cmd.pipes || cmd.argc != 0) do return "TCP connection cannot run a process"
	if cmd.argc > 0 && len(string(cmd.args[0])) == 0 do return "empty program name"
	return ""
}

send_opened :: proc "contextless" (fd: linux.Fd, pid, pts: u32) -> bool {
	opened: [14]u8
	opened[0] = 1
	put32(opened[2:], 15) // PIPES, CONNECT, USER and DETACH
	put32(opened[6:], pid)
	put32(opened[10:], pts)
	return send_frame(fd, OPEN, opened[:])
}
