// A detachable shell must keep its real Linux PID, PTY and foreground state
// through two host changes. Run this for each independently selected guest.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const [agent, cpu] of [
    ["odin", "kwemu"],
    ["kwbox", "kwemu"],
    ["odin", "odin"],
  ]) {
    const page = await browser.newPage();
    page.on("console", (m) => {
      if (process.env.VERBOSE) console.log(m.text());
    });
    await page.goto(new URL("../", base).href);
    await page.waitForFunction(() => crossOriginIsolated);
    const result = await page.evaluate(
      async ({ base, agent, cpu }) => {
        const url = (file) => new URL(file, base);
        const odin = await import(url("odin-runtime/runtime.mjs"));
        const upstream = await import(url("node_modules/unkernel/dist/web.mjs"));
        const { guestBootImage } = await import(url("guest-agent.js"));
        const common = {
          cpu,
          kernel: await odin.loadKernelModule(
            url(cpu === "odin" ? "guest-kernel-odin.wasm.gz" : "guest-kernel.wasm.gz"),
          ),
          worker: true,
          cpus: 1,
          memoryMiB: 96,
          memoryFallbackMiB: [],
          shm: false,
          net: false,
        };
        let vm;
        async function until(pty, token) {
          const reader = pty.output.getReader(),
            decoder = new TextDecoder();
          let text = "";
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) throw new Error("Guest terminal closed before " + token + ": " + text);
              text += decoder.decode(value, { stream: true });
              if (text.includes(token)) return text;
            }
          } finally {
            reader.releaseLock();
          }
        }
        async function run() {
          vm = await odin.createKernel({ ...common, ...(await guestBootImage(url("guest.cpio.gz"), agent)) });
          let shell = await vm.spawn(
            "sh",
            [
              "-c",
              'stty -echo; echo 初回; while read value; do test "$value" = quit && exit 17; echo "$$:$value:$(stty size)"; done',
            ],
            { detachable: true, cols: 60, rows: 16 },
          );
          if (!shell.sessionId) throw new Error("Guest did not negotiate DETACH");
          const id = shell.sessionId,
            pid = shell.pid,
            pts = shell.pts;
          await until(shell, "初回");
          const snap1 = await vm.snapshot({ stop: true });
          const recorded = snap1.ttys?.[0];
          if (recorded?.id !== id || recorded.pts !== pts) throw new Error("Missing saved terminal");
          const nextHost = cpu === "odin" ? odin : upstream;
          if (cpu === "odin" && !snap1.fingerprint.endsWith(" [Odin A64]"))
            throw new Error("Snapshot missing CPU identity");
          console.debug("restore terminal", cpu, id, pid, pts);
          vm = await nextHost.createKernel({ ...common, restore: snap1 });
          shell = await vm.attach(recorded, { cols: 90, rows: 30 });
          const replay1 = await until(shell, "初回");
          await shell.write("second\n");
          const reply1 = await until(shell, pid + ":second:30 90");
          const snap2 = await vm.snapshot({ stop: true });
          console.debug("migrate back to Odin", snap2.ttys);
          vm = await odin.createKernel({ ...common, restore: snap2 });
          shell = await vm.attach(snap2.ttys[0], { replay: false });
          await shell.write("third\n");
          const reply2 = await until(shell, pid + ":third:30 90");
          console.debug("live takeover");
          const next = await vm.attach(id, { cols: 100, rows: 34 });
          const replay2 = await until(next, "third:30 90");
          const lost = await shell.ended;
          await next.write("last\n");
          const reply3 = await until(next, pid + ":last:34 100");
          await next.write("quit\n");
          const end = await next.ended;
          let missing;
          try {
            await vm.attach(id);
          } catch (e) {
            missing = e.code;
          }
          const short = await vm.spawn("sleep", ["100"], { detachable: true, detachTimeout: 100 });
          const shortState = await vm.snapshot({ stop: true });
          vm = await odin.createKernel({ ...common, restore: shortState });
          await vm.exec("sleep", ["0.3"]);
          let expired;
          try {
            await vm.attach(short.sessionId);
          } catch (e) {
            expired = e.code;
          }
          const dead = await vm.exec("sh", ["-c", "test ! -d /proc/" + short.pid]);
          const closed = await vm.spawn("sleep", ["100"], { detachable: true });
          await closed.close();
          let hungUp;
          try {
            await vm.attach(closed.sessionId);
          } catch (e) {
            hungUp = e.code;
          }
          return {
            id,
            pid,
            pts,
            replay1,
            reply1,
            reply2,
            replay2,
            reply3,
            lost,
            end,
            missing,
            expired,
            hungUp,
            dead: dead.exitCode,
          };
        }
        let timer;
        try {
          return await Promise.race([
            run(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("PTY migration timed out")), 45000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
          await vm?.stop();
        }
      },
      { base: base.href, agent, cpu },
    );
    assert.equal(result.lost.type, "lost");
    assert.equal(result.missing, "ENOENT");
    assert.equal(result.expired, "ENOENT");
    assert.equal(result.hungUp, "ENOENT");
    assert.equal(result.dead, 0);
    assert.deepEqual(result.end, { type: "exit", code: 17 });
    assert.ok(!result.reply2.includes("初回") && !result.reply2.includes("second"));
    assert.ok(result.replay2.includes("初回"));
    console.log(JSON.stringify({ agent, cpu, ...result }));
    await page.close();
  }
} finally {
  await browser.close();
}
