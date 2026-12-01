// The ordinary host owns one memory. The hybrid CPU build additionally links
// the scalar accessors to Linux's imported RAM. Binaryen resolves those calls
// and inlines the loads into the interpreter without crossing JavaScript.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const temporary = mkdtempSync(join(tmpdir(), "madobe-runtime-"));
function build(directory, out, flags = []) {
  execFileSync(
    process.env.ODIN ?? "odin",
    [
      "build",
      directory,
      "-target:freestanding_wasm32",
      "-no-entry-point",
      "-o:speed",
      ...flags,
      "-out:" + out,
    ],
    { stdio: "inherit" },
  );
}
try {
  const host = "odin-runtime/host.wasm";
  const fullHost = join(temporary, "host-with-cpu.wasm");
  const accessors = join(temporary, "memory.wasm");
  const merged = join(temporary, "merged.wasm");
  build("odin-runtime", fullHost);
  // kwemu hosts never enter the Odin CPU. Drop its code and imports before
  // shipping the ordinary host, keeping the full build for the CPU image.
  execFileSync(
    "wasm-opt",
    [
      fullHost,
      "--detect-features",
      "--remove-exports=cpu_*",
      "--remove-unused-module-elements",
      "--strip-debug",
      "-o",
      host,
    ],
    { stdio: "inherit" },
  );
  build("p9-server", "odin-runtime/p9.wasm");
  build("odin-sound", "odin-runtime/sound.wasm");
  build("odin-net", "odin-runtime/gateway.wasm");
  build("guest-memory", accessors, ["-disable-assert", "-extra-linker-flags:--import-memory"]);
  const features = ["--enable-multimemory", "--enable-bulk-memory"];
  execFileSync("wasm-merge", [fullHost, "host", accessors, "scalar_memory", ...features, "-o", merged], {
    stdio: "inherit",
  });
  execFileSync(
    "wasm-opt",
    ["-O3", "--strip-debug", ...features, merged, "-o", "odin-runtime/host-cpu.wasm"],
    { stdio: "inherit" },
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
