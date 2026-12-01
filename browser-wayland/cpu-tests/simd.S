/* Exercise an instruction handled by kwemu after Odin retires the prefix. */
.text
.global _start
_start:
    mov x9, #42
    movi v0.16b, #7
    tbl v1.16b, {v0.16b}, v0.16b
    umov w0, v0.b[0]
    add x0, x0, x9
    mov x8, #93
    svc #0
