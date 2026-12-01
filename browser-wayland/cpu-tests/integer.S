/* Real static AArch64 Linux program. The successful path takes every exit
 * through SVC and does not need a dynamic loader or C runtime. */
.text
.global _start
_start:
    mov x9, #0
    mov x10, #20000
1:  add x9, x9, #3
    subs x10, x10, #1
    b.ne 1b
    mov x11, #60000
    cmp x9, x11
    b.ne fail

    mov w12, #-1
    adds w12, w12, #1
    b.ne fail
    b.cc fail
    mov w12, #0x7fffffff
    adds w12, w12, #1
    b.vc fail
    b.pl fail
    mov x12, #-1
    adds x12, x12, #1
    cbnz x12, fail
    b.cc fail

    movz x13, #5
    movk x13, #2, lsl #48
    tbz x13, #49, fail
    tbnz x13, #4, fail
    bl callee
    cmp x14, #4
    b.ne fail
    mov x0, #1
    adr x1, message
    mov x2, #8
    mov x8, #64
    svc #0
    cmp x0, #8
    b.ne fail
    mov x0, #19
    mov x8, #93
    svc #0
callee:
    eor x14, x13, x13
    add x14, x14, #4
    ret
fail:
    mov x0, #43
    mov x8, #93
    svc #0
message: .ascii "ODIN-OK\n"
