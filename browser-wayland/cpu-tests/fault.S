/* The second page of a shared mapping becomes read-only. A child faults on
 * a cross-page pair store. The parent verifies the first page stayed intact. */
.text
.global _start
_start:
    mov x0,#0
    mov x1,#8192
    mov x2,#3
    mov x3,#0x21
    mov x4,#-1
    mov x5,#0
    mov x8,#222
    svc #0
    tbnz x0,#63,fail
    add x19,x0,#4096
    sub x20,x19,#8
    mov x6,#109
    str x6,[x20]
    mov x0,x19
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
    mov x6,#61
    stp x6,x6,[x20]
    b fail
parent:
    sub sp,sp,#16
    mov x1,sp
    mov x2,#0
    mov x3,#0
    mov x8,#260
    svc #0
    tbnz x0,#63,fail
    ldr w1,[sp]
    and w1,w1,#127
    cmp w1,#11
    b.ne fail
    ldr x6,[x20]
    cmp x6,#109
    b.ne fail
    mov x0,#57
    b done
fail:
    mov x0,#42
done:
    mov x8,#93
    svc #0
