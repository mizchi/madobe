// ARMv8-A user-mode integer execution against the pinned Linux kw_cpu ABI.
// Linux handles faults and signals. Hybrid execution delegates unsupported
// instructions to kwemu. The independent CPU returns architectural traps.
package linux_host

foreign import cpu_engine "cpu_engine"
foreign cpu_engine {
	illegal_instruction :: proc "c" (pc: u64, word: u32) ---
	reference_run :: proc "c" (cpu, regs: u64) -> u32 ---
	notify_store :: proc "c" (cpu, address, size: u64) ---
}
independent_cpu: bool
@(export)
cpu_independent :: proc "c" (enabled: bool) {independent_cpu = enabled}
code_store :: proc "contextless" (cpu, address, size: u64) {if !independent_cpu do notify_store(cpu, address, size)}
reference_quantum: u64
@(export)
cpu_configure :: proc "c" (quantum: u32) {reference_quantum = u64(quantum)}

// Group by the leading 12 opcode bits and keep a representative instruction
// for disassembly. Counts are exits from Odin, not a sample of all kwemu work.
profile_fallbacks: bool
profile_bins: [4096][2]u32
@(export)
cpu_profile :: proc "c" (enabled: bool) {profile_fallbacks = enabled}
@(export)
cpu_profile_buffer :: proc "c" () -> rawptr {return &profile_bins[0]}

CPU_FALLBACK :: u32(0xffff_ffff)
CPU_PC :: 256
CPU_NZCV :: 264
CPU_BUDGET :: 24
CPU_ICOUNT :: 32
CPU_EVENT :: 40

Cpu_Stats :: struct {
	entries, instructions, syscalls, fallbacks, faults, reference_instructions: u64,
	watched, watched_fallbacks, watch_start, watch_end:                         u64,
}
cpu_stats: Cpu_Stats

@(export)
cpu_watch :: proc "c" (lo, hi: u64) {cpu_stats.watch_start, cpu_stats.watch_end = lo, hi
	cpu_stats.watched, cpu_stats.watched_fallbacks = 0, 0}

@(export)
cpu_stat :: proc "c" (field: u32) -> u64 {
	switch field {
	case 0:
		return cpu_stats.entries
	case 1:
		return cpu_stats.instructions
	case 2:
		return cpu_stats.syscalls
	case 3:
		return cpu_stats.fallbacks
	case 4:
		return cpu_stats.watched
	case 5:
		return cpu_stats.watched_fallbacks
	case 6:
		return cpu_stats.faults
	case 7:
		return cpu_stats.reference_instructions
	case 8:
		return bulk_instructions
	case 9:
		return compiled_instructions
	case 10:
		return compiled_modules
	}
	return 0
}

sign_extend :: proc "contextless" (value: u64, width: u32) -> u64 {
	shift := 64 - width
	return u64(i64(value << shift) >> shift)
}

// The guest kernel uses four 9-bit levels and 4 KiB leaves. The walker is
// read-only. A missing or inaccessible mapping is retried by the reference
// CPU, which reports the precise Linux fault and maintains its own TLB.
user_page :: proc "contextless" (base, pgd, va: u64, access: u64) -> (u32, bool) {
	if va >> 48 != 0 do return 0, false
	table := pgd
	for level := 3; level >= 0; level -= 1 {
		slot := base + table + ((va >> (12 + 9 * u32(level))) & 511) * 8
		if !in_ram(slot, 8) do return 0, false
		pte := read_u64(u32(slot))
		if pte & 1 == 0 do return 0, false
		table = ((pte >> 10) & 0xfff_ffff_ffff) << 12
		if pte & 14 == 0 do continue
		required := access | 0x51 // V, U, A
		if level != 0 || pte & required != required || pte & 6 == 4 do return 0, false
		physical := base + table
		if !in_ram(physical, 4096) do return 0, false
		return u32(physical), true
	}
	return 0, false
}

gpr :: proc "contextless" (regs, number: u32, sp := false) -> u64 {
	if number == 31 && !sp do return 0
	return read_u64(regs + 8 * number)
}
set_gpr :: proc "contextless" (regs, number: u32, value: u64, sp := false) {
	if number < 31 || sp do write_u64(regs + 8 * number, value)
}
condition :: proc "contextless" (flags, cond: u32) -> bool {
	n, z, c, v :=
		flags >> 31 != 0, flags & (1 << 30) != 0, flags & (1 << 29) != 0, flags & (1 << 28) != 0
	ok := true
	switch cond >> 1 {
	case 0:
		ok = z
	case 1:
		ok = c
	case 2:
		ok = n
	case 3:
		ok = v
	case 4:
		ok = c && !z
	case 5:
		ok = n == v
	case 6:
		ok = !z && n == v
	}
	return !ok if cond & 1 != 0 && cond < 14 else ok
}
shift_reg :: proc "contextless" (value: u64, shift, amount, width: u32) -> u64 {
	if amount == 0 do return value
	switch shift {
	case 0:
		return value << amount
	case 1:
		return value >> amount
	case 2:
		return u64(i64(sign_extend(value, width)) >> amount)
	case 3:
		return value >> amount | value << (width - amount)
	}
	return value
}
add_sub :: proc "contextless" (regs, w: u32, a, b, mask: u64, width: u32, sp: bool) {
	sub := w & (1 << 30) != 0
	set_flags := w & (1 << 29) != 0
	r := ((a - b) if sub else (a + b)) & mask
	set_gpr(regs, w & 31, r, sp && !set_flags)
	if set_flags {
		sign := u64(1) << (width - 1)
		carry := (a >= b) if sub else (r < a)
		overflow := ((a ~ b) & (a ~ r)) if sub else (~(a ~ b) & (a ~ r))
		flags :=
			u32(r & sign != 0) << 31 |
			u32(r == 0) << 30 |
			u32(carry) << 29 |
			u32(overflow & sign != 0) << 28
		put_u32(regs + CPU_NZCV, flags)
	}
}

ones :: proc "contextless" (n: u32) -> u64 {
	return max(u64) if n == 64 else (u64(1) << n) - 1
}
rotate :: proc "contextless" (x: u64, r, width: u32) -> u64 {
	return ((x >> r | x << (width - r)) & ones(width)) if r != 0 else x & ones(width)
}
logical_immediate :: proc "contextless" (w, width: u32) -> (u64, bool) {
	n, s, r := (w >> 22) & 1, (w >> 10) & 63, (w >> 16) & 63
	bits := (n << 6) | (~s & 63)
	if (n == 1 && width == 32) || bits < 2 do return 0, false
	length := u32(1)
	for bits >> length > 1 do length += 1
	element := u32(1) << length
	level := element - 1
	if (s & level) == level do return 0, false
	mask := rotate(ones((s & level) + 1), r & level, element)
	for span := element; span < width; span *= 2 {mask |= mask << span}
	return mask, true
}

Step :: enum {
	Next,
	Syscall,
	Fallback,
}
// Update registers only once an entire encoding is known to be supported.
integer_step :: proc "contextless" (w, regs: u32, pc: u64) -> (u64, Step) {
	// Load/store encodings go directly to the MMU and memory decoder.
	if w & 0x0a000000 == 0x08000000 do return pc, .Fallback
	next := pc + 4
	rd, rn, rm := w & 31, (w >> 5) & 31, (w >> 16) & 31
	width := u32(64) if w >> 31 != 0 else u32(32)
	mask := max(u64) if width == 64 else u64(0xffff_ffff)
	switch {
	case w & 0xffe0001f == 0xd4000001:
		return next, .Syscall
	case w & 0xfffff01f == 0xd503201f: // HINT, including PAC and BTI hints on ARMv8.0
	case w & 0xfffff09f == 0xd503309f || w == 0xd5033fdf: // DSB / DMB / ISB on the single-CPU host
	case w & 0xffffffe0 == 0xd53b00e0:
		set_gpr(regs, rd, 4) // DCZID_EL0 (64-byte DC ZVA)
	case w & 0xffffffe0 == 0xd53b0020:
		set_gpr(regs, rd, 0x8444c004) // CTR_EL0

	case w & 0x1f800000 == 0x12800000:
		// MOVN, MOVZ, MOVK
		hw := (w >> 21) & 3
		op := (w >> 29) & 3
		if (width == 32 && hw >= 2) || op == 1 do return pc, .Fallback
		shift := hw * 16
		value := u64((w >> 5) & 0xffff) << shift
		if op == 0 do value = ~value
		if op == 3 do value |= gpr(regs, rd) & ~(u64(0xffff) << shift)
		set_gpr(regs, rd, value & mask)
	case w & 0x1f800000 == 0x12000000:
		// AND/ORR/EOR/ANDS with a replicated bitmask
		imm, ok := logical_immediate(w, width)
		if !ok do return pc, .Fallback
		op := (w >> 29) & 3
		a := gpr(regs, rn) & mask
		result := a & imm
		if op == 1 do result = a | imm
		if op == 2 do result = a ~ imm
		set_gpr(regs, rd, result, op != 3)
		if op == 3 do put_u32(regs + CPU_NZCV, u32(result >> (width - 1)) << 31 | u32(result == 0) << 30)
	case w & 0x1f800000 == 0x13000000:
		// signed/unsigned bitfield move and insert
		op, r, s := (w >> 29) & 3, (w >> 16) & 63, (w >> 10) & 63
		if op == 3 || (w >> 22) & 1 != w >> 31 || r >= width || s >= width do return pc, .Fallback
		a := gpr(regs, rn) & mask
		wmask := rotate(ones(s + 1), r, width)
		tmask := ones(((s - r) & (width - 1)) + 1)
		bottom := rotate(a, r, width) & wmask
		top: u64
		if op == 0 && (a >> s) & 1 != 0 do top = mask
		if op == 1 {top = gpr(regs, rd); bottom |= top & ~wmask}
		set_gpr(regs, rd, ((top &~ tmask) | (bottom & tmask)) & mask)
	case w & 0x3fe00800 == 0x1a800000:
		// CSEL, CSINC, CSINV, CSNEG
		value := gpr(regs, rn)
		if !condition(get_u32(regs + CPU_NZCV), (w >> 12) & 15) {
			value = gpr(regs, rm)
			if w & (1 << 30) != 0 do value = ~value
			if w & (1 << 10) != 0 do value += 1
		}
		set_gpr(regs, rd, value & mask)
	case w & 0x7fe00000 == 0x1b000000:
		// MADD/MSUB, including MUL
		acc := gpr(regs, (w >> 10) & 31)
		product := gpr(regs, rn) * gpr(regs, rm)
		set_gpr(regs, rd, ((acc - product) if w & (1 << 15) != 0 else (acc + product)) & mask)
	case w & 0x1f800000 == 0x11000000:
		// ADD/SUB immediate, including CMP
		b := u64((w >> 10) & 0xfff) << (12 * ((w >> 22) & 1))
		add_sub(regs, w, gpr(regs, rn, true) & mask, b, mask, width, true)
	case w & 0x1f200000 == 0x0b000000:
		// ADD/SUB shifted register
		shift, amount := (w >> 22) & 3, (w >> 10) & 63
		if shift == 3 || amount >= width do return pc, .Fallback
		b := shift_reg(gpr(regs, rm) & mask, shift, amount, width) & mask
		add_sub(regs, w, gpr(regs, rn) & mask, b, mask, width, false)
	case w & 0x1f000000 == 0x0a000000:
		// AND, ORR, EOR, ANDS and inverted forms
		amount := (w >> 10) & 63
		if amount >= width do return pc, .Fallback
		a := gpr(regs, rn)
		b := shift_reg(gpr(regs, rm) & mask, (w >> 22) & 3, amount, width)
		if w & (1 << 21) != 0 do b = ~b
		op := (w >> 29) & 3
		result := a & b
		if op == 1 do result = a | b
		if op == 2 do result = a ~ b
		result &= mask
		set_gpr(regs, rd, result)
		if op == 3 do put_u32(regs + CPU_NZCV, u32(result >> (width - 1)) << 31 | u32(result == 0) << 30)
	case w & 0x1f000000 == 0x10000000:
		// ADR, ADRP
		offset := sign_extend(u64((w >> 5) & 0x7ffff) << 2 | u64((w >> 29) & 3), 21)
		set_gpr(regs, rd, (pc & ~u64(4095)) + (offset << 12) if w >> 31 != 0 else pc + offset)
	case w & 0x7c000000 == 0x14000000:
		// B, BL
		if w >> 31 != 0 do set_gpr(regs, 30, next)
		next = pc + (sign_extend(u64(w & 0x03ffffff), 26) << 2)
	case w & 0xff000010 == 0x54000000:
		// B.cond
		if condition(get_u32(regs + CPU_NZCV), w & 15) do next = pc + (sign_extend(u64((w >> 5) & 0x7ffff), 19) << 2)
	case w & 0x7e000000 == 0x34000000:
		// CBZ, CBNZ
		if (gpr(regs, rd) & mask != 0) == (w & (1 << 24) != 0) do next = pc + (sign_extend(u64((w >> 5) & 0x7ffff), 19) << 2)
	case w & 0x7e000000 == 0x36000000:
		// TBZ, TBNZ
		bit := (w >> 19) & 31 | (w >> 26) & 32
		if ((gpr(regs, rd) >> bit) & 1) == u64((w >> 24) & 1) do next = pc + (sign_extend(u64((w >> 5) & 0x3fff), 14) << 2)
	case w & 0xfffffc1f == 0xd61f0000 ||
	     w & 0xfffffc1f == 0xd63f0000 ||
	     w & 0xfffffc1f == 0xd65f0000:
		// BR, BLR, RET
		target := gpr(regs, rn)
		if w & 0xfffffc1f == 0xd63f0000 do set_gpr(regs, 30, next)
		next = target
	case:
		if !arithmetic_step(w, regs, width, mask) && !vector_step(w, regs) && !floating_step(w, regs) && !neon_step(w, regs) && !convert_step(w, regs) && !fused_step(w, regs) do return pc, .Fallback
	}
	return next, .Next
}

cpu_prefix :: proc "contextless" (cpu, regs: u32) -> u32 {
	base, pgd, irq := read_u64(cpu), read_u64(cpu + 8), read_u64(cpu + 16)
	budget, count := read_u64(cpu + CPU_BUDGET), read_u64(cpu + CPU_ICOUNT)
	start := budget
	pc := read_u64(regs + CPU_PC)
	page_va := max(u64)
	page: u32
	read_page, write_page: Data_Page
	cpu_stats.entries += 1
	event := CPU_FALLBACK
	access: u32
	fault_addr: u64
	fault_word: u32
	for {
		if retired := start - budget;
		   retired % 64 == 0 &&
		   irq != 0 &&
		   in_ram(irq, 4) &&
		   get_u32(u32(irq)) != 0 {event = 6; break}
		if budget == 0 {event = 0; break}
		if pc & 3 != 0 {event = 5; fault_addr = pc; break}
		if pc >> 12 != page_va {
			addr, ok := user_page(base, pgd, pc, 8)
			if !ok {event = 2; access = 2; fault_addr = pc; cpu_stats.faults += 1; break}
			page_va, page = pc >> 12, addr
		}
		word := get_u32(page + u32(pc & 4095))
		next, step := integer_step(word, regs, pc)
		if step == .Fallback {
			memory, addr := memory_step(word, regs, pc, cpu, base, pgd, &read_page, &write_page)
			if memory == .Unsupported {
				if independent_cpu {
					event = 4 if word & 0xffe0001f == 0xd4200000 else 3
					fault_addr, fault_word = pc, word
					illegal_instruction(pc, word)
				}
				if profile_fallbacks {
					bin := &profile_bins[word >> 20]
					bin[0] += 1
					bin[1] = word
				}
				break
			}
			if memory == .Misaligned {event, fault_addr = 5, addr; break}
			if memory == .Read_Fault || memory == .Write_Fault {
				event, access, fault_addr = 2, u32(memory == .Write_Fault), addr
				cpu_stats.faults += 1
				break
			}
			next, step = pc + 4, .Next
		}
		if profile_fallbacks && next <= pc do sample_loop(page, pc, next)
		if pc >= cpu_stats.watch_start && pc < cpu_stats.watch_end do cpu_stats.watched += 1
		branch := pc
		pc = next
		budget -= 1
		if loop_optimization && next < branch && budget > 0 {
			// Stop on or before the next architectural IRQ poll boundary.
			fuel := min(budget, 64 - ((start - budget) % 64))
			dest, extra := accelerate_loop(
				{page, regs, cpu, next, branch, base, pgd, fuel, &read_page, &write_page},
			)
			pc = dest; budget -= extra
		}
		if step == .Syscall {event = 1; cpu_stats.syscalls += 1; break}
	}
	retired := start - budget
	if retired != 0 {
		write_u64(regs + CPU_PC, pc)
		write_u64(cpu + CPU_BUDGET, budget)
		write_u64(cpu + CPU_ICOUNT, count + retired)
		cpu_stats.instructions += retired
	}
	if event == CPU_FALLBACK {
		cpu_stats.fallbacks += 1
		if pc >= cpu_stats.watch_start && pc < cpu_stats.watch_end do cpu_stats.watched_fallbacks += 1
	} else {
		put_u32(cpu + CPU_EVENT, event)
		put_u32(cpu + CPU_EVENT + 4, access)
		write_u64(cpu + CPU_EVENT + 8, fault_addr)
		write_u64(cpu + CPU_EVENT + 16, u64(fault_word))
	}
	return event
}

// A bounded reference run returns control to Odin within a long Linux time
// slice. Internal budget boundaries do not become extra Linux timer ticks.
@(export)
cpu_run :: proc "c" (cpu_addr, regs_addr: u64) -> u32 {
	if !in_ram(cpu_addr, 64) || !in_ram(regs_addr, 800) do return CPU_FALLBACK
	cpu, regs := u32(cpu_addr), u32(regs_addr)
	if independent_cpu {reservation.active = false; return cpu_prefix(cpu, regs)}
	for {
		event := cpu_prefix(cpu, regs)
		if event != CPU_FALLBACK do return event
		budget := read_u64(cpu + CPU_BUDGET)
		limit := min(budget, reference_quantum) if reference_quantum != 0 else budget
		write_u64(cpu + CPU_BUDGET, limit)
		result := reference_run(cpu_addr, regs_addr)
		retired := limit - read_u64(cpu + CPU_BUDGET)
		write_u64(cpu + CPU_BUDGET, budget - retired)
		cpu_stats.reference_instructions += retired
		if result != 0 || budget == retired || retired == 0 do return result
	}
}
