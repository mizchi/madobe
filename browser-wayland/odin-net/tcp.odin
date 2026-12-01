// TCP endpoint for the registered HTTP origins. The browser transport is a
// reliable in-memory Ethernet link, but Linux can still advertise a closed
// window, retransmit or send duplicate/out-of-order segments.
package gateway

SYN, FIN, RST, ACK, PSH :: 2, 1, 4, 16, 8
RING :: 16384
Flow :: struct {
	id, guest_ip, route, port, service_port:             u32,
	recv_next, base, head, used, sent, window, mss:      u32,
	established, guest_fin, ending, fin_sent, fin_acked: bool,
	relay:                                               bool,
	rx_space:                                            u32,
	active_at, sent_at, retries:                         u32,
	data:                                                [RING]u8,
}
flows: [24]Flow
seq_seed, clock_ms, serial: u32
scratch: [RING]u8

@(export)
gateway_configure :: proc "c" (seed, now: u32) {seq_seed, clock_ms = seed, now}
@(export)
gateway_scratch :: proc "c" () -> rawptr {return &scratch[0]}
find_flow :: proc "contextless" (id: u32) -> ^Flow {
	if id != 0 {for &f in flows {if f.id == id do return &f}}
	return nil
}
packet :: proc "contextless" (f: ^Flow, seq, flags, start, n: u32) {
	hdr := 24 if flags & SYN != 0 else 20
	total := hdr + int(n)
	ip_header(f.route, f.guest_ip, 6, total)
	h := output[34:34 + total]
	for &x in h[:hdr] {x = 0}
	w16(h, 0, f.service_port); w16(h, 2, f.port); w32(h, 4, seq); w32(h, 8, f.recv_next)
	h[12] = u8(hdr / 4) << 4; h[13] = u8(flags); w16(h, 14, f.rx_space if f.relay else 32768)
	if flags & SYN != 0 {h[20] = 2; h[21] = 4; w16(h, 22, 1460)}
	if n != 0 {
		off := (f.head + start) % RING
		first := min(n, RING - off)
		copy(h[hdr:], f.data[off:off + first])
		copy(h[hdr + int(first):], f.data[:n - first])
	}
	w16(h, 16, ~sum16(h, pseudo(f.route, f.guest_ip, 6, total)))
	deliver(&output[0], u32(34 + total))
}
next_seq :: proc "contextless" (f: ^Flow) -> u32 {return(
		f.base +
		f.sent +
		u32(f.fin_sent && !f.fin_acked) \
	)}
end_flow :: proc "contextless" (f: ^Flow, reset: bool) {
	if reset do packet(f, next_seq(f), RST | ACK, 0, 0)
	id := f.id; f.id = 0; tcp_event(id, 2, 0, nil, 0)
}
pump :: proc "contextless" (f: ^Flow) {
	if !f.established do return
	limit := min(f.used, f.window)
	for f.sent < limit {
		n := min(f.mss, limit - f.sent)
		packet(f, f.base + f.sent, ACK | PSH, f.sent, n)
		if f.sent == 0 do f.sent_at = clock_ms
		f.sent += n
	}
	if f.ending && f.used == 0 && !f.fin_sent && f.window > 0 {
		packet(f, f.base, FIN | ACK, 0, 0); f.fin_sent = true; f.sent_at = clock_ms
	}
}
@(export)
tcp_write :: proc "c" (id, size: u32) -> i32 {
	f := find_flow(id)
	if f == nil || f.ending || size > RING do return -1
	n := min(size, RING - f.used)
	tail := (f.head + f.used) % RING
	first := min(n, RING - tail)
	copy(f.data[tail:tail + first], scratch[:first]); copy(f.data[:n - first], scratch[first:n])
	f.used += n; pump(f); return i32(n)
}
@(export)
tcp_finish :: proc "c" (id: u32, reset: bool) {
	if f := find_flow(id); f != nil {
		if reset {end_flow(f, true); return}
		f.ending = true; pump(f)
	}
}
tcp_receive :: proc "contextless" (b: []u8, src, dst: u32) {
	hdr := int(b[12] >> 4) * 4
	if hdr < 20 || hdr > len(b) do return
	sp, dp, seq, ack := be16(b, 0), be16(b, 2), be32(b, 4), be32(b, 8)
	flags, window := u32(b[13]), be16(b, 14)
	payload := b[hdr:]
	f: ^Flow
	for &candidate in flows {
		if candidate.id != 0 &&
		   candidate.guest_ip == src &&
		   candidate.route == dst &&
		   candidate.port == sp &&
		   candidate.service_port == dp {f = &candidate; break}
	}
	if f == nil {
		if flags & RST != 0 do return
		mode := listen_mode(dst, dp)
		if flags & (SYN | ACK) != SYN || mode == 0 {
			// An endpoint without a listener refuses the guest's connection.
			reply := Flow {
				guest_ip     = src,
				route        = dst,
				port         = sp,
				service_port = dp,
				recv_next    = seq + u32(
					len(payload),
				) + u32(flags & SYN != 0) + u32(flags & FIN != 0),
			}
			packet(&reply, ack, RST if flags & ACK != 0 else RST | ACK, 0, 0)
			return
		}
		for &candidate in flows {if candidate.id == 0 {f = &candidate; break}}
		if f == nil do return
		mss := u32(536)
		for p := 20; p < hdr; {
			k := b[p]; p += 1
			if k == 0 do break
			if k == 1 do continue
			if p >= hdr do return
			n := int(b[p]); if n < 2 || p + n - 1 > hdr do return
			if k == 2 && n == 4 do mss = clamp(be16(b, p + 1), 64, 1460)
			p += n - 1
		}
		seq_seed = seq_seed * 1664525 + 1013904223
		serial += 1; if serial == 0 do serial = 1
		f^ = {
			id           = serial,
			relay        = mode == 2,
			rx_space     = 32768,
			guest_ip     = src,
			route        = dst,
			port         = sp,
			service_port = dp,
			recv_next    = seq + 1,
			base         = seq_seed + 1,
			window       = window,
			mss          = mss,
			active_at    = clock_ms,
			sent_at      = clock_ms,
		}
		packet(f, seq_seed, SYN | ACK, 0, 0)
		return
	}
	if flags & RST != 0 {end_flow(f, false); return}
	f.active_at = clock_ms
	if flags & SYN != 0 {
		if !f.established && seq + 1 == f.recv_next do packet(f, f.base - 1, SYN | ACK, 0, 0)
		return
	}
	if flags & ACK == 0 do return
	if !f.established {
		if ack != f.base || seq != f.recv_next do return
		f.established = true
		if f.relay do tcp_event(f.id, 0, f.route, nil, f.service_port)
	}
	f.window = window
	advanced := ack - f.base
	if advanced > 0 && advanced <= f.sent {
		f.head = (f.head + advanced) % RING; f.used -= advanced; f.sent -= advanced; f.base = ack
		f.retries = 0; f.sent_at = clock_ms; tcp_event(f.id, 3, f.route, nil, 0)
	} else if advanced == 1 && f.fin_sent && !f.fin_acked && f.used == 0 {
		f.base = ack; f.fin_acked = true
	} else if i32(advanced) > 0 {
		packet(f, next_seq(f), ACK, 0, 0); return
	}
	if seq != f.recv_next {
		packet(f, next_seq(f), ACK, 0, 0); pump(f); return
	}
	if len(payload) > 0 && !f.guest_fin {
		if f.relay {
			if u32(len(payload)) > f.rx_space {packet(f, next_seq(f), ACK, 0, 0); return}
			f.rx_space -= u32(len(payload))
		}
		f.recv_next += u32(len(payload))
		tcp_event(f.id, 1, f.route, raw_data(payload), u32(len(payload)))
	}
	if flags & FIN != 0 &&
	   !f.guest_fin {f.guest_fin = true; f.recv_next += 1; tcp_event(f.id, 4, f.route, nil, 0)}
	if len(payload) > 0 || flags & FIN != 0 do packet(f, next_seq(f), ACK, 0, 0)
	if f.fin_acked && f.guest_fin {end_flow(f, false); return}
	pump(f)
}
@(export)
gateway_tick :: proc "c" (now: u32) -> u32 {
	clock_ms = now
	count: u32
	for &f in flows {
		if f.id == 0 do continue
		if now - f.active_at > 60000 {end_flow(&f, true); continue}
		if now - f.sent_at >= 500 &&
		   (!f.established || f.sent > 0 || (f.fin_sent && !f.fin_acked)) {
			f.sent_at = now; f.retries += 1
			if f.retries > 8 {end_flow(&f, true); continue}
			if !f.established {packet(&f, f.base - 1, SYN | ACK, 0, 0)} else if f.sent > 0 {packet(&f, f.base, ACK | PSH, 0, min(f.sent, f.mss))} else {packet(&f, f.base, ACK | FIN, 0, 0)}
		} else if f.established && f.used > 0 && f.window == 0 && now - f.sent_at >= 500 {
			f.sent_at = now; packet(&f, f.base, ACK, 0, 1); f.sent = 1
		}
		count += 1
	}
	return count
}

@(export)
tcp_credit :: proc "c" (id, size: u32) {
	if f := find_flow(id); f != nil && f.relay {
		space := min(32768 - f.rx_space, size)
		if space == 0 do return
		f.rx_space += space
		packet(f, next_seq(f), ACK, 0, 0)
	}
}
