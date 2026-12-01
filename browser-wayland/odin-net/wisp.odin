// Wisp v1 records are little endian. CONNECT, DATA and CLOSE share a five-byte
// prefix; CONTINUE reports packet credit, not the number of buffered bytes.
package gateway
wisp_message: [65541]u8
@(export)
wisp_buffer :: proc "c" () -> rawptr {return &wisp_message[0]}
@(export)
wisp_record :: proc "c" (kind, id, size, transport, port: u32) -> u32 {
	if id == 0 || size > 65536 do return 0
	wisp_message[0] = u8(kind)
	for i in u32(0) ..< 4 {wisp_message[i + 1] = u8(id >> (8 * i))}
	switch kind {
	case 1:
		if size == 0 || size > 253 || (transport != 1 && transport != 2) || port == 0 || port > 65535 do return 0
		wisp_message[5] = u8(transport)
		wisp_message[6] = u8(port)
		wisp_message[7] = u8(port >> 8)
		return 8 + size
	case 2:
		return 5 + size
	case 4:
		wisp_message[5] = 2; return 6
	}
	return 0
}
@(export)
wisp_decode :: proc "c" (n: u32) -> i64 {
	if n < 5 || n > len(wisp_message) do return -1
	kind := u32(wisp_message[0])
	if (kind != 2 && kind != 3 && kind != 4) || (kind == 3 && n != 9) || (kind == 4 && n != 6) do return -1
	id: u32
	for i in u32(0) ..< 4 {id |= u32(wisp_message[i + 1]) << (8 * i)}
	return i64(id) << 8 | i64(kind)
}
@(export)
wisp_value :: proc "c" () -> u32 {
	if wisp_message[0] == 4 do return u32(wisp_message[5])
	return(
		u32(wisp_message[5]) |
		u32(wisp_message[6]) << 8 |
		u32(wisp_message[7]) << 16 |
		u32(wisp_message[8]) << 24 \
	)
}
