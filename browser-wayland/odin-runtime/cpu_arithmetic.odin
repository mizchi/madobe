// Less frequent integer opcode groups and the task-local system registers.
package linux_host
import "base:intrinsics"

high_product :: proc "contextless" (a, b: u64) -> u64 {
	// Four 32-bit limbs avoid a runtime-library call on wasm32.
	a0, a1 := u64(u32(a)), a >> 32
	b0, b1 := u64(u32(b)), b >> 32
	middle := a1 * b0 + ((a0 * b0) >> 32)
	return a1 * b1 + (middle >> 32) + ((u64(u32(middle)) + a0 * b1) >> 32)
}

arithmetic_step :: proc "contextless" (w, regs, width: u32, mask: u64) -> bool {
	rd, rn, rm := w & 31, (w >> 5) & 31, (w >> 16) & 31
	a, b := gpr(regs, rn) & mask, gpr(regs, rm) & mask
	value: u64
	switch {
	case w & 0x1fe00000 == 0x0b200000:
		// ADD/SUB with an extended register
		shift, option := (w >> 10) & 7, (w >> 13) & 7
		if shift > 4 do return false
		bits := u32(8) << (option & 3)
		b = sign_extend(b, bits) if option & 4 != 0 else b & ones(bits)
		add_sub(regs, w, gpr(regs, rn, true) & mask, (b << shift) & mask, mask, width, true)
		return true
	case w & 0x3fe00410 == 0x3a400000:
		// CCMP / CCMN
		if condition(get_u32(regs + CPU_NZCV), (w >> 12) & 15) {
			operand := u64(rm) if w & (1 << 11) != 0 else b
			add_sub(regs, w | 31, a, operand, mask, width, false)
		} else {
			put_u32(regs + CPU_NZCV, (w & 15) << 28)
		}
		return true
	case w & 0x1fe0fc00 == 0x1a000000:
		// ADC, SBC and their flag-setting forms
		if w & (1 << 30) != 0 do b = (~b) & mask
		carry_in := u64((get_u32(regs + CPU_NZCV) >> 29) & 1)
		sum := (a + b) & mask
		value = (sum + carry_in) & mask
		if w & (1 << 29) != 0 {
			sign := u64(1) << (width - 1)
			flags :=
				u32(value & sign != 0) << 31 |
				u32(value == 0) << 30 |
				u32(sum < a || value < sum) << 29 |
				u32((~(a ~ b) & (a ~ value) & sign) != 0) << 28
			put_u32(regs + CPU_NZCV, flags)
		}
	case w & 0x7fe00000 == 0x1ac00000:
		// two-source shifts, rotations, division
		op := (w >> 10) & 63
		switch op {
		case 2:
			value = a / b if b != 0 else 0
		case 3:
			dividend, divisor := i64(sign_extend(a, width)), i64(sign_extend(b, width))
			if divisor ==
			   0 {value = 0} else if dividend == min(i64) && divisor == -1 {value = u64(dividend)} else {value = u64(dividend / divisor)}
		case 8, 9, 10, 11:
			value = shift_reg(a, op - 8, u32(b) & (width - 1), width)
		case:
			return false
		}
	case w & 0x7fff0000 == 0x5ac00000:
		// one-source bit operations
		op := (w >> 10) & 63
		switch op {
		case 0:
			value = intrinsics.reverse_bits(a) >> (64 - width)
		case 1:
			value = (a & 0x00ff00ff00ff00ff) << 8 | (a >> 8) & 0x00ff00ff00ff00ff
		case 2:
			value =
				u64(intrinsics.byte_swap(u32(a))) | u64(intrinsics.byte_swap(u32(a >> 32))) << 32
		case 3:
			if width != 64 do return false
			value = intrinsics.byte_swap(a)
		case 4:
			value = intrinsics.count_leading_zeros(a) - u64(64 - width)
		case 5:
			value = intrinsics.count_leading_zeros(((a ~ (a << 1)) | 1) & mask) - u64(64 - width)
		case:
			return false
		}
	case w & 0xff000000 == 0x9b000000:
		op := (w >> 21) & 7
		subtract := w & (1 << 15) != 0
		switch op {
		case 1, 5:
			a = sign_extend(a, 32) if op == 1 else u64(u32(a))
			b = sign_extend(b, 32) if op == 1 else u64(u32(b))
			acc := gpr(regs, (w >> 10) & 31)
			value = acc - a * b if subtract else acc + a * b
		case 2, 6:
			if subtract do return false
			value = high_product(a, b)
			if op == 2 {
				if i64(a) < 0 do value -= b
				if i64(b) < 0 do value -= a
			}
		case:
			return false
		}
	case w & 0x7fa00000 == 0x13800000:
		// EXTR, including ROR immediate
		shift := (w >> 10) & 63
		if (w >> 22) & 1 != w >> 31 || shift >= width do return false
		value = b if shift == 0 else (b >> shift) | (a << (width - shift))
	case w & 0xffffffe0 == 0xd53bd040:
		// MRS TPIDR_EL0
		set_gpr(regs, rd, read_u64(regs + 280)); return true
	case w & 0xffffffe0 == 0xd51bd040:
		// MSR TPIDR_EL0
		write_u64(regs + 280, gpr(regs, rd)); return true
	case w & 0xffffffe0 == 0xd53b4200:
		set_gpr(regs, rd, u64(get_u32(regs + CPU_NZCV))); return true
	case w & 0xffffffe0 == 0xd51b4200:
		put_u32(regs + CPU_NZCV, u32(gpr(regs, rd)) & 0xf0000000); return true
	case:
		return false
	}
	set_gpr(regs, rd, value & mask)
	return true
}
