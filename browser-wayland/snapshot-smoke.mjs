// Move a parked Linux machine between both hosts. A blocked process and its
// private filesystem must survive, while every resumed VM gets a new Worker.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  page.on("console", (message) => {
    if (process.env.VERBOSE) console.log(message.text());
  });
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const result = await page.evaluate(async (base) => {
    const url = (file) => new URL(file, base);
    const odin = await import(url("odin-runtime/runtime.mjs"));
    const codec = await import(url("odin-runtime/snapshot.mjs"));
    const upstream = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const { openGuestDisk } = await import(url("guest-disk.js"));
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin");
    const volume = await openGuestDisk("snapshot-test", base);
    const common = {
      kernel,
      disks: volume.disks,
      worker: true,
      cpus: 1,
      memoryMiB: 96,
      memoryFallbackMiB: [],
      shm: false,
      net: false,
    };
    let vm;
    async function start(api, restore) {
      console.debug("start", api === odin ? "odin" : "upstream", !!restore);
      vm = await api.createKernel(restore ? { ...common, restore } : { ...common, ...image });
    }
    async function stop() {
      if (vm) await vm.stop();
      vm = undefined;
    }
    async function sh(script) {
      const result = await vm.exec("sh", ["-ec", script], { signal: AbortSignal.timeout(20000) });
      if (result.exitCode !== 0) throw new Error(script + "\n" + result.stderr);
      return result.stdout.trim();
    }
    const inspect =
      "cat /proc/sys/kernel/random/boot_id /tmp/marker; pid=$(cat /tmp/pid); awk '{print $1, $22}' /proc/$pid/stat; cat /data/marker";
    const service =
      "mkfifo /tmp/in; setsid sh -c 'echo $$ >/tmp/pid; while :; do if read value < /tmp/in; then echo \"ack:$value\" > /tmp/out; fi; done' </dev/null >/dev/null 2>&1 & for i in $(seq 1 100); do test -s /tmp/pid && break; sleep 0.01; done";
    const ping = (word) =>
      "rm -f /tmp/out; echo " +
      word +
      " >/tmp/in; for i in $(seq 1 100); do test -s /tmp/out && break; sleep 0.01; done; cat /tmp/out";
    try {
      await start(odin);
      await sh(
        "mkdir -p /data; mount -t ext4 -o sync /dev/wda /data; echo abc >/data/marker; echo 日本語 >/tmp/marker; " +
          service,
      );
      const reading = sh(
        "exec 3<>/dev/hvc0; stty raw -echo <&3; touch /tmp/console-ready; dd bs=1 count=9 <&3 2>/dev/null; stty size <&3",
      );
      await sh("for i in $(seq 1 200); do test -f /tmp/console-ready && exit; sleep 0.01; done; exit 1");
      vm.setConsoleSize(91, 37);
      vm.sendInput("日本語");
      const consoleInput = await reading;
      const original = await sh(inspect);
      const before = await sh(ping("first"));
      const bytes = await vm.snapshot({ stop: true, format: "bytes" });
      const first = upstream.decodeSnapshot(bytes);
      await stop();
      await start(upstream, first);
      const migrated = await sh(inspect);
      const middle = await sh(ping("second"));
      const second = await vm.snapshot({ stop: true });
      await stop();
      const badBuild = await rejection({ ...second, fingerprint: "incompatible" });
      const upstreamBytes = upstream.encodeSnapshot(second);
      if (codec.decodeSnapshot(upstreamBytes).fingerprint !== second.fingerprint)
        throw new Error("Snapshot file fingerprint changed");
      await start(odin, upstreamBytes);
      const returned = await sh(inspect);
      const after = await sh(ping("third"));
      const failedCommit = await vm
        .snapshot({
          commit: () => {
            throw new Error("storage full");
          },
        })
        .then(() => "", String);
      if (!failedCommit.includes("storage full")) throw new Error("A failed commit must resume the source");
      const timedOut = await vm
        .snapshot({ commit: () => new Promise(() => {}), commitTimeoutMs: 50 })
        .then(() => "", String);
      if (!timedOut.includes("timed out")) throw new Error("Snapshot commit must have a deadline");
      let stored;
      const copy = await vm.snapshot({
        commit: (snapshot) => {
          stored = snapshot;
        },
        hold: () => "continue",
      });
      if (stored !== copy) throw new Error("The commit did not receive the snapshot");

      await sh("echo source >/tmp/marker");
      const source = await sh("cat /tmp/marker");
      await stop();
      await start(odin, copy);
      const independent = await sh("cat /tmp/marker");
      await sh("echo changed >/data/marker; sync; umount /data");
      await stop();
      async function rejection(snapshot) {
        try {
          await start(odin, snapshot);
          await stop();
          return "";
        } catch (error) {
          return String(error);
        }
      }

      const staleDisk = await rejection(copy);
      await start(odin);
      const newData = await sh(
        "mkdir -p /data; mount -t ext4 /dev/wda /data; cat /data/marker; umount /data",
      );
      return {
        consoleInput,
        original,
        migrated,
        returned,
        before,
        middle,
        after,
        source,
        independent,
        badBuild,
        staleDisk,
        newData,
        packed: bytes.length,
        memory: first.memory.length,
        free: first.freeBytes,
        uid: first.disks[0].identity,
      };
    } finally {
      await stop();
      await volume.release();
    }
  }, base.href);
  assert.equal(result.consoleInput, "日本語37 91");
  assert.match(result.original, /日本語/);
  assert.equal(result.migrated, result.original);
  assert.equal(result.returned, result.original);
  assert.deepEqual([result.before, result.middle, result.after], ["ack:first", "ack:second", "ack:third"]);
  assert.equal(result.source, "source");
  assert.equal(result.independent, "日本語");
  assert.match(result.badBuild, /different kernel/);
  assert.match(result.staleDisk, /generation has changed/);
  assert.equal(result.newData, "changed");
  assert.equal(result.memory, 96 * 1048576);
  assert.ok(result.free > 0 && result.free < result.memory);
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
