// Send six datagram sizes to a documentation address mapped only by the
// loopback test relay. Check length, order and the transformed reply bytes.
.text
.global _start
_start:
    mov x0,#2
    mov x1,#2
    mov x2,#0
    mov x8,#198
    svc #0
    tbnz x0,#63,fail
    mov x19,x0
    mov x1,#1
    mov x2,#20
    adr x3,timeout
    mov x4,#16
    mov x8,#208
    svc #0
    cbnz x0,fail
    mov x0,x19
    mov x1,#0
    mov x2,#10
    adr x3,zero
    mov x4,#4
    mov x8,#208
    svc #0
    cbnz x0,fail
    mov x0,x19
    adr x1,peer
    mov x2,#16
    mov x8,#203
    svc #0
    cbnz x0,fail
    adr x20,sizes
    adrp x21,buffer
    add x21,x21,:lo12:buffer
    mov x22,#6
again:
    ldr w23,[x20],#4
    mov x9,#0
fill:
    cmp x9,x23
    b.hs send
    eor x10,x9,x22
    strb w10,[x21,x9]
    add x9,x9,#1
    b fill
send:
    mov x0,x19
    mov x1,x21
    mov x2,x23
    mov x3,#0
    mov x4,#0
    mov x5,#0
    mov x8,#206
    svc #0
    cmp x0,x23
    b.ne fail
    mov x0,x19
    mov x1,x21
    mov x2,#65507
    mov x3,#0
    mov x4,#0
    mov x5,#0
    mov x8,#207
    svc #0
    cmp x0,x23
    b.ne fail
    mov x9,#0
check:
    cmp x9,x23
    b.hs next
    ldrb w10,[x21,x9]
    eor w11,w9,w22
    eor w11,w11,#0xff
    and w11,w11,#255
    cmp w10,w11
    b.ne fail
    add x9,x9,#1
    b check
next:
    subs x22,x22,#1
    b.ne again
    mov x0,#0
    b end
fail:
    mov x0,x22
    add x0,x0,#100
end:
    mov x8,#93
    svc #0
.balign 8
timeout: .quad 4,0
zero: .word 0
peer: .byte 2,0,0x79,0x1f,203,0,113,17,0,0,0,0,0,0,0,0
.balign 4
sizes: .word 0,1,1472,1473,8193,65003
.bss
.balign 16
buffer: .skip 65507
