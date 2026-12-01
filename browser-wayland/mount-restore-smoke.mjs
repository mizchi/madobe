// Keep a Linux shell and two open 9P descriptors across both worker engines.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  if (process.env.VERBOSE) page.on("console", (m) => console.log(m.text()));
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const result = await page.evaluate(async (base) => {
    const url = (f) => new URL(f, base);
    const odin = await import(url("odin-runtime/runtime.mjs")),
      reference = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const { MemoryTree } = await import(url("odin-runtime/memory-fs.mjs"));
    const { encodeSnapshot } = await import(url("odin-runtime/snapshot.mjs"));
    const tree = new MemoryTree({ lines: "one\ntwo\nthree\n", log: "" });
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const common = {
      kernel,
      worker: true,
      cpus: 1,
      shm: false,
      net: false,
      memoryMiB: 96,
      memoryFallbackMiB: [],
      mounts: { "/mnt/work": tree },
    };
    let vm, tty, session, pid, state;
    const out = [];
    async function until(mark) {
      const r = tty.output.getReader();
      try {
        let seen = "";
        for (;;) {
          const c = await r.read();
          if (c.done) throw new Error("tty ended: " + seen);
          seen += new TextDecoder().decode(c.value);
          if (seen.includes(mark)) return seen;
        }
      } finally {
        r.releaseLock();
      }
    }
    try {
      for (const [i, api] of [odin, reference, odin].entries()) {
        console.debug("9p start", i);
        const restore = i === 2 ? encodeSnapshot(state) : state;
        vm = await api.createKernel({
          ...common,
          ...(state ? { restore } : await guestBootImage(url("guest.cpio.gz"), "odin")),
        });
        if (!i) {
          tty = await vm.spawn(
            "sh",
            [
              "-ec",
              `stty -echo; exec 3</mnt/work/lines 4>>/mnt/work/log; printf 'READY\\n'; while read step; do read line <&3; echo "$step:$line" >&4; echo "$$:$line:$step:END"; done`,
            ],
            { detachable: true },
          );
          session = tty.sessionId;
          pid = tty.pid;
          await until("READY");
        } else tty = await vm.attach(session, { replay: false });
        await tty.write("stage" + i + "\n");
        const line = await until(":END");
        if (!line.includes(pid + ":" + ["one", "two", "three"][i] + ":stage" + i + ":END"))
          throw new Error(line);
        out.push(line.trim());
        if (i < 2) {
          console.debug("9p snapshot", i);
          state = await vm.snapshot({ commit: () => {} });
          const mounts = state.devices.vsock.mounts;
          const port = mounts.mounts[0].export.conn.remotePort;
          if (port !== port >>> 0) throw new Error("VSOCK port was serialized as a signed integer");
          if (mounts.mounts[0].export.fids.filter((f) => f.open).length < 2)
            throw new Error("missing open 9p fids");
          console.debug("9p checkpoint", i, mounts.mounts[0].export.fids.length);
          if (!i) {
            for (const invalid of [{}, { "/mnt/work": { fs: tree, readOnly: true } }]) {
              let invalidVm;
              try {
                invalidVm = await odin.createKernel({ ...common, mounts: invalid, restore: state });
              } catch (e) {
                if (!/filesystem/.test(e.message)) throw e;
              }
              if (invalidVm) {
                await invalidVm.stop();
                throw new Error("accepted incompatible filesystems");
              }
            }
          }
        }
        await vm.stop();
        vm = undefined;
      }
      return { pid, lines: out, log: new TextDecoder().decode(tree.readFile("/log")) };
    } finally {
      await vm?.stop();
    }
  }, base.href);
  assert.equal(result.log, "stage0:one\nstage1:two\nstage2:three\n");
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
