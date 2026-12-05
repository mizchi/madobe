"""Prepare the common Wayland rootfs and the optional foot terminal layer."""
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen

from boot_image import newc, split_kernel, write_boot_revisions
from cpu_image import write_kernel_images

# Alpine 3.22 / aarch64. Copy the versioned ELF under the name the loader needs.
FILES = [
    ("community", "wev-1.0.0-r1", "2e2e80d03fdbb4033be22537c8fa8a253dd249e4e7034b8ac0b7100d8a22de6d",
     "usr/bin/wev", "wev"),
    ("main", "musl-1.2.5-r13", "d616c430bcbe0bf452b7f6ea2669f2cad14e85644a7599f4f495115d021742ef",
     "lib/ld-musl-aarch64.so.1", "lib/ld-musl-aarch64.so.1"),
    ("main", "wayland-libs-client-1.23.1-r3", "9481b11de37951462cf26a8309e410346455f67b17f7f2d48f0d2326c522ebee",
     "usr/lib/libwayland-client.so.0.23.1", "lib/libwayland-client.so.0"),
    ("main", "libffi-3.8.2-r0", "e29da42c85b8c3cbc4dfd08c9926b23c2e7ee98a84be6724b50b22208da3109a",
     "usr/lib/libffi.so.8.5.2", "lib/libffi.so.8"),
    ("main", "libxkbcommon-1.8.1-r2", "8a37b225bae2144e7caa0e7f01d7d65c6d9a8493ed640ca2a7a3836af70883dc",
     "usr/lib/libxkbcommon.so.0.8.1", "lib/libxkbcommon.so.0"),
]


def common_files():
    files = {}
    relay = subprocess.check_output(["node", "-e", """
      const fs = require('node:fs'), zlib = require('node:zlib');
      process.stdout.write(zlib.brotliDecompressSync(fs.readFileSync('node_modules/wland/dist/wlandr-linux-arm64.br')));
    """])
    files["wlandr"] = relay
    files["init"] = Path("guest-init.sh").read_bytes()
    files["vm-init"] = Path("vm-init.sh").read_bytes()
    for repo, pkg, checksum, source, dest in FILES:
        files.update(package_files(f"{repo}/aarch64/{pkg}.apk", checksum, {source: dest}))
    return files


def package_files(path, checksum, files):
    url = f"https://dl-cdn.alpinelinux.org/alpine/v3.22/{path}"
    data = checked_download(url, checksum)
    with tarfile.open(fileobj=io.BytesIO(data), ignore_zeros=True) as apk:
        return {dest: apk.extractfile(source).read() for source, dest in files.items()}


def checked_download(url, checksum):
    with urlopen(url, timeout=45) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != checksum:
        raise ValueError(f"Checksum mismatch for {url}")
    return data


def compact_compose(source):
    # xkbcommon parses this text on every launch. Keep quoted results (including "#" and spaces) verbatim.
    tokens = re.compile(rb'"(?:\\.|[^"\\])*"|#[^\n]*|[ \t]+')

    def compact(match):
        token = match[0]
        if token.startswith(b'"'):
            return token
        return b"" if token.startswith(b"#") else b" "

    lines = (tokens.sub(compact, line).strip() for line in source.split(b"\n"))
    return b"\n".join(line for line in lines if line) + b"\n"


def japanese_font():
    # Pin the upstream static Japanese monospace font and its OFL notice.
    base = "https://raw.githubusercontent.com/coz-m/MPLUS_FONTS/30f3f37e5291142fc55e94e7a9597237c118f0f0/"
    return {
        "usr/share/fonts/MPLUS1Code-Regular.otf": checked_download(
            base + "fonts/MPLUS1Code/otf/MPLUS1Code-Regular.otf", "3cb3f3570f3c44c0794f99f121067553c6aa86697f4cb37162e21eaf90a6ebef"),
        "usr/share/licenses/mplus1code/OFL.txt": checked_download(
            base + "OFL.txt", "04971e3fcee60b247395150d93b3616f6a0b092572332c96187b472976553abc"),
    }


def desktop_commands():
    with tempfile.TemporaryDirectory() as directory:
        output = Path(directory) / "madobe-ui"
        subprocess.run([os.environ.get("ZIG", "zig"), "cc", "-target", "aarch64-linux-musl",
                        "-static", "-Os", "-s", "-o", output, "madobe-ui.c"], check=True)
        return {
            "bin/madobe-ui": output.read_bytes(),
            "bin/node": Path("guest-node.sh").read_bytes(),
            "bin/moonc": Path("guest-moonc.sh").read_bytes(),
        }


def foot_files():
    files = {}
    for pkg in json.loads(Path("foot-packages.json").read_text()):
        files.update(package_files(pkg["path"], pkg["sha256"], pkg["files"]))
    files.update(japanese_font())
    # This build uses HarfBuzz's Unicode data and the guest's FreeType and Graphite2.
    shaper = Path("harfbuzz/libharfbuzz.so.0.gz").read_bytes()
    if hashlib.sha256(shaper).hexdigest() != "b9f49dc5d9fe8effd90ce2ad23bb6c55ee0f2d29516dcd901d0e36068cc94a6f":
        raise ValueError("Unexpected browser terminal HarfBuzz build")
    files["lib/libharfbuzz.so.0"] = gzip.decompress(shaper)
    files["usr/share/licenses/harfbuzz/COPYING"] = Path("harfbuzz/COPYING").read_bytes()
    compose = "usr/share/X11/locale/en_US.UTF-8/Compose"
    files[compose] = compact_compose(files[compose])
    files["etc/fonts/fonts.conf"] = b'<fontconfig><dir>/usr/share/fonts</dir><cachedir>/tmp/font-cache</cachedir></fontconfig>'
    files["etc/profile-foot"] = b"""export PS1='linux $ '
printf '\\033]2;Linux shell\\007'
"""
    return files


def write_console(base, commands):
    layer = newc({
        **commands,
        "vm-init": Path("vm-init.sh").read_bytes(),
        "etc/profile-pty": b"export PS1='linux $ '\nprintf '\\033]2;Linux shell\\007'\n",
    }, ("root",))
    Path("console.cpio.gz").write_bytes(gzip.compress(base + layer, mtime=0))


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parent)
    source = Path("../vendor/unkernel").resolve()
    sdk = Path("node_modules/unkernel")
    if sdk.resolve() != source:
        raise SystemExit("Link the unkernel submodule with npm ci before preparing the guest.")
    bundle = sdk / "dist/unkernel.wasm"
    if not bundle.is_file() or not (sdk / "dist/web.mjs").is_file():
        raise SystemExit("Build the unkernel SDK and kernel with npm run build:unkernel first.")
    kernel, base, disk = split_kernel(bundle.read_bytes())
    smp_bundle = subprocess.check_output(["node", "--input-type=module", "-e", """
      import { readFileSync } from "node:fs";
      import { smpKernelFromBundle } from "../vendor/unkernel/js/core/kpatch.ts";
      const kernel = await smpKernelFromBundle(readFileSync(process.argv[1]));
      if (!kernel) throw new Error("Build the SMP kernel with npm run build:unkernel.");
      process.stdout.write(kernel);
    """, bundle])
    smp_kernel, _, _ = split_kernel(smp_bundle)
    Path("guest-data.kwsparse.gz").write_bytes(disk)
    base += bytes(-len(base) % 4)
    common = base + newc(common_files(), ("bin", "dev", "proc", "run", "tmp"))
    commands = desktop_commands()
    foot = newc({**foot_files(), **commands})
    write_console(base, commands)
    write_kernel_images(Path.cwd(), kernel, smp_kernel)
    Path("guest.cpio.gz").write_bytes(gzip.compress(common, mtime=0))
    Path("foot.cpio.gz").write_bytes(gzip.compress(common + foot, mtime=0))
    write_boot_revisions(Path.cwd())
    # The browser imports these large SDK files on the first launch of a Linux tile.
    for source in (Path("node_modules/unkernel/dist/web.mjs"),
                   Path("node_modules/unkernel/dist/_chunks/core.mjs"),
                   Path("node_modules/wland/dist/wland.wasm")):
        compressed = Path("http-gzip") / (str(source) + ".gz")
        compressed.parent.mkdir(parents=True, exist_ok=True)
        compressed.write_bytes(gzip.compress(source.read_bytes(), mtime=0))
