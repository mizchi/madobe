// AdvSIMD data movement and integer lanes. Each V register is two
// little-endian u64s in the Linux task's kw_regs, shared with kwemu.
package linux_host
import "base:intrinsics"

Vector :: [2]u64
vector_read :: proc "contextless" (regs, number: u32) -> Vector {
	p := vector_register(regs, number)
	return {read_u64(p), read_u64(p + 8)}
}
vector_write :: proc "contextless" (regs, number: u32, v: Vector) {
	p := vector_register(regs, number)
	write_u64(p, v[0]); write_u64(p + 8, v[1])
}
lane :: proc "contextless" (v: Vector, index, bits: u32) -> u64 {
	off := index * bits
	return (v[off >> 6] >> (off & 63)) & ones(bits)
}
set_lane :: proc "contextless" (v: ^Vector, index, bits: u32, x: u64) {
	off := index * bits; shift := off & 63; mask := ones(bits)
	v[off >> 6] = (v[off >> 6] &~ (mask << shift)) | ((x & mask) << shift)
}
repeat_lane :: proc "contextless" (x: u64, bits: u32) -> u64 {
	part := x & ones(bits)
	for span := bits; span < 64; span *= 2 {part |= part << span}
	return part
}
fp_immediate :: proc "contextless" (imm: u32, double: bool) -> u64 {
	exp := u64(imm >> 6) & 1
	exponent := u64(0x400) if double else u64(0x80)
	if exp != 0 do exponent = exponent - 4
	exponent |= u64(imm >> 4) & 3
	if double do return u64(imm >> 7) << 63 | exponent << 52 | u64(imm & 15) << 48
	return u64(imm >> 7) << 31 | exponent << 23 | u64(imm & 15) << 19
}
vector_step :: proc "contextless" (w, regs: u32) -> bool {
	rd, rn, rm := w & 31, (w >> 5) & 31, (w >> 16) & 31
	q, op := w & (1 << 30) != 0, w & (1 << 29) != 0
	result: Vector
	switch {
	case w & 0x9ff80400 == 0x0f000400:
		// AdvSIMD modified immediate
		if w & (1 << 11) != 0 do return false
		mode := (w >> 12) & 15
		imm := ((w >> 16) & 7) << 5 | (w >> 5) & 31
		x := u64(imm)
		switch mode {
		case 0 ..= 7:
			x = repeat_lane(x << (8 * (mode >> 1)), 32)
		case 8 ..= 11:
			x = repeat_lane(x << (8 * ((mode >> 1) & 1)), 16)
		case 12:
			x = repeat_lane((x << 8) | 0xff, 32)
		case 13:
			x = repeat_lane((x << 16) | 0xffff, 32)
		case 14:
			if op {
				x = 0
				for i := u32(0); i < 8; i += 1 {if imm & (1 << i) != 0 do x |= u64(255) << (8 * i)}
			} else {x = repeat_lane(x, 8)}
		case 15:
			if op && !q do return false
			x = fp_immediate(imm, op)
			if !op do x = repeat_lane(x, 32)
		}
		if mode < 12 && mode & 1 != 0 {
			result = vector_read(regs, rd)
			for &v in result {v = v &~ x if op else v | x}
		} else {
			if mode < 14 && op do x = ~x
			result = {x, x}
		}
	case w & 0x9fe08400 == 0x0e000400:
		// DUP, INS, UMOV and SMOV
		imm5 := (w >> 16) & 31
		size := intrinsics.count_trailing_zeros(imm5)
		if size > 3 do return false
		bits := u32(8) << size
		index := imm5 >> (size + 1)
		sub := (w >> 11) & 15
		if op {
			if !q do return false
			result = vector_read(regs, rd)
			set_lane(&result, index, bits, lane(vector_read(regs, rn), sub >> size, bits))
		} else {
			switch sub {
			case 0, 1:
				if bits == 64 && !q do return false
				x := gpr(regs, rn) if sub == 1 else lane(vector_read(regs, rn), index, bits)
				x = repeat_lane(x, bits); result = {x, x}
			case 3:
				if !q do return false
				result = vector_read(regs, rd); set_lane(&result, index, bits, gpr(regs, rn))
			case 5, 7:
				if sub == 7 && (q != (bits == 64)) do return false
				if sub == 5 && (bits == 64 || (!q && bits == 32)) do return false
				x := lane(vector_read(regs, rn), index, bits)
				if sub == 5 do x = sign_extend(x, bits)
				set_gpr(regs, rd, x if q else u64(u32(x))); return true
			case:
				return false
			}
		}
	case w & 0xbf208c00 == 0x0e000800:
		// ZIP, TRN, UZP
		kind := (w >> 12) & 7
		bits := u32(8) << ((w >> 22) & 3); count := (128 if q else 64) / bits
		if count < 2 || kind & 3 == 0 do return false
		a, b := vector_read(regs, rn), vector_read(regs, rm)
		part := kind >> 2
		for i := u32(0); i < count; i += 1 {
			idx: u32
			other: bool
			switch kind & 3 {
			case 1:
				idx = 2 * i + part; other = idx >= count; idx %= count
			case 2:
				idx = (i &~ u32(1)) + part; other = i & 1 != 0
			case 3:
				idx = (count / 2) * part + i / 2; other = i & 1 != 0
			}
			set_lane(&result, i, bits, lane(b if other else a, idx, bits))
		}
	case w & 0x9f20fc00 == 0x0e201c00:
		// AND/BIC, ORR/ORN, EOR/BSL, BIT/BIF
		a, b := vector_read(regs, rn), vector_read(regs, rm)
		result = vector_read(regs, rd)
		for &v, i in result {
			switch ((w >> 29) & 1) << 2 | ((w >> 22) & 3) {
			case 0:
				v = a[i] & b[i]
			case 1:
				v = a[i] &~ b[i]
			case 2:
				v = a[i] | b[i]
			case 3:
				v = a[i] | ~b[i]
			case 4:
				v = a[i] ~ b[i]
			case 5:
				v = (v & a[i]) | (~v & b[i])
			case 6:
				v = (b[i] & a[i]) | (~b[i] & v)
			case 7:
				v = (~b[i] & a[i]) | (b[i] & v)
			}
		}
	case w & 0xbf3ffc00 == 0x0e205800:
		// CNT bytes
		if (w >> 22) & 3 != 0 do return false
		a := vector_read(regs, rn)
		for i := u32(0);
		    i < (16 if q else 8);
		    i += 1 {set_lane(&result, i, 8, intrinsics.count_ones(lane(a, i, 8)))}
	case w & 0x9f200400 == 0x0e200400:
		kind := (w >> 11) & 31; bits := u32(8) << ((w >> 22) & 3)
		if bits == 64 && (!q || kind == 12 || kind == 13) do return false
		switch kind {case 1, 5, 6, 7, 12, 13, 16, 17:; case:
			return false}
		av, bv := vector_read(regs, rn), vector_read(regs, rm)
		sat := false; mask := ones(bits); sign := u64(1) << (bits - 1)
		for i := u32(0); i < (128 if q else 64) / bits; i += 1 {
			a, b := lane(av, i, bits), lane(bv, i, bits)
			signed_a, signed_b := i64(sign_extend(a, bits)), i64(sign_extend(b, bits))
			x: u64
			switch kind {
			case 1, 5:
				// SQADD, UQADD, SQSUB, UQSUB
				sub := kind == 5
				x = ((a - b) if sub else (a + b)) & mask
				if op {
					if sub && a < b {x = 0; sat = true}
					if !sub && x < a {x = mask; sat = true}
				} else {
					flipped := ((a ~ b) & (a ~ x)) if sub else (~(a ~ b) & (a ~ x))
					if flipped & sign != 0 {x = sign if a & sign != 0 else sign - 1; sat = true}
				}
			case 6:
				x = mask if (a > b if op else signed_a > signed_b) else 0
			case 7:
				x = mask if (a >= b if op else signed_a >= signed_b) else 0
			case 12:
				x = max(a, b) if op else u64(max(signed_a, signed_b))
			case 13:
				x = min(a, b) if op else u64(min(signed_a, signed_b))
			case 16:
				x = a - b if op else a + b
			case 17:
				x = mask if (a == b if op else a & b != 0) else 0
			}
			set_lane(&result, i, bits, x)
		}
		if sat do put_u32(regs + 272, get_u32(regs + 272) | (1 << 27))
	case w & 0xfffffc00 == 0x1e260000 || w & 0xfffffc00 == 0x9e660000:
		// FMOV W,S or X,D
		x := read_u64(vector_register(regs, rn))
		set_gpr(regs, rd, x if w >> 31 != 0 else u64(u32(x))); return true
	case w & 0xfffffc00 == 0x1e270000 || w & 0xfffffc00 == 0x9e670000:
		// FMOV S,W or D,X
		x := gpr(regs, rn); result = {x if w >> 31 != 0 else u64(u32(x)), 0}
	case:
		return false
	}
	if !q do result[1] = 0
	vector_write(regs, rd, result); return true
}
