// A64 scalar numeric conversions. Round an integer significand once at the
// target precision, including directed rounding at representational limits.
package linux_host
import "base:intrinsics"
rounded_shift :: proc "contextless" (
	v: u64,
	shift: i32,
	mode: u32,
	negative: bool,
) -> (
	value: u64,
	inexact: bool,
) {
	if shift <= 0 do return v << u32(-shift), false
	s := u32(shift)
	kept := v >> s if s < 64 else u64(0)
	rem := v & ones(s) if s < 64 else v
	if rem == 0 do return kept, false
	increment := (mode == 1 && !negative) || (mode == 2 && negative)
	if (mode == 0 || mode == 4) && s <= 64 {
		half := u64(1) << (s - 1)
		increment = rem > half || (rem == half && (mode == 4 || kept & 1 != 0))
	}
	return kept + u64(increment), true
}
pack_number :: proc "contextless" (
	v: u64,
	power: i32,
	neg: bool,
	frac, exp_bits, fpcr: u32,
) -> (
	u64,
	u32,
) {
	sign := u64(neg) << (frac + exp_bits)
	if v == 0 do return sign, 0
	bias := i32(ones(exp_bits) >> 1); mode := (fpcr >> 22) & 3
	e := 63 - i32(intrinsics.count_leading_zeros(v)) + power
	tiny := e < 1 - bias
	if tiny && fpcr & (1 << 24) != 0 do return sign, 8
	e = max(1 - bias, e)
	rounded, inexact := rounded_shift(v, e - i32(frac) - power, mode, neg)
	if rounded >= (u64(2) << frac) {rounded >>= 1; e += 1}
	if e > bias {
		inf := ones(exp_bits) << frac
		use_inf := mode == 0 || (mode == 1 && !neg) || (mode == 2 && neg)
		return sign | (inf if use_inf else inf - 1), 20
	}
	encoded := u64(e + bias) if rounded >= (u64(1) << frac) else u64(0)
	flags := u32(16) if inexact else 0
	if tiny && inexact do flags |= 8
	return sign | (encoded << frac) | (rounded & ones(frac)), flags
}
convert_step :: proc "contextless" (w, regs: u32) -> bool {
	rd, rn := w & 31, (w >> 5) & 31
	simd_round := w & 0xdf3fec00 == 0x5e21a800 || w & 0xdfbffc00 == 0x5e21c800
	simd_fixed_in := w & 0xdf80fc00 == 0x5f00e400
	simd_fixed_out := w & 0xdf80fc00 == 0x5f00fc00
	simd_fixed := simd_fixed_in || simd_fixed_out
	imm := (w >> 16) & 127
	typ := (w >> 22) & 3
	if simd_fixed {
		if imm < 32 do return false
		typ = u32(imm >= 64)
	}
	if simd_round do typ &= 1
	if typ > 1 do return false
	frac := u32(52) if typ == 1 else 23
	eb := u32(11) if typ == 1 else 8
	fpcr := get_u32(regs + 268); result: u64; flags: u32
	raw := read_u64(vector_register(regs, rn)) & ones(1 + frac + eb)
	magnitude := raw & ones(frac + eb); negative := raw >> (frac + eb) != 0
	exponent := magnitude >> frac; mant := magnitude & ones(frac)
	denormal := exponent == 0 && mant != 0
	if denormal && fpcr & (1 << 24) != 0 {mant = 0; flags |= 128}
	power := i32(max(exponent, 1)) - i32(ones(eb) >> 1) - i32(frac)
	fixed_in := w & 0x7f3e0000 == 0x1e020000
	fixed_out := w & 0x7f3e0000 == 0x1e180000
	scaled := i32(64 - ((w >> 10) & 63))
	if simd_fixed do scaled = i32(2 * (frac + eb + 1) - imm)
	if (fixed_in || fixed_out) && w >> 31 == 0 && scaled > 32 do return false
	switch {
	case simd_fixed_in || fixed_in || w & 0x7f3efc00 == 0x1e220000 || w & 0xdfbffc00 == 0x5e21d800:
		simd := w & (1 << 30) != 0
		value := raw if simd else gpr(regs, rn)
		width := (frac + eb + 1) if simd else u32(64) if w >> 31 != 0 else 32
		unsigned := w & (1 << 29) != 0 if simd else w & (1 << 16) != 0
		value &= ones(width)
		neg := !unsigned && value >> (width - 1) != 0
		if neg do value = (0 - value) & ones(width)
		result, flags = pack_number(
			value,
			-scaled if fixed_in || simd_fixed_in else 0,
			neg,
			frac,
			eb,
			fpcr,
		)
	case w & 0xfffffc00 == 0x1e624000 || w & 0xfffffc00 == 0x1e22c000:
		f := u32(23) if typ == 1 else u32(52); b := u32(8) if typ == 1 else u32(11)
		sign := u64(negative) << (f + b)
		if exponent == ones(eb) {
			result = sign | (ones(b) << f)
			if mant != 0 {
				if mant & (u64(1) << (frac - 1)) == 0 do flags |= 1
				if fpcr & (1 << 25) !=
				   0 {result = ones(b) << f} else {result |= (mant >> (frac - f)) if f < frac else (mant << (f - frac))}
				result |= u64(1) << (f - 1)
			}
		} else {
			if exponent != 0 do mant |= u64(1) << frac
			fl: u32; result, fl = pack_number(mant, power, negative, f, b, fpcr); flags |= fl
		}
	case simd_fixed_out ||
	     simd_round ||
	     fixed_out ||
	     w & 0x7f26fc00 == 0x1e200000 ||
	     w & 0x7f3efc00 == 0x1e240000:
		// FCVT[NPMZA]{S,U}
		round := (w >> 19) & 3
		if fixed_out || simd_fixed_out do power += scaled
		if w & (1 << 18) != 0 do round = 4
		width := u32(64) if w >> 31 != 0 else 32
		unsigned := w & (1 << 16) != 0
		if simd_round {
			round = ((w >> 23) & 1) | ((w >> 11) & 2)
			if w & (1 << 14) != 0 do round = 4
			width = frac + eb + 1; unsigned = w & (1 << 29) != 0
		}
		if simd_fixed_out {round = 3; width = frac + eb + 1; unsigned = w & (1 << 29) != 0}
		limit := ones(width) if unsigned else u64(1) << (width - 1)
		if !unsigned && !negative do limit -= 1
		if unsigned && negative do limit = 0
		invalid := exponent == ones(eb)
		valid_bits := false
		if invalid {result = 0 if mant != 0 else limit} else {
			if exponent != 0 do mant |= u64(1) << frac
			if power >= 0 {
				if power >= 64 ||
				   mant >
					   (limit >>
							   u32(
								   power,
							   )) {invalid = true; result = limit} else {result = mant << u32(power)}
			} else {
				result, valid_bits = rounded_shift(mant, -power, round, negative)
				if result > limit {invalid = true; result = limit}
			}
		}
		if invalid do flags |= 1
		else if valid_bits do flags |= 16
		if negative do result = 0 - result
		if simd_fixed_out ||
		   simd_round {vector_write(regs, rd, {result & ones(width), 0})} else {set_gpr(regs, rd, result & ones(width))}
		put_u32(regs + 272, get_u32(regs + 272) | flags)
		return true
	case w & 0xffbc7c00 == 0x1e244000:
		// FRINT[NPMZAXI]
		operation := (w >> 15) & 7
		if operation == 5 do return false
		round := operation if operation < 5 else (fpcr >> 22) & 3
		if exponent == ones(eb) {
			result = raw
			if mant != 0 {
				if mant & (u64(1) << (frac - 1)) == 0 do flags |= 1
				if fpcr & (1 << 25) != 0 do result = ones(eb) << frac
				result |= u64(1) << (frac - 1)
			}
		} else if power >= 0 {result = raw} else {
			if exponent != 0 do mant |= u64(1) << frac
			v, inexact := rounded_shift(mant, -power, round, negative)
			result, _ = pack_number(v, 0, negative, frac, eb, fpcr)
			if operation == 6 && inexact do flags |= 16
		}
	case w & 0xffbffc00 == 0x1e21c000:
		result, flags = sqrt_number(raw, frac, eb, fpcr)
	case w & 0xff3e7c00 == 0x1e204000:
		switch (w >> 15) & 3 {
		case 0:
			result = raw
		case 1:
			result = magnitude
		case 2:
			result = raw ~ (u64(1) << (frac + eb))
		case:
			return false
		}
		flags = 0
	case:
		return false
	}
	vector_write(regs, rd, {result, 0}); put_u32(regs + 272, get_u32(regs + 272) | flags)
	return true
}

// Integer square root with three extra bits and a sticky remainder. The
// radicand's bit pairs are read from its significand without a 128-bit shift.
sqrt_number :: proc "contextless" (raw: u64, frac, eb, fpcr: u32) -> (u64, u32) {
	sign := u64(1) << (frac + eb); exp_max := ones(eb); bias := i32(exp_max >> 1)
	exp := (raw >> frac) & exp_max; m := raw & ones(frac); quiet := u64(1) << (frac - 1)
	nan := (exp_max << frac) | quiet
	if exp == exp_max && m != 0 {
		flags := u32(m & quiet == 0)
		return nan if fpcr & (1 << 25) != 0 else raw | quiet, flags
	}
	if exp == 0 && m == 0 do return raw, 0
	if exp == 0 && fpcr & (1 << 24) != 0 do return raw & sign, 128
	if raw & sign != 0 do return nan, 1
	if exp == exp_max do return raw, 0
	e := i32(exp) - bias
	if exp == 0 {
		e = 1 - bias; for m < u64(1) << frac {m <<= 1; e -= 1}
	} else {m |= u64(1) << frac}
	if e & 1 != 0 {m <<= 1; e -= 1}
	root, rem: u64
	for i := i32(frac) + 3; i >= 0; i -= 1 {
		bit := i * 2 - i32(frac) - 6
		pair := m >> u32(bit) if bit >= 0 else m << 1 if bit == -1 else 0
		rem = rem << 2 | (pair & 3)
		trial := root << 2 | 1; root <<= 1
		if rem >= trial {rem -= trial; root += 1}
	}
	return pack_number(root | u64(rem != 0), e / 2 - i32(frac) - 3, false, frac, eb, fpcr)
}
