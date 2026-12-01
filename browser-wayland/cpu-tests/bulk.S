/* Real page mappings for the accelerated fill/copy loops, including a
 * partially overlapping forward copy and a Linux write fault mid-loop. */
.text
.global _start
_start:
    mov x0,#0
    mov x1,#16384
    mov x2,#3
    mov x3,#0x21
    mov x4,#-1
    mov x5,#0
    mov x8,#222
    svc #0
    tbnz x0,#63,fail
    mov x19,x0
    add x6,x19,#4096
    sub x6,x6,#17
    mov w7,#0xa5
    mov x4,#999
fill:
    subs x4,x4,#1
    strb w7,[x6],#1
    b.ne fill
    b.cc fail
    b.mi fail
    b.vs fail
    ldrb w9,[x6,#-1]
    cmp w9,#0xa5
    b.ne fail
    ldrb w9,[x6]
    cbnz w9,fail
    add x5,x19,#4096
    add x6,x19,#8192
    mov x4,#50
copy:
    ldr q4,[x5],#16
    subs x4,x4,#1
    str q4,[x6],#16
    b.ne copy
    umov w9,v4.b[15]
    cmp w9,#0xa5
    b.ne fail
    ldurb w9,[x6,#-1]
    cmp w9,#0xa5
    b.ne fail
    // A forward copy feeds every later load with the first 16-byte pair.
    add x5,x19,#4096
    add x6,x5,#16
    mov x7,#11
    str x7,[x5]
    mov x7,#22
    str x7,[x5,#8]
    mov x4,#32
overlap:
    ldr q4,[x5],#16
    subs x4,x4,#1
    str q4,[x6],#16
    b.ne overlap
    ldur x9,[x6,#-16]
    cmp x9,#11
    b.ne fail
    ldur x9,[x6,#-8]
    cmp x9,#22
    b.ne fail
    // Protect the last page; only the first 17 bytes of this fill may commit.
    add x20,x19,#3,lsl #12
    mov x0,x20
    mov x1,#4096
    mov x2,#1
    mov x8,#226
    svc #0
    cbnz x0,fail
    mov x0,#17
    mov x1,#0
    mov x2,#0
    mov x3,#0
    mov x4,#0
    mov x8,#220
    svc #0
    tbnz x0,#63,fail
    cbnz x0,parent
    sub x6,x20,#17
    mov w7,#0x77
    mov x4,#999
fault_loop:
    subs x4,x4,#1
    strb w7,[x6],#1
    b.ne fault_loop
    b fail
parent:
    sub sp,sp,#16
    mov x1,sp
    mov x2,#0
    mov x3,#0
    mov x8,#260
    svc #0
    ldr w9,[sp]
    and w9,w9,#127
    cmp w9,#11
    b.ne fail
    ldurb w9,[x20,#-17]
    cmp w9,#0x77
    b.ne fail
    ldurb w9,[x20,#-1]
    cmp w9,#0x77
    b.ne fail
    ldrb w9,[x20]
    cbnz w9,fail
    mov x0,#73
    b done
fail:
    mov x0,#114
done:
    mov x8,#93
    svc #0
