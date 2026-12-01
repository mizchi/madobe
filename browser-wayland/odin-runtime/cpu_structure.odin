// LD{1,2,3,4} and ST{1,2,3,4} multiple-structure transfers. Validate the two
// possible pages before touching any destination register or memory byte.
package linux_host
structure_access :: proc "contextless" (
	w, regs, cpu: u32,
	base, pgd: u64,
	rc, wc: ^Data_Page,
) -> (
	Memory_State,
	u64,
) {
	if w & 0xbf200000 != 0x0c000000 do return .Unsupported, 0
	q, post, load := w & (1 << 30) != 0, w & (1 << 23) != 0, w & (1 << 22) != 0
	rm, rn, rt := (w >> 16) & 31, (w >> 5) & 31, w & 31
	if !post && rm != 0 do return .Unsupported, 0
	nr, group: u32
	switch (w >> 12) & 15 {
	case 0:
		nr, group = 4, 4
	case 2:
		nr, group = 4, 1
	case 4:
		nr, group = 3, 3
	case 6:
		nr, group = 3, 1
	case 7:
		nr, group = 1, 1
	case 8:
		nr, group = 2, 2
	case 10:
		nr, group = 2, 1
	case:
		return .Unsupported, 0
	}
	element := u32(1) << ((w >> 10) & 3); reg_bytes := u32(16) if q else 8
	if element == 8 && !q && group != 1 do return .Unsupported, 0
	total := nr * reg_bytes
	addr := gpr(regs, rn, true); cache := rc if load else wc
	perm := u64(2) if load else 4 | 128
	fault := Memory_State.Read_Fault if load else Memory_State.Write_Fault
	first, ok := data_address(base, pgd, addr, perm, cache); if !ok do return fault, addr
	limit := min(total, 4096 - u32(addr & 4095)); second: u32
	if limit <
	   total {second, ok = data_address(base, pgd, addr + u64(limit), perm, cache); if !ok do return fault, addr + u64(limit)}
	values: [4]Vector
	if !load {
		for i in u32(0) ..< nr {values[i] = vector_read(regs, (rt + i) & 31)}
		code_store(u64(cpu), u64(first), u64(limit))
		if limit < total do code_store(u64(cpu), u64(second), u64(total - limit))
	}
	for i in u32(0) ..< total {
		p := first + i if i < limit else second + i - limit
		reg := i / reg_bytes if group == 1 else (i / element) % group
		j := i % reg_bytes if group == 1 else (i / element / group) * element + (i % element)
		if load {set_lane(&values[reg], j, 8, u64(get_u8(p)))} else {put_u8(p, u32(lane(values[reg], j, 8)))}
	}
	if load {for i in u32(0) ..< nr {vector_write(regs, (rt + i) & 31, values[i])}}
	if post {set_gpr(regs, rn, addr + (u64(total) if rm == 31 else gpr(regs, rm)), true)}
	return .Done, 0
}

// Transfer one element in each of up to four registers. Replicating loads
// broadcast the element, while a lane load preserves every other lane.
structure_lane :: proc "contextless" (
	w, regs, cpu: u32,
	base, pgd: u64,
	rc, wc: ^Data_Page,
) -> (
	Memory_State,
	u64,
) {
	q, post, load := (w >> 30) & 1, w & (1 << 23) != 0, w & (1 << 22) != 0
	opcode, s, size := (w >> 13) & 7, (w >> 12) & 1, (w >> 10) & 3
	count := 1 + (((opcode & 1) << 1) | ((w >> 21) & 1))
	rm, rn, rt := (w >> 16) & 31, (w >> 5) & 31, w & 31
	if !post && rm != 0 do return .Unsupported, 0
	idx, scale: u32
	replicated := opcode >> 1 == 3
	switch opcode >> 1 {
	case 0:
		idx = (q << 3) | (s << 2) | size
	case 1:
		if size & 1 != 0 do return .Unsupported, 0
		scale, idx = 1, (q << 2) | (s << 1) | (size >> 1)
	case 2:
		if size ==
		   0 {scale, idx = 2, (q << 1) | s} else if size == 1 && s == 0 {scale, idx = 3, q} else {return .Unsupported, 0}
	case 3:
		if !load || s != 0 do return .Unsupported, 0
		scale = size
	}
	element := u32(1) << scale; bits := element * 8
	addr := gpr(regs, rn, true); values: [4]u64
	total := count * element
	if load {
		for i in u32(0) ..< count {
			v, bad, ok := load_scalar(base, pgd, addr + u64(i * element), element, rc)
			if !ok do return .Read_Fault, bad
			values[i] = v
		}
		for i in u32(0) ..< count {
			r := (rt + i) & 31; result: Vector
			if replicated {
				for j in u32(0) ..< ((8 << q) / element) {set_lane(&result, j, bits, values[i])}
			} else {result = vector_read(regs, r); set_lane(&result, idx, bits, values[i])}
			vector_write(regs, r, result)
		}
	} else {
		first, ok := data_address(base, pgd, addr, 4 | 128, wc)
		if !ok do return .Write_Fault, addr
		limit := min(total, 4096 - u32(addr & 4095)); second: u32
		if limit <
		   total {second, ok = data_address(base, pgd, addr + u64(limit), 4 | 128, wc); if !ok do return .Write_Fault, addr + u64(limit)}
		for i in u32(0) ..< count {values[i] = lane(vector_read(regs, (rt + i) & 31), idx, bits)}
		store_span(cpu, first, second, limit, total, &values, element)
	}
	if post do set_gpr(regs, rn, addr + (u64(total) if rm == 31 else gpr(regs, rm)), true)
	return .Done, 0
}
