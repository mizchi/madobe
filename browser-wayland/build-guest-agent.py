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
    obj = Path(directory) / "agent.o"
    elf = obj.with_suffix(".elf")
    subprocess.run([os.environ.get("ODIN", "odin"), "build", source, "-target:linux_arm64", "-build-mode:obj",
                    "-no-entry-point", "-no-crt", "-no-thread-local", "-default-to-nil-allocator", "-o:size",
                    f"-out:{obj}"], check=True)
    subprocess.run([os.environ.get("LD_LLD", "ld.lld"), "-m", "aarch64elf", "-static", "--gc-sections",
                    "--strip-all", "-o", elf, obj], check=True)
    layer = newc({"madobe-agent": elf.read_bytes(), "vm-init-odin": (root / "vm-init.sh").read_bytes()})
    output = source / "agent.cpio.gz"
    output.write_bytes(gzip.compress(layer, mtime=0))
    write_boot_revisions(root)
    print(f"{output.name}: {output.stat().st_size} bytes")
