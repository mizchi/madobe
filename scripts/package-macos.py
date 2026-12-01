"""Build a relocatable arm64 Madobe.app from the tested native build."""
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess

from native_bundle import build, copy, desktop, run, stage_notices, stage_runtime, stage_scripts

bundle = build / "macos" / "Madobe.app"
contents = bundle / "Contents"
app = contents / "Resources" / "app"
notices = contents / "Resources" / "licenses"


def install_sdl():
    renderer = app / "native/bin/renderer"
    sdl = Path(os.environ["SDL3_LIB"]).resolve()
    library = contents / "Frameworks/libSDL3.0.dylib"
    copy(sdl / library.name, library)
    # Replace the CI build location with an install name relative to the renderer.
    linked = subprocess.check_output(["otool", "-L", renderer], text=True)
    original = re.search(r"^\s*(\S*libSDL3[^\s]*\.dylib)\s", linked, re.MULTILINE).group(1)
    relative = os.path.relpath(library, renderer.parent)
    run("install_name_tool", "-change", original, f"@loader_path/{relative}", renderer)
    run("codesign", "--force", "--sign", "-", renderer)


if __name__ == "__main__":
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit("Build Madobe.app on an arm64 Mac")
    if bundle.exists():
        shutil.rmtree(bundle)
    (contents / "MacOS").mkdir(parents=True)
    swift_build = desktop / "native/ime/.build"
    stage_scripts(app, notices, "jco-node-fs-darwin-arm64")
    stage_runtime(app, notices, contents / "Helpers/node", swift_build, ".bundle")
    stage_notices(notices, swift_build)
    install_sdl()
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
