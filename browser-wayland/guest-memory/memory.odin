// Instantiated against Linux's linear memory. WebAssembly permits unaligned
// loads/stores and its scalar memory instructions are always little-endian.
package guest_memory

@(export)
get_u8 :: proc "c" (p: u32) -> u32 {
	return u32((^u8)(uintptr(p))^)
}

@(export)
get_u32 :: proc "c" (p: u32) -> u32 {
	return (^u32)(uintptr(p))^
}

@(export)
read_u64 :: proc "c" (p: u32) -> u64 {
	return (^u64)(uintptr(p))^
}

@(export)
put_u8 :: proc "c" (p, value: u32) {
	(^u8)(uintptr(p))^ = u8(value)
}

@(export)
put_u32 :: proc "c" (p, value: u32) {
	(^u32)(uintptr(p))^ = value
}

@(export)
write_u64 :: proc "c" (p: u32, value: u64) {
	(^u64)(uintptr(p))^ = value
}
