/* Compare 32,768 normal floating-point results (including cumulative flags)
 * across all four rounding modes, then print a digest of their exact bits. */
.text
.global _start
_start:
    mov x19,#913
    mov x20,#0x4e6d
    movk x20,#0x41c6,lsl #16
    mov x21,#41
    mov x22,#0x93
    movk x22,#0x100,lsl #32
    mov x25,#0
    mov x23,#0
mode:
    lsl x0,x23,#22
    msr fpcr,x0
    mov x24,#1024
sample:
    madd x19,x19,x20,x21
    mov x12,x19
    madd x19,x19,x20,x21
    mov x13,x19
    // Keep binary32 exponents in [95,158] and binary64 in [991,1054].
    ubfx x14,x12,#53,#6
    ubfx x15,x13,#54,#6
    add x14,x14,#95
    add x15,x15,#95
    and w2,w12,#0x807fffff
    orr w2,w2,w14,lsl #23
    and w3,w13,#0x807fffff
    orr w3,w3,w15,lsl #23
    fmov s0,w2
    fmov s1,w3
    msr fpsr,xzr
.macro mix_s op
    \op s2,s0,s1
    fmov w2,s2
    eor x25,x25,x2
    mul x25,x25,x22
    mrs x2,fpsr
    eor x25,x25,x2
.endm
    mix_s fadd
    mix_s fsub
    mix_s fmul
    mix_s fdiv
    fcmp s0,s1
    mrs x2,nzcv
    eor x25,x25,x2
    add x14,x14,#896
    add x15,x15,#896
    and x2,x12,#0x800fffffffffffff
    orr x2,x2,x14,lsl #52
    and x3,x13,#0x800fffffffffffff
    orr x3,x3,x15,lsl #52
    fmov d0,x2
    fmov d1,x3
    msr fpsr,xzr
.macro mix_d op
    \op d2,d0,d1
    fmov x2,d2
    eor x25,x25,x2
    mul x25,x25,x22
    mrs x2,fpsr
    eor x25,x25,x2
.endm
    mix_d fadd
    mix_d fsub
    mix_d fmul
    mix_d fdiv
    fcmp d0,d1
    mrs x2,nzcv
    eor x25,x25,x2
    subs x24,x24,#1
    b.ne sample
    add x23,x23,#1
    cmp x23,#4
    b.ne mode
    msr fpcr,xzr
    fmov d0,#1.0
    fmov d1,#1.5
    fcmp d0,d1
    fcsel d2,d0,d1,lt
    fcmp d2,d0
    b.ne fail
    // Quiet and signaling NaNs produce unordered flags. Only the latter
    // raises IOC for an ordinary FCMP.
    mov x3,#0x7ff8000000000000
    fmov d3,x3
    msr fpsr,xzr
    fcmp d3,#0.0
    b.vc fail
    mrs x4,fpsr
    tbnz x4,#0,fail
    fcmpe d3,d1
    mrs x4,fpsr
    tbz x4,#0,fail
    sub sp,sp,#32
    mov x1,sp
    mov x2,#16
hex:
    lsr x3,x25,#60
    add w4,w3,#48
    cmp w3,#10
    add w5,w3,#87
    csel w4,w5,w4,hs
    strb w4,[x1],#1
    lsl x25,x25,#4
    subs x2,x2,#1
    b.ne hex
    mov w0,#10
    strb w0,[x1]
    mov x0,#1
    mov x1,sp
    mov x2,#17
    mov x8,#64
    svc #0
    mov x0,#71
    b done
fail:
    mov x0,#113
done:
    mov x8,#93
    svc #0
