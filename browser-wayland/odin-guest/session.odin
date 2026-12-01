package guest_agent

import "core:sys/linux"

nonblocking :: proc "contextless" (fd: linux.Fd) -> bool {
	flags := linux.syscall(linux.SYS_fcntl, fd, 3, 0) // F_GETFL
	return flags >= 0 && linux.syscall(linux.SYS_fcntl, fd, 4, flags | 0o4000) == 0 // F_SETFL, O_NONBLOCK
}

signal_child :: proc "contextless" (pid: linux.Pid, master: linux.Fd, name: string) -> bool {
	names := [32]string{"","HUP","INT","QUIT","ILL","TRAP","ABRT","BUS","FPE","KILL","USR1","SEGV",
	                   "USR2","PIPE","ALRM","TERM","","CHLD","CONT","STOP","TSTP","TTIN","TTOU","URG",
	                   "XCPU","XFSZ","VTALRM","PROF","WINCH","IO","PWR","SYS"}
	for sig, number in names {
		if sig == "" || sig != name do continue
		group := pid
		if master >= 0 {
			foreground: linux.Pid
			if linux.ioctl(master, 0x540f, uintptr(&foreground)) == 0 && foreground > 0 do group = foreground
		}
		linux.kill(-group, linux.Signal(number))
		return true
	}
	return false
}

run_session :: proc "contextless" (control: linux.Fd) {
	sock := control
	input: [4+MAX_FRAME]u8
	if !read_all(sock, input[:4]) || input[0] != OPEN do fail(sock, "expected OPEN")
	open_size := int(read16(input[2:]))
	if !read_all(sock, input[:open_size]) do return
	cmd: Command
	if message := parse_open(&cmd, input[:open_size]); message != "" do fail(sock, message)
	if cmd.attach { handover(sock,&cmd); return }
	if cmd.tcp_port != 0 {
		serve_tcp(sock, cmd.tcp_port)
		return
	}
	if why := load_account(&cmd); why != "" do fail(sock,why)
	listener := linux.Fd(-1)
	if cmd.session_id != nil do listener = listen_pty(sock,string(cmd.session_id))
	io := open_io(sock, &cmd)
	pid := start_child(sock, &cmd, &io)
	reaped := false
	defer {
		if !reaped {
			linux.kill(-pid, .SIGKILL)
			for {
				_, err := linux.wait4(pid, nil, {}, nil)
				if err != .EINTR do break
			}
		}
	}
	if !send_opened(sock, u32(pid), io.pts) do return
	for fd in ([4]linux.Fd{sock, io.input, io.output, io.errors}) {
		if fd >= 0 && !nonblocking(fd) do return
	}
	pidfd, pid_err := linux.pidfd_open(pid, {})
	watch := linux.Fd(pidfd) if pid_err == nil else linux.Fd(-1)
	// Each direction may fill independently. Keep at most one input frame and
	// one output frame pending, so a full pipe never blocks output or the VM.
	out: [8196]u8
	sent, queued := 0, 0
	have, target, stdin_pos := 0, 4, 0
	exiting, prefer_errors := false, false
	status: u32
	history: Saved_Output
	detach_until: i64
	for {
		if !reaped {
			got, err := linux.wait4(pid, &status, {.WNOHANG}, nil)
			if err != nil && err != .EINTR do return
			reaped = got == pid
		}
		if sock >= 0 && queued == 0 && history.replay < history.end {
			n := copy_replay(&history,out[4:])
			out[0],out[1],out[2],out[3] = DATA,0,u8(n),u8(n>>8)
			sent,queued = 0,n+4
		}
		if sock >= 0 && reaped && io.output < 0 && io.errors < 0 && queued == 0 {
			out[0], out[1], out[2], out[3] = EXIT, 0, 3, 0
			sig := u8(status & 0x7f)
			out[4] = u8(sig != 0)
			out[5] = sig if sig != 0 else u8(status >> 8)
			out[6] = u8(sig != 0 && status & 0x80 != 0)
			sent, queued, exiting = 0, 7, true
		}
		fds := [6]linux.Poll_Fd{
			{fd=sock},
			{fd=-1,events={.OUT}},
			{fd=-1,events={.IN}},
			{fd=-1,events={.IN}},
			{fd=watch if !reaped else -1,events={.IN}},
			{fd=listener,events={.IN}},
		}
		if stdin_pos == 0 && !exiting do fds[0].events += {.IN}
		if queued > 0 do fds[0].events += {.OUT}
		if stdin_pos != 0 do fds[1].fd = io.input
		if queued == 0 {
			fds[2].fd = io.output
			fds[3].fd = io.errors
		}
		// Older kernels can lack pidfd_open. Only those use periodic wait4.
		interval := linux.Time_Spec{0,20_000_000}
		timeout: ^linux.Time_Spec
		if watch < 0 && !reaped do timeout = &interval
		if sock < 0 {
			remaining := detach_until-time_ms()
			if remaining <= 0 do return
			if timeout == nil || remaining < 20 {
				interval = {time_sec=uint(remaining/1000),time_nsec=uint(remaining%1000)*1_000_000}
				timeout = &interval
			}
		}
		_, poll_err := linux.ppoll(fds[:], timeout, nil)
		if poll_err == .EINTR do continue
		if poll_err != nil || .NVAL in fds[0].revents do return
		if .IN in fds[5].revents {
			new_fd,new_size,replay := take_pty(listener)
			if new_fd >= 0 {
				if sock >= 0 do linux.close(sock)
				sock, cmd.size = new_fd,new_size
				have,target,stdin_pos,sent,queued,exiting = 0,4,0,0,0,false
				history.replay,history.end = 0,0
				if replay do start_replay(&history)
				if io.output >= 0 do linux.ioctl(io.output,TIOCSWINSZ,uintptr(&cmd.size))
				if !send_opened(sock,u32(pid),io.pts) || !nonblocking(sock) do return
				continue
			}
		}
		reset := false
		if .OUT in fds[0].revents && queued != 0 {
			n, err := linux.write(sock, out[sent:queued])
			if err == nil do sent += n
			if err != nil && err != .EINTR && err != .EAGAIN {
				if listener < 0 || !restore_reset(sock,err) do return
				reset = true
			}
			if sent == queued {
				if exiting do return
				sent, queued = 0, 0
			}
		}
		if !reset && .IN in fds[0].revents && stdin_pos == 0 && !exiting {
			n, err := linux.read(sock, input[have:target])
			if (err == nil && n == 0) || (err != nil && err != .EINTR && err != .EAGAIN) {
				if listener < 0 || !restore_reset(sock,err) do return
				reset = true
			}
			if err == nil do have += n
			if have == 4 do target = 4+int(read16(input[2:]))
			if have == target {
				value := input[4:target]
				switch input[0] {
				case DATA:
					if len(value) != 0 && io.input >= 0 do stdin_pos = 4
				case EOF_FRAME:
					if cmd.pipes && io.input >= 0 {
						linux.close(io.input)
						io.input = -1
					}
				case RESIZE:
					if !cmd.pipes && len(value) == 8 {
						for i in 0..<4 { cmd.size[i] = read16(value[i*2:]) }
						linux.ioctl(io.output, TIOCSWINSZ, uintptr(&cmd.size))
					}
				case SIGNAL:
					if !signal_child(pid, -1 if cmd.pipes else io.output, string(value)) do return
				case:
					if input[1] & 1 != 0 do return
				}
				if stdin_pos == 0 { have, target = 0, 4 }
			}
		} else if !reset && (.HUP in fds[0].revents || .ERR in fds[0].revents) {
			if listener < 0 || !restore_reset(sock,nil) do return
			reset = true
		}
		if reset {
			linux.close(sock)
			sock = -1
			detach_until = time_ms()+i64(cmd.detach_ms if cmd.detach_ms != 0 else 60000)
			have,target,stdin_pos,sent,queued,exiting = 0,4,0,0,0,false
			history.replay,history.end = 0,0
			continue
		}
		if stdin_pos != 0 && fds[1].revents != {} {
			n, err := linux.write(io.input, input[stdin_pos:target])
			if err == nil do stdin_pos += n
			if err != nil && err != .EAGAIN && err != .EINTR {
				if cmd.pipes do linux.close(io.input)
				io.input, stdin_pos = -1, target
			}
			if stdin_pos == target { have, target, stdin_pos = 0, 4, 0 }
		}
		for step in 0..<2 {
			if queued != 0 do break
			is_errors := prefer_errors if step == 0 else !prefer_errors
			index := 3 if is_errors else 2
			if fds[index].revents == {} do continue
			fd := fds[index].fd
			n, err := linux.read(fd, out[4:])
			if err == .EAGAIN || err == .EINTR do continue
			if err != nil || n == 0 {
				linux.close(fd)
				if fd == io.input {
					io.input = -1
					if stdin_pos > 0 { stdin_pos, have, target = 0, 0, 4 }
				}
				if is_errors { io.errors = -1 } else { io.output = -1 }
				continue
			}
			if listener >= 0 do remember(&history,out[4:4+n])
			if sock < 0 do continue
			out[0] = STDERR if is_errors else DATA
			out[1], out[2], out[3] = 0, u8(n), u8(n >> 8)
			sent, queued = 0, n+4
			prefer_errors = !is_errors
		}
	}
}
