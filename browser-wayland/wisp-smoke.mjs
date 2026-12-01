// A Wisp fixture bound to loopback accepts only these test services. TCP, TLS
// and UDP terminate on real local sockets. The Linux clients generate all data.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer as https } from "node:https";
import { createServer as tcp, connect } from "node:net";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const tmp = await mkdtemp(join(tmpdir(), "madobe-wisp-"));
const payload = randomBytes(262163),
  digest = createHash("sha256").update(payload).digest("hex");
const allowed = "relay.test",
  counts = { ws: 0, tcp: 0, udp: 0, continues: 0, datagrams: [], loopbackDatagrams: [], denied: 0 };
const sockets = new Set(),
  cleanup = [];
let browser;
try {
  const obj = join(tmp, "udp.o"),
    elf = join(tmp, "udp");
  execFileSync(process.env.CLANG ?? "clang", [
    "--target=aarch64-linux-gnu",
    "-c",
    fileURLToPath(new URL("net-tests/udp.S", import.meta.url)),
    "-o",
    obj,
  ]);
  execFileSync(process.env.LD_LLD ?? "ld.lld", [
    "-m",
    "aarch64elf",
    "-static",
    "--strip-all",
    "-e",
    "_start",
    obj,
    "-o",
    elf,
  ]);
  const cert = join(tmp, "cert.pem"),
    key = join(tmp, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + allowed,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const tls = https({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    res.writeHead(200, { "Content-Length": payload.length, Connection: "close" });
    res.end(payload);
  });
  const echo = tcp((sock) => {
    let seen = 0;
    sock.on("error", () => {});
    sock.on("data", (b) => {
      seen += b.length;
      sock.write(b);
      if (seen === payload.length) sock.end();
    });
  });
  for (const server of [tls, echo]) {
    server.on("connection", (s) => {
      sockets.add(s);
      s.once("close", () => sockets.delete(s));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => server.close());
  }
  const udp = createSocket("udp4");
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");
  cleanup.push(() => udp.close());
  udp.on("message", (bytes, r) => {
    counts.loopbackDatagrams.push(bytes.length);
    udp.send(
      bytes.map((b) => b ^ 255),
      r.port,
      r.address,
    );
  });
  const relay = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/wisp/" });
  await once(relay, "listening");
  cleanup.push(() => relay.close());
  function packet(type, id, data = Buffer.alloc(0)) {
    const b = Buffer.alloc(5 + data.length);
    b[0] = type;
    b.writeUInt32LE(id, 1);
    data.copy(b, 5);
    return b;
  }
  relay.on("connection", (ws) => {
    counts.ws++;
    const streams = new Map();
    const send = (type, id, data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(packet(type, id, data));
    };
    const credit = (id) => send(3, id, Buffer.from([1, 0, 0, 0]));
    credit(0);
    function end(id, reason) {
      const s = streams.get(id);
      if (!s) return;
      streams.delete(id);
      if (s.udp) s.socket.close();
      else s.socket.destroy();
      send(4, id, Buffer.from([reason]));
    }
    ws.on("message", (buf) => {
      const type = buf[0],
        id = buf.readUInt32LE(1),
        body = buf.subarray(5);
      if (type === 1) {
        const proto = body[0],
          port = body.readUInt16LE(1),
          host = body.subarray(3).toString();
        if (proto === 1 && host === allowed && [31443, 31881].includes(port)) {
          counts.tcp++;
          const sock = connect(port === 31443 ? tls.address().port : echo.address().port, "127.0.0.1");
          streams.set(id, { socket: sock, credit: 1 });
          sock.on("data", (bytes) => send(2, id, bytes));
          sock.on("end", () => end(id, 2));
          sock.on("error", () => end(id, 3));
        } else if (proto === 2 && host === "203.0.113.17" && port === 31007) {
          counts.udp++;
          const sock = createSocket("udp4");
          streams.set(id, { udp: true, socket: sock });
          sock.on("message", (b) => send(2, id, b));
          sock.on("error", () => end(id, 3));
        } else {
          counts.denied++;
          send(4, id, Buffer.from([0x44]));
        }
      } else if (type === 2) {
        const s = streams.get(id);
        if (!s) return;
        if (s.udp) {
          counts.datagrams.push(body.length);
          // Some WSL2 hosts silently discard even loopback UDP datagrams over
          // the MTU. CI forwards the full set to a real UDP socket.
          if (body.length > 1024 && !process.env.WISP_FULL_UDP)
            send(
              2,
              id,
              body.map((b) => b ^ 255),
            );
          else s.socket.send(body, udp.address().port, "127.0.0.1");
          return;
        }
        assert.equal(s.credit, 1, "client exceeded Wisp packet credit");
        s.credit--;
        s.socket.write(body, () =>
          setTimeout(() => {
            if (streams.has(id)) {
              s.credit = 1;
              counts.continues++;
              credit(id);
            }
          }, 8),
        );
      } else if (type === 4) end(id, 2);
    });
    ws.on("close", (code, reason) => {
      if (process.env.VERBOSE) console.log("WS close", code, reason.toString());
      for (const id of streams.keys()) end(id, 2);
    });
  });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  const page = await browser.newPage();
  if (process.env.VERBOSE) page.on("console", (m) => console.log(m.text()));
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const results = await page.evaluate(
    async ({ base, relay, elf, payload, digest }) => {
      const url = (n) => new URL(n, base),
        odin = await import(url("odin-runtime/runtime.mjs"));
      const { guestBootImage } = await import(url("guest-agent.js"));
      const boot = await guestBootImage(url("guest.cpio.gz"), "odin");
      const opts = {
        kernel: await odin.loadKernelModule(url("guest-kernel.wasm.gz")),
        cpus: 1,
        memoryMiB: 96,
        memoryFallbackMiB: [],
        worker: true,
        shm: false,
        net: { kind: "net", backend: { kind: "wisp", servers: [relay] } },
      };
      let vm;
      async function sh(cmd, options) {
        const r = await vm.exec("sh", ["-ec", cmd], options);
        console.debug(cmd.slice(0, 72), r.exitCode, r.stderr.slice(-120));
        if (r.exitCode || r.signal) throw new Error(cmd + ": " + JSON.stringify(r));
        return r.stdout;
      }
      try {
        vm = await odin.createKernel({ ...opts, ...boot });
        await sh(
          "ip link set eth0 up; ip addr add 10.0.2.15/24 dev eth0; ip route add default via 10.0.2.2; echo nameserver 10.0.2.3 >/etc/resolv.conf",
        );
        const dns = await sh("nslookup relay.test 10.0.2.3");
        if (!dns.includes("198.18.0.1")) throw new Error(dns);
        await sh("cat >/tmp/udp; chmod +x /tmp/udp", { input: Uint8Array.from(elf) });
        await sh("cat >/tmp/input", { input: Uint8Array.from(payload) });
        const tls = await sh(
          "wget --no-check-certificate -T 8 -qO /tmp/tls https://relay.test:31443/body; sha256sum /tmp/tls",
        );
        if (!tls.startsWith(digest)) throw new Error("TLS payload changed: " + tls);
        const echo = await sh("nc -w 8 relay.test 31881 </tmp/input >/tmp/echo; sha256sum /tmp/echo");
        if (!echo.startsWith(digest)) throw new Error("TCP echo changed: " + echo);
        const rejected = await vm.exec("wget", ["-T", "3", "-O", "/tmp/refused", "http://relay.test:31882/"]);
        if (!rejected.exitCode) throw new Error("refused Wisp stream succeeded");
        // Take the snapshot while only DNS aliases remain, before opening UDP.
        const before = await vm.netStats();
        const snap = await vm.snapshot({ commit() {} });
        if (!snap.devices.network?.wisp?.names.length) throw new Error("Wisp name table missing");
        await vm.stop();
        vm = await odin.createKernel({ ...opts, restore: snap });
        const restored = await sh("nc -w 8 198.18.0.1 31881 </tmp/input >/tmp/echo; sha256sum /tmp/echo");
        if (!restored.startsWith(digest)) throw new Error("restored DNS alias no longer works");
        const udp = await vm.exec("/tmp/udp");
        if (udp.exitCode || udp.signal) {
          const debug = await vm.exec("sh", ["-c", "cat /proc/net/snmp"]);
          throw new Error(
            "UDP process " + udp.exitCode + " " + JSON.stringify(await vm.netStats()) + " " + debug.stdout,
          );
        }
        return {
          bytes: payload.length,
          digest,
          tls,
          echo,
          refused: rejected.exitCode,
          before,
          after: await vm.netStats(),
        };
      } finally {
        await vm?.stop();
      }
    },
    {
      base: base.href,
      relay: "ws://127.0.0.1:" + relay.address().port + "/wisp/",
      elf: Array.from(await readFile(elf)),
      payload: Array.from(payload),
      digest,
    },
  );
  assert.deepEqual(counts.datagrams, [0, 1, 1472, 1473, 8193, 65003]);
  assert.deepEqual(counts.loopbackDatagrams, process.env.WISP_FULL_UDP ? counts.datagrams : [0, 1]);
  assert.ok(counts.continues > 4);
  assert.ok(counts.tcp >= 3);
  assert.equal(counts.udp, 1);
  assert.equal(counts.denied, 1);
  console.log(JSON.stringify({ results, counts }));
} finally {
  await browser?.close();
  for (const s of sockets) s.destroy();
  for (const close of cleanup.reverse()) close();
  await rm(tmp, { recursive: true, force: true });
}
