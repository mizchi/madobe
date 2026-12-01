"""Build a relocatable arm64 Madobe.app from the tested native build."""
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess

root = Path(__file__).resolve().parents[1]
desktop = root / "proto-canvas"
build = root / "build"
bundle = build / "macos" / "Madobe.app"
contents = bundle / "Contents"
app = contents / "Resources" / "app"
notices = contents / "Resources" / "licenses"


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def copy(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)


def stage_scripts():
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
    for src in (jco.parent / "jco-transpile", shim, fs, fs.parent / "jco-node-fs-darwin-arm64"):
        shutil.copytree(src, app / "node_modules" / "@bytecodealliance" / src.name,
                        ignore=shutil.ignore_patterns("node_modules", "*.map", "*.d.ts"))
    copy(modules / "ghostty-web" / "ghostty-vt.wasm", app / "node_modules/ghostty-web/ghostty-vt.wasm")
    copy(modules / "ghostty-web/LICENSE", notices / "ghostty-web/LICENSE")
    copy(jco.parent / "jco-transpile/LICENSE", notices / "jco/LICENSE")
    copy(desktop / "pty/pty_helper.py", app / "pty/pty_helper.py")
    copy(desktop / "www/fonts/ipaexg.ttf", app / "www/fonts/ipaexg.ttf")
    shutil.copytree(desktop / "www/packages", app / "www/packages")


def stage_binaries():
    node = Path(subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip())
    copy(node, contents / "Helpers/node")
    copy(node.parent.parent / "LICENSE", notices / "Node/LICENSE")
    renderer = app / "native/bin/renderer"
    copy(desktop / "native/bin/renderer", renderer)
    sdl = Path(os.environ["SDL3_LIB"]).resolve()
    library = contents / "Frameworks/libSDL3.0.dylib"
    copy(sdl / library.name, library)
    # Replace the CI build location with an install name relative to the renderer.
    linked = subprocess.check_output(["otool", "-L", renderer], text=True)
    original = re.search(r"^\s*(\S*libSDL3[^\s]*\.dylib)\s", linked, re.MULTILINE).group(1)
    relative = os.path.relpath(library, renderer.parent)
    run("install_name_tool", "-change", original, f"@loader_path/{relative}", renderer)
    run("codesign", "--force", "--sign", "-", renderer)
    swift = desktop / "native/ime/.build/release"
    target = app / "native/ime/.build/release"
    copy(swift / "madobe-ime", target / "madobe-ime")
    resources = sorted(swift.glob("*.bundle"))
    if not any("DefaultDictionary" in path.name for path in resources):
        raise SystemExit("Missing SwiftPM conversion dictionary")
    for path in resources:
        shutil.copytree(path, target / path.name)


def stage_notices():
    temp = Path(os.environ["RUNNER_TEMP"])
    copy(desktop / "www/fonts/IPA_Font_License_Agreement_v1.0.txt", notices / "IPAexfont/LICENSE")
    copy(temp / "SDL3-3.2.22/LICENSE.txt", notices / "SDL3/LICENSE")
    copy(temp / "odin/LICENSE", notices / "Odin/LICENSE")
    for name in ("stb_truetype.h", "stb_image_write.h"):
        copy(temp / "odin/vendor/stb/src" / name, notices / "stb" / name)
    for name in ("LICENSE.MIT", "LICENSE.APACHE"):
        copy(temp / name, notices / "wgpu-native" / name)
    for checkout in (desktop / "native/ime/.build/checkouts").iterdir():
        for path in [*checkout.glob("LICENSE*"), *checkout.glob("NOTICE*")]:
            if path.is_file():
                copy(path, notices / checkout.name / path.name)
    dictionaries = desktop / "native/ime/.build/checkouts/AzooKeyKanaKanjiConverter/Sources/KanaKanjiConverterModuleWithDefaultDictionary"
    copy(dictionaries / "azooKey_dictionary_storage/LICENSE", notices / "azooKey_dictionary_storage/LICENSE")
    copy(dictionaries / "azooKey_emoji_dictionary_storage/README.md", notices / "azooKey_emoji_dictionary_storage/README.md")


if __name__ == "__main__":
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit("Build Madobe.app on an arm64 Mac")
    if bundle.exists():
        shutil.rmtree(bundle)
    (contents / "MacOS").mkdir(parents=True)
    stage_scripts()
    stage_binaries()
    stage_notices()
    run("clang", "-Os", desktop / "native/macos/launcher.c", "-o", contents / "MacOS/Madobe")
    # CI artifacts have a development version. Tagged builds use the numeric release version.
    tag = re.fullmatch(r"v(\d+\.\d+\.\d+)(?:[-+].*)?", os.environ.get("GITHUB_REF_NAME", ""))
    version = tag.group(1) if tag else "0.0.0"
    with (contents / "Info.plist").open("wb") as f:
        plistlib.dump(dict(CFBundleIdentifier="sh.mizchi.madobe", CFBundleName="Madobe",
                           CFBundleExecutable="Madobe", CFBundlePackageType="APPL",
                           CFBundleShortVersionString=version, CFBundleVersion=os.environ.get("GITHUB_RUN_NUMBER", "1"),
                           NSHighResolutionCapable=True, LSMinimumSystemVersion="15.0"), f)
    run("codesign", "--force", "--sign", "-", bundle)
    run("codesign", "--verify", "--deep", "--strict", bundle)
    archive = build / "madobe-macos-arm64.zip"
    archive.unlink(missing_ok=True)
    run("ditto", "-c", "-k", "--keepParent", bundle, archive)
    print(archive)
