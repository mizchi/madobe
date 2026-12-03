import { setLabel, setText, text as tr } from "./guest-locale.js";

// The guest process mmaps /dev/fb0. A message on its PTY after each redraw
// lets the browser request a fresh frame without polling idle guest memory.
export async function runFramebuffer({
  vm,
  options,
  runtime,
  loadProvider,
  handoff,
  signal,
  status,
  append,
  machine,
}) {
  const desktop = document.querySelector("#desktop"),
    button = document.querySelector("#handoff");
  const canvas = document.createElement("canvas");
  canvas.tabIndex = 0;
  setLabel(canvas, "Linux フレームバッファ。矢印で移動、スペースで色を変更", "Linux framebuffer. Move with arrows, change color with Space.");
  canvas.style.cssText =
    "display:block;width:100%;height:100%;object-fit:contain;image-rendering:pixelated;touch-action:none";
  desktop.replaceChildren(canvas);
  const context = canvas.getContext("2d", { alpha: false });
  const codes = { ArrowLeft: 105, ArrowRight: 106, ArrowUp: 103, ArrowDown: 108, Space: 57 };
  const setKey = (down) => (e) => {
    const c = codes[e.code];
    if (c !== undefined) {
      e.preventDefault();
      if (!e.repeat) vm.evdev?.key(c, down);
    }
  };
  canvas.addEventListener("keydown", setKey(true), { signal });
  canvas.addEventListener("keyup", setKey(false), { signal });
  canvas.addEventListener("blur", () => vm.evdev?.releaseAll(), { signal });
  function pointer(e) {
    const r = canvas.getBoundingClientRect(),
      scale = Math.min(r.width / canvas.width, r.height / canvas.height);
    const x = (e.clientX - r.left - (r.width - canvas.width * scale) / 2) / (canvas.width * scale);
    const y = (e.clientY - r.top - (r.height - canvas.height * scale) / 2) / (canvas.height * scale);
    vm.evdev?.moveTo(x, y);
  }
  canvas.addEventListener("pointermove", pointer, { signal });
  canvas.addEventListener(
    "pointerdown",
    (e) => {
      canvas.focus();
      canvas.setPointerCapture(e.pointerId);
      pointer(e);
      if (e.button === 0) vm.evdev?.tabletButton(272, true);
    },
    { signal },
  );
  canvas.addEventListener(
    "pointerup",
    (e) => {
      if (e.button === 0) vm.evdev?.tabletButton(272, false);
    },
    { signal },
  );
  canvas.addEventListener("pointercancel", () => vm.evdev?.releaseAll(), { signal });
  let process = await vm.spawn("/opt/wayland/madobe-fb", [], { detachable: handoff });
  let resumed = false;
  for (;;) {
    const source = vm,
      activeProcess = process,
      ready = Promise.withResolvers(),
      changed = Promise.withResolvers();
    let switching;
    async function paint() {
      const frame = await source.readFrame();
      if (!frame || source !== vm || signal.aborted) return;
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
      }
      context.putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0);
      status.dataset.ready = "true";
      status.dataset.display = "fb";
      status.dataset.runtime = runtime;
      const prefix = runtime + " · /dev/fb0 · " + frame.width + " × " + frame.height;
      setText(status, prefix + "　矢印で移動、スペースで色を変更", prefix + " · Move with arrows, change color with Space");
      ready.resolve();
    }
    const draw = async () => {
      if (resumed) await paint();
      let tail = "";
      for await (const chunk of activeProcess.output.pipeThrough(new TextDecoderStream())) {
        const lines = (tail + chunk).split("\n");
        tail = lines.pop();
        let updated = false;
        for (const line of lines) {
          if (/^(FRAME|FBREADY)\r?$/.test(line)) updated = true;
          else append(line + "\n");
        }
        if (updated) await paint();
      }
      return await activeProcess.ended;
    };
    machine.attach(source);
    const ended = draw().then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    if (handoff && process.sessionId) {
      const target = runtime === "odin" ? "unkernel" : "odin";
      ready.promise.then(() => {
        if (!signal.aborted && !switching) {
          button.hidden = false;
          button.disabled = false;
          setText(button, target + " へ引き継ぐ", "Transfer to " + target);
        }
      });
      button.onclick = () => {
        if (switching || machine.powering) return;
        machine.state("saving");
        button.disabled = true;
        switching = (async () => {
          const provider = await loadProvider(target),
            id = process.sessionId;
          const saved = await source.snapshot({
            commit(state) {
              if (!state.ttys?.some((t) => t.id === id)) throw new Error(tr("端末を保存できませんでした", "Could not save the terminal"));
            },
          });
          return { provider, target, saved, id };
        })();
        switching.then(changed.resolve, (error) => {
          switching = undefined;
          machine.state("running");
          button.disabled = false;
          append("画面を引き継げませんでした　" + error + "\n");
        });
      };
    }
    const event = await Promise.race([ended, changed.promise]);
    const transfer = switching && (await switching.catch(() => undefined));
    button.onclick = null;
    button.disabled = true;
    if (!transfer) {
      if (signal.aborted || machine.powering) return;
      if (event.error) throw event.error;
      throw new Error("フレームバッファを終了しました " + JSON.stringify(event.result));
    }
    delete status.dataset.ready;
    const restored = { ...options, restore: transfer.saved, onProgress: undefined };
    try {
      vm = await transfer.provider.createKernel(restored);
      runtime = transfer.target;
    } catch (error) {
      signal.throwIfAborted();
      append("移行元で画面を再開します　" + error + "\n");
      vm = await (await loadProvider(runtime)).createKernel(restored);
    }
    process = await vm.attach(transfer.id, { replay: false });
    resumed = true;
  }
}
