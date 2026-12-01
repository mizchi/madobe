// Run the exact same ELF files through the reference and the configurable CPU
// inside Linux. Observe retired instructions only in the test ELF's text page.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const dir = await mkdtemp(join(tmpdir(), "madobe-cpu-"));
try {
  const binaries = {};
  for (const name of [
    "integer",
    "loads",
    "stores",
    "fault",
    "alias",
    "arithmetic",
    "conversions",
    "exclusives",
    "structures",
    "vector",
    "bulk",
    "recompile",
    "floating",
    "fp-edges",
    "simd",
  ]) {
    const src = fileURLToPath(new URL("cpu-tests/" + name + ".S", import.meta.url));
    const obj = join(dir, name + ".o"),
      elf = join(dir, name);
    execFileSync(process.env.CLANG ?? "clang", ["--target=aarch64-linux-gnu", "-c", src, "-o", obj]);
    execFileSync(process.env.LD_LLD ?? "ld.lld", [
      "-m",
      "aarch64elf",
      "-static",
      "--strip-all",
      "-Ttext=0x21234000",
      "-e",
      "_start",
      obj,
      "-o",
      elf,
    ]);
    binaries[name] = Array.from(await readFile(elf));
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  try {
    const page = await browser.newPage();
    await page.goto(new URL("../", base).href);
    await page.waitForFunction(() => crossOriginIsolated);
    const results = await page.evaluate(
      async ({ base, binaries }) => {
        const url = (file) => new URL(file, base);
        const odin = await import(url("odin-runtime/runtime.mjs"));
        const ref = await import(url("node_modules/unkernel/dist/web.mjs"));
        const { guestBootImage } = await import(url("guest-agent.js"));
        const boot = await guestBootImage(url("guest.cpio.gz"), "odin");
        const out = {};
        for (const engine of ["kwemu", "hybrid", "compiled", "odin", "odin-compiled"]) {
          const cpu = engine === "compiled" ? "hybrid" : engine === "odin-compiled" ? "odin" : engine;
          const api = cpu === "kwemu" ? ref : odin;
          const kernel = url(
            cpu === "odin"
              ? "guest-kernel-odin.wasm.gz"
              : cpu === "hybrid"
                ? "guest-kernel-cpu.wasm.gz"
                : "guest-kernel.wasm.gz",
          );
          if (cpu === "odin") {
            const mod = await odin.loadKernelModule(kernel);
            if (WebAssembly.Module.exports(mod).some((e) => e.name === "madobe_reference_cpu"))
              throw new Error("Independent kernel contains a fallback runner");
          }
          const vm = await api.createKernel({
            kernel,
            ...boot,
            cpu,
            cpuJit: engine.endsWith("compiled"),
            worker: true,
            memoryMiB: 96,
            memoryFallbackMiB: [],
            cpus: 1,
          });
          try {
            out[engine] = {};
            for (const [name, bytes] of Object.entries(binaries)) {
              const setup = await vm.exec("sh", ["-ec", "cat >/tmp/probe; chmod +x /tmp/probe"], {
                input: Uint8Array.from(bytes),
              });
              if (setup.exitCode) throw new Error(setup.stderr);
              if (cpu !== "kwemu") {
                const page = name === "alias" ? 0x23000000 : 0x21234000;
                await vm.watchCpu(page, page + 4096);
              }
              const process = await vm.exec("/tmp/probe");
              out[engine][name] = { process, stats: cpu !== "kwemu" ? await vm.cpuStats() : null };
            }
          } finally {
            await vm.stop();
          }
        }
        return out;
      },
      { base: base.href, binaries },
    );
    for (const name of Object.keys(binaries)) {
      for (const engine of ["hybrid", "compiled"]) {
        assert.deepEqual(results[engine][name].process, results.kwemu[name].process, engine + "/" + name);
      }
      if (["alias", "simd"].includes(name)) {
        assert.equal(results.odin[name].process.signal, 4, name);
      } else assert.deepEqual(results.odin[name].process, results.kwemu[name].process, "odin/" + name);
      assert.deepEqual(
        results["odin-compiled"][name].process,
        results.odin[name].process,
        "odin-compiled/" + name,
      );
      assert.equal(results["odin-compiled"][name].stats.referenceInstructions, 0);
      assert.equal(results["odin-compiled"][name].stats.fallbacks, 0);
      assert.ok(results.odin[name].stats.instructions > 0);
      assert.equal(results.odin[name].stats.referenceInstructions, 0);
      assert.equal(results.odin[name].stats.fallbacks, 0);
      assert.equal(results.compiled[name].stats.watched, results.hybrid[name].stats.watched, name);
    }
    assert.deepEqual(results.kwemu.integer.process, {
      stdout: "ODIN-OK\n",
      stderr: "",
      exitCode: 19,
      signal: null,
    });
    for (const [name, status] of Object.entries({
      loads: 37,
      stores: 41,
      fault: 57,
      alias: 53,
      arithmetic: 61,
      conversions: 83,
      exclusives: 89,
      structures: 97,
      vector: 67,
      floating: 71,
      "fp-edges": 101,
      bulk: 73,
      recompile: 79,
    }))
      assert.equal(results.kwemu[name].process.exitCode, status, name);
    for (const name of ["loads", "stores", "fault", "arithmetic", "vector", "floating"]) {
      assert.equal(results.hybrid[name].stats.watchedFallbacks, 0, name);
      assert.ok(results.hybrid[name].stats.watched > 25, name);
    }
    assert.match(results.kwemu.floating.process.stdout, /^[0-9a-f]{16}\n$/);
    assert.ok(results.hybrid.alias.stats.watchedFallbacks > 0, "reference code cache must be exercised");
    assert.equal(results.kwemu.simd.process.exitCode, 49);
    assert.ok(results["odin-compiled"].integer.stats.compiledInstructions > 50000);
    assert.equal(results.odin["fp-edges"].stats.watchedFallbacks, 0);
    assert.equal(results.hybrid.integer.stats.watched, 60037);
    assert.equal(results.hybrid.floating.stats.watched, 327887);
    assert.ok(
      results.compiled.integer.stats.compiledInstructions > 50000,
      "AArch64 integer loop compiled by Odin",
    );
    assert.equal(results.hybrid.integer.stats.watchedFallbacks, 0);
    assert.ok(results.hybrid.simd.stats.watched > 0);
    assert.ok(results.hybrid.simd.stats.watchedFallbacks > 0);
    assert.ok(results.compiled.bulk.stats.bulkInstructions > 2000);
    assert.ok(
      results.compiled.recompile.stats.compiledModules >= results.compiled.bulk.stats.compiledModules + 2,
    );
    console.log(JSON.stringify(results));
  } finally {
    await browser.close();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
