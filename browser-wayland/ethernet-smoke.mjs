// Real Linux ARP, ICMP and TCP on a private Ethernet link between two VMs.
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
    const url = (f) => new URL(f, base);
    const odin = await import(url("odin-runtime/runtime.mjs")),
      upstream = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin");
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const common = { kernel, cpus: 1, shm: false, memoryMiB: 96, memoryFallbackMiB: [] };
    const counts = [0, 0],
      types = new Set(),
      ends = [];
    function wire(side) {
      return {
        mac: Uint8Array.of(2, 0, 0, 0, 7, 1 + side),
        attach(device) {
          ends[side] = device;
        },
        send(frame) {
          counts[side]++;
          types.add(frame[12] * 256 + frame[13]);
          ends[1 - side]?.receiveFrame(frame.slice());
        },
        close() {
          ends[side] = null;
        },
      };
    }
    async function shell(vm, script) {
      const p = await vm.exec("sh", ["-ec", script]);
      if (p.exitCode) throw new Error(script + ": " + p.stderr + p.stdout);
      return p.stdout.trim();
    }
    let a, b;
    try {
      b = await odin.createKernel({ ...common, ...image, worker: true, net: wire(1) });
      await shell(
        b,
        "ip addr add 10.7.0.2/24 dev eth0; ip link set eth0 up; mkdir -p /tmp/www; head -c 1048613 /dev/zero >/tmp/www/body",
      );
      let state;
      const observations = [];
      for (const [i, api] of [odin, upstream, odin].entries()) {
        console.debug("ethernet VM", i);
        a = await api.createKernel({
          ...common,
          ...(state ? { restore: state } : image),
          worker: api === odin,
          net: wire(0),
        });
        if (!i) await shell(a, "ip addr add 10.7.0.1/24 dev eth0; ip link set eth0 up");
        const port = 8181 + i;
        const script = await b.exec("sh", ["-ec", "cat >/tmp/serve; chmod +x /tmp/serve"], {
          input:
            "#!/bin/sh\nwhile IFS= read -r h; do test \"$h\" = \"$(printf '\\r')\" && break; done\nprintf 'HTTP/1.0 200 OK\\r\\nContent-Length: 1048613\\r\\n\\r\\n'; cat /tmp/www/body\n",
        });
        if (script.exitCode) throw new Error(script.stderr);
        const server = await b.spawn("nc", ["-l", "-p", String(port), "-s", "10.7.0.2", "-e", "/tmp/serve"], {
          pty: false,
        });
        await shell(
          b,
          'i=0; until grep -qi ":' +
            port.toString(16) +
            ' " /proc/net/tcp; do i=$((i+1)); test $i -lt 100; sleep .02; done',
        );
        const observation = await shell(
          a,
          "ping -c1 -W2 10.7.0.2 >/dev/null; wget -qO /tmp/body http://10.7.0.2:" +
            port +
            "/body; sha256sum /tmp/body; ip link show dev eth0 | awk '/link.ether/{print $2}'",
        );
        observations.push(observation);
        await server.ended;
        if (i < 2) {
          state = await a.snapshot({ commit: () => {} });
          if (!state.devices.network?.mac) throw new Error("Missing Ethernet device");
        }
        await a.stop();
        a = null;
      }
      return { observations, counts, types: [...types], server: await b.netStats() };
    } finally {
      await a?.stop();
      await b?.stop();
    }
  }, base.href);
  assert.equal(new Set(results.observations).size, 1);
  assert.match(results.observations[0], /[a-f0-9]{64} {2}\/tmp\/body\n02:00:00:00:07:01/);
  assert.ok(results.types.includes(0x806) && results.types.includes(0x800));
  assert.ok(results.server.fromGuestBytes > 3 * 1048613);
  console.log(JSON.stringify(results));
} finally {
  await browser.close();
}
