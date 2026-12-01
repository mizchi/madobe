"""Build a relocatable x86_64 Linux archive with a statically linked Swift runtime."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess

from native_bundle import build, copy, desktop, run, stage_notices, stage_runtime, stage_scripts

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--swift-build", type=Path, default=desktop / "native/ime/.build")
    args = parser.parse_args()
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("Build the Linux package on x86_64 Linux")
    bundle = build / "linux" / "madobe"
    if bundle.exists():
        shutil.rmtree(bundle)
    app = bundle / "app"
    notices = bundle / "licenses"
    stage_scripts(app, notices, "jco-node-fs-linux-x64-gnu")
    stage_runtime(app, notices, bundle / "libexec/node", args.swift_build, ".resources")
    stage_notices(notices, args.swift_build)
    swift = json.loads(subprocess.check_output(["swift", "-print-target-info"]))
    toolchain = Path(swift["paths"]["runtimeResourcePath"]).parents[1]
    copy(toolchain / "share/swift/LICENSE.txt", notices / "Swift/LICENSE")
    copy(desktop / "native/atspi/server.py", app / "native/atspi/server.py")
    copy(desktop / "native/linux/madobe", bundle / "madobe")
    renderer = app / "native/bin/renderer"
    helper = app / "native/ime/.build/release/madobe-ime"
    library = bundle / "lib/libSDL3.so.0"
    copy(Path(os.environ["SDL3_LIB"]) / library.name, library)
    run("patchelf", "--set-rpath", "$ORIGIN/" + os.path.relpath(library.parent, renderer.parent), renderer)
    run("strip", "--strip-unneeded", renderer, helper)
    # A dynamic Swift runtime would only resolve on computers with the toolchain installed.
    linked = subprocess.check_output(["ldd", helper], text=True)
    if any(name in linked for name in ("libswift", "libFoundation", "lib_Foundation", "not found")):
        raise SystemExit("Build madobe-ime with swift build --static-swift-stdlib: " + linked)
    archive = build / "madobe-linux-x86_64.tar.gz"
    run("tar", "-czf", archive, "-C", bundle.parent, bundle.name)
    print(archive)
