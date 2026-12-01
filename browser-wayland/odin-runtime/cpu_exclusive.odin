// A single CPU's local exclusive monitor. Every return to Linux may lose the
// reservation. Hybrid execution leaves exclusives to the reference CPU so the
// two engines never hold conflicting reservations.
package linux_host
Reservation :: struct {
	active:        bool,
	va, low, high: u64,
	size:          u32,
}
reservation: Reservation
exclusive_access :: proc "contextless" (
	w, regs, cpu: u32,
	base, pgd: u64,
	rc, wc: ^Data_Page,
) -> (
	Memory_State,
	u64,
) {
	if !independent_cpu do return .Unsupported, 0
	if w & 0xfffff0ff == 0xd503305f {reservation.active = false; return .Done, 0} 	// CLREX
	if w & 0x3f800000 != 0x08000000 do return .Unsupported, 0
	load, pair := w & (1 << 22) != 0, w & (1 << 21) != 0
	size := u32(1) << (w >> 30)
	status, rn, rt, rt2 := (w >> 16) & 31, (w >> 5) & 31, w & 31, (w >> 10) & 31
	if (pair && size < 4) || (!pair && rt2 != 31) || (load && status != 31) do return .Unsupported, 0
	total := 2 * size if pair else size
	va := gpr(regs, rn, true)
	if va & u64(total - 1) != 0 do return .Misaligned, va
	if !load && (!reservation.active || reservation.va != va || reservation.size != total) {
		reservation.active = false; set_gpr(regs, status, 1); return .Done, 0
	}
	// Alignment guarantees that the full transaction fits on the same page.
	// Record two W registers as one word so LDXR X and STXP W interoperate.
	perm := u64(2) if load else 4 | 128
	ptr, ok := data_address(base, pgd, va, perm, rc if load else wc)
	if !ok do return .Read_Fault if load else .Write_Fault, va
	low, high: u64
	switch total {
	case 1:
		low = u64(get_u8(ptr))
	case 2:
		low = u64(get_u8(ptr) | get_u8(ptr + 1) << 8)
	case 4:
		low = u64(get_u32(ptr))
	case 8:
		low = read_u64(ptr)
	case 16:
		low, high = read_u64(ptr), read_u64(ptr + 8)
	}
	if load {
		reservation = {true, va, low, high, total}
		if pair &&
		   size ==
			   4 {set_gpr(regs, rt, low & 0xffffffff); set_gpr(regs, rt2, low >> 32)} else {set_gpr(regs, rt, low); if pair do set_gpr(regs, rt2, high)}
	} else {
		success := reservation.low == low && reservation.high == high
		reservation.active = false
		if success {
			values := [4]u64{gpr(regs, rt), gpr(regs, rt2), 0, 0}
			store_span(cpu, ptr, 0, total, total, &values, size)
		}
		set_gpr(regs, status, u64(!success))
	}
	return .Done, 0
}
