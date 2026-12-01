// A64 floating-point operations on raw binary32 and binary64 encodings.
package linux_host
import "base:intrinsics"

fp_input :: proc "contextless" (x, sign: u64, frac, fpcr: u32, flags: ^u32) -> u64 {
	mag := x & (sign - 1)
	if fpcr & (1 << 24) != 0 && mag != 0 && mag < u64(1) << frac {
		flags^ |= 128 // IDC
		return x & sign
	}
	return x
}

// Arm selects the first signalling NaN, otherwise the first quiet NaN.
fp_nan :: proc "contextless" (
	inputs: [3]u64,
	sign, inf, quiet: u64,
	fpcr: u32,
	flags: ^u32,
) -> u64 {
	first: u64
	for x in inputs {
		if x & (sign - 1) <= inf do continue
		if first == 0 do first = x
		if x & quiet == 0 {first = x; flags^ |= 1; break}
	}
	return inf | quiet if fpcr & (1 << 25) != 0 else first | quiet
}

fp_significand :: proc "contextless" (bits: u64, frac: u32) -> (u64, i32) {
	exp := i32(bits >> frac)
	if exp != 0 do return (bits & ones(frac)) | (u64(1) << frac), exp
	if bits == 0 do return 0, 0
	shift := u32(intrinsics.count_leading_zeros(bits)) - (63 - frac)
	return bits << shift, 1 - i32(shift)
}


shift_sticky :: proc "contextless" (n: u64, by: u32) -> u64 {
	if by == 0 do return n
	if by >= 64 do return u64(n != 0)
	return n >> by | u64(n & ones(by) != 0)
}
fp_compute :: proc "contextless" (raw_a, raw_b: u64, op, frac, exp_bits, fpcr: u32) -> (u64, u32) {
	sign_bit := u64(1) << (frac + exp_bits)
	exp_max := i32(ones(exp_bits)); implicit := u64(1) << frac; inf := ones(exp_bits) << frac
	flags: u32
	x := fp_input(raw_a, sign_bit, frac, fpcr, &flags)
	y := fp_input(raw_b, sign_bit, frac, fpcr, &flags)
	a, b := x & (sign_bit - 1), y & (sign_bit - 1)
	an, bn := x & sign_bit != 0, y & sign_bit != 0
	quiet := implicit >> 1
	if a > inf ||
	   b >
		   inf {value := fp_nan({x, y, 0}, sign_bit, inf, quiet, fpcr, &flags); return value, flags}
	neg := an != bn
	if a == inf || b == inf || (op == 1 && b == 0) {
		invalid :=
			((op == 2 || op == 3) && a == inf && b == inf && (neg != (op == 3))) ||
			(op == 0 && (a == 0 || b == 0)) ||
			(op == 1 && ((a == inf && b == inf) || (a == 0 && b == 0)))
		if invalid do return inf | quiet, flags | 1
		if op == 2 || op == 3 do return x if a == inf else (y ~ sign_bit if op == 3 else y), flags
		signed_zero := u64(neg) * sign_bit
		if op == 1 && b == inf do return signed_zero, flags
		if op == 1 && b == 0 && a != inf do flags |= 2
		return signed_zero | inf, flags
	}
	am, ae := fp_significand(a, frac); bm, be := fp_significand(b, frac)
	round := (fpcr >> 22) & 3
	exponent: i32
	sig: u64
	switch op {
	case 2, 3:
		// add, subtract
		if op == 3 do bn = !bn
		if a < b {a, b = b, a; ae, be = be, ae; am, bm = bm, am; an, bn = bn, an}
		if b == 0 {
			neg = an if a != 0 || an == bn else round == 2
			return a | u64(neg) * sign_bit, flags
		}
		exponent = ae; neg = an
		big := am << 3; small := shift_sticky(bm << 3, u32(ae - be))
		sig = big + small if an == bn else big - small
		if sig == 0 do return u64(round == 2) * sign_bit, flags
		for sig < implicit << 3 {sig <<= 1; exponent -= 1}
	case 0:
		// multiply the two significands before rounding
		if a == 0 || b == 0 do return u64(neg) * sign_bit, flags
		exponent = ae + be - exp_max / 2
		lo, hi := am * bm, high_product(am, bm)
		shift := frac - 3
		sig = (hi << (64 - shift)) | (lo >> shift) | u64(lo & ones(shift) != 0)
	case 1:
		// restoring division, at most 55 fractional bits
		if a == 0 do return u64(neg) * sign_bit, flags
		exponent = ae - be + exp_max / 2
		if am < bm {am <<= 1; exponent -= 1}
		rem := am - bm; sig = 1
		for _ in 0 ..< frac + 3 {
			rem <<= 1; sig <<= 1
			if rem >= bm {rem -= bm; sig |= 1}
		}
		sig |= u64(rem != 0)
	case:
		return 0, flags
	}
	value, round_flags := pack_number(
		sig,
		exponent - exp_max / 2 - i32(frac) - 3,
		neg,
		frac,
		exp_bits,
		fpcr,
	)
	return value, flags | round_flags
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
			v, raised := fp_compute(
				lane(a, i, bits),
				lane(b, i, bits),
				3,
				52 if double else 23,
				11 if double else 8,
				get_u32(regs + 268),
			)
			set_lane(&result, i, bits, v & ones(bits - 1)); flags |= raised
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
		x, raised := fp_compute(a, b, (w >> 12) & 3, frac, exp_bits, get_u32(regs + 268))
		put_u32(regs + 272, get_u32(regs + 272) | raised)
		value = x
		if w & (1 << 15) != 0 do value ~= sign_bit // FNMUL negates the rounded product.
	case w & 0xff20cc00 == 0x1e204800:
		// FMAX/FMIN, FMAXNM/FMINNM
		min_op := w & (1 << 12) != 0; numeric := w & (1 << 13) != 0
		inf := ones(exp_bits) << frac; quiet := u64(1) << (frac - 1)
		input_flags: u32
		a = fp_input(a, sign_bit, frac, get_u32(regs + 268), &input_flags)
		b = fp_input(b, sign_bit, frac, get_u32(regs + 268), &input_flags)
		put_u32(regs + 272, get_u32(regs + 272) | input_flags)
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
		input_flags: u32
		a = fp_input(a, sign_bit, frac, get_u32(regs + 268), &input_flags)
		b = fp_input(b, sign_bit, frac, get_u32(regs + 268), &input_flags)
		put_u32(regs + 272, get_u32(regs + 272) | input_flags)
		exponent := ones(exp_bits) << frac; fraction := ones(frac)
		nan_a := a & exponent == exponent && a & fraction != 0
		nan_b := b & exponent == exponent && b & fraction != 0
		flags := u32(0x6)
		if nan_a || nan_b {
			quiet := u64(1) << (frac - 1)
			if w & 16 != 0 || (nan_a && a & quiet == 0) || (nan_b && b & quiet == 0) do put_u32(regs + 272, get_u32(regs + 272) | 1)
			flags = 3
		} else if a != b && ((a | b) &~ sign_bit) != 0 {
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
