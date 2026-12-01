// The same process and PTY contract runs against both providers and a real guest.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const guest = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const [runtime, agent] of [
    ["unkernel", "kwbox"],
    ["unkernel", "odin"],
    ["odin", "kwbox"],
    ["odin", "odin"],
  ]) {
    const page = await browser.newPage();
    const errors = [];
    const imports = new Set();
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => imports.add(new URL(request.url()).pathname));
    await page.goto(new URL("../", guest).href);
    await page.waitForFunction(() => crossOriginIsolated);
    const actual = await page.evaluate(
      async ({ base, runtime, agent }) => {
        const url = (path) => new URL(path, base).href;
        const path = runtime === "odin" ? "odin-runtime/runtime.mjs" : "node_modules/unkernel/dist/web.mjs";
        const { createKernel } = await import(url(path));
        const { guestBootImage } = await import(url("guest-agent.js"));
        const boot = await guestBootImage(new URL("guest.cpio.gz", base), agent);
        const vm = await createKernel({
          kernel: url("guest-kernel.wasm.gz"),
          ...boot,
          worker: true,
          cpus: 1,
          memoryMiB: 96,
          memoryFallbackMiB: [],
        });
        async function loopback() {
          // nc runs in the guest. Its child replies both before and after TCP FIN.
          const handler = '#!/bin/sh\nprintf "ready\\n"\ncat\nprintf "done\\n"\n';
          await vm.exec("sh", ["-ec", "cat >/tmp/tcp-echo; chmod +x /tmp/tcp-echo"], { input: handler });
          const server = await vm.spawn(
            "nc",
            ["-l", "-p", "18081", "-s", "127.0.0.1", "-e", "/tmp/tcp-echo"],
            { pty: false },
          );
          const drained = Promise.all([
            new Response(server.stdout).text(),
            new Response(server.stderr).text(),
          ]);
          let tcp;
          for (let attempt = 0; attempt < 80; attempt++) {
            try {
              tcp = await vm.connect(18081);
              break;
            } catch (error) {
              if (error.code !== "ECONNREFUSED") throw error;
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
          }
          if (!tcp) throw new Error("Guest TCP listener did not start");
          const received = new Response(tcp.readable).arrayBuffer();
          const writer = tcp.writable.getWriter();
          const data = Uint8Array.from({ length: 1024 * 1024 + 3 }, (_, i) => i % 197);
          await writer.write(data);
          await writer.close();
          const reply = new Uint8Array(await received);
          await tcp.close();
          await drained;
          const end = await server.ended;
          let refused = false;
          try {
            await vm.connect(18082);
          } catch (error) {
            refused = error.code === "ECONNREFUSED";
          }
          return {
            same: reply.length === data.length + 11 && data.every((byte, i) => reply[i + 6] === byte),
            greeting: new TextDecoder().decode(reply.subarray(0, 6)),
            trailer: new TextDecoder().decode(reply.subarray(-5)),
            refused,
            end,
          };
        }
        async function accounts() {
          const setup = await vm.exec("sh", [
            "-ec",
            [
              "mkdir -p /home/editor; chown 1654:1840 /home/editor",
              "echo 'editor:x:1654:1840::/home/editor:/bin/sh' >> /etc/passwd",
              "echo 'editors:x:1840:' >> /etc/group; echo 'review:x:1998:editor' >> /etc/group",
            ].join("; "),
          ]);
          if (setup.exitCode !== 0) throw new Error(setup.stderr);
          const script = 'printf "%s|%s|%s|%s|%s|%s" "$(id -u)" "$(id -g)" "$(id -G)" "$HOME" "$PWD" "$USER"';
          const named = await vm.exec("sh", ["-c", script], { user: "editor" });
          const numbered = await vm.exec("sh", ["-c", script], {
            user: 1654,
            env: { USER: "custom" },
            cwd: "/tmp",
          });
          const term = await vm.spawn("sh", ["-c", 'stat -c "%u:%g:%a" "$(tty)"'], { user: "editor" });
          const stat = (await new Response(term.output).text()).trim();
          const end = await term.ended;
          let missing = false;
          try {
            await vm.exec("id", [], { user: "absent" });
          } catch {
            missing = true;
          }
          return { named: named.stdout, numbered: numbered.stdout, stat, end, missing };
        }
        async function run() {
          const [identity, process, server] = await Promise.all([
            vm.exec("uname", ["-smr"]),

            vm.exec("sh", ["-c", 'printf "%s@%s" "$MADOBE" "$PWD"; printf err >&2; exit 23'], {
              env: { MADOBE: "日本語" },
              cwd: "/tmp",
            }),
            vm.exec("sh", ["-c", "cat /etc/inittab; readlink /proc/$PPID/exe"]),
          ]);
          // Send more than a receive window in both directions. Include all 256 byte values.
          const input = Uint8Array.from({ length: 1024 * 1024 + 37 }, (_, n) => (n * 79 + 23) & 255);
          const binary = await vm.exec("cat", [], { input, encoding: "buffer" });
          const same = binary.stdout.length === input.length && binary.stdout.every((b, i) => b === input[i]);
          const terminal = await vm.spawn("sh", ["-c", 'read line; stty size; printf "tty-%s" "$line"'], {
            cols: 46,
            rows: 13,
          });
          const output = new Response(terminal.output).text();
          await terminal.resize(77, 31);
          await terminal.write("madobe\n");
          const [tty, ended] = await Promise.all([output, terminal.ended]);
          const child = await vm.spawn("sleep", ["60"], { pty: false });
          const drained = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
          await child.kill("SIGTERM");
          const signal = await child.ended;
          await drained;
          let limited = false;
          try {
            await vm.exec("sh", ["-c", "printf 12345"], { maxBuffer: 3 });
          } catch (error) {
            limited = error.code === "ENOBUFS";
          }
          const digest = await vm.exec("sh", [
            "-c",
            "dd if=/dev/zero bs=65536 count=32 2>/dev/null | sha256sum",
          ]);
          const account = await accounts();
          const tcp = await loopback();
          const jit = runtime === "odin" ? await vm.jitStats() : null;
          return {
            server: server.stdout,
            identity,
            process,
            digest: digest.stdout.trim().split(" ")[0],
            jit,
            tcp,
            account,
            roundTripBytes: same ? input.length : 0,
            binaryExit: binary.exitCode,
            tty,
            ended,
            signal,
            limited,
          };
        }
        let timer;
        try {
          return await Promise.race([
            run(),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(runtime + " guest process contract timed out")),
                90000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
          await vm.stop();
        }
      },
      { base: guest.href, runtime, agent },
    );
    assert.match(actual.identity.stdout, /^Linux \S+ aarch64\n$/);
    assert.equal(actual.identity.exitCode, 0);
    const service = agent === "odin" ? "/opt/wayland/madobe-agent" : "/usr/bin/kwbox";
    assert.ok(actual.server.includes("::respawn:" + service), actual.server);
    assert.ok(actual.server.trimEnd().endsWith(service), actual.server);
    assert.deepEqual(actual.process, { stdout: "日本語@/tmp", stderr: "err", exitCode: 23, signal: null });
    assert.equal(actual.roundTripBytes, 1024 * 1024 + 37);
    assert.equal(actual.binaryExit, 0);
    assert.deepEqual(actual.account, {
      named: "1654|1840|1840 1998|/home/editor|/home/editor|editor",
      numbered: "1654|1840|1840 1998|/home/editor|/tmp|custom",
      stat: "1654:5:620",
      end: { type: "exit", code: 0 },
      missing: true,
    });
    assert.deepEqual(actual.tcp, {
      same: true,
      greeting: "ready\n",
      trailer: "done\n",
      refused: true,
      end: { type: "exit", code: 0 },
    });
    assert.equal(actual.digest, "5647f05ec18958947d32874eeb788fa396a05d0bab7c1b71f112ceb7e9b31eee");
    if (runtime === "odin") {
      assert.ok(actual.jit.enabled && actual.jit.compiled > 0, JSON.stringify(actual.jit));
      assert.equal(actual.jit.failed, 0, actual.jit.lastError);
      assert.equal(actual.jit.compiled - actual.jit.freed, actual.jit.live);
    }
    assert.match(actual.tty, /31 77[\r\n]+tty-madobe/);
    assert.deepEqual(actual.ended, { type: "exit", code: 0 });
    assert.deepEqual(actual.signal, { type: "signal", signal: 15, coreDumped: false });
    assert.ok(actual.limited);
    assert.deepEqual(errors, []);
    assert.equal(
      [...imports].some((path) => path.includes("/node_modules/unkernel/")),
      runtime === "unkernel",
    );
    console.log(
      JSON.stringify({
        runtime,
        agent,
        linux: actual.identity.stdout.trim(),
        roundTripBytes: actual.roundTripBytes,
        pty: "31x77",
        exit: 23,
        signal: 15,
      }),
    );
    await page.close();
  }
} finally {
  await browser.close();
}
