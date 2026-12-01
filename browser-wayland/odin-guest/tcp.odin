// kwtty CONNECT exposes a TCP listener on the guest's own IPv4 loopback.
package guest_agent

import "core:sys/linux"

connect_loopback :: proc "contextless" (control: linux.Fd, port: u16) -> linux.Fd {
	tcp, err := linux.socket(linux.Address_Family(2), .STREAM, {.CLOEXEC,.NONBLOCK}, {})
	if err != nil do fail(control, "TCP socket failed")
	addr := linux.Sock_Addr_In{sin_family=linux.Address_Family(2), sin_port=u16be(port), sin_addr={127,0,0,1}}
	err = linux.connect(tcp, &addr)
	if err == .EINPROGRESS || err == .EINTR {
		fds := [2]linux.Poll_Fd{{fd=tcp, events={.OUT}}, {fd=control}}
		limit := linux.Time_Spec{time_sec=5}
		n, wait_err := linux.ppoll(fds[:], &limit, nil)
		if wait_err != nil || n == 0 do fail(control, "ETIMEDOUT: guest loopback timed out")
		if .HUP in fds[1].revents || .ERR in fds[1].revents do linux.exit_group(0)
		pending: i32
		size: u32 = size_of(pending)
		if linux.syscall(linux.SYS_getsockopt, tcp, 1, 4, &pending, &size) != 0 do fail(control, "reading TCP socket status failed")
		err = linux.Errno(pending)
	}
	if err == .ECONNREFUSED do fail(control, "ECONNREFUSED: guest loopback has no listener")
	if err != nil do fail(control, "guest loopback connection failed")
	return tcp
}

Direction :: struct {
	bytes: [8192]u8,
	offset, used: int,
	ended, shutdown: bool,
}

serve_tcp :: proc "contextless" (control: linux.Fd, port: u16) {
	tcp := connect_loopback(control, port)
	if !send_opened(control, 0, 0xffffffff) || !nonblocking(control) do return
	sockets := [2]linux.Fd{control,tcp}
	flow: [2]Direction
	for {
		fds: [2]linux.Poll_Fd
		for &d, i in flow {
			if d.ended && d.used == 0 && !d.shutdown {
				linux.syscall(linux.SYS_shutdown, sockets[1-i], 1) // SHUT_WR
				d.shutdown = true
			}
			fds[i].fd = sockets[i]
			if !d.ended && d.used == 0 do fds[i].events += {.IN}
			if flow[1-i].used != 0 do fds[i].events += {.OUT}
			// A socket with a queued chunk is polled again after the other end
			// drains it. This avoids spinning on HUP with unread data.
			if fds[i].events == {} do fds[i].fd = -1
		}
		if flow[0].shutdown && flow[1].shutdown do return
		_, err := linux.ppoll(fds[:], nil, nil)
		if err == .EINTR do continue
		if err != nil do return
		for &d, i in flow {
			events := fds[i].revents
			if .ERR in events || .NVAL in events do return
			if (.IN in events || .HUP in events) && !d.ended && d.used == 0 {
				n, read_err := linux.read(sockets[i], d.bytes[:])
				if read_err == nil {
					d.used, d.offset, d.ended = n, 0, n == 0
				} else if read_err != .EINTR && read_err != .EAGAIN {
					return
				}
			}
			other := &flow[1-i]
			if (.OUT in events || .HUP in events) && other.used != 0 {
				n, write_err := linux.write(sockets[i], other.bytes[other.offset:other.used])
				if write_err == nil {
					other.offset += n
					if other.offset == other.used { other.used, other.offset = 0, 0 }
				} else if write_err != .EINTR && write_err != .EAGAIN {
					return
				}
			}
		}
	}
}
