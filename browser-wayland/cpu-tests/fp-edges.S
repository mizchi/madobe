// Digest each operation separately across signed zeros, subnormals, normal
// extrema, infinities and quiet/signalling NaNs, with every rounding/FZ/DN mode.
.text
.global _start
.macro mix offset
    mrs x1,fpsr
    msr fpsr,xzr
    ldr x0,[x20,#8*\offset]
    madd x0,x0,x24,x4
    eor x0,x0,x1
    str x0,[x20,#8*\offset]
.endm
.macro arithmetic t, reg
    fadd \t\()3,\t\()0,\t\()1
    fmov \reg\()4,\t\()3
    mix 0
    fsub \t\()3,\t\()0,\t\()1
    fmov \reg\()4,\t\()3
    mix 1
    fmul \t\()3,\t\()0,\t\()1
    fmov \reg\()4,\t\()3
    mix 2
    fdiv \t\()3,\t\()0,\t\()1
    fmov \reg\()4,\t\()3
    mix 3
    fmadd \t\()3,\t\()0,\t\()1,\t\()2
    fmov \reg\()4,\t\()3
    mix 4
    fminnm \t\()3,\t\()0,\t\()1
    fmov \reg\()4,\t\()3
    mix 5
    fmax \t\()3,\t\()0,\t\()1
    fmov \reg\()4,\t\()3
    mix 6
    fcmpe \t\()0,\t\()1
    mrs x4,nzcv
    mix 7
    fsqrt \t\()3,\t\()0
    fmov \reg\()4,\t\()3
    mix 8
.endm
_start:
    adr x20,hashes
    mov x24,#131
    mov w22,#0
mode:
    lsl x0,x22,#22
    msr fpcr,x0
    mov w19,#0
left:
    mov w21,#0
right:
    add x23,x19,x21
    add x23,x23,x22
    and x23,x23,#15
    adr x0,doubles
    ldr d0,[x0,x19,lsl #3]
    ldr d1,[x0,x21,lsl #3]
    ldr d2,[x0,x23,lsl #3]
    arithmetic d,x
    adr x0,singles
    ldr s0,[x0,x19,lsl #2]
    ldr s1,[x0,x21,lsl #2]
    ldr s2,[x0,x23,lsl #2]
    arithmetic s,w
    add w21,w21,#1
    cmp w21,#16
    b.ne right
    add w19,w19,#1
    cmp w19,#16
    b.ne left
    add w22,w22,#1
    cmp w22,#16
    b.ne mode
    msr fpcr,xzr
    sub sp,sp,#32
    mov x21,#9
line:
    ldr x5,[x20],#8
    mov x1,sp
    mov w2,#16
digit:
    lsr x3,x5,#60
    add w4,w3,#48
    cmp w3,#10
    add w6,w3,#87
    csel w4,w6,w4,hs
    strb w4,[x1],#1
    lsl x5,x5,#4
    subs w2,w2,#1
    b.ne digit
    mov w4,#10
    strb w4,[x1]
    mov x0,#1
    mov x1,sp
    mov x2,#17
    mov x8,#64
    svc #0
    subs x21,x21,#1
    b.ne line
    mov x0,#101
    mov x8,#93
    svc #0
.section .rodata
.balign 8
doubles:
    .quad 0,0x8000000000000000,1,0x8000000000000003,0x000fffffffffffff,0x0010000000000000
    .quad 0x3fefffffffffffff,0x3ff0000000000000,0xbff0000000000001,0x7fefffffffffffff
    .quad 0xffefffffffffffff,0x7ff0000000000000,0xfff0000000000000,0x7ff8000000000011
    .quad 0xfff0000000000003,0xfff8000000000022
singles:
    .word 0,0x80000000,1,0x80000003,0x007fffff,0x00800000,0x3f7fffff,0x3f800000
    .word 0xbf800001,0x7f7fffff,0xff7fffff,0x7f800000,0xff800000,0x7fc00011,0xff800003,0xffc00022
.bss
.balign 8
hashes:.space 72
