"""Produce a test-only initramfs layer from stock Alpine AArch64 executables."""
import gzip
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prepare import newc, package_files

packages = [
    ("sqlite-3.49.2-r1", "23cc7ebfee1170d2e6be5740ef5eae1c522691e164e399629f9147705370e8c9",
     "usr/bin/sqlite3", "bin/sqlite3"),
    ("readline-8.2.13-r1", "334af29dbf6b5a71a87af4d6a58e2967a8f711a51d00093de0e1498daf83ceb2",
     "usr/lib/libreadline.so.8.2", "lib/libreadline.so.8"),
    ("libncursesw-6.5_p20250503-r0", "419b375e8a4345e7172b1f0f3a3c57db61374f5408cdb875d9e860bd4c243aca",
     "usr/lib/libncursesw.so.6.5", "lib/libncursesw.so.6"),
]

if __name__ == "__main__":
    files = {}
    for name, digest, source, dest in packages:
        files.update(package_files(f"main/aarch64/{name}.apk", digest, {source: dest}))
    sys.stdout.buffer.write(gzip.compress(newc(files), mtime=0))
