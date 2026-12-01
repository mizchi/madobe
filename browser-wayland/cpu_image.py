"""Add a replaceable kw_run entry to the pinned wasm32 uniprocessor kernel.

The existing function indices stay stable. The original body becomes the last
defined function and a new table slot optionally holds the Odin implementation.
A null slot or a return value of -1 selects the original CPU at the current PC.
"""
import gzip
import hashlib
from pathlib import Path

from boot_image import read_uleb, write_boot_revisions


def leb(value):
    data = bytearray()
    while value >= 128:
        data.append((value & 127) | 128)
        value >>= 7
    data.append(value)
    return bytes(data)


def iconst(value):
    # Signed LEB128 for an i32.const with a nonnegative table index.
    out = bytearray(leb(value))
    if out[-1] & 64:
        out[-1] |= 128
        out.append(0)
    return b'\x41' + out


class Reader:
    def __init__(self, data):
        self.data = data
        self.pos = 0

    def take(self, n):
        end = self.pos + n
        if end > len(self.data):
            raise ValueError("Truncated Wasm section")
        result = self.data[self.pos:end]
        self.pos = end
        return result

    def number(self):
        value, self.pos = read_uleb(self.data, self.pos)
        return value

    def field(self):
        return self.take(self.number())

    def done(self):
        return self.pos == len(self.data)


def field(data):
    return leb(len(data)) + data


def cpu_kernel(module):
    if module[:8] != b'\0asm\x01\0\0\0':
        raise ValueError("Invalid Wasm header")
    reader = Reader(module[8:])
    sections = []
    standard = {}
    entries = {}
    while not reader.done():
        kind = reader.take(1)[0]
        body = reader.field()
        sections.append((kind, body))
        if kind:
            standard[kind] = body
        else:
            custom = Reader(body)
            if custom.field() != b'name':
                continue
            while not custom.done():
                subsection = custom.take(1)[0]
                names = Reader(custom.field())
                if subsection == 1:
                    for _ in range(names.number()):
                        index = names.number()
                        name = bytes(names.field())
                        if name in (b'kw_run', b'.Lemu.kwemu.Cpu.codeStore'):
                            entries[name] = index

    functions = Reader(standard[3])
    types = [functions.number() for _ in range(functions.number())]
    imports = Reader(standard[2])
    imported_functions = 0
    for _ in range(imports.number()):
        imports.field()
        imports.field()
        kind = imports.take(1)[0]
        if kind == 0:
            imported_functions += 1
            imports.number()
        elif kind == 2:
            limits = imports.number()
            imports.number()
            if limits & 1:
                imports.number()
        else:
            raise ValueError("Unexpected import kind in pinned CPU kernel")

    signatures = Reader(standard[1])
    signatures_count = signatures.number()
    # The second entry invalidates kwemu's decoded blocks by physical address,
    # even when writable and executable mappings use different virtual aliases.
    run = entries.get(b'kw_run')
    notify = entries.get(b'.Lemu.kwemu.Cpu.codeStore')
    for index in (run, notify):
        if index is None or not imported_functions <= index < imported_functions + len(types):
            raise ValueError("Missing CPU entry in the pinned kernel")
    signature = types[run - imported_functions]
    expected = {signature: (b'\x7e\x7e', b'\x7f'),
                types[notify - imported_functions]: (b'\x7e\x7e\x7e', b'\x7f')}
    for index in range(signatures_count):
        if signatures.take(1) != b'\x60':
            raise ValueError("Unexpected Wasm function type")
        params, results = signatures.field(), signatures.field()
        if index in expected and (params, results) != expected[index]:
            raise ValueError("Unexpected ABI for the pinned CPU entry")

    table = Reader(standard[4])
    if table.number() != 1 or table.take(1) != b'\x70' or table.number() != 1:
        raise ValueError("Expected a single fixed funcref table")
    slot = table.number()
    if table.number() != slot or not table.done():
        raise ValueError("Unexpected kernel table limits")
    standard[4] = b'\x01\x70\x01' + leb(slot+1) * 2

    code = Reader(standard[10])
    bodies = [code.field() for _ in range(code.number())]
    if len(bodies) != len(types) or not code.done():
        raise ValueError("Invalid code and function sections")
    reference = imported_functions+len(types)
    original = bodies[run-imported_functions]
    # local 2 stores the event. An installed CPU can retire a prefix, then ask
    # the reference to continue with its updated registers and remaining budget.
    call_ref = b'\x20\x00\x20\x01\x10' + leb(reference)
    wrapper = (b'\x01\x01\x7f' + iconst(slot) + b'\x25\x00\xd1\x04\x7f' +
               call_ref + b'\x05\x20\x00\x20\x01' + iconst(slot) + b'\x11' + leb(signature) +
               b'\x00\x22\x02\x41\x7f\x46\x04\x7f' + call_ref + b'\x05\x20\x02\x0b\x0b\x0b')
    bodies[run-imported_functions] = wrapper
    bodies.append(original)
    types.append(signature)
    standard[3] = leb(len(types)) + b''.join(leb(t) for t in types)
    standard[10] = leb(len(bodies)) + b''.join(field(body) for body in bodies)
    # Publish the immutable slot number so the Worker never guesses at a
    # table entry. The kernel's own JIT still uses its original reserved slots.
    globals_ = Reader(standard[6])
    num_globals = globals_.number()
    standard[6] = leb(num_globals+1) + standard[6][globals_.pos:] + b'\x7f\x00' + iconst(slot) + b'\x0b'
    exports = Reader(standard[7])
    num_exports = exports.number()
    standard[7] = (leb(num_exports+3) + standard[7][exports.pos:] +
                   field(b'madobe_cpu_slot') + b'\x03' + leb(num_globals) +
                   field(b'madobe_reference_cpu') + b'\x00' + leb(reference) +
                   field(b'madobe_code_store') + b'\x00' + leb(notify))
    return module[:8] + b''.join(bytes([kind]) + field(standard[kind] if kind else body) for kind,body in sections)

def write_kernel_images(root, kernel):
    exports = []
    for name, code, export in (("guest-kernel.wasm.gz", kernel, "export default"),
                               ("guest-kernel-cpu.wasm.gz", cpu_kernel(kernel), "export const hybridKernel =")):
        compressed = gzip.compress(code, mtime=0)
        (root / name).write_bytes(compressed)
        revision = hashlib.sha256(compressed).hexdigest()
        exports.append(f'{export} new URL("{name}?v={revision}", import.meta.url);')
    (root / "kernel-asset.js").write_text("\n".join(exports) + "\n")


if __name__ == "__main__":
    root = Path(__file__).resolve().parent
    write_kernel_images(root, gzip.decompress((root / "guest-kernel.wasm.gz").read_bytes()))
    write_boot_revisions(root)
