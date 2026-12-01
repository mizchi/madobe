/* Q pair transfers, overlapping register numbers, lanes, vector aliases,
 * non-aligned access, and scalar vector loads which clear the high bits. */
.text
.global _start
_start:
    sub sp,sp,#160
    mov x6,sp
    movi v0.16b,#0xa5
    movi v1.8h,#0x12,lsl #8
    stp q0,q1,[x6,#16]!
    ldp q6,q22,[x6],#32
    umov w3,v6.b[12]
    cmp w3,#0xa5
    b.ne fail
    umov w3,v22.h[3]
    mov w9,#0x1200
    cmp w3,w9
    b.ne fail
    sub x7,x6,#32
    ldr b22,[x7]
    umov x2,v22.d[1]
    cbnz x2,fail
    fmov x2,d22
    cmp x2,#0xa5
    b.ne fail
    mov x3,#0x2345
    dup v2.8h,w3
    ins v2.b[8],wzr
    umov w4,v2.h[4]
    mov w9,#0x2300
    cmp w4,w9
    b.ne fail
    ins v2.h[3],v1.h[2]
    umov w4,v2.h[3]
    mov w9,#0x1200
    cmp w4,w9
    b.ne fail
    movi v3.16b,#0xf0
    smov w4,v3.b[15]
    cmn w4,#16
    b.ne fail
    mvni v3.4s,#0
    bic v4.16b,v3.16b,v0.16b
    umov w5,v4.b[9]
    cmp w5,#0x5a
    b.ne fail
    movi v5.4s,#0x55,msl #8
    umov w5,v5.s[0]
    mov w10,#0x55ff
    cmp w5,w10
    b.ne fail
    zip1 v3.8h,v1.8h,v2.8h
    uzp2 v4.8h,v3.8h,v0.8h
    umov w5,v4.h[2]
    cmp w5,w3
    b.ne fail
    mov x3,#0x784
    fmov d3,x3
    stur d3,[x6,#1]
    ldur d0,[x6,#1]
    fmov x4,d0
    cmp x4,x3
    b.ne fail
    ldr q3,constant
    umov x4,v3.d[1]
    cmp x4,#15
    b.ne fail
    // Unaligned Q store crosses the boundary between two mapped pages.
    adr x3,split
    str q3,[x3]
    ldr q1,[x3]
    umov x4,v1.d[0]
    cmp x4,#12
    b.ne fail
    umov x4,v1.d[1]
    cmp x4,#15
    b.ne fail
    msr fpsr,xzr
    movi v3.16b,#0x7f
    movi v4.16b,#1
    sqadd v3.16b,v3.16b,v4.16b
    umov w5,v3.b[15]
    cmp w5,#127
    b.ne fail
    mrs x8,fpsr
    tbz x8,#27,fail
    cnt v4.16b,v3.16b
    umov w5,v4.b[2]
    cmp w5,#7
    b.ne fail
    cmhs v4.16b,v4.16b,v3.16b
    umov x5,v4.d[1]
    cbnz x5,fail
    add v3.16b,v3.16b,v3.16b
    smov w5,v3.b[1]
    cmn w5,#2
    b.ne fail
    mov w6,#93
    stlr w6,[sp]
    ldar w7,[sp]
    cmp w7,w6
    b.ne fail
    mov x0,#67
    b done
fail:
    mov x0,#112
done:
    mov x8,#93
    svc #0
.balign 16
constant: .xword 12,15
.data
.balign 4096
.space 4093
split: .space 32
