import { setText, text as tr } from "./guest-locale.js";
// Bind the controls to the current Worker. A resume or handoff replaces it.
export function machineControls({ signal, status, stopPage, restart, beforeStop }) {
  const menu = document.querySelector("#machine");
  const diagnostics = menu.querySelector("output");
  const suspend = document.querySelector("#suspend");
  const resume = document.querySelector("#resume");
  const refresh = document.querySelector("#inspect");
  const shut = document.querySelector("#poweroff");
  const reboot = document.querySelector("#reboot");
  let vm, read, onSuspend, powering = false;
  const buttons = [refresh, shut, reboot];

  function state(phase) {
    status.dataset.phase = phase;
    const running = phase === "running";
    if (phase === "off") {
      delete status.dataset.ready;
      delete status.dataset.shell;
    }
    for (const button of buttons) button.disabled = !running;
    suspend.hidden = !onSuspend;
    suspend.disabled = !running;
    resume.hidden = phase !== "suspended";
    menu.setAttribute("aria-busy", String(["saving", "resuming", "stopping"].includes(phase)));
  }

  async function inspect() {
    if (!vm || status.dataset.phase !== "running" || refresh.disabled) return;
    const source = vm;
    refresh.disabled = true;
    const pending = read = source.exec("sh", ["-ec", [
      "uname -smr",
      "awk '{printf \"稼働時間 %.0f 秒\\n\", $1}' /proc/uptime",
      "awk '/^MemTotal:/ {total=$2} /^MemAvailable:/ {free=$2} END {printf \"メモリ %.1f / %.1f MiB\\n\",(total-free)/1024,total/1024}' /proc/meminfo",
      "printf '\\nプロセス\\n'; ps -o pid,comm",
      "printf '\\nファイルシステム\\n'; df -h",
      "printf '\\nネットワーク\\n'; cat /proc/net/dev",
    ].join("\n")]);
    try {
      const result = await pending;
      if (result.exitCode !== 0) throw new Error(result.stderr);
      if (vm === source) {
        const heading = status.dataset.runtime + " / " + status.dataset.cpu;
        const english = result.stdout.replace(/^稼働時間 (.*) 秒$/m, "Uptime $1 s").replace(/^メモリ /m, "Memory ")
          .replace(/^プロセス$/m, "Processes").replace(/^ファイルシステム$/m, "Filesystems").replace(/^ネットワーク$/m, "Network");
        setText(diagnostics, heading + "\n" + result.stdout, heading + "\n" + english);
      }
    } catch (error) {
      if (vm === source) setText(diagnostics, "取得できませんでした　" + error.message, "Could not read system status. " + error.message);
    } finally {
      if (read === pending) read = undefined;
      if (vm === source && status.dataset.phase === "running") refresh.disabled = false;
    }
  }

  async function power(rebootAfter) {
    if (!vm || status.dataset.phase !== "running") return;
    const source = vm;
    powering = true;
    state("stopping");
    const handoff = document.querySelector("#handoff");
    const canHandoff = !handoff.disabled;
    handoff.disabled = true;
    let timer, exit;
    try {
      await beforeStop?.();
      // The PTY may disappear before poweroff can return its exit status.
      const failure = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(tr("Linux の停止がタイムアウトしました", "Linux shutdown timed out"))), 15000);
        source.exec("sh", ["-ec", "sync; exec poweroff -f"]).then(result => {
          if (result.exitCode) reject(new Error(result.stderr));
        }, () => {});
      });
      exit = await Promise.race([source.exited, failure]);
      if (exit.kind !== "halt" || exit.code !== 0) throw new Error(exit.reason);
      stopPage();
      state("off");
      setText(status, "Linux をシャットダウンしました。", "Linux shut down.");
      document.querySelector("#restart").hidden = false;
      if (rebootAfter) restart();
    } catch (error) {
      if (!signal.aborted) {
        diagnostics.textContent = error.message;
        if (exit) {
          stopPage();
          setText(status, "Linux が停止しました　" + error.message, "Linux stopped. " + error.message);
          status.dataset.error = "true";
          document.querySelector("#restart").hidden = false;
        } else {
          state("running");
          handoff.disabled = !canHandoff;
        }
      }
    } finally {
      clearTimeout(timer);
      powering = false;
    }
  }

  shut.onclick = () => power(false);
  reboot.onclick = () => power(true);
  refresh.onclick = inspect;
  menu.addEventListener("toggle", () => { if (menu.open) void inspect(); });
  signal.addEventListener("abort", () => {
    vm = onSuspend = undefined;
    state("off");
  }, { once: true });
  function attach(source, save) {
    vm = source;
    onSuspend = save;
    suspend.onclick = save ?? null;
    state("running");
    if (menu.open) void inspect();
  }
  return {
    attach, state,
    shutdown: () => power(false),
    waitForInspection: () => read?.catch(() => {}),
    get powering() { return powering; },
    waitForResume() {
      vm = onSuspend = undefined;
      state("suspended");
      setText(status, "Linux を一時停止しました。このタブで再開できます。", "Linux suspended. Resume it in this tab.");
      menu.open = true;
      return new Promise(resolve => {
        resume.onclick = () => {
          resume.onclick = null;
          state("resuming");
          setText(status, "Linux を復元しています…", "Restoring Linux…");
          resolve();
        };
      });
    },
  };
}
