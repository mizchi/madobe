// The Odin device owns format negotiation, sample encoding and guest DMA.
// Browser-specific operations here move bounded buffers across the worker.
const events = ["close", "open", "prepare", "start", "stop", "drain"];
const closed = () => ({ open: false, playing: false, format: null });
const sharedViews = (buffer, Type) =>
  buffer && {
    control: new Int32Array(buffer, 0, 16),
    data: new Type(buffer, 64),
  };
export async function soundDevice(opts, guest, send) {
  const states = [closed(), closed()];
  const tx = sharedViews(opts.outputRing, Uint8Array),
    rx = sharedViews(opts.inputRing, Float32Array);
  const headers = tx && new Int32Array(opts.outputRing);
  const generations = [0, 0];
  let wasm,
    probed = false,
    sequence = 0,
    eventSequence = 0,
    ringFrames = 0,
    pendingFrames = 0,
    sinkDelay = 0;
  const captureQueue = [];
  let buffered = 0,
    offset = 0,
    pulling = false,
    primed = false;
  function ringRecord(rate, packed, data, seq, frames = 0) {
    const n = data?.length ?? 0,
      size = 16 + Math.ceil(n / 16) * 16,
      cap = tx.data.length;
    const head = Atomics.load(tx.control, 0),
      tail = Atomics.load(tx.control, 1);
    if (size + (n ? 256 : 0) > cap - ((head - tail) >>> 0)) {
      if (n) Atomics.add(tx.control, 3, n);
      return;
    }
    const pos = head & (cap - 1),
      word = (64 + pos) >> 2;
    headers.set([seq, rate, packed, n], word);
    if (n) {
      const start = (pos + 16) & (cap - 1),
        first = Math.min(n, cap - start);
      tx.data.set(data.subarray(0, first), start);
      tx.data.set(data.subarray(first), 0);
      ringFrames = (ringFrames + frames) | 0;
    }
    Atomics.store(tx.control, 0, (head + size) | 0);
  }
  function pull() {
    const state = states[1];
    if (
      !opts.read ||
      !state.playing ||
      !state.format ||
      pulling ||
      buffered >= Math.ceil(state.format.rate / 20)
    )
      return;
    pulling = true;
    send({
      type: "sound",
      kind: "pull",
      rate: state.format.rate,
      frames: Math.ceil(state.format.rate / 16),
      generation: generations[1],
    });
  }
  const imports = {
    state_event(direction, code, rate, channels, format) {
      const event = events[code];
      states[direction] = {
        open: code !== 0,
        playing: code === 3,
        format: format ? { rate, channels, format, frameBytes: format * channels } : null,
      };
      if (direction === 0) {
        if (code === 1 || code === 2) {
          generations[0]++;
          pendingFrames = 0;
          sinkDelay = 0;
          if (tx) Atomics.store(tx.control, 2, 0);
        }
        if (tx) ringRecord(0, 0x10000 | [5, 0, 1, 2, 3, 4][code], null, ++eventSequence);
      } else {
        generations[1]++;
        captureQueue.length = 0;
        buffered = offset = 0;
        pulling = false;
        primed = false;
        if (rx) {
          if (code === 3) {
            Atomics.store(rx.control, 1, Atomics.load(rx.control, 0));
            Atomics.add(rx.control, 3, 1);
          }
          Atomics.store(rx.control, 2, code === 3 ? rate : 0);
        }
      }
      send({ type: "sound", kind: "state", direction, state: states[direction], event });
      if (direction === 1 && code === 3) pull();
    },
    play_frames(addr, n, frames) {
      const format = states[0].format;
      if (tx) {
        ringRecord(
          format.rate,
          (format.channels << 8) | format.format,
          guest.subarray(addr, addr + n),
          ++sequence,
          frames,
        );
        return (
          Math.max(0, (ringFrames - Atomics.load(tx.control, 4)) | 0) +
          Math.max(0, Atomics.load(tx.control, 2))
        );
      }
      if (!opts.chunks) return 0;
      if ((pendingFrames + frames) * format.frameBytes <= 262144) {
        const data = guest.slice(addr, addr + n);
        send({ type: "sound", kind: "pcm", chunk: { data, format, frames }, generation: generations[0] }, [
          data.buffer,
        ]);
        pendingFrames += frames;
      }
      return pendingFrames + sinkDelay;
    },
    capture_frames(ptr, requested) {
      const out = new Float32Array(wasm.memory.buffer, ptr, requested);
      if (rx) {
        const head = Atomics.load(rx.control, 0);
        let tail = Atomics.load(rx.control, 1);
        let avail = (head - tail) >>> 0;
        const target = Math.ceil(states[1].format.rate / 20);
        if (avail > target * 4) {
          Atomics.add(rx.control, 5, avail - target);
          tail = (head - target) | 0;
          avail = target;
        }
        if (!primed && avail < target) return 0;
        const n = Math.min(requested, avail);
        for (let i = 0; i < n; i++) out[i] = rx.data[(tail + i) & (rx.data.length - 1)];
        primed = n === requested;
        if (!primed) Atomics.add(rx.control, 6, 1);
        Atomics.store(rx.control, 1, (tail + n) | 0);
        return n;
      }
      let used = 0;
      while (used < requested && captureQueue.length) {
        const head = captureQueue[0],
          n = Math.min(requested - used, head.length - offset);
        out.set(head.subarray(offset, offset + n), used);
        used += n;
        offset += n;
        buffered -= n;
        if (offset === head.length) {
          captureQueue.shift();
          offset = 0;
        }
      }
      pull();
      return used;
    },
    copy_capture(addr, ptr, n) {
      guest.set(new Uint8Array(wasm.memory.buffer, ptr, n), addr);
    },
  };
  const module = new URL("sound.wasm", import.meta.url);
  wasm = (await WebAssembly.instantiateStreaming(fetch(module), { audio: imports })).instance.exports;
  wasm.configure(opts.play, opts.capture, opts.rate, guest.length);
  return {
    abi: {
      wasm_driver_sound_init() {
        probed = true;
        return wasm.sound_init();
      },
      wasm_driver_sound_event: (...args) => wasm.sound_event(0, ...args),
      wasm_driver_sound_capture_event: (...args) => wasm.sound_event(1, ...args),
      wasm_driver_sound_write: wasm.sound_write,
      wasm_driver_sound_read: wasm.sound_read,
    },
    reply(m) {
      if (m.kind === "played" && m.generation === generations[0]) {
        pendingFrames = Math.max(0, pendingFrames - m.frames);
        sinkDelay = m.queued;
      } else if (m.kind === "captured" && m.generation === generations[1]) {
        pulling = false;
        if (m.samples.length) {
          captureQueue.push(m.samples);
          buffered += m.samples.length;
        }
      }
    },
    save() {
      return {
        ...(opts.play ? { sound: probed ? { state: states[0] } : null } : {}),
        ...(opts.capture ? { soundIn: probed ? { state: states[1] } : null } : {}),
      };
    },
    restore(devices) {
      for (const [direction, key] of ["sound", "soundIn"].entries()) {
        if (!devices[key]) continue;
        probed = true;
        const state = devices[key].state,
          f = state?.format;
        if (
          typeof state?.open !== "boolean" ||
          typeof state.playing !== "boolean" ||
          (f &&
            (![1, 2].includes(f.channels) ||
              ![1, 2].includes(f.format) ||
              !Number.isInteger(f.rate) ||
              f.rate <= 0 ||
              f.frameBytes !== f.channels * f.format)) ||
          (state.playing && (!state.open || !f))
        )
          throw new Error("Invalid sound snapshot");
        if (state.open) wasm.sound_event(direction, 1, 0, 0, 0);
        if (state.open && f) wasm.sound_event(direction, 2, f.rate, f.channels, f.format);
        if (state.playing) wasm.sound_event(direction, 3, 0, 0, 0);
      }
    },
  };
}
