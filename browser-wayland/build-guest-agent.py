"""Cross-compile the guest's syscall-only AArch64 process service and pack a Linux initramfs layer."""
import gzip
import os
from pathlib import Path
import subprocess
import tempfile
from boot_image import newc, write_boot_revisions

root = Path(__file__).resolve().parent
source = root / "odin-guest"
with tempfile.TemporaryDirectory() as directory:
    files = {"vm-init-odin": (root / "vm-init.sh").read_bytes()}
    for name, package in (("madobe-agent", source), ("madobe-mount9p", root / "odin-mount"), ("madobe-fb", root / "odin-fb"), ("madobe-pcm", root / "odin-pcm")):
        obj = Path(directory) / (name + ".o")
        elf = obj.with_suffix(".elf")
        subprocess.run([os.environ.get("ODIN", "odin"), "build", package, "-target:linux_arm64", "-build-mode:obj",
                        "-no-entry-point", "-no-crt", "-no-thread-local", "-default-to-nil-allocator", "-o:size",
                        f"-out:{obj}"], check=True)
        subprocess.run([os.environ.get("LD_LLD", "ld.lld"), "-m", "aarch64elf", "-static", "--gc-sections",
                        "--strip-all", "-o", elf, obj], check=True)
        if name in ("madobe-fb", "madobe-pcm"):
            (package / "demo.cpio.gz").write_bytes(gzip.compress(newc({name: elf.read_bytes()}), mtime=0))
        else:
            files[name] = elf.read_bytes()
    layer = newc(files)
    output = source / "agent.cpio.gz"
    output.write_bytes(gzip.compress(layer, mtime=0))
    write_boot_revisions(root)
    print(f"{output.name}: {output.stat().st_size} bytes")
