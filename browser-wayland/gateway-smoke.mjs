// Run BusyBox's real DNS, ICMP and HTTP clients through the browser gateway.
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
    const url = (n) => new URL(n, base),
      odin = await import(url("odin-runtime/runtime.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const root = await guestBootImage(url("guest.cpio.gz"), "odin");
    const net = { kind: "net", backend: { kind: "wisp", servers: [], routes: { "madobe.test": base } } };
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const opts = { kernel, memoryMiB: 96, net, shm: false };
    let vm = await odin.createKernel({ ...opts, ...root });
    async function shell(cmd) {
      console.debug(cmd);
      const x = await vm.exec("sh", ["-ec", cmd]);
      if (x.exitCode) throw new Error(cmd + " : " + JSON.stringify(x));
      return x.stdout.trim();
    }
    try {
      const tools = await shell("busybox --list | grep -E 'udhcpc|nslookup|wget|ping'");
      await vm.exec("sh", ["-ec", "cat >/tmp/lease; chmod +x /tmp/lease"], {
        input:
          '#!/bin/sh\n[ "$1" = bound ] || exit 0\nip addr add "$ip/24" dev "$interface" && ip route add default via "$router" && echo nameserver "$dns" >/etc/resolv.conf\necho "$ip $router $dns" >/tmp/lease.result\n',
      });
      const lease = await shell(
        "ip link set eth0 up; udhcpc -qfn -t 2 -T 1 -i eth0 -s /tmp/lease >&2; cat /tmp/lease.result",
      );
      if (lease !== "10.0.2.15 10.0.2.2 10.0.2.3") throw new Error(lease);
      await shell("ping -c1 -W2 10.0.2.2");
      const dns = await shell("nslookup madobe.test 10.0.2.3");
      const expected = await (await fetch(url("boot-revisions.json"))).json();
      const revisions = JSON.parse(await shell("wget -T 5 -qO- http://madobe.test/boot-revisions.json"));
      if (JSON.stringify(revisions) !== JSON.stringify(expected)) throw new Error("JSON response changed");
      const body = await (await fetch(url("guest-kernel.wasm.gz"))).arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const start = performance.now();
      const downloaded = await shell(
        "wget -T 15 -qO /tmp/kernel.gz http://madobe.test/guest-kernel.wasm.gz; sha256sum /tmp/kernel.gz",
      );
      if (!downloaded.startsWith(digest + " ")) throw new Error(downloaded);
      const transferMs = Math.round(performance.now() - start);
      const missing = await vm.exec("wget", [
        "-T",
        "5",
        "-O",
        "/dev/null",
        "http://madobe.test/missing-madobe-fixture",
      ]);
      const head = await shell(
        "printf 'HEAD /guest-kernel.wasm.gz HTTP/1.0\\r\\nHost: madobe.test\\r\\n\\r\\n' | nc -w 3 madobe.test 80",
      );
      if (!head.startsWith("HTTP/1.0 200") || head.includes("\r\n\r\n")) throw new Error(head);
      const unknown = await vm.exec("nslookup", ["missing.madobe.test", "10.0.2.3"]);
      if (unknown.exitCode === 0) throw new Error("Unregistered host resolved");
      const stats = await vm.netStats();
      const state = await vm.snapshot({ commit() {} });
      await vm.stop();
      const sdk = await import(url("node_modules/unkernel/dist/web.mjs"));
      vm = await sdk.createKernel({ ...opts, worker: true, restore: state });
      const reference = JSON.parse(await shell("wget -T 5 -qO- http://madobe.test/boot-revisions.json"));
      const back = await vm.snapshot({ commit() {} });
      await vm.stop();
      vm = await odin.createKernel({ ...opts, restore: back });
      const restored = JSON.parse(await shell("wget -T 5 -qO- http://madobe.test/boot-revisions.json"));
      return {
        dns,
        tools,
        lease,
        head,
        unknown: unknown.stdout,
        reference: JSON.stringify(reference) === JSON.stringify(expected),
        bytes: body.byteLength,
        digest,
        transferMs,
        http404: missing.stderr,
        restored: JSON.stringify(restored) === JSON.stringify(expected),
        stats,
      };
    } finally {
      await vm.stop();
    }
  }, base.href);
  assert.match(result.dns, /198\.51\.100\.1/);
  assert.match(result.http404, /404/);
  assert.ok(result.reference && result.restored);
  assert.ok(result.stats.httpBodyBytes >= result.bytes);
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
