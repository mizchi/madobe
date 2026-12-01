// User-mode Ethernet gateway for a browser VM. All wire fields are network byte
// order. Linux runs the guest side of IP, UDP, TCP and its DNS/DHCP clients.
package gateway

foreign import network "network"
foreign network {
	deliver :: proc "c" (frame: rawptr, size: u32) ---
	lookup :: proc "c" (name: rawptr, size: u32) -> u32 ---
	listen_mode :: proc "c" (ip, port: u32) -> u32 ---
	udp_event :: proc "c" (src, dst, sport, dport: u32, data: rawptr, size: u32) ---
	tcp_event :: proc "c" (id, kind, ip: u32, data: rawptr, size: u32) ---
}
MTU :: 1500
GW :: u32(0x0a000202)
DNS :: u32(0x0a000203)
LEASE :: u32(0x0a00020f)
ROUTE_BASE :: u32(0xc6336400)
router_mac := [6]u8{0x52, 0x55, 0x0a, 0, 2, 2}
guest_mac: [6]u8
// kwnet advertises TSO and transport checksum offload. A guest write can
// contain an entire TCP superpacket with a partial UDP/TCP checksum.
input: [65550]u8
output: [MTU + 14]u8
ip_id: u16

@(export)
gateway_mac :: proc "c" () -> rawptr {return &guest_mac[0]}
@(export)
gateway_input :: proc "c" () -> rawptr {return &input[0]}

be16 :: proc "contextless" (b: []u8, p: int) -> u32 {return u32(b[p]) << 8 | u32(b[p + 1])}
be32 :: proc "contextless" (b: []u8, p: int) -> u32 {return be16(b, p) << 16 | be16(b, p + 2)}
w16 :: proc "contextless" (b: []u8, p: int, v: u32) {b[p] = u8(v >> 8); b[p + 1] = u8(v)}
w32 :: proc "contextless" (b: []u8, p: int, v: u32) {w16(b, p, v >> 16); w16(b, p + 2, v)}
sum16 :: proc "contextless" (b: []u8, initial := u32(0)) -> u32 {
	s := initial
	for i := 0; i < len(b); i += 2 {
		s += u32(b[i]) << 8
		if i + 1 < len(b) do s += u32(b[i + 1])
	}
	for s >> 16 != 0 {s = (s & 0xffff) + (s >> 16)}
	return s
}
pseudo :: proc "contextless" (src, dst, proto: u32, n: int) -> u32 {
	return (src >> 16) + (src & 65535) + (dst >> 16) + (dst & 65535) + proto + u32(n)
}
ether :: proc "contextless" (dst: []u8, kind: u32) {
	copy(output[:6], dst); copy(output[6:12], router_mac[:]); w16(output[:], 12, kind)
}
ip_header :: proc "contextless" (src, dst, proto: u32, n: int) {
	ether(guest_mac[:], 0x800)
	h := output[14:34]
	for &x in h {x = 0}
	h[0] = 0x45; h[8] = 64; h[9] = u8(proto); w16(h, 2, u32(n + 20)); w16(h, 4, u32(ip_id)); ip_id += 1
	w32(h, 12, src); w32(h, 16, dst); w16(h, 10, ~sum16(h))
}
udp_reply :: proc "contextless" (src, dst, sport, dport: u32, payload: int) {
	n := payload + 8
	ip_header(src, dst, 17, n)
	h := output[34:34 + n]
	w16(h, 0, sport); w16(h, 2, dport); w16(h, 4, u32(n)); w16(h, 6, 0)
	check := (~sum16(h, pseudo(src, dst, 17, n))) & 65535
	w16(h, 6, 65535 if check == 0 else check)
	deliver(&output[0], u32(34 + n))
}
arp :: proc "contextless" (b: []u8) {
	if len(b) < 28 || be16(b, 0) != 1 || be16(b, 2) != 0x800 || b[4] != 6 || b[5] != 4 || be16(b, 6) != 1 do return
	target := be32(b, 24)
	if target != GW && target != DNS do return
	ether(guest_mac[:], 0x806); q := output[14:42]
	copy(q, b[:28]); w16(q, 6, 2); copy(q[8:14], router_mac[:]); w32(q, 14, target)
	copy(q[18:24], b[8:14]); w32(q, 24, be32(b, 14)); deliver(&output[0], 42)
}
dhcp :: proc "contextless" (b: []u8) {
	if len(b) < 240 || b[0] != 1 || b[1] != 1 || b[2] != 6 || be32(b, 236) != 0x63825363 do return
	kind: u8
	for p := 240; p < len(b); {
		code := b[p]; p += 1
		if code == 255 do break
		if code == 0 do continue
		if p >= len(b) do return
		n := int(b[p]); p += 1
		if n > len(b) - p do return
		if code == 53 && n == 1 do kind = b[p]
		if code == 54 && n == 4 && be32(b, p) != GW do return
		p += n
	}
	if kind != 1 && kind != 3 do return
	q := output[42:342]
	for &x in q {x = 0}
	q[0] = 2; q[1] = 1; q[2] = 6; copy(q[4:12], b[4:12]); w32(q, 16, LEASE); w32(q, 20, GW)
	copy(
		q[28:44],
		b[28:44],
	); w32(q, 236, 0x63825363); q[240] = 53; q[241] = 1; q[242] = 2 if kind == 1 else 5
	pos := 243
	for pair in ([5][2]u32{{54, GW}, {51, 3600}, {1, 0xffffff00}, {3, GW}, {6, DNS}}) {
		q[pos] = u8(pair[0]); q[pos + 1] = 4; w32(q, pos + 2, pair[1]); pos += 6
	}
	q[pos] = 255; udp_reply(GW, 0xffffffff, 67, 68, 300)
}
dns :: proc "contextless" (b: []u8, source, port: u32) {
	if len(b) < 17 || be16(b, 2) & 0xf800 != 0 || be16(b, 4) != 1 do return
	name: [254]u8; used := 0; p := 12
	for {
		if p >= len(b) do return
		n := int(b[p]); p += 1
		if n == 0 do break
		if n > 63 || p + n > len(b) || used + n + 1 > len(name) do return
		if used > 0 {name[used] = '.'; used += 1}
		for c in b[p:p + n] {name[used] = c + 32 if c >= 'A' && c <= 'Z' else c; used += 1}
		p += n
	}
	if p + 4 > len(b) || be16(b, p + 2) != 1 || used == 0 do return
	qtype := be16(b, p); p += 4
	ip := lookup(&name[0], u32(used)); answer := ip != 0 && qtype == 1
	q := output[42:]; copy(q[:p], b[:p])
	w16(q, 2, 0x8080 | (be16(b, 2) & 0x100) | (3 if ip == 0 else 0))
	w16(q, 6, u32(answer)); w16(q, 8, 0); w16(q, 10, 0)
	if answer {
		w16(
			q,
			p,
			0xc00c,
		); w16(q, p + 2, 1); w16(q, p + 4, 1); w32(q, p + 6, 30); w16(q, p + 10, 4); w32(q, p + 12, ip); p += 16
	}
	udp_reply(DNS, source, 53, port, p)
}
@(export)
gateway_receive :: proc "c" (size: u32) {
	if size < 14 || size > len(input) do return
	b := input[:size]
	for i in 0 ..< 6 {if b[6 + i] != guest_mac[i] do return}
	kind := be16(b, 12)
	if kind == 0x806 {arp(b[14:]); return}
	if kind != 0x800 || len(b) < 34 do return
	ip := b[14:]; h := int(ip[0] & 15) * 4; total := int(be16(ip, 2))
	if ip[0] >> 4 != 4 || h < 20 || h > total || total > len(ip) || sum16(ip[:h]) != 65535 do return
	src, dst := be32(ip, 12), be32(ip, 16); body := ip[h:total]
	fragment := be16(ip, 6)
	if fragment & 0x3fff != 0 {
		if ip[9] == 17 do udp_fragment(src, dst, be16(ip, 4), fragment, body)
		return
	}
	switch ip[9] {
	case 1:
		if (dst != GW && dst != DNS) || len(body) < 8 || len(body) > MTU - 20 || body[0] != 8 || sum16(body) != 65535 do return
		ip_header(dst, src, 1, len(body))
		q := output[34:34 + len(body)]
		copy(q, body)
		q[0] = 0
		w16(q, 2, 0)
		w16(q, 2, ~sum16(q))
		deliver(&output[0], u32(34 + len(body)))
	case 17:
		udp_receive(src, dst, body)
	case 6:
		if len(body) >= 20 do tcp_receive(body, src, dst)
	}
}
