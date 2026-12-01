// At the Linux snapshot callback all tasks have parked. Copy allocated ranges
// from Linux memory, leaving pages in its free bitmap zero in the new buffer.
package linux_host

foreign import snapshot_host "snapshot_host"
foreign snapshot_host {
	copy_pages :: proc "c" (start, size: u32) ---
}

@(export)
snapshot_copy :: proc "c" (ram: u32, bitmap, bits: u64) -> i64 {
	PAGE :: 4096
	pages := min(bits, u64(ram/PAGE))
	if bitmap == 0 || pages == 0 {
		copy_pages(0, ram)
		return 0
	}
	if !in_ram(bitmap, (pages+7)/8) do return -22
	start, skipped: u32
	word: u32
	for page in 0..<u32(pages) {
		if page % 8 == 0 do word = get_u8(u32(bitmap)+page/8)
		if word & (1 << (page % 8)) != 0 {
			end := page*PAGE
			if end > start do copy_pages(start, end-start)
			start = end+PAGE
			skipped += PAGE
		}
	}
	if ram > start do copy_pages(start, ram-start)
	return i64(skipped)
}
