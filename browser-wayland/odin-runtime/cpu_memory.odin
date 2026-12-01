// Scalar unaligned memory accesses. Validate both pages before a store so a
// page fault leaves memory, destination registers and writeback unchanged.
package linux_host

Data_Page :: struct {
	valid:    bool,
	vpn:      u64,
	physical: u32,
}
Memory_State :: enum {
	Unsupported,
	Done,
	Read_Fault,
	Write_Fault,
}

data_address :: proc "contextless" (
	base, pgd, va, permissions: u64,
	cache: ^Data_Page,
) -> (
	u32,
	bool,
) {
	vpn := va >> 12
	if !cache.valid || cache.vpn != vpn {
		p, ok := user_page(base, pgd, va, permissions)
		if !ok do return 0, false
		cache^ = {true, vpn, p}
	}
	return cache.physical + u32(va & 4095), true
}

load_scalar :: proc "contextless" (
	base, pgd, va: u64,
	size: u32,
	cache: ^Data_Page,
) -> (
	value, fault: u64,
	ok: bool,
) {
	p, mapped := data_address(base, pgd, va, 2, cache)
	if !mapped do return 0, va, false
	if u32(va & 4095) + size <= 4096 {
		switch size {
		case 1:
			return u64(get_u8(p)), 0, true
		case 2:
			return u64(get_u8(p) | get_u8(p + 1) << 8), 0, true
		case 4:
			return u64(get_u32(p)), 0, true
		case 8:
			return read_u64(p), 0, true
		}
	}
	for i in 0 ..< size {
		addr := va + u64(i)
		byte, mapped := data_address(base, pgd, addr, 2, cache)
		if !mapped do return 0, addr, false
		value |= u64(get_u8(byte)) << (8 * i)
	}
	return value, 0, true
}

store_span :: proc "contextless" (
	cpu: u32,
	first, second, first_bytes, total: u32,
	a, b: u64,
	size: u32,
) {
	// kwemu tracks decoded code by physical page, including writable aliases.
	// Normal single-CPU stores leave its exclusive monitor open (kw_emu ABI v4).
	notify_store(u64(cpu), u64(first), u64(first_bytes))
	if first_bytes < total do notify_store(u64(cpu), u64(second), u64(total - first_bytes))
	if first_bytes == total {
		for offset := u32(0); offset < total; offset += size {
			value := a if offset == 0 else b
			switch size {
			case 8:
				write_u64(first + offset, value)
			case 4:
				put_u32(first + offset, u32(value))
			case 2:
				put_u8(first + offset, u32(value))
				put_u8(first + offset + 1, u32(value >> 8))
			case 1:
				put_u8(first + offset, u32(value))
			}
		}
		return
	}
	for i in 0 ..< total {
		ptr := first + i if i < first_bytes else second + i - first_bytes
		value := a if i < size else b
		put_u8(ptr, u32(value >> (8 * (i % size))))
	}
}

memory_step :: proc "contextless" (
	w, regs: u32,
	pc: u64,
	cpu: u32,
	base, pgd: u64,
	read_cache, write_cache: ^Data_Page,
) -> (
	Memory_State,
	u64,
) {
	rt, rn, rt2 := w & 31, (w >> 5) & 31, (w >> 10) & 31
	size := u32(1) << (w >> 30)
	addr, updated: u64
	signed_value, narrow, writeback, pair, store: bool
	switch {
	case w & 0x3f000000 == 0x18000000:
		// LDR / LDRSW literal
		op := w >> 30
		if op == 3 do return .Unsupported, 0
		size = 8 if op == 1 else 4
		signed_value = op == 2
		addr = pc + (sign_extend(u64((w >> 5) & 0x7ffff), 19) << 2)
	case w & 0x3e000000 == 0x28000000:
		// integer pair load / store
		op, mode := w >> 30, (w >> 23) & 3
		store = w & (1 << 22) == 0
		if op == 3 || (op == 1 && (store || mode == 0)) || (!store && rt == rt2) do return .Unsupported, 0
		pair, signed_value = true, op == 1
		size = 8 if op == 2 else 4
		addr = gpr(regs, rn, true)
		updated = addr + sign_extend(u64((w >> 15) & 127), 7) * u64(size)
		writeback = mode == 1 || mode == 3
		if mode != 1 do addr = updated
	case w & 0x3f000000 == 0x39000000 || w & 0x3f000000 == 0x38000000:
		op := (w >> 22) & 3
		store = op == 0
		if (op == 2 && size == 8) || (op == 3 && size >= 4) do return .Unsupported, 0
		signed_value, narrow = op >= 2, op == 3
		addr = gpr(regs, rn, true)
		if w & (1 << 24) != 0 { 	// scaled unsigned immediate
			addr += u64((w >> 10) & 4095) * u64(size)
		} else if w & (1 << 21) == 0 {
			mode := (w >> 10) & 3
			if mode == 2 do return .Unsupported, 0
			updated = addr + sign_extend(u64((w >> 12) & 511), 9)
			writeback = mode != 0
			if mode != 1 do addr = updated
		} else { 	// register offset, with optional sign/zero extension
			if (w >> 10) & 3 != 2 do return .Unsupported, 0
			option := (w >> 13) & 7
			offset := gpr(regs, (w >> 16) & 31)
			switch option {
			case 2:
				offset &= 0xffff_ffff
			case 6:
				offset = sign_extend(offset, 32)
			case 3, 7:
			case:
				return .Unsupported, 0
			}
			if w & (1 << 12) != 0 do offset *= u64(size)
			addr += offset
		}
	case:
		return .Unsupported, 0
	}
	if writeback && rn != 31 && (rn == rt || (pair && rn == rt2)) do return .Unsupported, 0
	if store {
		total := 2 * size if pair else size
		first, valid := data_address(base, pgd, addr, 4 | 128, write_cache) // W and D
		if !valid do return .Write_Fault, addr
		first_bytes := min(total, 4096 - u32(addr & 4095))
		second: u32
		if first_bytes < total {
			cross := addr + u64(first_bytes)
			second, valid = data_address(base, pgd, cross, 4 | 128, write_cache)
			if !valid do return .Write_Fault, cross
		}
		store_span(cpu, first, second, first_bytes, total, gpr(regs, rt), gpr(regs, rt2), size)
		if writeback do set_gpr(regs, rn, updated, true)
		return .Done, 0
	}
	a, fault, ok := load_scalar(base, pgd, addr, size, read_cache)
	if !ok do return .Read_Fault, fault
	if signed_value do a = sign_extend(a, size * 8)
	if narrow do a &= 0xffff_ffff
	if pair {
		b, second_fault, mapped := load_scalar(base, pgd, addr + u64(size), size, read_cache)
		if !mapped do return .Read_Fault, second_fault
		if signed_value do b = sign_extend(b, size * 8)
		set_gpr(regs, rt2, b)
	}
	set_gpr(regs, rt, a)
	if writeback do set_gpr(regs, rn, updated, true)
	return .Done, 0
}
