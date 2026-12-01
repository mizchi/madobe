"""Stage the Node desktop, Swift dictionary and notices shared by native packages."""
import os
from pathlib import Path
import shutil
import subprocess

root = Path(__file__).resolve().parents[1]
desktop = root / "proto-canvas"
build = root / "build"


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def copy(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def stage_scripts(app, notices, native_fs):
    modules = desktop / "node_modules"
    # Bundle Madobe and its static JS imports. jco's Wasm and the WASI shim
    # start worker threads and resolve assets relative to their installed package.
    run("pnpm", "exec", "esbuild", "native/host.ts", "native/component-worker-node.ts",
        "--bundle", "--platform=node", "--format=esm", "--target=node24", "--splitting",
        "--out-extension:.js=.ts", "--external:@bytecodealliance/jco-transpile/*",
        "--external:@bytecodealliance/preview2-shim", "--external:@bytecodealliance/preview2-shim/*",
        f"--outdir={app / 'native'}", cwd=desktop)
    (app / "package.json").write_text('{"type":"module"}\n')
    scope = modules / "@bytecodealliance"
    jco = (scope / "jco").resolve(strict=True)
    shim = (scope / "preview2-shim").resolve(strict=True)
    fs = (shim.parent / "jco-node-fs").resolve(strict=True)
    for src in (jco.parent / "jco-transpile", shim, fs, fs.parent / native_fs):
        shutil.copytree(src, app / "node_modules" / "@bytecodealliance" / src.name,
                        ignore=shutil.ignore_patterns("node_modules", "*.map", "*.d.ts"))
    copy(modules / "ghostty-web" / "ghostty-vt.wasm", app / "node_modules/ghostty-web/ghostty-vt.wasm")
    copy(modules / "ghostty-web/LICENSE", notices / "ghostty-web/LICENSE")
    copy(jco.parent / "jco-transpile/LICENSE", notices / "jco/LICENSE")
    copy(desktop / "pty/pty_helper.py", app / "pty/pty_helper.py")
    copy(desktop / "www/fonts/ipaexg.ttf", app / "www/fonts/ipaexg.ttf")
    shutil.copytree(desktop / "www/packages", app / "www/packages")


def stage_runtime(app, notices, node_target, swift_build):
    node = Path(subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip())
    copy(node, node_target)
    copy(node.parent.parent / "LICENSE", notices / "Node/LICENSE")
    copy(desktop / "native/bin/renderer", app / "native/bin/renderer")
    swift = swift_build / "release"
    target = app / "native/ime/.build/release"
    copy(swift / "madobe-ime", target / "madobe-ime")
    # SwiftPM's native Linux build emits .resources, Swift Build emits .bundle.
    resources = sorted(path for path in swift.iterdir() if path.is_dir() and path.suffix in (".bundle", ".resources"))
    if not any("DefaultDictionary" in path.name for path in resources):
        raise SystemExit("Missing SwiftPM conversion dictionary")
    for path in resources:
        shutil.copytree(path, target / path.name)


def stage_notices(notices, swift_build):
    temp = Path(os.environ["RUNNER_TEMP"])
    font_license = desktop / "www/fonts/IPA_Font_License_Agreement_v1.0.txt"
    if not font_license.exists():
        font_license = Path(os.environ.get("IPAEX_LICENSE", "/usr/share/doc/fonts-ipaexfont-gothic/copyright"))
    copy(font_license, notices / "IPAexfont/LICENSE")
    copy(temp / "SDL3-LICENSE.txt", notices / "SDL3/LICENSE")
    copy(temp / "odin/LICENSE", notices / "Odin/LICENSE")
    for name in ("stb_truetype.h", "stb_image_write.h"):
        copy(temp / "odin/vendor/stb/src" / name, notices / "stb" / name)
    for name in ("LICENSE.MIT", "LICENSE.APACHE"):
        copy(temp / name, notices / "wgpu-native" / name)
    for checkout in (swift_build / "checkouts").iterdir():
        for path in [*checkout.glob("LICENSE*"), *checkout.glob("NOTICE*")]:
            if path.is_file():
                copy(path, notices / checkout.name / path.name)
    dictionaries = swift_build / "checkouts/AzooKeyKanaKanjiConverter/Sources/KanaKanjiConverterModuleWithDefaultDictionary"
    copy(dictionaries / "azooKey_dictionary_storage/LICENSE", notices / "azooKey_dictionary_storage/LICENSE")
    copy(dictionaries / "azooKey_emoji_dictionary_storage/README.md", notices / "azooKey_emoji_dictionary_storage/README.md")
