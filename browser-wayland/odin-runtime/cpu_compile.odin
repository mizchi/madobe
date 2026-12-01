// Emit WebAssembly for short A64 register-only loops. The generated module
// imports Linux RAM and only accesses the validated kw_regs record. It runs
// at most the iteration limit passed by the scheduler and returns whether
// the backward branch was taken on its final iteration.
package linux_host

foreign import loop_jit "loop_jit"
foreign loop_jit {
	install_loop :: proc "c" (slot: u32, code: rawptr, bytes: u32) -> bool ---
	execute_loop :: proc "c" (slot, regs, limit: u32) -> u32 ---
}
Code :: struct {
	data: [8192]u8,
	used: int,
}
gen, body, module_code: Code
read_regs, write_regs: u32
flag_access, flag_written: bool
LHS, RHS, VAL, FLAGS, ITER, TAKEN :: 34, 35, 36, 37, 38, 39
emit :: proc "contextless" (b: ^Code, op: u8) {
	if b.used < len(b.data) do b.data[b.used] = op
	b.used += 1
}
uleb :: proc "contextless" (b: ^Code, x: u32) {
	n := x
	for n >= 128 {emit(b, u8(n) | 128); n >>= 7}
	emit(b, u8(n))
}
sleb :: proc "contextless" (b: ^Code, x: i64) {
	n := x
	for {
		byte := u8(n) & 127; n >>= 7
		if (n == 0 && byte & 64 == 0) || (n == -1 && byte & 64 != 0) {emit(b, byte); return}
		emit(b, byte | 128)
	}
}
code_append :: proc "contextless" (b: ^Code, bytes: []u8) {
	if b.used + len(bytes) <= len(b.data) do copy(b.data[b.used:], bytes)
	b.used += len(bytes)
}
local_get :: proc "contextless" (b: ^Code, index: u32) {emit(b, 0x20); uleb(b, index)}
local_set :: proc "contextless" (b: ^Code, index: u32) {emit(b, 0x21); uleb(b, index)}
const64 :: proc "contextless" (b: ^Code, num: u64) {emit(b, 0x42); sleb(b, i64(num))}
const32 :: proc "contextless" (b: ^Code, num: u32) {emit(b, 0x41); sleb(b, i64(i32(num)))}
mem_op :: proc "contextless" (b: ^Code, opcode: u8, align, offset: u32) {emit(b, opcode); uleb(
		b,
		align,
	)
	uleb(b, offset)}
read_reg :: proc "contextless" (n: u32, sp := false) {
	if n == 31 && !sp {const64(&gen, 0); return}
	read_regs |= 1 << n; local_get(&gen, n + 2)
}
write_reg :: proc "contextless" (n: u32, sp := false) {
	if n == 31 && !sp {emit(&gen, 0x1a); return} 	// drop XZR writes
	write_regs |= 1 << n; local_set(&gen, n + 2)
}
narrow :: proc "contextless" (sf: bool) {if !sf {emit(&gen, 0xa7); emit(&gen, 0xad)}} 	// wrap_i64, extend_i32_u
flag_bit :: proc "contextless" (n: u32) {const32(&gen, n); emit(&gen, 0x74)} 	// i32.shl
emit_nzcv :: proc "contextless" (width: u32, sub, logic: bool) {
	// Operands and result already have their architectural width.
	flag_access, flag_written = true, true
	local_get(
		&gen,
		VAL,
	); const64(&gen, u64(width - 1)); emit(&gen, 0x88); emit(&gen, 0xa7); flag_bit(31)
	local_get(&gen, VAL); emit(&gen, 0x50); flag_bit(30); emit(&gen, 0x72)
	if !logic {
		if sub {local_get(&gen, LHS); local_get(&gen, RHS); emit(&gen, 0x5a)} else // i64.ge_u
		{local_get(&gen, VAL); local_get(&gen, LHS); emit(&gen, 0x54)} 	// i64.lt_u
		flag_bit(29); emit(&gen, 0x72)
		local_get(&gen, LHS); local_get(&gen, RHS); emit(&gen, 0x85)
		if !sub {const64(&gen, max(u64)); emit(&gen, 0x85)}
		local_get(&gen, LHS); local_get(&gen, VAL); emit(&gen, 0x85); emit(&gen, 0x83)
		const64(
			&gen,
			u64(width - 1),
		); emit(&gen, 0x88); emit(&gen, 0xa7); flag_bit(28); emit(&gen, 0x72)
	}
	local_set(&gen, FLAGS)
}
emit_instruction :: proc "contextless" (w: u32) -> bool {
	sf := w >> 31 != 0; width := u32(64) if sf else u32(32)
	rd, rn, rm := w & 31, (w >> 5) & 31, (w >> 16) & 31
	switch {
	case w & 0x1f800000 == 0x11000000 || w & 0x1f200000 == 0x0b000000:
		immediate := w & (1 << 24) != 0; sub := w & (1 << 30) != 0; flags := w & (1 << 29) != 0
		read_reg(rn, immediate); narrow(sf); local_set(&gen, LHS)
		if immediate {
			imm := u64((w >> 10) & 4095)
			if w & (1 << 22) != 0 do imm <<= 12
			const64(&gen, imm)
		} else {
			shift := (w >> 22) & 3; amt := (w >> 10) & 63
			if shift == 3 || amt >= width do return false
			read_reg(rm); narrow(sf)
			if amt != 0 {
				if !sf && shift == 2 {emit(&gen, 0xa7); emit(&gen, 0xac)}
				const64(&gen, u64(amt))
				emit(&gen, 0x86 if shift == 0 else 0x88 if shift == 1 else 0x87)
				narrow(sf)
			}
		}
		local_set(&gen, RHS); local_get(&gen, LHS); local_get(&gen, RHS)
		emit(&gen, 0x7d if sub else 0x7c); narrow(sf)
		local_set(&gen, VAL); local_get(&gen, VAL); write_reg(rd, immediate && !flags)
		if flags do emit_nzcv(width, sub, false)
	case w & 0x1f800000 == 0x12000000 || w & 0x1f000000 == 0x0a000000:
		opcode := (w >> 29) & 3
		read_reg(rn)
		if w & 0x1f800000 == 0x12000000 {
			imm, ok := logical_immediate(w, width); if !ok do return false
			const64(&gen, imm)
		} else {
			if (w >> 10) & 63 != 0 do return false
			read_reg(rm)
			if w & (1 << 21) != 0 {const64(&gen, max(u64)); emit(&gen, 0x85)}
		}
		emit(&gen, 0x84 if opcode == 1 else 0x85 if opcode == 2 else 0x83); narrow(sf)
		local_set(
			&gen,
			VAL,
		); local_get(&gen, VAL); write_reg(rd, w & 0x1f800000 == 0x12000000 && opcode != 3)
		if opcode == 3 do emit_nzcv(width, false, true)
	case w & 0x7fe00000 == 0x1b000000:
		// MADD / MSUB
		read_reg((w >> 10) & 31); read_reg(rn); read_reg(rm); emit(&gen, 0x7e)
		emit(&gen, 0x7d if w & (1 << 15) != 0 else 0x7c); narrow(sf); write_reg(rd)
	case w == 0xd503201f: // NOP
	case:
		return false
	}
	return true
}
emit_branch :: proc "contextless" (w: u32) -> bool {
	switch {
	case w & 0xff000010 == 0x54000000:
		// EQ / NE reference the last Z flag.
		cond := w & 15; if cond > 1 do return false
		flag_access = true
		local_get(
			&gen,
			FLAGS,
		); const32(&gen, 30); emit(&gen, 0x76); const32(&gen, 1); emit(&gen, 0x71)
		if cond == 1 do emit(&gen, 0x45)
	case w & 0x7e000000 == 0x34000000:
		read_reg(w & 31); narrow(w >> 31 != 0); emit(&gen, 0x50)
		if w & (1 << 24) != 0 do emit(&gen, 0x45)
	case:
		return false
	}
	local_set(&gen, TAKEN); return true
}
compile_loop :: proc "contextless" (slot: u32, words: []u32) -> bool {
	n := len(words)
	gen.used, body.used, module_code.used = 0, 0, 0
	read_regs, write_regs, flag_access, flag_written = 0, 0, false, false
	for w in words[:n - 1] {if !emit_instruction(w) do return false}
	if !emit_branch(words[n - 1]) || gen.used > len(gen.data) do return false
	// Two params, 35 i64 locals (32 GPRs and 3 operands), 3 i32 locals.
	code_append(&body, []u8{2, 35, 0x7e, 3, 0x7f})
	for i in u32(0) ..< 32 {if read_regs & (1 << i) != 0 {local_get(&body, 0); mem_op(&body, 0x29, 3, 8 * i); local_set(&body, i + 2)}}
	if flag_access {local_get(&body, 0); mem_op(&body, 0x28, 2, CPU_NZCV); local_set(&body, FLAGS)}
	code_append(&body, []u8{0x03, 0x40}) // loop
	code_append(&body, gen.data[:gen.used])
	local_get(&body, ITER); const32(&body, 1); emit(&body, 0x6a); local_set(&body, ITER)
	local_get(
		&body,
		TAKEN,
	); local_get(&body, ITER); local_get(&body, 1); emit(&body, 0x49); emit(&body, 0x71)
	code_append(&body, []u8{0x0d, 0, 0x0b}) // br_if loop; end
	for i in u32(0) ..< 32 {if write_regs & (1 << i) != 0 {local_get(&body, 0); local_get(&body, i + 2); mem_op(&body, 0x37, 3, 8 * i)}}
	if flag_written {local_get(&body, 0); local_get(&body, FLAGS); mem_op(&body, 0x36, 2, CPU_NZCV)}
	local_get(
		&body,
		ITER,
	); const32(&body, 1); emit(&body, 0x74); local_get(&body, TAKEN); emit(&body, 0x72); emit(&body, 0x0b)
	if body.used > len(body.data) do return false
	code_append(
		&module_code,
		[]u8 {
			0,
			97,
			115,
			109,
			1,
			0,
			0,
			0,
			1,
			7,
			1,
			0x60,
			2,
			0x7f,
			0x7f,
			1,
			0x7f,
			2,
			15,
			1,
			3,
			'e',
			'n',
			'v',
			6,
			'm',
			'e',
			'm',
			'o',
			'r',
			'y',
			2,
			0,
			1,
			3,
			2,
			1,
			0,
			7,
			7,
			1,
			3,
			'r',
			'u',
			'n',
			0,
			0,
			10,
		},
	)
	leb_size := 1 if body.used < 128 else 2
	uleb(
		&module_code,
		u32(1 + leb_size + body.used),
	); emit(&module_code, 1); uleb(&module_code, u32(body.used))
	code_append(&module_code, body.data[:body.used])
	return(
		module_code.used <= len(module_code.data) &&
		install_loop(slot, &module_code.data[0], u32(module_code.used)) \
	)
}
Compiled_Loop :: struct {
	start, length, visits: u32,
	compiled, rejected:    bool,
	words:                 [LOOP_WORDS]u32,
}
compiled_slots: [256]Compiled_Loop
run_compiled_loop :: proc "contextless" (c: Loop_Context, n, at: u32) -> (u64, bool) {
	if n < 2 do return 0, false
	slot := ((at >> 2) ~ (at >> 12) ~ (n * 29)) % len(compiled_slots)
	entry := &compiled_slots[slot]
	if entry.start != at || entry.length != n {entry^ = {
			start  = at,
			length = n,
		}}
	if entry.rejected do return 0, false
	if !entry.compiled {
		entry.visits += 1
		if entry.visits < 8 do return 0, false
		for i in u32(0) ..< n {entry.words[i] = get_u32(at + 4 * i)}
		if !compile_loop(slot, entry.words[:n]) {entry.rejected = true; return 0, false}
		entry.compiled = true; compiled_modules += 1
	} else {
		// kwemu may have changed a writable alias without entering Odin.
		// Compare the actual executable bytes before each compiled call.
		for i in u32(0) ..< n {if entry.words[i] != get_u32(at + 4 * i) {entry^ = {}; return 0, false}}
	}
	result := execute_loop(slot, c.regs, u32(c.fuel / u64(n)))
	times := u64(result >> 1); compiled_instructions += times * u64(n)
	return times, result & 1 == 0
}
