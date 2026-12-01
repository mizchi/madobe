// The device ABI and pixel conversion are Odin. The Worker moves bounded
// strips between its two Wasm memories and passes ownership of finished frames.
export function graphicsDevice(core, guest, size, raise, send) {
  let addr = 0,
    mode = null,
    offered = null,
    mask = 0;
  const getView = () => new DataView(core.memory.buffer);
  const change = () => send({ type: "display-mode", mode });
  const onMask = (m) => {
    mask = m & 7;
    core.input_mask_set(mask);
    send({ type: "evdev-mask", mask });
    if (core.input_count()) raise();
  };
  function attach(p, w, h, stride, format) {
    if (p && !core.fb_validate(p, w, h, stride, format)) return 0;
    addr = Number(p);
    mode = addr ? { width: w, height: h, stride, format: format >>> 0 } : null;
    change();
    if (!mode || !offered?.dpi) return 0;
    const scale = Math.min(offered.width / w, offered.height / h);
    const mm = (px) => Math.min(65535, Math.max(1, Math.round((px * scale * 25.4) / offered.dpi)));
    return (mm(w) << 16) | mm(h);
  }
  function capture() {
    if (!mode) return null;
    const { width, height, stride } = mode,
      out = new Uint8ClampedArray(width * height * 4);
    const scratch = new Uint8Array(core.memory.buffer, core.fb_scratch(), 65536);
    const contiguous = stride === width * 4;
    for (let i = 0; i < width * height; ) {
      const n = Math.min(16384, contiguous ? width * height - i : width - (i % width));
      const p = addr + Math.floor(i / width) * stride + 4 * (i % width);
      scratch.set(guest.subarray(p, p + 4 * n));
      core.fb_to_rgba(n);
      out.set(scratch.subarray(0, n * 4), i * 4);
      i += n;
    }
    return { data: out, width, height };
  }
  const keys = ["keys", "buttons", "tabletButtons"];
  return {
    abi: {
      wasm_driver_fb_init: core.fb_init,
      wasm_driver_fb_mode() {
        offered = { ...size };
        return (size.width << 16) | size.height;
      },
      wasm_driver_fb_attach: attach,
      wasm_driver_input_init: core.input_init,
      wasm_driver_input_read: core.input_read,
      wasm_driver_input_state: onMask,
    },
    capture,
    resize(next) {
      size = next;
    },
    apply({ action, device, code, down, x, y }) {
      switch (action) {
        case "key":
          core.input_key(device, code, down);
          break;
        case "motion":
          core.input_motion(device, x, y);
          break;
        case "wheel":
          core.input_wheel(device, y);
          break;
        case "release":
          core.input_release();
          break;
      }
      if (core.input_count()) raise();
    },
    save() {
      const input = { mask, queue: [] };
      for (const [dev, key] of keys.entries()) {
        input[key] = [];
        for (let i = 0; i < 768; i++) if (core.input_held(dev, i)) input[key].push(i);
      }
      const view = getView();
      for (let i = 0; i < core.input_count(); i++) {
        const p = core.input_event(i);
        input.queue.push(
          view.getUint16(p, true),
          view.getUint16(p + 2, true),
          view.getUint16(p + 4, true),
          view.getInt32(p + 8, true),
        );
      }
      return { display: { addr, mode, offered }, input };
    },
    restore({ display, input }) {
      offered = display.offered;
      if (display.mode) {
        const { width, height, stride, format } = display.mode;
        if (!core.fb_validate(BigInt(display.addr), width, height, stride, format))
          throw new Error("Invalid framebuffer in snapshot");
        attach(BigInt(display.addr), width, height, stride, format);
      } else if (display.addr) throw new Error("Missing saved framebuffer mode");
      if (
        !Number.isInteger(input.mask) ||
        input.mask < 0 ||
        input.mask > 7 ||
        !Array.isArray(input.queue) ||
        input.queue.length % 4 ||
        input.queue.length > 16384
      )
        throw new Error("Invalid input queue in snapshot");
      onMask(input.mask);
      for (let i = 0; i < input.queue.length; i += 4) {
        const [dev, kind, code, value] = input.queue.slice(i, i + 4);
        if (
          ![dev, kind, code, value].every(Number.isInteger) ||
          value !== (value | 0) ||
          !core.input_restore_event(dev, kind, code, value)
        )
          throw new Error("Invalid input event in snapshot");
      }
      for (const [dev, key] of keys.entries()) {
        if (!Array.isArray(input[key])) throw new Error("Missing saved input devices");
        for (const code of input[key])
          if (!Number.isInteger(code) || !core.input_restore_key(dev, code))
            throw new Error("Invalid held key in snapshot");
      }
      core.input_release();
      if (core.input_count()) raise();
    },
  };
}
