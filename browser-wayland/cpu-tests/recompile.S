/* First compile code from an RX mapping. Rewrite the register-only loop via
 * a separate RW mapping and prove that the compiled entry gets replaced. */
.text
.global _start
_start:
    adr x0,name
    mov x1,#0
    mov x8,#279
    svc #0
    mov x19,x0
    tbnz x0,#63,fail
    mov x1,#4096
    mov x8,#46
    svc #0
    mov x2,#3
    bl map
    mov x20,x0
    mov x2,#5
    bl map
    mov x21,x0
    adr x7,loop_code
    ldp x9,x10,[x7]
    stp x9,x10,[x20]
    mov x0,#0
    mov x1,#4000
    blr x21
    cmp x0,#4000
    b.ne fail
    adr x7,replacement
    ldr w9,[x7]
    str w9,[x20]
    mov x0,#0
    mov x1,#4000
    blr x21
    mov x9,#8000
    cmp x0,x9
    b.ne fail
    mov x0,#79
    b done
map:
    mov x0,#0
    mov x1,#4096
    mov x3,#1
    mov x4,x19
    mov x5,#0
    mov x8,#222
    svc #0
    tbnz x0,#63,fail
    ret
fail:
    mov x0,#115
done:
    mov x8,#93
    svc #0
loop_code:
    add x0,x0,#1
    subs x1,x1,#1
    b.ne loop_code
    ret
replacement:
    add x0,x0,#2
name: .asciz "madobe-loop-code"
