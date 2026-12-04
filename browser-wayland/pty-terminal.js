import { FitAddon, Ghostty, Terminal } from "./terminal-renderer/ghostty-web.js";
import { setLabel, setText } from "./guest-locale.js";
import { installPtyKeyboardLayout } from "./keyboard-layout.js";

async function renderOutput(pty, terminal) {
  let pending = "";
  for await (const chunk of pty.output.pipeThrough(new TextDecoderStream())) {
    const output = pending + chunk;
    // Ghostty's title callback recognizes OSC in strings within one write.
    pending = output.match(/\x1b(?:\][^\x07\x1b]{0,1024}\x1b?)?$/)?.[0] ?? "";
    terminal.write(output.slice(0, output.length - pending.length));
  }
}

export async function loadPtyRenderer() {
  const ghostty = await Ghostty.load(new URL("../ghostty-vt.wasm", import.meta.url).href);
  return {
    async run({ vm, status, signal, timing, machine, embedded, keymap, suspend, resume }) {
      signal.throwIfAborted();
      const desktop = document.querySelector("#desktop");
      setLabel(desktop, "Linux ターミナル", "Linux terminal");
      const terminal = new Terminal({
        ghostty, fontSize: 14, fontFamily: "ui-monospace, monospace",
        theme: { foreground: "#f0f1ed", background: "#141820", cursor: "#a9dad5" },
      });
      const fit = new FitAddon();
      terminal.open(desktop);
      if (terminal.textarea) setLabel(terminal.textarea, "Linux ターミナルの入力", "Linux terminal input");
      installPtyKeyboardLayout(desktop, keymap, signal);
      terminal.loadAddon(fit);
      fit.fit();
      fit.observeResize();
      const focus = () => terminal.focus();
      window.addEventListener("madobe-focus", focus, { signal });

      terminal.onTitleChange(title => {
        document.title = title;
        if (title !== "Linux shell" || status.hasAttribute("data-shell")) return;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (signal.aborted || status.hasAttribute("data-shell")) return;
          setText(status, "Linux シェル", "Linux shell");
          status.dataset.memoryMiB = String(vm.memoryMiB);
          status.dataset.firstFrameMs = String(timing("firstFrame", "ページ開始 → 初回描画"));
          timing("shell", "ページ開始 → シェル初期化と初回描画");
          status.dataset.ready = "true";
          status.dataset.shell = "true";
        }));
      });
      const home = "/opt/wayland/root";
      try {
        let pty = await vm.spawn("/bin/sh", ["-i"], {
          cols: terminal.cols, rows: terminal.rows, detachable: true,
          cwd: home, env: { HOME: home, PATH: "/opt/wayland/bin:/bin:/usr/bin", ENV: "/opt/wayland/etc/profile-pty" },
        });
        if (!embedded) focus();
        for (;;) {
          signal.throwIfAborted();
          const current = pty;
          let saving;
          machine.attach(vm, () => {
            saving ??= suspend(current).then(state => {
              if (!state) saving = undefined;
              return state;
            });
          });
          current.resize(terminal.cols, terminal.rows);
          const input = Promise.withResolvers();
          const data = terminal.onData(text => {
            if (!saving) void current.write(text).catch(input.reject);
          });
          const size = terminal.onResize(({ cols, rows }) => {
            if (!saving) current.resize(cols, rows);
          });
          let error;
          try {
            await Promise.race([input.promise, renderOutput(current, terminal).then(() => current.ended)]);
          } catch (failure) {
            error = failure;
          } finally {
            data.dispose();
            size.dispose();
          }
          const saved = await saving;
          if (!saved) {
            if (error) throw error;
            return;
          }
          ({vm, pty} = await resume(saved));
        }
      } finally {
        window.removeEventListener("madobe-focus", focus);
        terminal.dispose();
      }
    },
  };
}
