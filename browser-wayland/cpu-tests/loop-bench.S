/* Two million iterations, same ELF in the Odin interpreter and both JITs. */
.text
.global _start
_start:
    movz x1,#0x8480
    movk x1,#0x1e,lsl #16
    mov x0,#0
    mov x5,#0
again:
    add x0,x0,#3
    eor x5,x5,x0
    subs x1,x1,#1
    b.ne again
    movz x6,#0x8d80
    movk x6,#0x5b,lsl #16
    cmp x0,x6
    b.ne fail
    and x0,x5,#255
    b done
fail: mov x0,#255
done: mov x8,#93
    svc #0
