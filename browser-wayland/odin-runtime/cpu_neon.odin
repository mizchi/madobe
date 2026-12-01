// AdvSIMD transforms used by musl, the static Odin guest and Wayland clients.
package linux_host
import "base:intrinsics"
neon_step :: proc "contextless" (w, regs: u32) -> bool {
	rd, rn, rm := w & 31, (w >> 5) & 31, (w >> 16) & 31
	size := (w >> 22) & 3; bits := u32(8) << size
	q, u := w & (1 << 30) != 0, w & (1 << 29) != 0
	active := u32(128) if q else 64
	a := vector_read(regs, rn)
	out: Vector
	switch {
	case w & 0xbfe08c00 == 0x0e000000:
		// TBL/TBX concatenate one to four full source registers.
		count := 1 + ((w >> 13) & 3)
		indices := vector_read(regs, rm)
		dest := vector_read(regs, rd)
		extend := w & (1 << 12) != 0
		for i in u32(0) ..< active / 8 {
			idx := u32(lane(indices, i, 8))
			v: u64
			if idx <
			   count *
				   16 {v = lane(vector_read(regs, (rn + idx / 16) & 31), idx % 16, 8)} else if extend {v = lane(dest, i, 8)}
			set_lane(&out, i, 8, v)
		}
	case w & 0xbfe08400 == 0x2e000000:
		// EXT: concatenate Vn:Vm and take a byte window
		position := (w >> 11) & 15; width := active / 8
		if position >= width do return false
		b := vector_read(regs, rm)
		for i in u32(0) ..< width {j := position + i; set_lane(&out, i, 8, lane(a if j < width else b, j % width, 8))}
	case w & 0xbf3ffc00 == 0x0e212800:
		// XTN / XTN2
		if size == 3 do return false
		if q do out[0] = vector_read(regs, rd)[0]
		off := 64 / bits if q else 0
		for i in u32(0) ..< 64 / bits {set_lane(&out, off + i, bits, lane(a, i, bits * 2))}
	case w & 0x9f3ffc00 == 0x0e200800 || w & 0xbf3ffc00 == 0x0e201800:
		// REV64/32/16
		block := u32(16) if w & (1 << 12) != 0 else 32 if u else 64
		if bits >= block do return false
		group := block / bits
		for i in u32(0) ..< active / bits {set_lane(&out, i, bits, lane(a, i ~ (group - 1), bits))}
	case w & 0xbffffc00 == 0x2e205800:
		// NOT
		out = {~a[0], ~a[1] if q else 0}
	case w & 0xbf3ffc00 == 0x0e31b800 || w & 0x9f3efc00 == 0x0e30a800:
		// ADDV / S{MIN,MAX}V / U{MIN,MAX}V
		if bits == 64 || (bits == 32 && !q) do return false
		v := lane(a, 0, bits)
		for i in u32(1) ..< active / bits {
			x := lane(a, i, bits)
			if w & (1 << 12) != 0 {v += x} else {
				small := x < v if u else i64(sign_extend(x, bits)) < i64(sign_extend(v, bits))
				if small == (w & (1 << 16) != 0) do v = x
			}
		}
		out[0] = v & ones(bits)
	case w & 0xfffffc00 == 0x5ef1b800:
		out[0] = a[0] + a[1] // ADDP D,Vn.2D
	case w & 0x9f20f400 == 0x0e20a400 || w & 0xbf20fc00 == 0x0e20bc00:
		// MAXP/MINP/ADDP
		add := w & (1 << 12) != 0
		if bits == 64 && (!q || !add) do return false
		b := vector_read(regs, rm); count := active / bits
		for i in u32(0) ..< count {
			source := a if i < count / 2 else b
			j := (2 * i) % count; x, y := lane(source, j, bits), lane(source, j + 1, bits)
			val := x + y
			if !add {
				less := x < y if u else i64(sign_extend(x, bits)) < i64(sign_extend(y, bits))
				val = x if less == (w & (1 << 11) != 0) else y
			}
			set_lane(&out, i, bits, val)
		}
	case w & 0x8f3ffc00 == 0x0e20b800:
		// NEG / ABS, scalar D or vector
		scalar := w & (1 << 28) != 0
		if (scalar && (!q || bits != 64)) || (!scalar && bits == 64 && !q) do return false
		count := u32(1) if scalar else active / bits
		for i in u32(0) ..< count {
			x := lane(a, i, bits)
			set_lane(&out, i, bits, 0 - x if u || x >> (bits - 1) != 0 else x)
		}
	case w & 0xbf3ffc00 == 0x0e209800:
		// CMEQ #0
		if bits == 64 && !q do return false
		for i in u32(0) ..< active / bits {if lane(a, i, bits) == 0 do set_lane(&out, i, bits, ones(bits))}
	case w & 0x8f800400 == 0x0f000400 && w & (1 << 28) == 0 || w & 0xdf800400 == 0x5f000400:
		// Immediate shifts. Scalar encodings operate on D; SSHLL/USHLL widen
		// either the low or the high 64-bit source half into a full vector.
		scalar := w & (1 << 28) != 0
		imm := (w >> 16) & 127
		if imm < 8 do return false
		b := u32(1) << (31 - intrinsics.count_leading_zeros(imm))
		kind := (w >> 11) & 31
		if kind == 20 && !scalar {
			if b == 64 do return false
			first := 64 / b if q else 0
			for i in u32(0) ..< 64 / b {
				v := lane(a, first + i, b)
				if !u do v = sign_extend(v, b)
				set_lane(&out, i, 2 * b, v << (imm - b))
			}
		} else if kind >= 16 && kind <= 19 {
			if b == 64 || (scalar && kind < 18 && !u) do return false
			source_bits := b * 2
			shift := source_bits - imm
			signed_input := !u || kind < 18
			saturated := kind >= 18 || u
			unsigned_dest := u
			offset := 64 / b if q && !scalar else 0
			if offset != 0 do out[0] = vector_read(regs, rd)[0]
			count := u32(1) if scalar else 64 / b
			clipped := false
			for i in u32(0) ..< count {
				x := lane(a, i, source_bits)
				shifted :=
					u64(i64(sign_extend(x, source_bits)) >> shift) if signed_input else x >> shift
				if kind & 1 != 0 do shifted += (x >> (shift - 1)) & 1
				if saturated {
					upper := ones(b) if unsigned_dest else ones(b - 1)
					if signed_input && i64(shifted) < 0 {
						lower := i64(0) if unsigned_dest else -(i64(1) << (b - 1))
						if i64(shifted) < lower {clipped = true; shifted = u64(lower)}
					} else if shifted > upper {clipped = true; shifted = upper}
				}
				set_lane(&out, offset + i, b, shifted)
			}
			if clipped do put_u32(regs + 272, get_u32(regs + 272) | (1 << 27))
		} else {
			if kind != 0 && kind != 2 && kind != 4 && kind != 6 && kind != 8 && kind != 10 do return false
			if (scalar && b != 64) || (!scalar && b == 64 && !q) || (kind == 8 && !u) do return false
			dest := vector_read(regs, rd); count := u32(1) if scalar else active / b
			for i in u32(0) ..< count {
				x := lane(a, i, b); r: u64
				if kind == 10 {
					shift := imm - b; r = x << shift
					if u do r |= lane(dest, i, b) & ones(shift)
				} else {
					shift := 2 * b - imm
					if u {r = 0 if shift == 64 else x >> shift} else {r = u64(i64(sign_extend(x, b)) >> min(shift, 63))}
					if kind == 4 || kind == 6 do r += (x >> (shift - 1)) & 1
					if kind == 2 || kind == 6 do r += lane(dest, i, b)
					if kind == 8 do r |= lane(dest, i, b) &~ ones(b - shift)
				}
				set_lane(&out, i, b, r)
			}
		}
	case w & 0x9f20dc00 == 0x0e204000:
		// ADDHN, RADDHN, SUBHN, RSUBHN
		if bits == 64 do return false
		b := vector_read(regs, rm); offset := 64 / bits if q else 0
		if q do out[0] = vector_read(regs, rd)[0]
		for i in u32(0) ..< 64 / bits {
			x, y := lane(a, i, bits * 2), lane(b, i, bits * 2)
			z := x - y if w & (1 << 13) != 0 else x + y
			if u do z += u64(1) << (bits - 1)
			set_lane(&out, i + offset, bits, z >> bits)
		}
	case w & 0x9f20cc00 == 0x0e200000:
		// ADDL/ADDW/SUBL/SUBW and upper-half forms
		if bits == 64 do return false
		b := vector_read(regs, rm); first := 64 / bits if q else 0
		wide := w & (1 << 12) != 0
		for i in u32(0) ..< 64 / bits {
			x := lane(a, i, 2 * bits) if wide else lane(a, i + first, bits)
			y := lane(b, i + first, bits)
			if !u {if !wide do x = sign_extend(x, bits); y = sign_extend(y, bits)}
			set_lane(&out, i, 2 * bits, x - y if w & (1 << 13) != 0 else x + y)
		}
	case w & 0x9f20fc00 == 0x0e20c000 || w & 0x9f20dc00 == 0x0e208000:
		// MULL, MLAL and MLSL
		if bits == 64 do return false
		b := vector_read(regs, rm); first := 64 / bits if q else 0
		for i in u32(0) ..< 64 / bits {
			x, y := lane(a, first + i, bits), lane(b, first + i, bits)
			if !u {x, y = sign_extend(x, bits), sign_extend(y, bits)}
			v := x * y
			if w & (1 << 14) == 0 {
				accum := lane(vector_read(regs, rd), i, 2 * bits)
				v = accum - v if w & (1 << 13) != 0 else accum + v
			}
			set_lane(&out, i, 2 * bits, v)
		}
	case w & 0xfffffc00 == 0x9eaf0000:
		out = vector_read(regs, rd); out[1] = gpr(regs, rn)
	case w & 0xfffffc00 == 0x9eae0000:
		set_gpr(regs, rd, a[1]); return true
	case:
		return false
	}
	vector_write(regs, rd, out)
	return true
}
