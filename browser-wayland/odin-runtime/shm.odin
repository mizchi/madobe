// kwshm ABI used by the pinned Linux kernel. The kernel holds each page until
// detach/refresh. The worker copies a compact description before Linux resumes.
package linux_host

foreign import shm_transport "shm_transport"
foreign shm_transport {
	shm_run :: proc "c" (offset, address, length: u32) ---
}

SHM_PAGE :: 4096
SHM_REQUEST :: 280
shm_name: [256]u8

@(export)
shm_name_buffer :: proc "c" () -> rawptr {
	return &shm_name[0]
}

@(export)
shm_encode :: proc "c" (
	address: u64,
	capacity, op, tag, id, flags: u32,
	size: u64,
	name_len: u32,
) -> i32 {
	if capacity < SHM_REQUEST || !in_ram(address, SHM_REQUEST) || name_len > 255 do return -22
	ptr := u32(address)
	put_u32(ptr, op)
	put_u32(ptr + 4, tag)
	put_u32(ptr + 8, id)
	put_u32(ptr + 12, flags)
	write_u64(ptr + 16, size)
	shm_name[name_len] = 0
	copy_to_guest(ptr + 24, u32(uintptr(&shm_name[0])), name_len + 1)
	return SHM_REQUEST
}

@(export)
shm_pages :: proc "c" (size, pages: u64, count: u32) -> bool {
	if size > u64(guest_ram) ||
	   u64(count) != (size + SHM_PAGE - 1) / SHM_PAGE ||
	   !in_ram(pages, u64(count) * 4) {
		return false
	}
	start, length: u32
	for i in 0 ..< count {
		addr := get_u32(u32(pages) + i * 4)
		if addr % SHM_PAGE != 0 || !in_ram(u64(addr), SHM_PAGE) do return false
		if length != 0 && addr != start + length {
			shm_run(i * SHM_PAGE - length, start, length)
			length = 0
		}
		if length == 0 do start = addr
		length += SHM_PAGE
	}
	if length != 0 do shm_run(count * SHM_PAGE - length, start, length)
	return true
}
