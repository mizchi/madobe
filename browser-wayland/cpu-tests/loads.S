/* Scalar loads, flags, write-back and bitmask operations on actual Linux
 * user mappings. The four-byte value at split crosses two 4 KiB pages. */
.text
.global _start
_start:
    ldr x0, [sp]
    cmp x0, #1
    b.ne fail
    adr x1, numbers
    ldrsw x2, [x1], #4
    cmn x2, #2
    b.ne fail
    ldrb w3, [x1]
    cmp w3, #127
    b.ne fail
    ldrsh w3, [x1,#2]
    mov w4, #-129
    cmp w3, w4
    b.ne fail
    ldrsb x4, [x1,#3]
    cmn x4, #1
    b.ne fail
    sub x1,x1,#4
    ldp x5,x6,[x1,#8]!
    cmp x5, #17
    b.ne fail
    cmp x6, #34
    b.ne fail
    mov w7, #1
    ldr x8, [x1, w7, uxtw #3]
    cmp x8, x6
    b.ne fail
    ldur w9, [x1,#-4]
    and w9,w9,#0xff
    cmp w9,#127
    b.ne fail
    adr x10,split
    ldr w11,[x10]
    movz w12,#0x5678
    movk w12,#0x1234,lsl #16
    cmp w11,w12
    b.ne fail
    ubfx w13,w12,#8,#8
    cmp w13,#0x56
    b.ne fail
    mul w13,w13,w7
    csneg w14,w13,w13,eq
    cmp w14,#0x56
    b.ne fail
    mov x0,#37
    b done
fail:
    mov x0,#42
done:
    mov x8,#93
    svc #0

.balign 8
numbers: .word -2
    .byte 127,0,127,255
    .xword 17,34
.balign 4096
.space 4094
split: .word 0x12345678
