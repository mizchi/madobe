// Keep the exact product and the addend at a common binary scale. Five
// guard bits beyond the 106-bit product preserve near cancellation before
// the one architectural rounding of an A64 fused multiply-add.
package linux_host
import "base:intrinsics"
Wide :: struct {
	lo, hi: u64,
}
wide_msb :: proc "contextless" (x: Wide) -> i32 {
	if x.hi != 0 do return 127 - i32(intrinsics.count_leading_zeros(x.hi))
	return 63 - i32(intrinsics.count_leading_zeros(x.lo))
}
wide_left :: proc "contextless" (x: Wide, s: u32) -> Wide {
	if s == 0 do return x
	if s >= 64 do return {0, x.lo << (s - 64)}
	return {x.lo << s, (x.hi << s) | (x.lo >> (64 - s))}
}
wide_right :: proc "contextless" (x: Wide, s: u32) -> Wide {
	if s == 0 do return x
	if s >= 128 do return {u64(x.lo | x.hi != 0), 0}
	if s >= 64 do return {shift_sticky(x.hi, s - 64) | u64(x.lo != 0), 0}
	return {(x.lo >> s) | (x.hi << (64 - s)) | u64((x.lo & ones(s)) != 0), x.hi >> s}
}
fp_parts :: proc "contextless" (x: u64, f, eb, fpcr: u32) -> (sig: u64, power: i32, flags: u32) {
	e := (x >> f) & ones(eb); m := x & ones(f)
	if e == 0 && m != 0 && fpcr & (1 << 24) != 0 do return 0, 0, 128
	return m | (u64(1) << f if e != 0 else 0), i32(max(e, 1)) - i32(ones(eb) >> 1) - i32(f), 0
}
fused_step :: proc "contextless" (w, regs: u32) -> bool {
	if w & 0xff800000 != 0x1f000000 do return false
	f := u32(52) if w & (1 << 22) != 0 else 23; eb := u32(11) if f == 52 else 8
	sign := u64(1) << (f + eb); lim := sign * 2 - 1
	ar := read_u64(vector_register(regs, (w >> 10) & 31)) & lim
	xr := read_u64(vector_register(regs, (w >> 5) & 31)) & lim
	yr := read_u64(vector_register(regs, (w >> 16) & 31)) & lim
	if w & (1 << 21) != 0 do ar ~= sign
	if ((w >> 15) ~ (w >> 21)) & 1 != 0 do xr ~= sign
	// Defer exceptional operands before changing the destination or flags.
	inf := ones(eb) << f
	if ar &~ sign >= inf || xr &~ sign >= inf || yr &~ sign >= inf do return false
	fpcr := get_u32(regs + 268)
	a, ae, af := fp_parts(
		ar,
		f,
		eb,
		fpcr,
	); x, xe, xf := fp_parts(xr, f, eb, fpcr); y, ye, yf := fp_parts(yr, f, eb, fpcr)
	sum := Wide{a, 0}; prod := Wide{x * y, high_product(x, y)}
	sp, pp := wide_msb(sum), wide_msb(prod)
	an, pn := ar & sign != 0, (xr ~ yr) & sign != 0
	value: u64; flags: u32
	if pp < 0 && sp < 0 {
		value = sign if (an if an == pn else (fpcr >> 22) & 3 == 2) else 0
	} else {
		top := max(ae + sp if sp >= 0 else -4096, xe + ye + pp if pp >= 0 else -4096)
		if sp >= 0 do sum = wide_right(wide_left(sum, u32(120 - sp)), u32(top - ae - sp))
		if pp >= 0 do prod = wide_right(wide_left(prod, u32(120 - pp)), u32(top - xe - ye - pp))
		result: Wide; neg := an
		if an == pn {
			result.lo = sum.lo + prod.lo; result.hi = sum.hi + prod.hi + u64(result.lo < sum.lo)
		} else {
			if sum.hi < prod.hi ||
			   (sum.hi == prod.hi && sum.lo < prod.lo) {sum, prod = prod, sum; neg = pn}
			result.lo = sum.lo - prod.lo; result.hi = sum.hi - prod.hi - u64(sum.lo < prod.lo)
			if result.lo | result.hi == 0 do neg = (fpcr >> 22) & 3 == 2
		}
		shift := max(wide_msb(result) - 60, 0)
		v := wide_right(result, u32(shift)).lo
		value, flags = pack_number(v, top - 120 + shift, neg, f, eb, fpcr)
	}
	vector_write(
		regs,
		w & 31,
		{value, 0},
	); put_u32(regs + 272, get_u32(regs + 272) | flags | af | xf | yf)
	return true
}
