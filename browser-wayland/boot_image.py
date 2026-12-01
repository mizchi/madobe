"""Build a single-CPU kernel and Linux newc initramfs layers from the pinned SDK."""
import hashlib
import json
import stat
from pathlib import Path, PurePosixPath


def read_uleb(data, offset):
    value = 0
    shift = 0
    while True:
        byte = data[offset]
        offset += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, offset
        shift += 7


def split_kernel(bundle):
    """Keep Wasm code and metadata verbatim. The demo supplies its own initrd and uses one CPU and no disk."""
    kernel = bytearray(bundle[:8])
    offset = 8
    base = disk = None
    while offset < len(bundle):
        start = offset
        section = bundle[offset]
        size, body = read_uleb(bundle, offset + 1)
        offset = body + size
        if section == 0:  # Wasm custom section: length-prefixed UTF-8 name, then opaque data.
            length, name = read_uleb(bundle, body)
            payload = name + length
            label = bundle[name:payload]
            if label == b"unkernel.initrd":
                base = bundle[payload:offset]
                continue
            if label == b"unkernel.datadisk":
                disk = bundle[payload:offset]
                continue
            if label == b"unkernel.kernel.smp.kwpatch":
                continue
        kernel.extend(bundle[start:offset])
    if not base or not base.startswith(b"070701"):
        raise ValueError("Expected the pinned unkernel bundle to contain a newc base initramfs")
    if not disk or not disk.startswith(b"\x1f\x8b"):
        raise ValueError("Missing compressed data disk template")
    return kernel, base, disk


def newc(files, empty_dirs=()):
    """Write a Linux initramfs layer. Names and file data each end on a 4-byte boundary."""
    image = bytearray()
    inode = 0

    def entry(path, mode, data=b""):
        nonlocal inode
        inode += 1
        name = str(path).encode() + b"\0"
        # ino, mode, uid, gid, nlink, mtime, size, dev major/minor, rdev major/minor, namesize, check
        fields = (inode, mode, 0, 0, 1, 0, len(data), 0, 0, 0, 0, len(name), 0)
        image.extend(b"070701" + "".join(f"{n:08x}" for n in fields).encode())
        image.extend(name)
        image.extend(bytes(-len(image) % 4))
        image.extend(data)
        image.extend(bytes(-len(image) % 4))

    root = PurePosixPath("opt/wayland")
    paths = {root / path: data for path, data in files.items()}
    dirs = {root / path for path in empty_dirs}
    for path in [*paths, *dirs]:
        dirs.update(path.parents)
    for directory in sorted(dirs - {PurePosixPath(".")}):
        entry(directory, stat.S_IFDIR | 0o755)
    for path, data in sorted(paths.items()):
        entry(path, stat.S_IFREG | 0o755, data)
    entry("TRAILER!!!", 0)
    return image

def write_boot_revisions(directory):
    """Identify the exact inputs to a diskless, pre-interaction VM checkpoint."""
    root = Path(directory)
    names = ("guest-kernel.wasm.gz", "guest-kernel-cpu.wasm.gz", "guest-kernel-odin.wasm.gz", "guest.cpio.gz", "foot.cpio.gz", "odin-guest/agent.cpio.gz", "odin-fb/demo.cpio.gz", "odin-pcm/demo.cpio.gz")
    revisions = {name: hashlib.sha256((root / name).read_bytes()).hexdigest()
                 for name in names if (root / name).is_file()}
    (root / "boot-revisions.json").write_text(json.dumps(revisions) + "\n")
