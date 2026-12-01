package guest_agent

import "core:sys/linux"

Child_IO :: struct {
	input, output, errors: linux.Fd,
	descriptors: [3]linux.Fd,
	pts: u32,
}

TIOCSCTTY :: 0x540e
TIOCSWINSZ :: 0x5414
TIOCGPTN :: 0x80045430
TIOCSPTLCK :: 0x40045431
TIOCGPTPEER :: 0x5441

open_io :: proc "contextless" (fd: linux.Fd, cmd: ^Command) -> Child_IO {
	if cmd.pipes {
		pipes: [3][2]linux.Fd
		for &p in pipes {
			if linux.pipe2(&p, {.CLOEXEC}) != nil do fail(fd, "pipe2 failed")
		}
		return {input=pipes[0][1], output=pipes[1][0], errors=pipes[2][0],
		        descriptors={pipes[0][0],pipes[1][1],pipes[2][1]}}
	}
	master, err := linux.open("/dev/ptmx", {.RDWR,.CLOEXEC,.NOCTTY})
	if err != nil do fail(fd, "open /dev/ptmx failed")
	unlocked: i32
	number: u32
	if linux.ioctl(master, TIOCSPTLCK, uintptr(&unlocked)) != 0 ||
	   linux.ioctl(master, TIOCGPTN, uintptr(&number)) != 0 {
		fail(fd, "initializing the PTY failed")
	}
	flags := linux.Open_Flags{.RDWR,.CLOEXEC,.NOCTTY}
	slave := int(linux.ioctl(master, TIOCGPTPEER, uintptr(transmute(u32)flags)))
	if slave < 0 do fail(fd, "open PTY slave failed")
	if linux.ioctl(master, TIOCSWINSZ, uintptr(&cmd.size)) != 0 do fail(fd, "setting initial PTY size failed")
	return {input=master, output=master, errors=-1, pts=number,
	        descriptors={linux.Fd(slave),linux.Fd(slave),linux.Fd(slave)}}
}

exec_program :: proc "contextless" (cmd: ^Command) {
	name := string(cmd.args[0])
	for ch in transmute([]u8)name {
		if ch == '/' {
			linux.execve(cmd.args[0], raw_data(cmd.args[:]), raw_data(cmd.env[:]))
			return
		}
	}
	path := "/bin:/usr/bin"
	for value in cmd.env[:cmd.envc] {
		v := string(value)
		if env_key(v) == "PATH" {
			path = v[5:]
			break
		}
	}
	start := 0
	for i in 0..=len(path) {
		if i != len(path) && path[i] != ':' do continue
		dir := path[start:i]
		start = i+1
		if dir == "" do dir = "."
		buf: [4096]u8
		n := len(dir)+1+len(name)
		if n >= len(buf) do continue
		copy(buf[:], transmute([]u8)dir)
		buf[len(dir)] = '/'
		copy(buf[len(dir)+1:], transmute([]u8)name)
		linux.execve(cstring(&buf[0]), raw_data(cmd.args[:]), raw_data(cmd.env[:]))
	}
}

start_child :: proc "contextless" (fd: linux.Fd, cmd: ^Command, io: ^Child_IO) -> linux.Pid {
	// The CLOEXEC pipe is closed by a successful execve. A failure in the
	// child sends a message before OPENED so the client cannot race setup.
	ready: [2]linux.Fd
	if linux.pipe2(&ready, {.CLOEXEC}) != nil do fail(fd, "handshake pipe failed")
	pid, err := linux.fork()
	if err != nil do fail(fd, "fork failed")
	if pid == 0 {
		linux.close(ready[0])
		disposition(.SIGPIPE, .SIG_DFL)
		_, sid_err := linux.setsid()
		message: string
		if sid_err != nil {
			message = "setsid failed"
		} else if !cmd.pipes && linux.ioctl(io.descriptors[0], TIOCSCTTY, 0) != 0 {
			message = "setting controlling terminal failed"
		} else if !become_account(cmd,-1 if cmd.pipes else io.descriptors[0]) {
			message = "cannot enter guest account"
		} else if cmd.cwd != nil && linux.chdir(cmd.cwd) != nil {
			message = "cannot change working directory"
		} else if cmd.cwd == nil && linux.chdir(cmd.account.home) != nil && linux.chdir("/") != nil {
			message = "cannot change working directory"
		} else {
			for child_fd, target in io.descriptors {
				if _, dup_err := linux.dup3(child_fd, linux.Fd(target), {}); dup_err != nil {
					message = "redirecting standard I/O failed"
					break
				}
			}
			if message == "" {
				exec_program(cmd)
				message = "cannot execute guest program"
			}
		}
		write_all(ready[1], transmute([]u8)message)
		linux.exit_group(127)
	}
	linux.close(ready[1])
	for child_fd, i in io.descriptors {
		if i == 0 || io.descriptors[i-1] != child_fd do linux.close(child_fd)
	}
	buf: [128]u8
	for {
		n, read_err := linux.read(ready[0], buf[:])
		if read_err == .EINTR do continue
		linux.close(ready[0])
		if read_err != nil do fail(fd, "reading child status failed")
		if n != 0 do fail(fd, string(buf[:n]))
		break
	}
	return pid
}
