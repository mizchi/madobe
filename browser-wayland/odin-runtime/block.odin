// kwblk's scatter/gather ABI. Each request remains Linux-owned until it is
// returned by block_reap. IndexedDB stores the disk in sparse 4 KiB blocks.
package linux_host

foreign import block_store "block_store"
foreign block_store {
	disk_begin :: proc "c" (req, op: u32, offset, bytes: u64) ---
	disk_piece :: proc "c" (req, block, offset, guest_ptr, bytes: u32) ---
	disk_submit :: proc "c" (req: u32) ---
	raise_disk_irq :: proc "c" () ---
}

DISK_BLOCK :: 4096
BLOCK_READ, BLOCK_WRITE, BLOCK_FLUSH, BLOCK_DISCARD, BLOCK_ZERO :: 0, 1, 2, 3, 4
Block_Request :: struct { addr: u32, done: bool }
disk_bytes: u64
guest_ram: u32
requests: [64]Block_Request // kwblk has a queue depth of 32.

@(export)
block_configure :: proc "c" (bytes: u64, ram: u32) { disk_bytes, guest_ram = bytes, ram }

in_ram :: proc "contextless" (ptr, size: u64) -> bool {
	return ptr <= u64(guest_ram) && size <= u64(guest_ram)-ptr
}

@(export)
block_info :: proc "c" (dev: u32, info: u64) -> i32 {
	if dev != 0 || disk_bytes == 0 do return -19
	if !in_ram(info, 16) do return -22
	write_u64(u32(info), disk_bytes)
	put_u32(u32(info)+8, 2 | 4 | 8) // flush, discard, write zeroes
	put_u32(u32(info)+12, 512)
	return 0
}

@(export)
block_submit :: proc "c" (addr: u64) -> i32 {
	if addr == 0 || !in_ram(addr, 32) do return -22
	req := u32(addr)
	if get_u32(req) != 0 || disk_bytes == 0 do return -19
	op := get_u32(req+4)
	if op > BLOCK_ZERO do return -95
	sector := read_u64(req+8)
	bytes := read_u64(req+16)
	if op == BLOCK_FLUSH {
		// Linux uses an unspecified sector (often ~0ULL) for a cache flush.
		sector = 0
		if bytes != 0 do return -22
	} else if sector > disk_bytes/512 || bytes > disk_bytes-sector*512 {
		return -22
	}
	offset := sector*512
	count := get_u32(req+24)
	if count > 128 || !in_ram(addr+32, u64(count)*16) do return -22
	if op == BLOCK_READ || op == BLOCK_WRITE {
		remaining := bytes
		for i in 0..<count {
			seg := req+32+16*i
			size := read_u64(seg+8)
			if size > remaining || !in_ram(read_u64(seg), size) do return -22
			remaining -= size
		}
		if remaining != 0 do return -22
	}
	slot: ^Block_Request
	for &entry in requests {
		if entry.addr == req do return -16
		if slot == nil && entry.addr == 0 do slot = &entry
	}
	if slot == nil do return -16
	slot.addr = req
	disk_begin(req, op, offset, bytes)
	if op == BLOCK_READ || op == BLOCK_WRITE {
		for i in 0..<count {
			seg := req+32+16*i
			ptr, remaining := u32(read_u64(seg)), u32(read_u64(seg+8))
			for remaining > 0 {
				start := u32(offset % DISK_BLOCK)
				n := min(remaining, DISK_BLOCK-start)
				disk_piece(req, u32(offset/DISK_BLOCK), start, ptr, n)
				offset += u64(n)
				ptr += n
				remaining -= n
			}
		}
	}
	disk_submit(req)
	return 1 // asynchronous completion
}

@(export)
block_complete :: proc "c" (addr: u32, status: i32) {
	for &entry in requests {
		if entry.addr == addr {
			put_u32(addr+28, u32(status))
			entry.done = true
			raise_disk_irq()
			return
		}
	}
}

@(export)
block_reap :: proc "c" () -> u64 {
	for &entry in requests {
		if entry.done {
			addr := entry.addr
			entry = {}
			return u64(addr)
		}
	}
	return 0
}

@(export)
block_busy :: proc "c" () -> bool {
	for entry in requests { if entry.addr != 0 do return true }
	return false
}
