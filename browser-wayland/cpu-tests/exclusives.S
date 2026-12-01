// The store-exclusive may fail spuriously. Retry the valid pair and exercise
// an explicit clear and a size mismatch.
.text
.global _start
_start:
    sub sp,sp,#32
    str xzr,[sp]
    mov x7,#511
    mov w4,#0
again:
    ldaxr x3,[sp]
    add x3,x3,#1
    stlxr w2,x3,[sp]
    cbnz w2,again
    subs x7,x7,#1
    b.ne again
    ldr x5,[sp]
    cmp x5,#511
    b.ne fail
    ldxr x3,[sp]
    clrex
    stxr w2,xzr,[sp]
    cbz w2,fail
    ldxrb w3,[sp]
    stxr w2,wzr,[sp]
    cbz w2,fail
try8:
    ldaxrb w3,[sp]
    cmp w3,#255
    b.ne fail
    stlxrb w2,wzr,[sp]
    cbnz w2,try8
    ldr x3,[sp]
    cmp x3,#256
    b.ne fail
    mov x0,#89
    b done
fail:mov x0,#120
done:mov x8,#93
    svc #0
