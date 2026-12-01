// A real Linux process mmaps /dev/fb0 and reads the three evdev devices.
// Its framebuffer and held keys migrate with the same running process.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  if (process.env.VERBOSE) page.on("console", (m) => console.log(m.text()));
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const results = await page.evaluate(async (base) => {
    const url = (n) => new URL(n, base),
      odin = await import(url("odin-runtime/runtime.mjs")),
      ref = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin", undefined, [
      url("odin-fb/demo.cpio.gz"),
    ]);
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const common = {
      kernel,
      worker: true,
      cpus: 1,
      memoryMiB: 96,
      memoryFallbackMiB: [],
      display: { width: 320, height: 192, dpi: 96 },
      shm: false,
      net: false,
    };
    let vm, saved, session, pid;
    const seen = [];
    async function sample(x, y, color) {
      console.debug("pixel", x, y, color.join());
      const end = performance.now() + 4000;
      let last;
      do {
        const f = await vm.readFrame();
        if (f) {
          const p = (y * f.width + x) * 4,
            rgba = Array.from(f.data.slice(p, p + 4));
          last = rgba;
          if (f.width === 320 && f.height === 192 && rgba.join() === color.join())
            return { x, y, rgba, mask: vm.evdev.mask };
        }
        await new Promise((r) => setTimeout(r, 15));
      } while (performance.now() < end);
      throw new Error(
        "Missing guest framebuffer pixel " +
          JSON.stringify({ x, y, color, last, mode: vm.display?.mode, mask: vm.evdev?.mask }),
      );
    }
    try {
      const inks = [
        [242, 182, 78, 255],
        [90, 222, 181, 255],
        [239, 121, 146, 255],
        [118, 170, 250, 255],
      ];
      let x = 160,
        y = 96,
        phase = 0;
      for (const [i, api] of [odin, ref, odin].entries()) {
        vm = await api.createKernel({ ...common, ...(saved ? { restore: saved } : image) });
        console.debug("provider", i);
        let process;
        if (i === 0) {
          console.debug(
            (await vm.exec("sh", ["-c", "ls -l /dev/fb* /dev/input/*; cat /proc/bus/input/devices"])).stdout,
          );
          process = await vm.spawn("/opt/wayland/madobe-fb", [], { detachable: true });
          pid = process.pid;
          session = process.sessionId;
          const r = process.output.getReader();
          let msg = "";
          try {
            while (!msg.includes("FBREADY")) {
              const { done, value } = await r.read();
              if (done) throw new Error("Framebuffer client exited: " + msg);
              msg += new TextDecoder().decode(value);
            }
          } finally {
            r.releaseLock();
          }
        } else process = await vm.attach(session, { replay: false });
        const initial = await sample(x + 4, y, inks[phase]);
        vm.evdev.key(106, true);
        vm.evdev.key(106, false);
        x += 8;
        await sample(x + 4, y, inks[phase]);
        vm.evdev.move(5, -3);
        x += 5;
        y -= 3;
        await sample(x + 4, y, inks[phase]);
        const ax = 0.25 + i / 8,
          ay = 0.75 - i / 8;
        vm.evdev.moveTo(ax, ay);
        x = Math.trunc((ax * 32768 * 319) / 32767);
        y = Math.trunc((ay * 32768 * 191) / 32767);
        await sample(x + 4, y, inks[phase]);
        vm.evdev.key(57, true);
        phase++;
        const final = await sample(x + 4, y, inks[phase]);
        console.debug("stage complete", i);
        seen.push({ runtime: i === 1 ? "unkernel" : "odin", pid, initial, final });
        if (i < 2) {
          saved = await vm.snapshot({ commit() {} });
          if (!saved.devices.input?.keys.includes(57) || !saved.devices.display?.addr)
            throw new Error("Lost live display or key state");
        }
        await vm.stop();
        vm = null;
      }
      return seen;
    } finally {
      await vm?.stop();
    }
  }, base.href);
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.initial.mask === 7));
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
}
