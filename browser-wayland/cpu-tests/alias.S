/* Two mappings of the same memfd. Warm kwemu's decoded block via the RX
 * alias, change a word via the RW alias in Odin, then call the RX alias. */
.text
.global _start
_start:
    adr x0,name
    mov x1,#0
    mov x8,#279
    svc #0
    mov x19,x0
    tbnz x19,#63,fail
    mov x1,#4096
    mov x8,#46
    svc #0
    cbnz x0,fail
    mov x2,#3
    bl map
    mov x20,x0
    mov x2,#5
    bl map
    mov x21,x0
    adr x6,original
    ldr x7,[x6]
    str x7,[x20]
    ldr w7,[x6,#8]
    str w7,[x20,#8]
    mov x22,#100
warm:
    blr x21
    cmp w0,#17
    b.ne fail
    subs x22,x22,#1
    b.ne warm
    // Resume on the Odin CPU at a real Linux syscall boundary.
    mov x8,#172
    svc #0
    adr x6,replacement
    ldr w7,[x6]
    str w7,[x20,#4]
    blr x21
    cmp w0,#83
    b.ne fail
    mov x0,#53
    b done
map:
    mov x0,#0
    mov x1,#4096
    mov x3,#1
    cmp x2,#5
    b.ne 1f
    mov x0,#0x23000000
    orr x3,x3,#0x100000  // MAP_FIXED_NOREPLACE, independently watched RX page
1:
    mov x4,x19
    mov x5,#0
    mov x8,#222
    svc #0
    tbnz x0,#63,fail
    ret
fail:
    mov x0,#42
done:
    mov x8,#93
    svc #0
original:
    tbl v1.16b,{v0.16b},v0.16b
    mov w0,#17
    ret
replacement:
    mov w0,#83
name: .asciz "madobe-code"
