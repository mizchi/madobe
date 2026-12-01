// UDP on the Wisp path keeps datagram boundaries. A Linux UDP write may be
// fragmented by IP even though Ethernet is reliable inside the browser.
package gateway
UDP_MAX :: 65507
udp_body: [UDP_MAX + 8]u8
@(export)
udp_buffer :: proc "c" () -> rawptr {return &udp_body[8]}
@(export)
udp_deliver :: proc "c" (src, dst, sport, dport, n: u32) {
	if n > UDP_MAX do return
	total := n + 8
	w16(
		udp_body[:],
		0,
		sport,
	); w16(udp_body[:], 2, dport); w16(udp_body[:], 4, total); w16(udp_body[:], 6, 0)
	checksum := (~sum16(udp_body[:total], pseudo(src, dst, 17, int(total)))) & 65535
	w16(udp_body[:], 6, 65535 if checksum == 0 else checksum)
	id := ip_id
	for at := u32(0); at < total; {
		k := min(total - at, 1480)
		ip_header(src, dst, 17, int(k))
		header := output[14:34]; w16(header, 4, u32(id)); w16(header, 6, (at / 8) | (0x2000 if at + k < total else 0))
		w16(header, 10, 0); w16(header, 10, ~sum16(header))
		copy(output[34:], udp_body[at:at + k]); deliver(&output[0], 34 + k); at += k
	}
}
udp_receive :: proc "contextless" (src, dst: u32, body: []u8) {
	if len(body) < 8 do return
	n := int(be16(body, 4)); if n < 8 || n > len(body) do return
	sp, dp := be16(body, 0), be16(body, 2)
	payload := body[8:n]
	if sp == 68 && dp == 67 {dhcp(payload); return}
	if dst == DNS && dp == 53 {dns(payload, src, sp); return}
	if sp != 0 && dp != 0 {udp_event(src, dst, sp, dp, raw_data(payload), u32(len(payload)))}
}
Partial :: struct {
	live:                                       bool,
	src, dst, id, since, total, received, high: u32,
	bits:                                       [1024]u8,
	data:                                       [UDP_MAX + 8]u8,
}
fragments: [8]Partial
udp_fragment :: proc "contextless" (src, dst, id, flags: u32, part: []u8) {
	at := (flags & 8191) * 8; end := at + u32(len(part)); more := flags & 0x2000 != 0
	if len(part) == 0 || end > UDP_MAX + 8 || (more && len(part) % 8 != 0) do return
	f, free: ^Partial
	for &slot in fragments {
		if slot.live && clock_ms - slot.since > 10000 do slot.live = false
		if slot.live && slot.src == src && slot.dst == dst && slot.id == id {f = &slot; break}
		if !slot.live do free = &slot
	}
	if f == nil {
		if free == nil do return
		f = free; f.src, f.dst, f.id, f.since, f.live = src, dst, id, clock_ms, true
		f.total, f.received, f.high = 0, 0, 0; f.bits = {}
	}
	if (f.total != 0 && (end > f.total || (!more && end != f.total))) ||
	   (!more && end < f.high) {f.live = false; return}
	for i in at / 8 ..< (end + 7) / 8 {
		if f.bits[i / 8] & (1 << (i % 8)) != 0 {f.live = false; return}
		f.bits[i / 8] |= 1 << (i % 8)
	}
	copy(f.data[at:end], part); f.received += u32(len(part)); f.high = max(f.high, end)
	if !more do f.total = end
	if f.total != 0 &&
	   f.received == f.total {f.live = false; udp_receive(src, dst, f.data[:f.total])}
}
