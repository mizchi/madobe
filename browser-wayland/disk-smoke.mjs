// Create a private browser profile, then reopen its actual ext4 volume across
// three fresh VMs. Check bytes, permissions, an interrupted VM, and the lock.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";

const guest = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const context = await browser.newContext();
  const volumeName = "switch-test";
  const bytes = Uint8Array.from({ length: 311297 }, (_, i) => (i * 71 + (i >> 11)) & 255);
  const sha = createHash("sha256").update(bytes).digest("hex");
  for (const [step, runtime] of ["odin", "unkernel", "odin"].entries()) {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(new URL("../", guest).href);
    await page.waitForFunction(() => crossOriginIsolated);
    const actual = await page.evaluate(
      async ({ base, runtime, step, volumeName }) => {
        const url = (path) => new URL(path, base);
        const { openGuestDisk } = await import(url("guest-disk.js"));
        const { guestBootImage } = await import(url("guest-agent.js"));
        const { createKernel } = await import(
          url(runtime === "odin" ? "odin-runtime/runtime.mjs" : "node_modules/unkernel/dist/web.mjs")
        );
        const volume = await openGuestDisk(volumeName, base);
        let vm;
        try {
          let locked = false;
          try {
            const second = await openGuestDisk(volumeName, base);
            await second.release();
          } catch (error) {
            locked = String(error).includes("open in another Linux VM");
          }
          const image = await guestBootImage(url("guest.cpio.gz"), runtime === "odin" ? "odin" : "kwbox");
          vm = await createKernel({
            kernel: url("guest-kernel.wasm.gz"),
            ...image,
            disks: volume.disks,
            worker: true,
            cpus: 1,
            memoryMiB: 96,
            memoryFallbackMiB: [],
          });
          async function sh(script, opts) {
            const result = await vm.exec("sh", ["-ec", script], opts);
            if (result.exitCode !== 0) throw new Error(script + "\n" + result.stderr);
            return result.stdout.trim();
          }
          await sh(
            "test ! -f /tmp/session; touch /tmp/session; mkdir -p /data; mount -t ext4 -o sync /dev/wda /data",
          );
          if (step === 0) {
            const data = Uint8Array.from({ length: 311297 }, (_, i) => (i * 71 + (i >> 11)) & 255);
            await sh('cat > /data/payload; chmod 640 /data/payload; printf "日本語" > /data/marker', {
              input: data,
            });
          }
          const digest = (await sh("sha256sum /data/payload")).split(" ")[0];
          const mode = await sh("stat -c %a /data/payload");
          const marker = await sh("cat /data/marker");
          if (step === 1) await sh('printf "+SDK" >> /data/marker');
          // The second VM is stopped while the filesystem is still mounted.
          await sh(step === 1 ? "sync" : "sync; umount /data");
          return { locked, digest, mode, marker };
        } finally {
          if (vm) await vm.stop();
          await volume.release();
        }
      },
      { base: guest.href, step, runtime, volumeName },
    );
    assert.equal(actual.locked, true);
    assert.equal(actual.digest, sha);
    assert.equal(actual.mode, "640");
    assert.equal(actual.marker, step === 2 ? "日本語+SDK" : "日本語");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ runtime, step, ext4Bytes: bytes.length, ...actual }));
    await page.close();
  }
} finally {
  await browser.close();
}
