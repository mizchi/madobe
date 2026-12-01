// Compare result bits and cumulative flags for conversions, square root and
// fused operations at the four architectural rounding modes.
.text
.global _start
.macro digest reg
    eor x25,x25,\reg
    mul x25,x25,x22
    mrs x7,fpsr
    eor x25,x25,x7
    msr fpsr,xzr
.endm
_start:
    mov x25,#17
    mov x22,#131
    mov x23,#0
mode:
    lsl x0,x23,#22
    msr fpcr,x0
    mov x24,#512
    mov x19,#1979
sample:
    mov x5,#0x4379
    madd x19,x19,x5,x22
    scvtf d0,x19
    fmov x4,d0
    digest x4
    ucvtf s1,x19
    fmov w4,s1
    digest x4
    fcvt d1,s1
    fmov x4,d1
    digest x4
    fcvt s2,d0
    fmov w4,s2
    digest x4
    fsqrt d2,d1
    fmov x4,d2
    digest x4
    fsqrt s3,s1
    fmov w4,s3
    digest x4
    fdiv d2,d2,d1
    msr fpsr,xzr
    fmadd d3,d2,d0,d1
    fmov x4,d3
    digest x4
    fnmsub d3,d2,d0,d1
    fmov x4,d3
    digest x4
    fmov d4,#1.5
    fmul d2,d2,d4
    fmul d2,d2,d0
    msr fpsr,xzr
    frintn d3,d2
    fmov x4,d3
    digest x4
    fcvtas w4,d2
    digest x4
    fcvtzu x4,d2
    digest x4
    fcvtzs s3,s1
    fmov w4,s3
    digest x4
    fcvtms d3,d2
    fmov x4,d3
    digest x4
    fcvtzs x4,d2,#6
    digest x4
    scvtf d3,x19,#12
    fmov x4,d3
    digest x4
    fmov d3,x19
    scvtf d3,d3,#16
    fcvtzs d3,d3,#13
    fmov x4,d3
    digest x4
    subs x24,x24,#1
    b.ne sample
    add x23,x23,#1
    cmp x23,#4
    b.ne mode
    msr fpcr,xzr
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
    mov x0,#83
    b done
fail:
    mov x0,#113
done:
    mov x8,#93
    svc #0
