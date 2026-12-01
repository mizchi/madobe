// The owner may supply a callback or hand the shared ring to an AudioWorklet.
// Rings follow the pinned SDK's SPSC layout so existing worklets can be reused.
const closed = () => ({ open: false, playing: false, format: null });
export function soundClient(sound, soundIn, shared, post, signal) {
  const allocate = (option, bytes) =>
    shared && typeof SharedArrayBuffer === "function" && option?.onRing
      ? new SharedArrayBuffer(64 + bytes)
      : null;
  const outputRing = allocate(sound, 1 << 18),
    inputRing = allocate(soundIn, (1 << 15) * 4);
  const states = [closed(), closed()],
    sinks = [sound, soundIn];
  const rate = Math.round(sound?.rate ?? 0);
  const options = {
    play: !!sound,
    capture: !!soundIn,
    rate: rate > 0 && rate < 1e6 ? rate : 0,
    chunks: !!sound?.onChunk && !outputRing,
    read: !!soundIn?.read && !inputRing,
    outputRing,
    inputRing,
  };
  if (outputRing) sound.onRing(outputRing);
  if (inputRing) soundIn.onRing(inputRing);
  signal.addEventListener(
    "abort",
    () => {
      if (inputRing) Atomics.store(new Int32Array(inputRing, 0, 16), 2, 0);
      for (let i = 0; i < 2; i++)
        if (states[i].open) {
          states[i] = closed();
          sinks[i]?.onState?.(states[i], "close");
        }
    },
    { once: true },
  );
  return {
    options,
    get output() {
      return sound ? { state: states[0], playing: states[0].playing } : undefined;
    },
    get input() {
      return soundIn ? { state: states[1], capturing: states[1].playing } : undefined;
    },
    receive(m) {
      if (m.kind === "state") {
        states[m.direction] = m.state;
        sinks[m.direction]?.onState?.(m.state, m.event);
      } else if (m.kind === "pcm") {
        let queued = 0;
        try {
          queued = Number(sound.onChunk(m.chunk)) || 0;
        } finally {
          post({
            type: "sound-reply",
            kind: "played",
            frames: m.chunk.frames,
            queued: Math.max(0, Math.min(0x7fffffff, Math.round(queued))),
            generation: m.generation,
          });
        }
      } else if (m.kind === "pull") {
        const samples = new Float32Array(m.frames);
        let count = 0;
        try {
          count = Math.min(m.frames, Math.max(0, Math.trunc(soundIn.read(samples, m.rate)) || 0));
        } finally {
          post(
            {
              type: "sound-reply",
              kind: "captured",
              samples: samples.subarray(0, count),
              generation: m.generation,
            },
            [samples.buffer],
          );
        }
      }
    },
  };
}
