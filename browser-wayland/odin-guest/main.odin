// Socket activation for the guest process API. A session is an ordinary
// Linux child, so closing one connection cannot mutate another process's FDs.
package guest_agent

import "core:sys/linux"

Sockaddr_VM :: struct {
	family, reserved: u16,
	port, cid: u32,
	padding: [4]u8,
}
#assert(size_of(Sockaddr_VM) == 16)

disposition :: proc "contextless" (sig: linux.Signal, special: linux.Sig_Action_Special) {
	action: linux.Sig_Action
	action.special = special
	linux.rt_sigaction(sig, &action, nil)
}

@(export, link_name="_start")
start :: proc "c" () -> ! {
	sock, err := linux.socket(linux.Address_Family(40), .STREAM, {.CLOEXEC}, {})
	if err != nil do linux.exit_group(1)
	addr := Sockaddr_VM{family=40, port=1022, cid=0xffffffff}
	if linux.syscall(linux.SYS_bind, sock, &addr, size_of(addr)) != 0 || linux.listen(sock, 32) != nil {
		linux.exit_group(2)
	}
	disposition(.SIGCHLD, .SIG_IGN)
	for {
		peer: linux.Sock_Addr_Any
		fd, accept_err := linux.accept(sock, &peer, {.CLOEXEC})
		if accept_err == .EINTR do continue
		if accept_err != nil do linux.exit_group(3)
		pid, fork_err := linux.fork()
		if fork_err == nil && pid == 0 {
			linux.close(sock)
			disposition(.SIGCHLD, .SIG_DFL)
			disposition(.SIGPIPE, .SIG_IGN)
			run_session(fd)
			linux.exit_group(0)
		}
		linux.close(fd)
	}
}
