// Short A64 loops observed at a taken backwards branch. The samples identify
// actual machine code in the executable mapping of a real Linux process.
package linux_host
LOOP_WORDS :: 32
LOOP_BUCKETS :: 1024
Loop_Sample :: struct {
	physical, count, length, pad: u32,
	words:                        [LOOP_WORDS]u32,
}
loop_samples: [LOOP_BUCKETS]Loop_Sample
@(export)
cpu_loop_samples :: proc "c" () -> rawptr {return &loop_samples[0]}
sample_loop :: proc "contextless" (page: u32, pc, target: u64) {
	if target > pc || target >> 12 != pc >> 12 || ((pc - target) >> 2) >= LOOP_WORDS do return
	n := u32((pc - target) >> 2) + 1
	start :=
		page + u32(target & 4095); idx := ((start >> 2) ~ (start >> 12) ~ (n * 29)) % LOOP_BUCKETS
	for _ in 0 ..< 8 {
		entry := &loop_samples[idx]
		if entry.physical == start && entry.length == n {entry.count += 1; return}
		if entry.count == 0 {
			entry.physical, entry.length, entry.count = start, n, 1
			for i in u32(0) ..< n {entry.words[i] = get_u32(start + i * 4)}
			return
		}
		idx = (idx + 1) % LOOP_BUCKETS
	}
}

foreign import loop_memory "scalar_memory"
foreign loop_memory {
	fill_guest :: proc "c" (p, value, n: u32) ---
	copy_guest :: proc "c" (dst, src, n: u32) ---
}
loop_optimization: bool
bulk_instructions: u64
compiled_instructions, compiled_modules: u64
@(export)
cpu_loops_enable :: proc "c" (enabled: bool) {loop_optimization = enabled}

Loop_Context :: struct {
	page, regs, cpu:              u32,
	first, last, base, pgd, fuel: u64,
	read_cache, write_cache:      ^Data_Page,
}

// Complete several iterations of the byte-fill or Q-copy loop emitted by
// common guest binaries. Only batch inside verified mappings; scalar execution
// handles a fault, overlap or write to the currently executing physical page.
bulk_loop :: proc "contextless" (c: Loop_Context, n: u32, at: u32) -> (count: u64, done: bool) {
	if n != 3 && n != 4 do return 0, false
	tail := get_u32(at + 4 * (n - 1))
	if tail & 0xff00001f != 0x54000001 do return 0, false // B.NE
	sub := get_u32(at + 4 * (n - 3))
	if sub & 0x7ffffc00 != 0x71000400 do return 0, false // SUBS Rd,Rn,#1
	counter := sub & 31
	if counter == 31 || counter != (sub >> 5) & 31 do return 0, false
	st := get_u32(at + 4 * (n - 2)); to := (st >> 5) & 31; rt := st & 31
	if to == 31 || to == counter do return 0, false
	width := u32(64) if sub >> 31 != 0 else u32(32); mask := ones(width)
	remaining := gpr(c.regs, counter) & mask
	iterations := min(remaining, c.fuel / u64(n))
	if iterations == 0 do return 0, false
	dest := gpr(c.regs, to)
	unit := u32(1)
	source := u64(0); from := u32(0)
	if n == 3 {
		if st & 0xfffffc00 != 0x38001400 || rt == to || rt == counter do return 0, false
	} else {
		ld := get_u32(at)
		if ld & 0xfffffc00 != 0x3cc10400 || st & 0xfffffc00 != 0x3c810400 || ld & 31 != rt do return 0, false
		from = (ld >> 5) & 31
		if from == 31 || from == to || from == counter do return 0, false
		source = gpr(c.regs, from)
		unit = 16
		iterations = min(iterations, (4096 - (source & 4095)) / u64(unit))
	}
	iterations = min(iterations, (4096 - (dest & 4095)) / u64(unit))
	if iterations == 0 do return 0, false
	total := u32(iterations) * unit
	dp, writeable := data_address(c.base, c.pgd, dest, 4 | 128, c.write_cache)
	if !writeable || dp &~ u32(4095) == c.page do return 0, false
	sp: u32
	if n == 4 {
		mapped: bool
		sp, mapped = data_address(c.base, c.pgd, source, 2, c.read_cache)
		if !mapped || (u64(dp) < u64(sp) + u64(total) && u64(sp) < u64(dp) + u64(total)) do return 0, false
	}
	notify_store(u64(c.cpu), u64(dp), u64(total))
	if n == 3 {fill_guest(dp, u32(gpr(c.regs, rt)), total)} else {
		last := sp + total - 16
		vector_write(c.regs, rt, {read_u64(last), read_u64(last + 8)})
		copy_guest(dp, sp, total); set_gpr(c.regs, from, source + u64(total))
	}
	set_gpr(c.regs, to, dest + u64(total))
	add_sub(c.regs, sub, remaining - iterations + 1, 1, mask, width, false)
	bulk_instructions += iterations * u64(n)
	return iterations, iterations == remaining
}
accelerate_loop :: proc "contextless" (c: Loop_Context) -> (pc, retired: u64) {
	if c.first > c.last || c.first >> 12 != c.last >> 12 || c.last - c.first >= 4 * LOOP_WORDS do return c.first, 0
	n := u32((c.last - c.first) >> 2) + 1
	at := c.page + u32(c.first & 4095)
	if c.fuel < u64(n) do return c.first, 0
	times, done := bulk_loop(c, n, at)
	if times == 0 {times, done = run_compiled_loop(c, n, at)}
	if times == 0 do return c.first, 0
	lo := max(c.first, cpu_stats.watch_start); hi := min(c.last + 4, cpu_stats.watch_end)
	if lo < hi {cpu_stats.watched += times * (((hi + 3) >> 2) - ((lo + 3) >> 2))}
	return c.last + 4 if done else c.first, times * u64(n)
}
