"""Stage the browser desktop and its on-demand Linux guest for a static web server."""
import os
from pathlib import Path
import re
import shutil

root = Path(__file__).resolve().parents[1]
desktop = root / "proto-canvas"
guest = root / "browser-wayland"
site = root / "build/site"


def copy(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)


def page(source, destination, worker_path):
    html, inserted = re.subn(r'(<meta charset="utf-8"\s*/?>)', lambda match: match[0] + f'\n<script src="{worker_path}"></script>', source.read_text(), count=1)
    if not inserted:
        raise ValueError(f"Cannot install the isolation bootstrap in {source}")
    if destination.parent == site / "linux":
        html = html.replace('href="/desktop/"', 'href="../"')
    destination.write_text(html)


if __name__ == "__main__":
    for required in ("main.js", "gpu.wasm", "wgpu.js", "odin.js", "ghostty-vt.wasm", "fonts/ipaexg.ttf"):
        if not (desktop / "www" / required).is_file():
            raise SystemExit(f"Missing desktop build artifact: {required}")
    if site.exists():
        shutil.rmtree(site)
    shutil.copytree(desktop / "www", site, ignore=shutil.ignore_patterns("*.map"))
    linux = site / "linux"
    linux.mkdir()
    for name in ("demo.js", "desktop-guest.js", "guest-tools.js", "machine-controls.js", "guest-locale.js", "process-monitor.js", "document-files.js", "sound-demo.js", "framebuffer-demo.js", "boot-revisions.json", "guest-agent.js", "keyboard-layout.js", "tab-session.js", "wayland-buffers.js", "wayland-tiles.js", "shared-files.js", "guest-disk.js", "kernel-asset.js", "guest-kernel.wasm.gz", "guest-kernel-smp.wasm.gz", "guest-kernel-cpu.wasm.gz", "guest-kernel-odin.wasm.gz", "guest-data.kwsparse.gz", "foot.cpio.gz", "guest.cpio.gz"):
        copy(guest / name, linux / name)
    for name in ("node.tar.gz", "moonbit.tar.gz"):
        asset = guest / "tools" / name
        if asset.is_file():
            copy(asset, linux / "tools" / name)
    for name in ("console.cpio.gz", "pty-terminal.js"):
        copy(guest / name, linux / name)
    renderer = desktop / "node_modules/ghostty-web/dist"
    for asset in renderer.glob("*.js"):
        copy(asset, linux / "terminal-renderer" / asset.name)
    for name in ("host.wasm", "host-cpu.wasm", "runtime.mjs", "worker.mjs", "streams.mjs", "process.mjs", "jit.mjs", "disk.mjs", "snapshot.mjs", "shm-device.mjs", "shm-client.mjs", "mounts.mjs", "memory-fs.mjs", "p9.wasm", "ethernet.mjs", "gateway.mjs", "wisp.mjs", "gateway.wasm", "graphics-client.mjs", "graphics-device.mjs", "sound.wasm", "sound-client.mjs", "sound-device.mjs"):
        copy(guest / "odin-runtime" / name, linux / "odin-runtime" / name)
    copy(guest / "odin-guest/agent.cpio.gz", linux / "odin-guest/agent.cpio.gz")
    copy(guest / "odin-fb/demo.cpio.gz", linux / "odin-fb/demo.cpio.gz")
    copy(guest / "odin-pcm/demo.cpio.gz", linux / "odin-pcm/demo.cpio.gz")
    modules = guest / "node_modules"
    for name, patterns in (("unkernel", ("web.mjs", "_chunks/*.mjs")), ("wland", ("*.mjs", "wland.wasm"))):
        dist = modules / name / "dist"
        for pattern in patterns:
            for source in dist.glob(pattern):
                copy(source, linux / "node_modules" / name / "dist" / source.relative_to(dist))
        for source in (modules / name).iterdir():
            if source.name.startswith(("LICENSE", "THIRD-PARTY")):
                copy(source, site / "licenses" / name / source.name)
    copy(modules / "coi-serviceworker/coi-serviceworker.js", site / "coi-serviceworker.js")
    copy(root / "scripts/coi-bootstrap.js", site / "coi-bootstrap.js")
    copy(modules / "coi-serviceworker/LICENSE", site / "licenses/coi-serviceworker/LICENSE")
    copy(desktop / "node_modules/ghostty-web/LICENSE", site / "licenses/ghostty-web/LICENSE")
    font_license = Path(os.environ.get("IPAEX_LICENSE", "/usr/share/doc/fonts-ipaexfont-gothic/copyright"))
    copy(font_license, site / "licenses/ipaexfont/copyright")
    page(desktop / "www/index.html", site / "index.html", "./coi-bootstrap.js")
    page(guest / "index.html", linux / "index.html", "../coi-bootstrap.js")
    (site / ".nojekyll").touch()
    print(site)
