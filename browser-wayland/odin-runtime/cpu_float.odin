// Scalar IEEE-754 operations on normal binary32 and binary64 values. Retain
// guard, round and sticky bits until the selected ARM rounding mode is applied.
// Exceptional operands and results outside the normal exponent range are left
// to kwemu before changing any register or the cumulative exception flags.
package linux_host

shift_sticky :: proc "contextless" (n: u64, by: u32) -> u64 {
	if by == 0 do return n
	if by >= 64 do return u64(n != 0)
	return n >> by | u64(n & ones(by) != 0)
}
fp_compute :: proc "contextless" (
	raw_a, raw_b: u64,
	op, frac, exp_bits, round: u32,
) -> (
	u64,
	bool,
	bool,
) {
	sign_bit := u64(1) << (frac + exp_bits)
	exp_max := i32(ones(exp_bits))
	frac_mask := ones(frac); implicit := u64(1) << frac
	a, b := raw_a & (sign_bit - 1), raw_b & (sign_bit - 1)
	an, bn := raw_a & sign_bit != 0, raw_b & sign_bit != 0
	ae, be := i32(a >> frac), i32(b >> frac)
	if ae == exp_max || be == exp_max || (ae == 0 && a != 0) || (be == 0 && b != 0) do return 0, false, false
	am, bm := (a & frac_mask) | implicit, (b & frac_mask) | implicit
	exponent: i32
	sig: u64
	neg := an != bn
	switch op {
	case 2, 3:
		// add, subtract
		if op == 3 do bn = !bn
		if a < b {a, b = b, a; ae, be = be, ae; am, bm = bm, am; an, bn = bn, an}
		if b == 0 {
			neg = an if a != 0 || an == bn else round == 2
			return a | u64(neg) * sign_bit, false, true
		}
		exponent = ae; neg = an
		big := am << 3; small := shift_sticky(bm << 3, u32(ae - be))
		sig = big + small if an == bn else big - small
		if sig == 0 do return u64(round == 2) * sign_bit, false, true
		for sig < implicit << 3 && exponent > 0 {sig <<= 1; exponent -= 1}
	case 0:
		// multiply the two significands before rounding
		if a == 0 || b == 0 do return u64(neg) * sign_bit, false, true
		exponent = ae + be - exp_max / 2
		lo, hi := am * bm, high_product(am, bm)
		shift := frac - 3
		sig = (hi << (64 - shift)) | (lo >> shift) | u64(lo & ones(shift) != 0)
	case 1:
		// restoring division, at most 55 fractional bits
		if b == 0 do return 0, false, false
		if a == 0 do return u64(neg) * sign_bit, false, true
		exponent = ae - be + exp_max / 2
		if am < bm {am <<= 1; exponent -= 1}
		rem := am - bm; sig = 1
		for _ in 0 ..< frac + 3 {
			rem <<= 1; sig <<= 1
			if rem >= bm {rem -= bm; sig |= 1}
		}
		sig |= u64(rem != 0)
	case:
		return 0, false, false
	}
	if sig >= implicit << 4 {sig = shift_sticky(sig, 1); exponent += 1}
	if exponent <= 0 || exponent >= exp_max do return 0, false, false
	tail := sig & 7; value := sig >> 3
	increment :=
		(tail > 4 || (tail == 4 && value & 1 != 0)) if round == 0 else (tail != 0 && ((round == 1 && !neg) || (round == 2 && neg)))
	value += u64(increment)
	if value >= implicit << 1 {value >>= 1; exponent += 1}
	if exponent >= exp_max do return 0, false, false
	return u64(neg) * sign_bit | u64(exponent) << frac | (value & frac_mask), tail != 0, true
}

floating_step :: proc "contextless" (w, regs: u32) -> bool {
	rd, rn, rm := w & 31, (w >> 5) & 31, (w >> 16) & 31
	typ := (w >> 22) & 3
	switch w & 0xffffffe0 {
	case 0xd53b4400, 0xd53b4420:
		// FPCR, FPSR
		offset := 268 if w & 32 == 0 else 272
		set_gpr(regs, rd, u64(get_u32(regs + u32(offset)))); return true
	case 0xd51b4400, 0xd51b4420:
		if w & 32 ==
		   0 {put_u32(regs + 268, u32(gpr(regs, rd)) & 0x07c00000)} else {put_u32(regs + 272, u32(gpr(regs, rd)) & 0x0800009f)}
		return true
	}
	// FABD (scalar and vector) computes the rounded difference first.
	if w & 0x8fa0fc00 == 0x0ea0d400 && w & (1 << 29) != 0 {
		scalar := w & (1 << 28) != 0; q := w & (1 << 30) != 0; double := w & (1 << 22) != 0
		bits := u32(64) if double else 32
		count := u32(1) if scalar else (128 if q else 64) / bits
		if (!scalar && double && !q) || (scalar && !q) do return false
		a, b := vector_read(regs, rn), vector_read(regs, rm)
		result: Vector; flags: u32
		for i in u32(0) ..< count {
			v, inexact, ok := fp_compute(
				lane(a, i, bits),
				lane(b, i, bits),
				3,
				52 if double else 23,
				11 if double else 8,
				(get_u32(regs + 268) >> 22) & 3,
			)
			if !ok do return false
			set_lane(&result, i, bits, v & ones(bits - 1)); if inexact do flags |= 16
		}
		vector_write(regs, rd, result); put_u32(regs + 272, get_u32(regs + 272) | flags)
		return true
	}
	if typ > 1 || w & 0xff200000 != 0x1e200000 do return false
	frac := u32(52) if typ == 1 else u32(23)
	exp_bits := u32(11) if typ == 1 else u32(8)
	width := 1 + exp_bits + frac; mask := ones(width)
	sign_bit := u64(1) << (width - 1)
	a, b := read_u64(vector_register(regs, rn)) & mask, read_u64(vector_register(regs, rm)) & mask
	value: u64
	switch {
	case w & 0xff20cc00 == 0x1e200800 || w & 0xff20fc00 == 0x1e208800:
		// FMUL FDIV FADD FSUB
		x, inexact, ok := fp_compute(
			a,
			b,
			(w >> 12) & 3,
			frac,
			exp_bits,
			(get_u32(regs + 268) >> 22) & 3,
		)
		if !ok do return false
		if inexact do put_u32(regs + 272, get_u32(regs + 272) | 16)
		value = x
		if w & (1 << 15) != 0 do value ~= sign_bit // FNMUL negates the rounded product.
	case w & 0xff20cc00 == 0x1e204800:
		// FMAX/FMIN, FMAXNM/FMINNM
		min_op := w & (1 << 12) != 0; numeric := w & (1 << 13) != 0
		inf := ones(exp_bits) << frac; quiet := u64(1) << (frac - 1)
		na, nb := a &~ sign_bit > inf, b &~ sign_bit > inf
		if na || nb {
			sa, sb := na && a & quiet == 0, nb && b & quiet == 0
			if numeric && !(sa || sb) && na != nb {value = b if na else a} else {
				value = a if sa || (!sb && na) else b
				value |= quiet
				if get_u32(regs + 268) & (1 << 25) != 0 do value = inf | quiet
				if sa || sb do put_u32(regs + 272, get_u32(regs + 272) | 1)
			}
		} else {
			if get_u32(regs + 268) & (1 << 24) != 0 &&
			   ((a &~ sign_bit != 0 && a & inf == 0) ||
					   (b &~ sign_bit != 0 && b & inf == 0)) {return false}
			ka := (~a & mask) if a & sign_bit != 0 else a | sign_bit
			kb := (~b & mask) if b & sign_bit != 0 else b | sign_bit
			value = a if (ka < kb) == min_op else b
		}
	case w & 0xff20fc07 == 0x1e202000 || w & 0xff200c00 == 0x1e200400:
		conditional := w & (1 << 10) != 0
		if conditional && !condition(get_u32(regs + CPU_NZCV), (w >> 12) & 15) {
			put_u32(regs + CPU_NZCV, (w & 15) << 28); return true
		}
		// FCMP / FCMPE
		if !conditional && w & 8 != 0 {
			if rm != 0 do return false
			b = 0
		}
		exponent := ones(exp_bits) << frac; fraction := ones(frac)
		nan_a := a & exponent == exponent && a & fraction != 0
		nan_b := b & exponent == exponent && b & fraction != 0
		flags := u32(0x6)
		if nan_a || nan_b {
			quiet := u64(1) << (frac - 1)
			if w & 16 != 0 || (nan_a && a & quiet == 0) || (nan_b && b & quiet == 0) do put_u32(regs + 272, get_u32(regs + 272) | 1)
			flags = 3
		} else if a != b && ((a | b) &~ sign_bit) != 0 {
			// Defer flush-to-zero handling for a subnormal operand.
			if get_u32(regs + 268) & (1 << 24) != 0 && ((a & exponent == 0 && a & fraction != 0) || (b & exponent == 0 && b & fraction != 0)) do return false
			ka := (~a & mask) if a & sign_bit != 0 else a | sign_bit
			kb := (~b & mask) if b & sign_bit != 0 else b | sign_bit
			flags = 8 if ka < kb else 2
		}
		put_u32(regs + CPU_NZCV, flags << 28); return true
	case w & 0xff200c00 == 0x1e200c00:
		// FCSEL
		value = a if condition(get_u32(regs + CPU_NZCV), (w >> 12) & 15) else b
	case w & 0xff201fe0 == 0x1e201000:
		// FMOV immediate
		value = fp_immediate((w >> 13) & 255, typ == 1)
	case:
		return false
	}
	vector_write(regs, rd, {value, 0}); return true
}
