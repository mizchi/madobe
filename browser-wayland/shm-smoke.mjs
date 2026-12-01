// Keep a real Linux shmem file pinned while migrating the worker in both
// directions. Read its bytes from the host and from the guest after each swap.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const results = await page.evaluate(async (base) => {
    const url = (f) => new URL(f, base);
    const odin = await import(url("odin-runtime/runtime.mjs"));
    const reference = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin");
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const options = {
      kernel,
      worker: true,
      cpus: 1,
      memoryMiB: 96,
      memoryFallbackMiB: [],
      shm: true,
      net: false,
    };
    const data = Uint8Array.from({ length: 16391 }, (_, i) => ((i * 13) ^ (i >> 5)) & 255);
    const sha = async (bytes) =>
      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (i) =>
        i.toString(16).padStart(2, "0"),
      ).join("");
    const expected = await sha(data);
    let state, id, vm;
    const records = [];
    const failure = async (task) => {
      try {
        await task;
        return null;
      } catch (e) {
        return e.code;
      }
    };
    try {
      for (const api of [odin, reference, odin]) {
        vm = await api.createKernel({ ...options, ...(state ? { restore: state } : image) });
        async function shell(script) {
          const p = await vm.exec("sh", ["-ec", script]);
          if (p.exitCode) throw new Error(script + ": " + p.stderr + p.stdout);
          return p.stdout.trim();
        }
        let f;
        if (!state) {
          await shell("mkdir -p /dev/shm; mount -t tmpfs tmpfs /dev/shm; test -c /dev/kwshm");
          f = await vm.shm.create("probe", data.length);
          id = f.id;
          if (!(await f.read()).every((n) => n === 0)) throw new Error("new shmem contains data");
          await f.write(0, data);
        } else f = await vm.shm.openId(id);
        const initial = await sha(await f.read());
        const fromLinux = (await shell("sha256sum /dev/shm/probe")).split(" ")[0];
        const edge = Array.from(await f.read(4094, 6));
        const bad = await failure(f.read(data.length, 1));
        const missing = await failure(vm.shm.open("missing"));
        records.push({ initial, fromLinux, expected, edge, bad, missing });
        if (records.length === 3) {
          const twin = await vm.shm.open("probe");
          await shell("printf 'Madobe' | dd of=/dev/shm/probe bs=1 seek=4094 conv=notrunc 2>/dev/null");
          const spans = await twin.readv([
            { offset: 4094, length: 3 },
            { offset: 4097, length: 3 },
          ]);
          if (new TextDecoder().decode(spans) !== "Madobe") throw new Error("bad disjoint read");
          await shell("truncate -s 20481 /dev/shm/probe");
          if (
            !(await twin.isStale()) ||
            !(await twin.refresh()) ||
            twin.size !== 20481 ||
            (await twin.isStale())
          )
            throw new Error("shmem refresh");
          await twin.close();
          await f.close();
          if ((await twin.closed) !== "closed" || (await failure(twin.read(0, 1))) !== "EBADF")
            throw new Error("shmem close");
        } else {
          state = await vm.snapshot({ stop: true });
          if (!state.devices.shm.exports.some((x) => x.info.id === id))
            throw new Error("snapshot lost export");
        }
        await vm.stop();
        vm = undefined;
      }
    } finally {
      await vm?.stop();
    }
    return records;
  }, base.href);
  for (const result of results) {
    assert.equal(result.initial, result.expected);
    assert.equal(result.fromLinux, result.expected);
    assert.equal(result.bad, "EINVAL");
    assert.equal(result.missing, "ENOENT");
  }
  assert.deepEqual(results[0].edge, results[2].edge);
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
}
