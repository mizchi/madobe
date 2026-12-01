export function displaySize(option) {
  const value = typeof option === "function" ? option() : option;
  const { width = 640, height = 480, dpi } = value ?? {};
  if (
    ![width, height].every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) ||
    (dpi !== undefined && (!Number.isFinite(dpi) || dpi <= 0))
  )
    throw new RangeError("Invalid framebuffer display size");
  return { width, height, dpi };
}
export function graphicsClient(send, request, onDisplay, onInput) {
  let mode = null,
    mask = 0,
    last = null,
    pending;
  const state = () => ({ keyboard: !!(mask & 1), mouse: !!(mask & 2), tablet: !!(mask & 4) });
  function key(device, code, down) {
    if (!(mask & (1 << device)) || !Number.isInteger(code) || code < 0 || code >= 768) return false;
    send({ type: "evdev", action: "key", device, code, down: !!down });
    return true;
  }
  function motion(device, x, y) {
    if (!(mask & (1 << device)) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (device === 2) {
      x = Math.min(32767, Math.max(0, Math.floor(x * 32768)));
      y = Math.min(32767, Math.max(0, Math.floor(y * 32768)));
    }
    send({ type: "evdev", action: "motion", device, x: Math.trunc(x), y: Math.trunc(y) });
    return true;
  }
  function wheel(device, y) {
    if (!(mask & (1 << device)) || !Number.isFinite(y)) return false;
    send({ type: "evdev", action: "wheel", device, y: Math.trunc(y) });
    return true;
  }
  function fresh() {
    return (pending ??= request()
      .then((frame) => (last = mode ? frame : null))
      .finally(() => {
        pending = undefined;
      }));
  }
  function copy(frame, out) {
    if (!frame) return null;
    if (!out) return frame;
    if (out.length < frame.data.length) throw new RangeError("Output framebuffer is too small");
    out.set(frame.data);
    return { ...frame, data: out };
  }
  return {
    display: {
      get mode() {
        return mode;
      },
    },
    evdev: {
      get mask() {
        return mask;
      },
      get state() {
        return state();
      },
      get keyboardOpen() {
        return !!(mask & 1);
      },
      get mouseOpen() {
        return !!(mask & 2);
      },
      get tabletOpen() {
        return !!(mask & 4);
      },
      key: (c, d) => key(0, c, d),
      button: (c, d) => key(1, c, d),
      tabletButton: (c, d) => key(2, c, d),
      move: (x, y) => motion(1, x, y),
      moveTo: (x, y) => motion(2, x, y),
      wheel: (y) => wheel(1, y),
      tabletWheel: (y) => wheel(2, y),
      releaseAll: () => send({ type: "evdev", action: "release" }),
    },
    setMode(value) {
      mode = value;
      last = null;
      onDisplay?.(value);
    },
    setMask(value) {
      mask = value;
      onInput?.(state());
    },
    requestFrame() {
      if (mode) fresh().catch(() => {});
    },
    frame(out) {
      if (mode) fresh().catch(() => {});
      return copy(last, out);
    },
    async readFrame(out) {
      return copy(await fresh(), out);
    },
  };
}
