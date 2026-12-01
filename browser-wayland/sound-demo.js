// Play the guest's ALSA PCM with a browser AudioContext after a user gesture.
export function guestSound(signal, getVm) {
  const button = document.querySelector("#play-tone"),
    report = document.querySelector("#sound-status");
  let context,
    next = 0,
    frames = 0;
  const sources = new Set();
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      context ??= new AudioContext();
      await context.resume();
      const before = frames;
      const result = await getVm().exec("/opt/wayland/madobe-pcm", ["play16"]);
      if (result.exitCode || result.signal) throw new Error(result.stderr || "音声プロセスが終了しました");
      report.textContent = (frames - before).toLocaleString() + " フレーム再生";
      report.dataset.frames = String(frames - before);
    } catch (error) {
      if (!signal.aborted) report.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
  signal.addEventListener(
    "abort",
    () => {
      button.onclick = null;
      for (const source of sources) source.stop();
      context?.close().catch(() => {});
    },
    { once: true },
  );
  return {
    onChunk({ data, format, frames: count }) {
      frames += count;
      if (!context || context.state !== "running") return 0;
      const buffer = context.createBuffer(format.channels, count, format.rate);
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      for (let c = 0; c < format.channels; c++) {
        const out = buffer.getChannelData(c);
        for (let i = 0; i < count; i++) {
          const at = i * format.channels + c;
          out[i] = format.format === 1 ? (data[at] - 128) / 128 : view.getInt16(2 * at, true) / 32768;
        }
      }
      const now = context.currentTime;
      if (next > now + 0.3) return Math.round((next - now) * format.rate);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        source.disconnect();
      };
      const start = Math.max(next, now + 0.015);
      source.start(start);
      next = start + buffer.duration;
      return Math.round((next - now) * format.rate);
    },
  };
}
