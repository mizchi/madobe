// A single CPU's local exclusive monitor. Every return to Linux may lose the
// reservation. Hybrid execution leaves exclusives to the reference CPU so the
// two engines never hold conflicting reservations.
package linux_host
Reservation :: struct {
	active:    bool,
	va, value: u64,
	size:      u32,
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
	load := w & (1 << 22) != 0
	if (load && w & 0x3fff7c00 != 0x085f7c00) || (!load && w & 0x3fe07c00 != 0x08007c00) do return .Unsupported, 0
	size := u32(1) << (w >> 30)
	va := gpr(regs, (w >> 5) & 31, true)
	if va & u64(size - 1) != 0 do return .Misaligned, va
	if load {
		value, bad, ok := load_scalar(base, pgd, va, size, rc)
		if !ok do return .Read_Fault, bad
		set_gpr(regs, w & 31, value); reservation = {true, va, value, size}
	} else {
		status := (w >> 16) & 31
		if !reservation.active || reservation.va != va || reservation.size != size {
			reservation.active = false; set_gpr(regs, status, 1); return .Done, 0
		}
		ptr, ok := data_address(base, pgd, va, 4 | 128, wc)
		if !ok do return .Write_Fault, va
		value, _, readable := load_scalar(base, pgd, va, size, rc)
		if !readable do return .Read_Fault, va
		success := reservation.value == value; reservation.active = false
		if success {v := [4]u64{gpr(regs, w & 31), 0, 0, 0}; store_span(cpu, ptr, 0, size, size, &v, size)}
		set_gpr(regs, status, u64(!success))
	}
	return .Done, 0
}
