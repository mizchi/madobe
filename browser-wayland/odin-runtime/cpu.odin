// ARMv8-A user-mode integer execution against the pinned Linux kw_cpu ABI.
// Unsupported instructions and memory faults leave PC at the instruction for
// kwemu. It also owns all stores, exclusive reservations and decoded code.
package linux_host

CPU_FALLBACK :: u32(0xffff_ffff)
CPU_PC :: 256
CPU_NZCV :: 264
CPU_BUDGET :: 24
CPU_ICOUNT :: 32
CPU_EVENT :: 40

Cpu_Stats :: struct {
	entries, instructions, syscalls, fallbacks, faults: u64,
	watched, watched_fallbacks, watch_start, watch_end: u64,
}
cpu_stats: Cpu_Stats

@(export)
cpu_watch :: proc "c" (lo, hi: u64) { cpu_stats.watch_start,cpu_stats.watch_end = lo,hi; cpu_stats.watched,cpu_stats.watched_fallbacks = 0,0 }

@(export)
cpu_stat :: proc "c" (field: u32) -> u64 {
	switch field {
	case 0: return cpu_stats.entries
	case 1: return cpu_stats.instructions
	case 2: return cpu_stats.syscalls
	case 3: return cpu_stats.fallbacks
	case 4: return cpu_stats.watched
	case 5: return cpu_stats.watched_fallbacks
	case 6: return cpu_stats.faults
	}
	return 0
}

sign_extend :: proc "contextless" (value: u64, width: u32) -> u64 {
	shift := 64-width
	return u64(i64(value << shift) >> shift)
}

// The guest kernel uses four 9-bit levels and 4 KiB leaves. The walker is
// read-only. A missing or inaccessible mapping is retried by the reference
// CPU, which reports the precise Linux fault and maintains its own TLB.
user_page :: proc "contextless" (base, pgd, va: u64, access: u64) -> (u32,bool) {
	if va >> 48 != 0 do return 0,false
	table := pgd
	for level := 3; level >= 0; level -= 1 {
		slot := base + table + ((va >> (12+9*u32(level))) & 511)*8
		if !in_ram(slot,8) do return 0,false
		pte := read_u64(u32(slot))
		if pte & 1 == 0 do return 0,false
		table = ((pte >> 10) & 0xfff_ffff_ffff) << 12
		if pte & 14 == 0 do continue
		required := access | 0x51 // V, U, A
		if level != 0 || pte & required != required || pte & 6 == 4 do return 0,false
		physical := base+table
		if !in_ram(physical,4096) do return 0,false
		return u32(physical),true
	}
	return 0,false
}

gpr :: proc "contextless" (regs, number: u32, sp := false) -> u64 {
	if number == 31 && !sp do return 0
	return read_u64(regs+8*number)
}
set_gpr :: proc "contextless" (regs, number: u32, value: u64, sp := false) {
	if number < 31 || sp do write_u64(regs+8*number,value)
}
condition :: proc "contextless" (flags, cond: u32) -> bool {
	n,z,c,v := flags>>31 != 0, flags & (1<<30) != 0, flags & (1<<29) != 0, flags & (1<<28) != 0
	ok := true
	switch cond >> 1 {
	case 0: ok=z
	case 1: ok=c
	case 2: ok=n
	case 3: ok=v
	case 4: ok=c && !z
	case 5: ok=n == v
	case 6: ok=!z && n == v
	}
	return !ok if cond&1 != 0 && cond<14 else ok
}
shift_reg :: proc "contextless" (value: u64, shift, amount,width: u32) -> u64 {
	if amount == 0 do return value
	switch shift {
	case 0: return value << amount
	case 1: return value >> amount
	case 2: return u64(i64(sign_extend(value,width)) >> amount)
	case 3: return value >> amount | value << (width-amount)
	}
	return value
}
add_sub :: proc "contextless" (regs,w: u32, a,b,mask: u64, width: u32, sp: bool) {
	sub := w & (1<<30) != 0
	set_flags := w & (1<<29) != 0
	r := ((a-b) if sub else (a+b)) & mask
	set_gpr(regs,w&31,r,sp && !set_flags)
	if set_flags {
		sign := u64(1) << (width-1)
		carry := (a>=b) if sub else (r<a)
		overflow := ((a~b) & (a~r)) if sub else (~(a~b) & (a~r))
		flags := u32(r&sign != 0)<<31 | u32(r == 0)<<30 | u32(carry)<<29 | u32(overflow&sign != 0)<<28
		put_u32(regs+CPU_NZCV,flags)
	}
}

Step :: enum { Next, Syscall, Fallback }
// Update registers only once an entire encoding is known to be supported.
integer_step :: proc "contextless" (w, regs: u32, pc: u64) -> (u64,Step) {
	next := pc+4
	rd,rn,rm := w&31,(w>>5)&31,(w>>16)&31
	width := u32(64) if w>>31 != 0 else u32(32)
	mask := max(u64) if width==64 else u64(0xffff_ffff)
	switch {
	case w & 0xffe0001f == 0xd4000001: return next,.Syscall
	case w == 0xd503201f: // NOP
	case w & 0x1f800000 == 0x12800000: // MOVN, MOVZ, MOVK
		hw := (w>>21)&3
		op := (w>>29)&3
		if (width == 32 && hw >= 2) || op == 1 do return pc,.Fallback
		shift := hw*16
		value := u64((w>>5)&0xffff) << shift
		if op == 0 do value = ~value
		if op == 3 do value |= gpr(regs,rd) & ~(u64(0xffff)<<shift)
		set_gpr(regs,rd,value&mask)
	case w & 0x1f800000 == 0x11000000: // ADD/SUB immediate, including CMP
		b := u64((w>>10)&0xfff) << (12*((w>>22)&1))
		add_sub(regs,w,gpr(regs,rn,true)&mask,b,mask,width,true)
	case w & 0x1f200000 == 0x0b000000: // ADD/SUB shifted register
		shift,amount := (w>>22)&3,(w>>10)&63
		if shift == 3 || amount >= width do return pc,.Fallback
		b := shift_reg(gpr(regs,rm)&mask,shift,amount,width) & mask
		add_sub(regs,w,gpr(regs,rn)&mask,b,mask,width,false)
	case w & 0x1f000000 == 0x0a000000: // AND, ORR, EOR, ANDS and inverted forms
		amount := (w>>10)&63
		if amount >= width do return pc,.Fallback
		a := gpr(regs,rn)
		b := shift_reg(gpr(regs,rm)&mask,(w>>22)&3,amount,width)
		if w&(1<<21) != 0 do b = ~b
		op := (w>>29)&3
		result := a & b
		if op == 1 do result = a | b
		if op == 2 do result = a ~ b
		result &= mask
		set_gpr(regs,rd,result)
		if op == 3 do put_u32(regs+CPU_NZCV,u32(result>>(width-1))<<31 | u32(result==0)<<30)
	case w & 0x1f000000 == 0x10000000: // ADR, ADRP
		offset := sign_extend(u64((w>>5)&0x7ffff)<<2 | u64((w>>29)&3),21)
		set_gpr(regs,rd,(pc & ~u64(4095))+(offset<<12) if w>>31!=0 else pc+offset)
	case w & 0x7c000000 == 0x14000000: // B, BL
		if w>>31 != 0 do set_gpr(regs,30,next)
		next = pc + (sign_extend(u64(w&0x03ffffff),26)<<2)
	case w & 0xff000010 == 0x54000000: // B.cond
		if condition(get_u32(regs+CPU_NZCV),w&15) do next = pc+(sign_extend(u64((w>>5)&0x7ffff),19)<<2)
	case w & 0x7e000000 == 0x34000000: // CBZ, CBNZ
		if (gpr(regs,rd)&mask != 0) == (w & (1<<24) != 0) do next = pc+(sign_extend(u64((w>>5)&0x7ffff),19)<<2)
	case w & 0x7e000000 == 0x36000000: // TBZ, TBNZ
		bit := (w>>19)&31 | (w>>26)&32
		if ((gpr(regs,rd)>>bit)&1) == u64((w>>24)&1) do next = pc+(sign_extend(u64((w>>5)&0x3fff),14)<<2)
	case w&0xfffffc1f == 0xd61f0000 || w&0xfffffc1f == 0xd63f0000 || w&0xfffffc1f == 0xd65f0000: // BR, BLR, RET
		target := gpr(regs,rn)
		if w&0xfffffc1f == 0xd63f0000 do set_gpr(regs,30,next)
		next = target
	case: return pc,.Fallback
	}
	return next,.Next
}

@(export)
cpu_run :: proc "c" (cpu_addr, regs_addr: u64) -> u32 {
	if !in_ram(cpu_addr,64) || !in_ram(regs_addr,800) do return CPU_FALLBACK
	cpu,regs := u32(cpu_addr),u32(regs_addr)
	base,pgd,irq := read_u64(cpu),read_u64(cpu+8),read_u64(cpu+16)
	budget,count := read_u64(cpu+CPU_BUDGET),read_u64(cpu+CPU_ICOUNT)
	start := budget
	pc := read_u64(regs+CPU_PC)
	page_va := max(u64)
	page: u32
	cpu_stats.entries += 1
	event := CPU_FALLBACK
	access: u32
	fault_addr: u64
	for {
		if irq != 0 && (!in_ram(irq,4) || get_u32(u32(irq)) != 0) {event=6; break}
		if budget == 0 {event=0; break}
		if pc & 3 != 0 {event=5; fault_addr=pc; break}
		if pc>>12 != page_va {
			addr,ok := user_page(base,pgd,pc,8)
			if !ok {event=2; access=2; fault_addr=pc; cpu_stats.faults+=1; break}
			page_va,page = pc>>12,addr
		}
		next,step := integer_step(get_u32(page+u32(pc&4095)),regs,pc)
		if step == .Fallback do break
		if pc >= cpu_stats.watch_start && pc < cpu_stats.watch_end do cpu_stats.watched += 1
		pc = next
		budget -= 1
		if step == .Syscall {event=1;cpu_stats.syscalls+=1;break}
	}
	retired := start-budget
	if retired != 0 {
		write_u64(regs+CPU_PC,pc)
		write_u64(cpu+CPU_BUDGET,budget)
		write_u64(cpu+CPU_ICOUNT,count+retired)
		cpu_stats.instructions += retired
	}
	if event == CPU_FALLBACK {
		cpu_stats.fallbacks+=1
		if pc >= cpu_stats.watch_start && pc < cpu_stats.watch_end do cpu_stats.watched_fallbacks += 1
	} else {
		put_u32(cpu+CPU_EVENT,event)
		put_u32(cpu+CPU_EVENT+4,access)
		write_u64(cpu+CPU_EVENT+8,fault_addr)
		write_u64(cpu+CPU_EVENT+16,0)
	}
	return event
}
