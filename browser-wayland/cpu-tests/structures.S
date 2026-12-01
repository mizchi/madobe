// LD/ST structures across a page, lane preservation, replication, rounded
// shifts and narrowing saturations used by the terminal renderer.
.text
.global _start
_start:
    adr x0,split
    mov x8,x0
    movi v0.16b,#0x9b
    movi v1.16b,#0x72
    movi v2.16b,#0x2c
    st3 {v0.h,v1.h,v2.h}[5],[x0],#6
    sub x3,x0,x8
    cmp x3,#6
    b.ne fail
    movi v0.16b,#0xf1
    ld3 {v0.h,v1.h,v2.h}[1],[x8]
    umov w9,v0.h[0]
    mov w3,#0xf1f1
    cmp w9,w3
    b.ne fail
    ld3r {v30.8h,v31.8h,v0.8h},[x8]
    umov w9,v31.h[7]
    mov w3,#0x7272
    cmp w9,w3
    b.ne fail
    urshr v31.8h,v31.8h,#7
    umov w9,v31.h[4]
    cmp w9,#229
    b.ne fail
    msr fpsr,xzr
    uqrshrn v2.8b,v30.8h,#4
    umov w9,v2.b[7]
    cmp w9,#255
    b.ne fail
    mrs x9,fpsr
    tbz x9,#27,fail
    shrn2 v2.16b,v0.8h,#8
    umov w9,v2.b[13]
    cmp w9,#0x2c
    b.ne fail
    st2 {v0.8h,v1.8h},[x8]
    ld2 {v4.8h,v5.8h},[x8]
    umov w9,v4.h[7]
    mov w3,#0x2c2c
    cmp w9,w3
    b.ne fail
    mov x0,#97
    b done
fail:mov x0,#119
done:mov x8,#93
    svc #0
.bss
.balign 4096
.space 4095
split:.space 40
