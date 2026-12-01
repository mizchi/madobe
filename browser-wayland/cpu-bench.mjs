// Interleave repeated execs of the same ELF on three already booted VMs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const samples = Number(process.env.RUNS ?? 9);
if (!Number.isInteger(samples) || samples < 1) throw new RangeError("Invalid sample count");
const tmp = await mkdtemp(join(tmpdir(), "madobe-cpu-bench-"));
let browser;
try {
  const object = join(tmp, "bench.o"),
    elf = join(tmp, "bench");
  execFileSync(process.env.CLANG ?? "clang", [
    "--target=aarch64-linux-gnu",
    "-c",
    fileURLToPath(new URL("cpu-tests/loop-bench.S", import.meta.url)),
    "-o",
    object,
  ]);
  execFileSync(process.env.LD_LLD ?? "ld.lld", [
    "-m",
    "aarch64elf",
    "-static",
    "--strip-all",
    "-Ttext=0x21234000",
    "-e",
    "_start",
    object,
    "-o",
    elf,
  ]);
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  const page = await browser.newPage();
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const results = await page.evaluate(
    async ({ base, samples, elf }) => {
      const url = (n) => new URL(n, base),
        odin = await import(url("odin-runtime/runtime.mjs"));
      const { guestBootImage } = await import(url("guest-agent.js"));
      const image = await guestBootImage(url("guest.cpio.gz"), "odin");
      const common = { ...image, net: false, shm: false, memoryMiB: 96 };
      const vms = [],
        data = {};
      try {
        for (const engine of ["kwemu", "hybrid", "compiled"]) {
          const cpu = engine === "kwemu" ? "kwemu" : "hybrid";
          const vm = await odin.createKernel({
            ...common,
            kernel: url(cpu === "kwemu" ? "guest-kernel.wasm.gz" : "guest-kernel-cpu.wasm.gz"),
            cpu,
            cpuJit: engine === "compiled",
          });
          vms.push({ engine, vm });
          const put = await vm.exec("sh", ["-ec", "cat >/tmp/bench; chmod +x /tmp/bench"], {
            input: new Uint8Array(elf),
          });
          if (put.exitCode) throw new Error(put.stderr);
          data[engine] = { ms: [] };
        }
        for (let i = -1; i < samples; i++) {
          for (let j = 0; j < 3; j++) {
            const { engine, vm } = vms[(i + 4 + j) % 3];
            const start = performance.now();
            const out = await vm.exec("/tmp/bench");
            const elapsed = performance.now() - start;
            if (out.exitCode === 255 || out.signal || out.stderr) throw new Error(JSON.stringify(out));
            data[engine].result = out.exitCode;
            if (i >= 0) data[engine].ms.push(Math.round(elapsed * 10) / 10);
          }
        }
        for (const { engine, vm } of vms) if (engine !== "kwemu") data[engine].counters = await vm.cpuStats();
        return data;
      } finally {
        await Promise.all(vms.map(({ vm }) => vm.stop()));
      }
    },
    { base: base.href, samples, elf: Array.from(await readFile(elf)) },
  );
  assert.equal(results.compiled.result, 0);
  assert.equal(new Set(Object.values(results).map((v) => v.result)).size, 1);
  assert.ok(results.compiled.counters.compiledInstructions > samples * 7500000);
  console.log(JSON.stringify({ browser: browser.version(), iterations: 2000000, samples, results }, null, 2));
} finally {
  await browser?.close();
  await rm(tmp, { recursive: true, force: true });
}
