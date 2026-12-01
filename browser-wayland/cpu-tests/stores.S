/* Cross-page, signed-index, pair and writeback stores on Linux-owned pages. */
.text
.global _start
_start:
    // mmap two anonymous, writable pages.
    mov x0,#0
    mov x1,#8192
    mov x2,#3
    mov x3,#0x22
    mov x4,#-1
    mov x5,#0
    mov x8,#222
    svc #0
    tbnz x0,#63,fail
    add x1,x0,#4096
    sub x1,x1,#3
    mov x2,#0x1122
    mov x3,#0x3344
    stp x2,x3,[x1]
    ldp x4,x5,[x1]
    cmp x2,x4
    b.ne fail
    cmp x3,x5
    b.ne fail
    mov w7,#-1
    strh w3,[x1,w7,sxtw #1]
    ldurh w6,[x1,#-2]
    cmp w6,w3
    b.ne fail
    strb w2,[x1],#1
    ldurb w5,[x1,#-1]
    cmp w5,#0x22
    b.ne fail
    str w3,[x1,#4]!
    ldr w5,[x1]
    cmp w3,w5
    b.ne fail
    mov x0,#41
    b done
fail:
    mov x0,#42
done:
    mov x8,#93
    svc #0
