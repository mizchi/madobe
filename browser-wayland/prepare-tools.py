"""Build optional, pinned tool archives. The guest downloads each archive on first use."""
import gzip
import hashlib
import io
import os
from pathlib import Path
import tarfile
import tempfile
from urllib.request import urlopen

root = Path(__file__).resolve().parent
out = root / "tools"
cache = Path(os.environ.get("MADOBE_TOOL_CACHE", out / ".downloads"))
node = "node-v24.22.2-linux-arm64-musl"
alpine = "https://dl-cdn.alpinelinux.org/alpine/v3.22/main/aarch64/"
gcc = "https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-14.2.0/"
moon = "https://github.com/moonbitlang/moonbit-compiler/releases/download/v0.10.19%2B97801ee1b/moonbit-wasm.tar.gz"


def pinned(name, url, sha256):
    path = cache / name
    if not path.is_file():
        with urlopen(url, timeout=90) as download:
            data = download.read()
        if hashlib.sha256(data).hexdigest() != sha256:
            raise ValueError(f"Unexpected SHA-256 for {url}")
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as file:
            pending = Path(file.name)
            try:
                file.write(data)
                file.flush()
                pending.replace(path)
            finally:
                pending.unlink(missing_ok=True)
        return data
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise ValueError(f"Unexpected SHA-256 for cached {path}")
    return data


def add(archive, path, data, mode=0o644):
    entry = tarfile.TarInfo(path)
    entry.size = len(data)
    entry.mode = mode
    archive.addfile(entry, io.BytesIO(data))


def package_node(archive):
    url = f"https://unofficial-builds.nodejs.org/download/release/v24.22.2/{node}.tar.xz"
    source = pinned("node.tar.xz", url, "73be937844e8b6a0199e0a9554863f7afdbcab39da7cf5edbd8e83a7001ef4fc")
    with tarfile.open(fileobj=io.BytesIO(source)) as tar:
        add(archive, "bin/node", tar.extractfile(f"{node}/bin/node").read(), 0o755)
        add(archive, "license/NODE-LICENSE", tar.extractfile(f"{node}/LICENSE").read())

    libraries = (
        ("libstdc++", "libstdc++.so.6.0.33", "libstdc++.so.6", "0d2f054057a4f932e985a129eccb79908b40964185139a0a609aed3032aba064"),
        ("libgcc", "libgcc_s.so.1", "libgcc_s.so.1", "ba1835eec3ad8a120efd3d5020e561d53553a0513763a08f509e3ce6d4baa9ca"),
    )
    for package, filename, soname, digest in libraries:
        source = pinned(f"{package}.apk", alpine + f"{package}-14.2.0-r6.apk", digest)
        with tarfile.open(fileobj=io.BytesIO(source), ignore_zeros=True) as tar:
            add(archive, "lib/" + soname, tar.extractfile("usr/lib/" + filename).read())
    musl = pinned("musl.apk", alpine + "musl-1.2.5-r13.apk",
                  "d616c430bcbe0bf452b7f6ea2669f2cad14e85644a7599f4f495115d021742ef")
    with tarfile.open(fileobj=io.BytesIO(musl), ignore_zeros=True) as tar:
        loader = "lib/ld-musl-aarch64.so.1"
        add(archive, loader, tar.extractfile(loader).read(), 0o755)
    add(archive, "license/MUSL-COPYRIGHT", pinned("MUSL-COPYRIGHT",
        "https://git.musl-libc.org/cgit/musl/plain/COPYRIGHT?h=v1.2.5",
        "f9bc4423732350eb0b3f7ed7e91d530298476f8fec0c6c427a1c04ade22655af"))
    add(archive, "license/GCC-COPYING3", pinned("COPYING3", gcc + "COPYING3", "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903"))
    add(archive, "license/GCC-COPYING.RUNTIME", pinned("COPYING.RUNTIME", gcc + "COPYING.RUNTIME", "9d6b43ce4d8de0c878bf16b54d8e7a10d9bd42b75178153e3af6a815bdc90f74"))


def package_moonbit(archive):
    source = pinned("moonbit.tar.gz", moon, "ab55f4d92206916308922c768033d8a1b0eef5a2a3ea4c3ba8569c52cd40e2a9")
    with tarfile.open(fileobj=io.BytesIO(source)) as tar:
        for member in tar:
            path = member.name.removeprefix("./")
            if member.isfile() and (path == "moonc.js" or path.startswith("moonc.assets/")):
                add(archive, path, tar.extractfile(member).read())
    license_url = "https://raw.githubusercontent.com/moonbitlang/moonbit-compiler/d4ada10/LICENSE.TXT"
    add(archive, "license/MOON-LICENSE.TXT", pinned("MOON-LICENSE.TXT", license_url, "c4ed4d95e9fcbd1334ca52054177520833bd0453a87d7cf535a1b2762d515be5"))


if __name__ == "__main__":
    out.mkdir(exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)
    for name, build in (("node", package_node), ("moonbit", package_moonbit)):
        dest = out / (name + ".tar.gz")
        with tempfile.NamedTemporaryFile(dir=out, delete=False) as file:
            pending = Path(file.name)
            try:
                with gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0, compresslevel=6) as compressed:
                    with tarfile.open(fileobj=compressed, mode="w|") as archive:
                        build(archive)
                file.flush()
                pending.replace(dest)
            finally:
                pending.unlink(missing_ok=True)
        print(f"{name}: {dest.stat().st_size:,} bytes")
