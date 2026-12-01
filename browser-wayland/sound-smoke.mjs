// Test the same guest OSS client and live sound card against both hosts.
// Real kernel timing may insert trailing period padding and capture silence.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const base = new URL(process.argv[2] ?? "http://127.0.0.1:4173/desktop/linux/");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(30000);
  if (process.env.VERBOSE) page.on("console", (m) => console.log(m.text()));
  await page.goto(new URL("../", base).href);
  await page.waitForFunction(() => crossOriginIsolated);
  const result = await page.evaluate(async (base) => {
    const url = (n) => new URL(n, base),
      odin = await import(url("odin-runtime/runtime.mjs")),
      ref = await import(url("node_modules/unkernel/dist/web.mjs"));
    const { guestBootImage } = await import(url("guest-agent.js"));
    const image = await guestBootImage(url("guest.cpio.gz"), "odin", undefined, [
      url("odin-pcm/demo.cpio.gz"),
    ]);
    const kernel = await odin.loadKernelModule(url("guest-kernel.wasm.gz"));
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const stateEvents = [],
      chunks = [];
    const common = {
      kernel,
      worker: true,
      cpus: 1,
      memoryMiB: 96,
      memoryFallbackMiB: [],
      net: false,
      shm: false,
      sound: {
        rate: 48000,
        onChunk(c) {
          chunks.push(c);
        },
        onState(s, e) {
          stateEvents.push([e, s]);
        },
      },
      soundIn: {
        read(out) {
          out.fill(0.25);
          return out.length;
        },
      },
    };
    const path = "/opt/wayland/madobe-pcm";
    let vm, saved, pid, id;
    const rows = [];
    async function exec(prog, args) {
      const r = await vm.exec(prog, args);
      if (r.exitCode || r.signal) throw new Error(prog + " " + args?.join(" ") + ": " + JSON.stringify(r));
      return r.stdout;
    }
    async function waitFor(f, name) {
      const end = performance.now() + 5000;
      while (!f()) {
        if (performance.now() > end) throw new Error(name);
        await pause(10);
      }
    }
    async function checkPlay(eight) {
      await waitFor(() => chunks.reduce((n, c) => n + c.frames, 0) >= 4096, "missing playback frames");
      const f = chunks[0].format;
      if (f.rate !== (eight ? 8000 : 16000) || f.channels !== (eight ? 1 : 2) || f.format !== (eight ? 1 : 2))
        throw new Error("guest format " + JSON.stringify(f));
      const bytes = Uint8Array.from(chunks.flatMap((c) => Array.from(c.data)));
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < 4096; i++) {
        const sample = (Math.abs((i % 32) - 16) - 8) * 640;
        if (
          eight
            ? bytes[i] !== 128 + Math.trunc(sample / 256)
            : view.getInt16(i * 4, true) !== sample || view.getInt16(i * 4 + 2, true) !== -sample
        )
          throw new Error("PCM mismatch at " + i + " of " + bytes.length);
      }
      return { rate: f.rate, channels: f.channels, frames: 4096, bytes: 4096 * f.frameBytes };
    }
    async function marker(process, word) {
      const r = process.output.getReader();
      let text = "";
      try {
        while (!text.includes(word)) {
          const { value, done } = await r.read();
          if (done) throw new Error("guest ended: " + text);
          text += new TextDecoder().decode(value);
        }
      } finally {
        r.releaseLock();
      }
    }
    try {
      for (const [stage, api] of [odin, ref, odin].entries()) {
        chunks.length = stateEvents.length = 0;
        vm = await api.createKernel({ ...common, ...(saved ? { restore: saved } : image) });
        console.debug("audio host", stage);
        if (!stage) console.debug(await exec("sh", ["-c", "ls -l /dev/dsp /dev/snd/*"]));
        let p;
        if (!stage) {
          p = await vm.spawn(path, ["hold"], { detachable: true });
          pid = p.pid;
          id = p.sessionId;
          await marker(p, "PCM-OPEN");
        } else {
          p = await vm.attach(id, { replay: false });
          if (p.pid !== pid) throw new Error("sound process changed");
        }
        await p.write("p\n");
        await marker(p, "PCM-DRAIN");
        const held = await checkPlay(false);
        if (!vm.sound.state.open) throw new Error("open PCM lost");
        if (stage < 2) {
          saved = await vm.snapshot({ commit() {} });
          if (!saved.devices.sound?.state.open || !saved.devices.soundIn)
            throw new Error("snapshot lost sound");
          rows.push({
            host: stage === 1 ? "unkernel" : "odin",
            pid,
            held,
            events: stateEvents.map(([e]) => e),
          });
        } else {
          await p.write("q\n");
          await waitFor(() => !vm.sound.state.open, "guest did not close");
          rows.push({ host: "odin", pid, held, events: stateEvents.map(([e]) => e) });
        }
        await vm.stop();
        vm = null;
      }
      for (const [name, api] of [
        ["odin", odin],
        ["unkernel", ref],
      ]) {
        vm = await api.createKernel({ ...common, ...image });
        const probes = [];
        for (const bits of [8, 16]) {
          chunks.length = stateEvents.length = 0;
          await exec(path, ["play" + bits]);
          const played = await checkPlay(bits === 8);
          const doc = await exec("sh", [
            "-ec",
            path + " capture" + bits + " >/tmp/samples; base64 /tmp/samples",
          ]);
          const data = Uint8Array.from(atob(doc), (c) => c.charCodeAt(0));
          const dv = new DataView(data.buffer);
          let captured = 0;
          if (data.length !== played.bytes) throw new Error("capture length " + data.length);
          for (let i = 0; i < 4096; i++) {
            if (bits === 8) {
              if (data[i] === 160) captured++;
              else if (data[i] !== 128) throw new Error("invalid U8 sample " + data[i]);
            } else {
              const v = dv.getInt16(i * 4, true);
              if (v !== dv.getInt16(i * 4 + 2, true) || (v !== 0 && v !== 8192))
                throw new Error("invalid stereo sample " + v);
              if (v === 8192) captured++;
            }
          }
          if (captured < 160) throw new Error("no capture source samples: " + captured);
          probes.push({ played, captured });
        }
        rows.push({ host: name, probes });
        await vm.stop();
        vm = null;
      }
      let reader, writer;
      const ringOptions = {
        ...common,
        sound: {
          onRing(ring) {
            reader = new ref.SoundRingReader(ring);
          },
        },
        soundIn: {
          onRing(ring) {
            writer = new ref.SoundInRingWriter(ring);
          },
        },
      };
      vm = await odin.createKernel({ ...ringOptions, ...image });
      let records = 0,
        total = 0;
      const seenEvents = [];
      const drain = () => {
        for (let r; (r = reader.readNext()); ) {
          if (r.event) {
            seenEvents.push(r.event);
            continue;
          }
          const count = r.data.length / r.format.frameBytes;
          chunks.push({ data: r.data.slice(), format: r.format, frames: count });
          total += count;
          records++;
        }
        reader.setQueuedFrames(0);
        if (writer.rate() && writer.level() < writer.rate() / 10)
          writer.write(new Float32Array(Math.ceil(writer.rate() / 16)).fill(-0.5));
      };
      const timer = setInterval(drain, 5);
      try {
        // Exceed the 256 KiB capacity cumulatively, exercising wrapped headers and PCM.
        for (let i = 0; i < 17; i++) {
          chunks.length = 0;
          await exec(path, ["play16"]);
          drain();
          await checkPlay(false);
        }
        const input = await vm.exec(path, ["capture16"], { encoding: "buffer" });
        if (input.exitCode || input.stdout.byteLength !== 16384) throw new Error("capture ring read failed");
        const dv = new DataView(input.stdout.buffer, input.stdout.byteOffset, input.stdout.byteLength);
        let nonzero = 0;
        for (let i = 0; i < 4096; i++) {
          const sample = dv.getInt16(i * 4, true);
          if (dv.getInt16(i * 4 + 2, true) !== sample || (sample !== 0 && sample !== -16384))
            throw new Error("bad ring PCM");
          if (sample !== 0) nonzero++;
        }
        if (
          nonzero < 160 ||
          reader.droppedBytes() !== 0 ||
          seenEvents.filter((e) => e === "drain").length !== 17
        )
          throw new Error("sound ring loss");
        rows.push({ host: "odin", upstreamRingReader: true, records, total, captured: nonzero });
      } finally {
        clearInterval(timer);
      }
      return rows;
    } finally {
      await vm?.stop();
    }
  }, base.href);
  assert.equal(result.length, 6);
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
