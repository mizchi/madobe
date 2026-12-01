// Exercise Linux's v9fs driver through the same unmodified shell commands.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  page.on("console", (m) => {
    if (process.env.VERBOSE) console.log(m.text());
  });
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const results = await page.evaluate(async (base) => {
    const url = (f) => new URL(f, base);
    const odin = await import(url("odin-runtime/runtime.mjs")),
      ref = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { MemoryTree } = await import(url("odin-runtime/memory-fs.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin");
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const large = Uint8Array.from({ length: 1048919 }, (_, i) => (i ^ (i >> 3)) & 255);
    const out = [];
    for (const api of [odin, ref]) {
      const tree = { nested: { "日本語.txt": "窓辺\n" }, blob: large };
      const source = api === odin ? new MemoryTree(tree) : new ref.MemoryFs(tree);
      const vm = await api.createKernel({
        kernel,
        ...image,
        worker: true,
        cpus: 1,
        memoryMiB: 96,
        memoryFallbackMiB: [],
        net: false,
        shm: false,
        mounts: { "/mnt/share": source },
      });
      try {
        async function shell(command) {
          const p = await vm.exec("sh", ["-ec", command]);
          if (p.exitCode !== 0) throw new Error(command + ": " + p.stderr + " " + p.stdout);
          return p.stdout.trim();
        }
        if (api === odin) {
          const p = await vm.exec("sh", [
            "-ec",
            "test -x /opt/wayland/madobe-mount9p && mv /usr/bin/kwbox /tmp/kwbox-unused",
          ]);
          if (p.exitCode) throw new Error("Missing Odin guest mount helper");
        }
        const ro = await vm.mount("/mnt/ro", source, { readOnly: true });
        const initial = await shell(
          "cat '/mnt/ro/nested/日本語.txt'; sha256sum /mnt/share/blob | cut -d' ' -f1; ls /mnt/share | sort",
        );
        const edited = await shell(`
        cd /mnt/share; mkdir dir; printf 'abc' > dir/data; chmod 640 dir/data
        exec 3<dir/data; mv dir/data dir/renamed; printf 'xyz' >>dir/renamed
        cat <&3; echo; exec 3<&-; stat -c '%a:%s' dir/renamed
        cp blob copied; cmp copied blob
        exec 3<dir/renamed; rm dir/renamed; cat <&3; echo; exec 3<&-; rmdir dir
        if sh -c 'echo nope > /mnt/ro/new' 2>/dev/null; then exit 12; fi
        echo verified
      `);
        if (api === odin) {
          if (source.readFile("copied").length !== large.length)
            throw new Error("host did not receive copied file");
          source.writeFile("host-added", "from-browser");
          if ((await shell("cat /mnt/share/host-added")) !== "from-browser")
            throw new Error("guest missed host changes");
          let blocked = false;
          try {
            await vm.snapshot();
          } catch (e) {
            blocked = e.code === "EBUSY";
          }
          if (!blocked) throw new Error("snapshot dropped a mount");
        }
        await ro.unmount();
        await vm.mounts.get("/mnt/share").unmount();
        if ((await shell("test ! -f /mnt/share/blob && echo done")) !== "done") throw new Error("unmount");
        out.push({ initial, edited });
      } finally {
        await vm.stop();
      }
    }
    return out;
  }, base.href);
  assert.deepEqual(results[0], results[1]);
  assert.match(results[0].initial, /窓辺\n[a-f0-9]{64}\nblob\nnested/);
  assert.equal(results[0].edited, "abcxyz\n640:6\nabcxyz\nverified");
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
}
