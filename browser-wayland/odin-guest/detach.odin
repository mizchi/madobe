// A detachable PTY stays in its original guest process. A new VSOCK
// connection is handed to that owner through an abstract Linux UNIX socket.
package guest_agent

import "core:sys/linux"

KEEP_BYTES :: 65536
Saved_Output :: struct {
	bytes: [KEEP_BYTES]u8,
	total, replay, end: u64,
}
remember :: proc "contextless" (h: ^Saved_Output, data: []u8) {
	start := int(h.total % KEEP_BYTES)
	first := min(len(data),KEEP_BYTES-start)
	copy(h.bytes[start:],data[:first])
	copy(h.bytes[:],data[first:])
	h.total += u64(len(data))
}
start_replay :: proc "contextless" (h: ^Saved_Output) {
	h.end = h.total
	h.replay = h.total-min(h.total,KEEP_BYTES)
	if h.replay > 0 {
		// Start a wrapped transcript at a complete line, or a UTF-8 boundary.
		for i in h.replay..<min(h.end,h.replay+4096) {
			if h.bytes[i%KEEP_BYTES] == '\n' {h.replay = i+1; return}
		}
		for h.replay < h.end && h.bytes[h.replay%KEEP_BYTES] & 0xc0 == 0x80 do h.replay += 1
	}
}
copy_replay :: proc "contextless" (h: ^Saved_Output, dst: []u8) -> int {
	begin := int(h.replay % KEEP_BYTES)
	n := min(len(dst),KEEP_BYTES-begin,int(h.end-h.replay))
	copy(dst[:n],h.bytes[begin:begin+n])
	h.replay += u64(n)
	return n
}

valid_id :: proc "contextless" (s: string) -> bool {
	if len(s) == 0 || len(s) > 64 do return false
	for c in transmute([]u8)s {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_') do return false
	}
	return true
}

endpoint :: proc "contextless" (id: string) -> (linux.Sock_Addr_Un, int) {
	addr := linux.Sock_Addr_Un{sun_family=linux.Address_Family(1)}
	prefix := "madobe-kwtty/"
	copy(addr.sun_path[1:],transmute([]u8)prefix)
	copy(addr.sun_path[1+len(prefix):],transmute([]u8)id)
	return addr,2+1+len(prefix)+len(id)
}
listen_pty :: proc "contextless" (control: linux.Fd, id: string) -> linux.Fd {
	s, err := linux.socket(linux.Address_Family(1),.SEQPACKET,{.CLOEXEC,.NONBLOCK},{})
	if err != nil do fail(control,"cannot open terminal endpoint")
	addr, length := endpoint(id)
	if linux.syscall(linux.SYS_bind,s,&addr,length) != 0 || linux.listen(s,4) != nil {
		fail(control,"terminal session ID already exists")
	}
	return s
}
FD_Message :: struct { length: u64, level, kind, descriptor, pad: i32 }
#assert(size_of(FD_Message) == 24)

handover :: proc "contextless" (sock: linux.Fd, cmd: ^Command) {
	client, err := linux.socket(linux.Address_Family(1),.SEQPACKET,{.CLOEXEC},{})
	if err != nil do fail(sock,"cannot open terminal endpoint")
	addr, length := endpoint(string(cmd.session_id))
	if linux.syscall(linux.SYS_connect,client,&addr,length) != 0 do fail(sock,"ENOENT: no detachable terminal")
	data: [9]u8
	for v,i in cmd.size { data[2*i],data[2*i+1]=u8(v),u8(v>>8) }
	data[8]=u8(cmd.replay)
	rights := FD_Message{length=20,level=1,kind=1,descriptor=i32(sock)}
	vec := [1]linux.IO_Vec{{base=raw_data(data[:]),len=len(data)}}
	msg := linux.Msg_Hdr{iov=vec[:],control=(cast([^]u8)&rights)[:size_of(rights)]}
	n, sent := linux.sendmsg(client,&msg,{.NOSIGNAL})
	if sent != nil || n != len(data) do fail(sock,"ENOENT: terminal has ended")
	wait := [1]linux.Poll_Fd{{fd=client,events={.IN}}}
	timeout := linux.Time_Spec{time_sec=3}
	ready, _ := linux.ppoll(wait[:],&timeout,nil)
	if ready == 1 && read_all(client,data[:1]) && data[0] == 1 do return
	fail(sock,"ENOENT: terminal could not accept a connection")
}

take_pty :: proc "contextless" (listener: linux.Fd) -> (fd: linux.Fd,size: [4]u16,replay: bool) {
	peer: linux.Sock_Addr_Any
	control, err := linux.accept(listener,&peer,{.CLOEXEC})
	if err != nil do return -1,{},false
	defer linux.close(control)
	credentials: [3]u32
	length: u32 = size_of(credentials)
	if linux.syscall(linux.SYS_getsockopt,control,1,17,&credentials,&length) != 0 || credentials[1] != 0 {
		return -1,{},false
	}
	wait := [1]linux.Poll_Fd{{fd=control,events={.IN}}}
	timeout := linux.Time_Spec{time_sec=1}
	if n,_ := linux.ppoll(wait[:],&timeout,nil); n != 1 do return -1,{},false
	data: [9]u8
	rights: FD_Message
	vec := [1]linux.IO_Vec{{base=raw_data(data[:]),len=len(data)}}
	msg := linux.Msg_Hdr{iov=vec[:],control=(cast([^]u8)&rights)[:size_of(rights)]}
	n, received := linux.recvmsg(control,&msg,{.CMSG_CLOEXEC})
	if received != nil || n != len(data) || rights.length != 20 || rights.level != 1 || rights.kind != 1 {
		return -1,{},false
	}
	new_fd := linux.Fd(rights.descriptor)
	for &v,i in size {v=read16(data[i*2:])}
	replay = data[8] != 0
	data[0]=1
	if !write_all(control,data[:1]) {linux.close(new_fd); return -1,{},false}
	return new_fd,size,replay
}

time_ms :: proc "contextless" () -> i64 {
	t,_ := linux.clock_gettime(.MONOTONIC)
	return i64(t.time_sec*1000 + t.time_nsec/1_000_000)
}
restore_reset :: proc "contextless" (fd: linux.Fd, err: linux.Errno) -> bool {
	if err == .ECONNRESET || err == .ENOTCONN do return true
	status: i32
	length: u32 = size_of(status)
	return linux.syscall(linux.SYS_getsockopt,fd,1,4,&status,&length) == 0 && linux.Errno(status) == .ECONNRESET
}
