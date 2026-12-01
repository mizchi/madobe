// Drive the real hvc0 console through the public byte-stream and exit APIs.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { kernelConsole } from "./odin-runtime/streams.mjs";

const backlog = kernelConsole();
const full = new Uint8Array((1 << 20) + 31);
full.set([2, 3, 4], full.length - 3);
backlog.emit(full);
const backlogged = new Response(backlog.stream).arrayBuffer();
backlog.close();
const last = new Uint8Array(await backlogged);
assert.equal(last.length, 1 << 20);
assert.deepEqual([...last.slice(-3)], [2, 3, 4]);

const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const results = await page.evaluate(async (base) => {
    const url = (file) => new URL(file, base);
    const { guestBootImage } = await import(url("guest-agent.js"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin");
    const result = [];
    for (const cpu of ["kwemu", "odin"]) {
      const api = await import(
        url(cpu === "odin" ? "odin-runtime/runtime.mjs" : "node_modules/unkernel/dist/web.mjs")
      );
      const options = {
        ...image,
        kernel: url(cpu === "odin" ? "guest-kernel-odin.wasm.gz" : "guest-kernel.wasm.gz"),
        cpu,
        worker: true,
        cpus: 1,
        memoryMiB: 96,
        memoryFallbackMiB: [],
      };
      const vm = await api.createKernel(options);
      try {
        const chunks = [];
        const off = vm.onOutput((b) => chunks.push(b.slice()));
        const tty = vm.exec(
          "sh",
          [
            "-ec",
            `exec 3<>/dev/hvc0; stty raw -echo <&3; touch /tmp/tty-ready
         dd bs=1 count=4 <&3 2>/dev/null | od -An -tu1
         for i in $(seq 1 100); do size=$(stty size <&3); test "$size" = "39 94" && break; sleep 0.01; done
         echo "$size"
         printf '\\000\\375\\377XYZ' >&3`,
          ],
          { signal: AbortSignal.timeout(15000) },
        );
        await vm.exec("sh", [
          "-ec",
          "for i in $(seq 1 200); do test -e /tmp/tty-ready && exit; sleep 0.02; done; exit 1",
        ]);
        vm.resize(94, 39);
        const writer = vm.input.getWriter();
        await writer.write(Uint8Array.of(255, 128));
        writer.releaseLock();
        vm.write("AB");
        const read = await tty;
        // The guest process may exit before its final console chunk arrives.
        const pattern = [0, 253, 255, 88, 89, 90];
        const contains = (bytes) => bytes.some((_, i) => pattern.every((b, j) => bytes[i + j] === b));
        let live;
        for (let i = 0; i < 100; i++) {
          live = contains(new Uint8Array(await new Blob(chunks).arrayBuffer()));
          if (live) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        off();
        const replayed = new Response(vm.output).arrayBuffer();
        const stopped = await vm.stop({ code: 23, reason: "console test" });
        const replay = new Uint8Array(await replayed);
        result.push({ cpu, read, live, replay: contains(replay), stopped, exited: await vm.exited });
      } finally {
        await vm.stop();
      }
      const shutdown = await api.createKernel(options);
      let timer;
      try {
        shutdown.exec("poweroff", ["-f"]).catch(() => {});
        result.at(-1).poweroff = await Promise.race([
          shutdown.exited,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Linux poweroff timed out")), 15000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        await shutdown.stop();
      }
    }
    return result;
  }, base.href);
  if (process.env.VERBOSE) console.log(JSON.stringify(results));
  for (const r of results) {
    assert.equal(r.read.exitCode, 0);
    assert.match(r.read.stdout, /255\s+128\s+65\s+66\s+39 94/);
    assert.ok(r.live && r.replay, r.cpu);
    assert.deepEqual(r.stopped, { code: 23, reason: "console test", kind: "stopped" });
    assert.deepEqual(r.exited, r.stopped);
    assert.deepEqual(r.poweroff, { code: 0, reason: "halt", kind: "halt" });
  }
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
}
