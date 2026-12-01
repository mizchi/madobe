// The pinned kwnet driver's Ethernet device ABI. Guest pointers belong to
// Linux RAM. All its interrupt and receive lengths are signed wasm i64.
package linux_host

foreign import ethernet "ethernet"
foreign ethernet {
	transmit_frame :: proc "c" (address, length: u32) ---
	receive_length :: proc "c" () -> u32 ---
	receive_frame :: proc "c" (address, capacity: u32) -> u32 ---
}
network_mac: [6]u8
network_enabled: bool

@(export)
net_mac_buffer :: proc "c" () -> rawptr {return &network_mac[0]}
@(export)
net_configure :: proc "c" (enabled: bool) {network_enabled = enabled}
@(export)
net_init :: proc "c" (mac: u64) -> i64 {
	if !network_enabled do return -19
	if !in_ram(mac, 6) do return -22
	copy_to_guest(u32(mac), u32(uintptr(&network_mac[0])), 6)
	return 0
}
@(export)
net_send :: proc "c" (address, size: u64) -> i64 {
	if !network_enabled do return -19
	if size < 14 || size > 65550 || !in_ram(address, size) do return -22
	transmit_frame(u32(address), u32(size))
	return i64(size)
}
@(export)
net_rx_len :: proc "c" () -> i64 {return i64(receive_length()) if network_enabled else 0}
@(export)
net_recv :: proc "c" (address, capacity: u64) -> i64 {
	if !network_enabled do return -19
	if !in_ram(address, capacity) do return -22
	return i64(receive_frame(u32(address), u32(capacity)))
}
