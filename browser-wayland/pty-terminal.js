import { FitAddon, Ghostty, Terminal } from "./terminal-renderer/ghostty-web.js";
import { setLabel } from "./guest-locale.js";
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
  return function mountPtyTerminal({ desktop, signal, keymap, onTitle }) {
    signal.throwIfAborted();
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
    terminal.onTitleChange(onTitle);
    const focus = () => terminal.focus();
    window.addEventListener("madobe-focus", focus, { signal });

    return {
      get size() { return { cols: terminal.cols, rows: terminal.rows }; },
      focus,
      // Each attachment owns its handlers. The renderer and scrollback live
      // across guest replacement, including while no PTY is attached.
      async connect(pty, canSend) {
        signal.throwIfAborted();
        pty.resize(terminal.cols, terminal.rows);
        const input = Promise.withResolvers();
        const data = terminal.onData(text => {
          if (canSend()) void pty.write(text).catch(input.reject);
        });
        const size = terminal.onResize(({ cols, rows }) => {
          if (canSend()) pty.resize(cols, rows);
        });
        try {
          await Promise.race([input.promise, renderOutput(pty, terminal).then(() => pty.ended)]);
        } finally {
          data.dispose();
          size.dispose();
        }
      },
      dispose() {
        window.removeEventListener("madobe-focus", focus);
        terminal.dispose();
      },
    };
  };
}
