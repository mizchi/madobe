// Virtio VSOCK stream headers, connection lifecycle and byte-based flow control.
// The JavaScript worker carries the packets between Linux and browser streams.
package linux_host

foreign import transport "transport"
foreign transport {
	queue_packet :: proc "c" (header: rawptr, offset, bytes: u32) ---
	stream_event :: proc "c" (event, id, local, remote, ptr, size: u32) ---
}
VSOCK_HEADER :: 44
RX_WINDOW :: 256 * 1024
REQUEST, RESPONSE, RESET, SHUTDOWN, DATA, CREDIT, ASK_CREDIT :: 1, 2, 3, 4, 5, 6, 7
OPENED, ACCEPTED, READABLE, READ_END, CLOSED, WRITABLE :: 1, 2, 3, 4, 5, 6
Socket :: struct {
	id, local, remote: u32,
	established, asked, preserved: bool,
	local_shutdown, peer_shutdown: u32,
	sent, received, consumed, advertised: u32,
	peer_window, peer_consumed: u32,
}
// Wasm linear memory is little-endian.
Packet :: struct #packed {
	src, dst: u64,
	local, remote, size: u32,
	kind, op: u16,
	flags, window, consumed: u32,
}
#assert(size_of(Packet) == VSOCK_HEADER)

sockets: [128]Socket
listeners: [16]u32
guest_cid: u32
max_payload: u32
next_socket: u32 = 1
next_port: u32 = 49152

@(export)
vsock_init :: proc "c" (cid, limit: u32) -> i32 {
	if limit <= VSOCK_HEADER do return -22
	guest_cid, max_payload = cid, limit-VSOCK_HEADER
	return 0
}

socket_by_id :: proc "contextless" (id: u32) -> ^Socket {
	if id != 0 {
		for &s in sockets {
			if s.id == id do return &s
		}
	}
	return nil
}
new_socket :: proc "contextless" (local, remote: u32) -> ^Socket {
	for &s in sockets {
		if s.id != 0 do continue
		s = {id=next_socket, local=local, remote=remote}
		next_socket += 1
		if next_socket == 0 do next_socket = 1
		return &s
	}
	return nil
}
send_packet :: proc "contextless" (s: ^Socket, op: u16, flags: u32 = 0, offset: u32 = 0, bytes: u32 = 0) {
	h := Packet{src=2, dst=u64(guest_cid), local=s.local, remote=s.remote, size=bytes, kind=1,
	            op=op, flags=flags, window=RX_WINDOW, consumed=s.consumed}
	queue_packet(&h, offset, bytes)
	s.advertised = s.consumed
}
notify :: proc "contextless" (s: ^Socket, event: u32, ptr: u32 = 0, bytes: u32 = 0) {
	stream_event(event, s.id, s.local, s.remote, ptr, bytes)
}
can_write :: proc "contextless" (s: ^Socket) -> bool {
	return s.local_shutdown & 2 == 0 && s.peer_shutdown & 1 == 0
}

fully_shutdown :: proc "contextless" (s: ^Socket) -> bool {
	return !can_write(s) && (s.local_shutdown & 1 != 0 || s.peer_shutdown & 2 != 0)
}

end_socket :: proc "contextless" (s: ^Socket, reset: bool) {
	notify(s, CLOSED, 0, u32(reset))
	s^ = {}
}

@(export)
vsock_listen :: proc "c" (port: u32, on: bool) -> bool {
	if port == 0 do return false
	for &p in listeners {
		if p == port {
			if !on do p = 0
			return !on
		}
	}
	if on {
		for &p in listeners {
			if p == 0 {
				p = port
				return true
			}
		}
	}
	return false
}

@(export)
vsock_connect :: proc "c" (remote: u32) -> u32 {
	if guest_cid == 0 do return 0
	s := new_socket(next_port, remote)
	if s == nil do return 0
	next_port += 1
	if next_port < 49152 do next_port = 49152
	send_packet(s, REQUEST)
	return s.id
}

@(export)
vsock_receive :: proc "c" (hdr, ptr, size: u32) -> i32 {
	remote, local := get_u32(hdr+16), get_u32(hdr+20)
	if read_u64(hdr) != u64(guest_cid) || read_u64(hdr+8) != 2 || get_u32(hdr+24) != size do return -22
	kind_op := get_u32(hdr+28)
	if u16(kind_op) != 1 do return -22
	op := u16(kind_op >> 16)
	s: ^Socket
	for &conn in sockets {
		if conn.id != 0 && conn.local == local && conn.remote == remote {
			s = &conn
			break
		}
	}
	if s == nil && op == REQUEST {
		for p in listeners {
			if p != 0 && p == local {
				s = new_socket(local, remote)
				break
			}
		}
	}
	if s == nil {
		if op != RESET {
			unknown := Socket{local=local, remote=remote}
			send_packet(&unknown, RESET)
		}
		return 0
	}
	s.peer_window, s.peer_consumed = get_u32(hdr+36), get_u32(hdr+40)
	switch op {
	case REQUEST:
		if s.established {
			send_packet(s, RESET)
			end_socket(s, true)
			return 0
		}
		s.established = true
		send_packet(s, RESPONSE)
		notify(s, ACCEPTED)
	case RESPONSE:
		if !s.established {
			s.established = true
			notify(s, OPENED)
		}
	case DATA:
		if !s.established || s.peer_shutdown & 2 != 0 || size > RX_WINDOW-(s.received-s.consumed) {
			send_packet(s, RESET)
			end_socket(s, true)
			return 0
		}
		s.received += size
		if s.local_shutdown & 1 == 0 {
			notify(s, READABLE, ptr, size)
		} else {
			// Data may already have been in flight when the host canceled reading.
			vsock_consumed(s.id, size)
		}
	case SHUTDOWN:
		flags := get_u32(hdr+32)
		previous := s.peer_shutdown
		s.peer_shutdown |= flags & 3
		if previous & 2 == 0 && s.peer_shutdown & 2 != 0 && s.local_shutdown & 1 == 0 {
			notify(s, READ_END)
		}
		if s.asked && !can_write(s) do notify(s, WRITABLE)
		if fully_shutdown(s) {
			send_packet(s, RESET)
			end_socket(s, false)
			return 0
		}
	case RESET:
		end_socket(s, !s.established || !fully_shutdown(s))
		return 0
	case ASK_CREDIT:
		send_packet(s, CREDIT)
	case CREDIT:
	case:
		send_packet(s, RESET)
		end_socket(s, true)
		return 0
	}
	if s.asked && s.sent-s.peer_consumed < s.peer_window {
		s.asked = false
		notify(s, WRITABLE)
	}
	return 0
}

@(export)
vsock_write :: proc "c" (id, offset, want: u32) -> i32 {
	s := socket_by_id(id)
	if s == nil || !s.established || !can_write(s) do return -32
	in_flight := s.sent-s.peer_consumed
	if in_flight >= s.peer_window {
		if !s.asked {
			s.asked = true
			send_packet(s, ASK_CREDIT)
		}
		return 0
	}
	count := min(want, max_payload, s.peer_window-in_flight)
	send_packet(s, DATA, 0, offset, count)
	s.sent += count
	return i32(count)
}

@(export)
vsock_consumed :: proc "c" (id, count: u32) {
	s := socket_by_id(id)
	if s == nil || count > s.received-s.consumed do return
	s.consumed += count
	if s.consumed != s.advertised && s.received-s.advertised >= min(RX_WINDOW,s.peer_window)/2 do send_packet(s, CREDIT)
}

@(export)
vsock_shutdown :: proc "c" (id, flags: u32) {
	s := socket_by_id(id)
	if s == nil do return
	if !s.established {
		send_packet(s, RESET)
		end_socket(s, true)
		return
	}
	added := (flags & 3) &~ s.local_shutdown
	if added == 0 do return
	s.local_shutdown |= added
	send_packet(s, SHUTDOWN, s.local_shutdown)
	if fully_shutdown(s) && s.peer_shutdown != 0 {
		send_packet(s, RESET)
		end_socket(s, false)
	}
}

// Only quiet, fully established filesystem streams survive a checkpoint.
@(export)
vsock_parked :: proc "c" (id:u32) -> bool {
    s:=socket_by_id(id)
    return s!=nil && s.established && !s.asked && s.local_shutdown==0 && s.peer_shutdown==0 && s.received==s.consumed
}
@(export)
vsock_counter :: proc "c" (id,field:u32) -> u32 {
    s:=socket_by_id(id)
    if s==nil do return 0
    switch field {
    case 0: return s.received
    case 1: return s.consumed
    case 2: return s.advertised
    case 3: return s.peer_window
    case 4: return s.peer_consumed
    case 5: return s.sent
    }
    return 0
}
@(export)
vsock_adopt :: proc "c" (local,remote,received,consumed,advertised,window,peer_consumed,sent:u32)->bool {
    if local!=564 || remote==0 || received!=consumed do return false
    for s in sockets {if s.id!=0 && s.local==local && s.remote==remote do return false}
    s:=new_socket(local,remote)
    if s==nil do return false
    s.established,s.preserved=true,true
    s.received,s.consumed,s.advertised=received,consumed,advertised
    s.peer_window,s.peer_consumed,s.sent=window,peer_consumed,sent
    notify(s,7)
    return true
}
@(export)
vsock_keep :: proc "c" (guest,host:u32)->u32 {
    for s in sockets {if s.id!=0 && s.preserved && s.remote==guest && s.local==host do return 1}
    return 0
}
