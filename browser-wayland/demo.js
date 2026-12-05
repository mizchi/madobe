import { guestTools } from "./guest-tools.js";
import { serveDesktopGuest } from "./desktop-guest.js";
import { bindLocale, setText, text as tr } from "./guest-locale.js";
import { processMonitor } from "./process-monitor.js";
import { machineControls } from "./machine-controls.js";
import referenceKernel, {hybridKernel,odinKernel,smpKernel} from "./kernel-asset.js";
import { openGuestDisk } from "./guest-disk.js";
import { guestBootImage } from "./guest-agent.js";
import { installKeyboardLayout } from "./keyboard-layout.js";

const status = document.querySelector("#status");
const log = document.querySelector("#log");
bindLocale();
setText(status, "Linux を起動中…", "Starting Linux…");
const params = new URLSearchParams(location.search);
const cpu = params.get("cpu") ?? (params.get("cpujit")==="1"?"hybrid":"kwemu");
const bufferMode = params.get("buffers") ?? "session";
const kwshm = bufferMode === "kwshm";
const framebuffer = params.get("display") === "fb";
const soundEnabled = params.get("sound") === "1";
const wispNetwork = params.get("net") === "wisp";
const relayServers = wispNetwork ? params.getAll("relay") : [];
const fetchNetwork = params.get("net") === "fetch" || wispNetwork;
const share = params.get("share") === "1";
const browserCompositor = kwshm || bufferMode === "copy";
let runtime = params.get("runtime") ?? (cpu !== "kwemu" || kwshm || share || fetchNetwork || framebuffer || soundEnabled ? "odin" : "unkernel");
status.dataset.cpu = cpu;
const handoff = params.get("handoff") === "1";
const supportsSmp = runtime === "unkernel" && cpu === "kwemu" && !handoff;
const requestedCpus = params.get("cpus");
const cpus = Number(requestedCpus ?? (supportsSmp ? 4 : 1));
status.dataset.runtime = runtime;
const diskName = params.get("disk");
const agent = params.get("agent") ?? (runtime === "odin" ? "odin" : "kwbox");
status.dataset.agent = agent;
const requestedMemory = params.get("memory");
let memoryMiB = Number(requestedMemory ?? 96);
const requestedApp = params.get("app");
const directPty = requestedApp === "pty" && !framebuffer && runtime === "unkernel" && agent === "kwbox" && cpu === "kwemu"
  && diskName === null && !handoff && !share && !soundEnabled && !browserCompositor && !fetchNetwork
  && params.get("boot") !== "checkpoint" && params.get("windows") !== "wayland";
const app = framebuffer ? "fb" : directPty ? "pty" : ["foot", "pty"].includes(requestedApp) ? "foot" : "wev";
const managed = app === "foot" && params.get("windows") === "wayland" ? window.frameElement?.madobeWayland : undefined;
const checkpointMode = managed && params.get("checkpoint");
const lifetime = new AbortController();
let viewer;
let vm;
let shellReady = false;
let sharedTree;

function restart() {
  const url = params.has("tile") && window.frameElement?.madobeLaunchUrl?.();
  if (url && url !== location.href) location.replace(url);
  else location.reload();
}
const guestProcesses = processMonitor(() => {
  if (!vm || status.dataset.phase !== "running") throw new Error(tr("Linux は利用できません。", "Linux is unavailable."));
  return vm;
}, lifetime.signal);
const machine = machineControls({signal:lifetime.signal, status, stopPage:dispose, restart, beforeStop: guestProcesses.wait});
status.dataset.phase = "starting";

if (window.frameElement) {
  const frame = window.frameElement;
  frame.madobeProcessMonitor = guestProcesses;
  if (!managed) frame.madobeSetScale = scale => viewer?.output.setScale(scale);
  lifetime.signal.addEventListener("abort", () => { delete frame.madobeProcessMonitor; }, { once: true });
}

if (diskName !== null && app === "foot" && window.frameElement) {
  let filesystem;
  window.frameElement.madobeDocumentFiles = async () => {
    if (status.dataset.phase !== "running" || !status.dataset.shell) throw new Error(tr("Linux が利用できる状態になってからやり直してください。", "Wait for Linux to be ready and retry."));
    const getVm = () => {
      lifetime.signal.throwIfAborted();
      if (status.dataset.phase !== "running" || !status.dataset.shell) throw new Error(tr("Linux を起動または再開してください。", "Start or resume Linux."));
      return vm;
    };
    filesystem ??= import("./document-files.js").then(module => module.documentFiles(diskName, getVm, lifetime.signal, window.frameElement?.madobeTerminalConfig));
    return filesystem;
  };
  lifetime.signal.addEventListener("abort", () => {
    // pagehide can run after the parent has already removed the frame.
    if (window.frameElement) delete window.frameElement.madobeDocumentFiles;
  }, {once:true});
}

function timing(name, label, start = 0) {
  const entry = performance.measure("linux." + name, { start, end: performance.now() });
  const item = document.createElement("li");
  const labels = {
    assets: "VM creation → initramfs download",
    load: "VM creation → kernel start",
    modules: "Page and JavaScript modules",
    link: "Container start → Wayland connection",
    viewer: "Wayland viewer ready",
    client: "Wayland connection → first guest frame",
    firstFrame: "Page start → first frame",
    handoff: "Host switch → redraw",
    shell: "Page start → shell and first frame",
  };
  const elapsed = Math.round(entry.duration) + " ms";
  setText(item, label + "　" + elapsed, (labels[name] ?? label) + " · " + elapsed);
  document.querySelector("#timings").append(item);
  return Math.round(entry.duration);
}

function append(text) {
  log.textContent = (log.textContent + text.replace(/\x1b\[[0-9;]*m/g, "")).slice(-16000);
  log.scrollTop = log.scrollHeight;
}

async function captureGuest(guest, commit) {
  const start = performance.now();
  let writing = false;
  const options = commit ? { commit: (snapshot, signal) => {
    writing = true;
    return commit(snapshot, signal);
  }} : undefined;
  for (;;) {
    try {
      return await guest.snapshot(options);
    } catch (error) {
      if (runtime !== "unkernel" || writing || performance.now() - start > 7000 ||
          !/snapshot: (?:errno 16\b|.* in flight\b)/i.test(error.message)) throw error;
      await new Promise(resolve => setTimeout(resolve, 70));
      lifetime.signal.throwIfAborted();
    }
  }
}

async function restoreSuspended(provider, options) {
  for (;;) {
    await machine.waitForResume();
    lifetime.signal.throwIfAborted();
    try {
      return await provider.createKernel(options);
    } catch (error) {
      lifetime.signal.throwIfAborted();
      append("復元できませんでした　" + error + "\n");
      setText(document.querySelector("#machine output"), "復元できませんでした　" + error, "Could not restore Linux. " + error);
    }
  }
}

function dispose() {
  viewer?.dispose();
  viewer = undefined;
  lifetime.abort();
}

async function kernelForLaunch(loadKernelModule, kernelURL) {
  const cache = params.has("tile") && window.frameElement?.madobeKernelCache;
  if (!cache) return handoff ? loadKernelModule(kernelURL,{signal:lifetime.signal}) : kernelURL;
  const start = performance.now();
  const retained = cache.read(kernelURL.href);
  if (retained) {
    // The SDK tests instanceof in this iframe's realm.
    const module = structuredClone(retained);
    status.dataset.kernelCache = "hit";
    timing("module", "コンパイル済みカーネルの再利用", start);
    return module;
  }
  const module = await loadKernelModule(kernelURL, { signal: lifetime.signal });
  lifetime.signal.throwIfAborted();
  cache.write(kernelURL.href, module);
  status.dataset.kernelCache = "miss";
  timing("module", "カーネルの取得・コンパイル", start);
  return module;
}

async function readCheckpoint(initrd, kernelURL, cpus) {
  const cache = window.frameElement?.madobeKernelCache;
  if (params.get("boot") !== "checkpoint" || diskName !== null || !cache) return;
  const response = await fetch(new URL("boot-revisions.json",import.meta.url),{cache:"no-cache",signal:lifetime.signal});
  if (!response.ok) return;
  const versions = await response.json();
  const inputs = [kernelURL.pathname.split("/").at(-1),initrd];
  if (soundEnabled) inputs.push("odin-pcm/demo.cpio.gz");
  if (framebuffer) inputs.push("odin-fb/demo.cpio.gz");
  if (agent === "odin") inputs.push("odin-guest/agent.cpio.gz");
  if (inputs.some(name => !versions[name])) return;
  const key = [runtime,agent,bufferMode,memoryMiB,cpus,handoff,fetchNetwork,JSON.stringify(relayServers),params.get("jit") !== "0",...inputs.map(name => versions[name])].join("/");
  const bytes = cache.readCheckpoint(key);
  return {cache,key,bytes:bytes && new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength)};
}

async function boot(provider, cpus, saved) {
  if (![96, 128, 256].includes(memoryMiB)) throw new Error(tr("メモリは 96、128、256 MiB から指定してください", "Choose 96, 128, or 256 MiB of memory."));
  if(wispNetwork && !relayServers.length) throw new Error(tr("Wisp 中継サーバーの URL を relay で指定してください", "Specify a Wisp relay URL with relay."));
  const start = performance.now();
  let kernelStart;
  const kernelURL = cpus > 1 ? smpKernel : cpu === "odin" ? odinKernel : cpu === "hybrid" ? hybridKernel : referenceKernel;
  const initrd = directPty ? "console.cpio.gz" : app === "foot" ? "foot.cpio.gz" : "guest.cpio.gz";
  const checkpointEnabled = params.get("boot") === "checkpoint" && params.has("tile") && diskName === null;
  const loading = checkpointEnabled ? readCheckpoint(initrd, kernelURL, cpus).catch(() => {
    lifetime.signal.throwIfAborted();
    return undefined;
  }) : undefined;
  const layers = [];
  if(framebuffer) layers.push(new URL("odin-fb/demo.cpio.gz",import.meta.url));
  if(soundEnabled) layers.push(new URL("odin-pcm/demo.cpio.gz",import.meta.url));
  const image = () => guestBootImage(new URL(initrd, import.meta.url), agent, lifetime.signal, layers);
  const [kernel, checkpoint, volume, initialImage] = await Promise.all([
    kernelForLaunch(provider.loadKernelModule, kernelURL), loading,
    openGuestDisk(diskName, import.meta.url, lifetime.signal), checkpointEnabled || saved ? undefined : image(),
  ]);
  const options = {
    kernel, cpu, cpuJit:params.get("cpujit")==="1", cpuProfile:params.get("profile")==="1", cpuQuantum:params.has("quantum") ? Number(params.get("quantum")) : undefined, disks:volume.disks, worker:true, cpus, jit:params.get("jit") !== "0", memoryMiB,
    memoryFallbackMiB:[], signal:lifetime.signal,
    ...(handoff ? {shm:false,net:false} : kwshm ? {shm:true} : {}),
    ...(framebuffer ? {display:{width:320,height:192,dpi:96},shm:false,net:false} : {}),
    ...(soundEnabled ? {sound:(await import("./sound-demo.js")).guestSound(lifetime.signal,()=>vm)} : {}),
    ...(fetchNetwork ? {net:{kind:"net",backend:{kind:"wisp",servers:relayServers,routes:{"madobe.test":new URL("./",import.meta.url).href}}}} : {}),
    onProgress(event) {
      if (event.stage === "download" && event.what === "initrd" && event.done)
        timing("assets", "VM 作成 → initramfs 受信完了", start);
      if (event.stage === "start") {
        kernelStart = performance.now();
        timing("load", "VM 作成 → カーネル開始", start);
      }
    },
  };
  if (saved) {
    try {
      vm = await provider.createKernel({ ...options, restore: saved.snapshot });
      return { start, options, saved };
    } catch (error) {
      lifetime.signal.throwIfAborted();
      managed.notice("保存したセッションを復元できませんでした。保存データは保持しています。 " + error.message,
        "Could not restore the saved session. The saved data is still available. " + error.message);
      // A fresh mount can advance the disk generation even without user writes.
      throw error;
    }
  }
  if (checkpoint?.bytes) {
    try {
      const restore = runtime === "odin" ? checkpoint.bytes : provider.decodeSnapshot(checkpoint.bytes);
      vm = await provider.createKernel({...options,restore});
      status.dataset.checkpoint = "hit";
      timing("restore","起動チェックポイントの復元",start);
      return {start,kernelStart,options};
    } catch(error) {
      lifetime.signal.throwIfAborted();
      append("起動チェックポイントを再作成します　" + error + "\n");
    }
  }
  vm = await provider.createKernel({...options,...(initialImage ?? await image())});
  return {start,kernelStart,checkpoint,options};
}

function reportCpus(cpus) {
  const actual = vm.stats?.().cpus ?? 1;
  if (actual !== cpus) throw new Error(tr(`Linux は ${actual} vCPU で起動しました。設定値は ${cpus} です。`,
    `Linux started with ${actual} vCPU(s), but ${cpus} were requested.`));
  status.dataset.cpus = String(actual);
}

async function readIdentity({ start, kernelStart }) {
  const identity = await vm.exec("uname", ["-smr"]);
  if (identity.exitCode !== 0) throw new Error(identity.stderr);
  if (kernelStart !== undefined) timing("bootToUname", "カーネル開始 → uname 応答", kernelStart);
  timing("kernel", "VM 作成 → uname 応答（rootfs 展開込み）", start);
  append(identity.stdout);
  return identity.stdout.trim();
}

function connectDesktopCommands() {
  const request = window.frameElement?.madobeUiRequest;
  if (!request) return;
  const tools = guestTools(vm, lifetime.signal, { mountOnInstall:directPty });
  return serveDesktopGuest(vm, lifetime.signal, args => {
    if (args[0] !== "load") return request(args);
    if (args.length !== 2) throw new Error("Usage: madobe-ui load node|moonbit");
    if (status.dataset.phase !== "running") throw new Error("Linux is busy");
    return tools.load(args[1]);
  });
}

async function suspendPtySession(guest, pty) {
  machine.state("saving");
  try {
    await Promise.all([machine.waitForInspection(), guestProcesses.wait()]);
    let tty;
    const snapshot = await captureGuest(guest, state => {
      tty = state.ttys?.find(entry => entry.id === pty.sessionId);
      if (!tty || tty.pid !== pty.pid) throw new Error(tr("端末を保存できませんでした。", "Could not save the terminal."));
    });
    return { snapshot, tty };
  } catch (error) {
    if (lifetime.signal.aborted) return;
    machine.state("running");
    append("一時停止できませんでした　" + error + "\n");
  }
}

async function runPtyTerminal(providerReady, embedded) {
  const signal = lifetime.signal;
  const [mount, { provider, options }] = await Promise.all([
    import("./pty-terminal.js").then(module => module.loadPtyRenderer()),
    providerReady.then(async provider => {
      timing("modules", "ページと JS モジュール");
      const { options } = await boot(provider, cpus);
      reportCpus(cpus);
      return { provider, options };
    }),
  ]);
  const terminal = mount({
    desktop: document.querySelector("#desktop"), signal, keymap: params.get("keymap"),
    onTitle(title) {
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
    },
  });
  const home = "/opt/wayland/root";
  let closeDesktop;
  try {
    closeDesktop = connectDesktopCommands();
    let pty = await vm.spawn("/bin/sh", ["-i"], {
      ...terminal.size, detachable: true, cwd: home,
      env: { HOME: home, PATH: "/opt/wayland/bin:/bin:/usr/bin", ENV: "/opt/wayland/etc/profile-pty" },
    });
    if (!embedded) terminal.focus();
    for (;;) {
      signal.throwIfAborted();
      let saving;
      machine.attach(vm, () => {
        saving ??= suspendPtySession(vm, pty).then(state => {
          if (!state) saving = undefined;
          return state;
        });
      });
      let failure;
      try {
        await terminal.connect(pty, () => !saving);
      } catch (error) {
        failure = error;
      }
      const saved = await saving;
      if (!saved) {
        if (failure) throw failure;
        break;
      }
      closeDesktop?.();
      vm = await restoreSuspended(provider, { ...options, restore: saved.snapshot, onProgress: undefined });
      pty = await vm.attach(saved.tty, { replay: false });
      closeDesktop = connectDesktopCommands();
    }
  } finally {
    try {
      terminal.dispose();
    } finally {
      closeDesktop?.();
    }
  }
  if (!machine.powering && !signal.aborted) {
    setText(status, "終了しました。", "Linux exited.");
    document.querySelector("#restart").hidden = false;
    dispose();
  }
}

async function main() {
  const embedded = params.has("tile");
  document.documentElement.classList.toggle("tile", embedded);
  document.documentElement.classList.toggle("managed", Boolean(managed));
  document.documentElement.classList.toggle("pty", directPty);
  const terminalApp = app === "foot" || directPty;
  document.querySelector("#foot-help").hidden = !terminalApp;
  document.querySelector("#wev-help").hidden = terminalApp;
  setText(document.querySelector("h1"),
    terminalApp ? "Linux ターミナル" : "Linux / Wayland 入力デモ",
    terminalApp ? "Linux terminal" : "Linux / Wayland input demo");
  if (browserCompositor && handoff) throw new Error(tr("ホスト引き継ぎを使うには、リレーが画面を保持する session モードを選択してください。", "Select session mode to transfer a running guest."));
  if (!crossOriginIsolated || typeof WebAssembly.Suspending !== "function") {
    throw new Error(tr("cross-origin isolation と WebAssembly JSPI に対応したブラウザが必要です。", "This requires cross-origin isolation and WebAssembly JSPI."));
  }
  if(cpu==="odin" && (handoff||runtime!=="odin"))throw new Error(tr("独立 CPU は Odin 専用カーネルを使います。ホストの引き継ぎには共通カーネルを選択してください。", "The independent CPU uses an Odin-only kernel. Select the common kernel to transfer the guest."));
  if (cpu !== "kwemu" && cpu !== "hybrid" && cpu !== "odin") throw new Error("Unknown AArch64 CPU: "+cpu);
  if (runtime !== "unkernel" && runtime !== "odin") throw new Error("Unknown Linux runtime: " + runtime);
  if (![1, 2, 4].includes(cpus)) throw new Error(tr("vCPU 数は 1、2、4 から選んでください。", "Choose 1, 2, or 4 vCPUs."));
  if (cpus > 1 && !supportsSmp) {
    throw new Error(tr("複数 vCPU には unkernel / kwemu が必要です。ホスト引き継ぎは無効にしてください。",
      "Multiple vCPUs require unkernel / kwemu with host transfer turned off."));
  }
  const loadProvider = name => name === "odin"
    ? import("./odin-runtime/runtime.mjs")
    : import("./node_modules/unkernel/dist/web.mjs");
  const providerReady = loadProvider(runtime);
  if (directPty) return runPtyTerminal(providerReady, embedded);
  let [provider, wayland] = await Promise.all([
    providerReady, framebuffer ? undefined : import("./node_modules/wland/dist/client.mjs"),
  ]);
  timing("modules", "ページと JS モジュール");
  let storage, saved, options;
  // Only the session relay keeps Wayland clients alive when the viewer detaches.
  if (managed && !browserCompositor && checkpointMode !== "keep") {
    try {
      const { openTabSession, launchOptions } = await import("./tab-session.js");
      storage = await openTabSession(new URL("../", location.href).pathname, lifetime.signal);
      saved = await storage?.read();
      options = launchOptions(params);
    } catch (error) {
      managed.notice("Wayland の保存領域を読み込めませんでした。 " + error.message,
        "Could not read Wayland session storage. " + error.message);
      if (checkpointMode === "restore") throw error;
      storage = undefined;
    }
  }
  // Without an explicit override, the saved machine keeps its original CPU topology.
  const sessionCpus = saved && supportsSmp && requestedCpus === null ? saved.snapshot.cpus ?? 1 : cpus;
  if (managed && requestedMemory === null) {
    // The shared Wayland guest needs room for HiDPI buffers alongside the SMP kernel.
    memoryMiB = saved ? JSON.parse(saved.profile)[3] : sessionCpus > 1 ? 128 : 96;
  }
  const settings = [runtime, agent, cpu, memoryMiB, params.get("jit") !== "0", params.get("cpujit") === "1", diskName];
  // The original seven fields still identify existing single-CPU snapshots.
  if (sessionCpus > 1) settings.push(sessionCpus);
  const profile = JSON.stringify(settings);
  if (saved && saved.profile !== profile) {
    managed.notice("保存したセッションと起動設定が一致しません。保存データは保持しています。",
      "Startup settings differ from the saved session. The saved data is still available.");
    throw new Error(tr("保存時の起動設定で再試行してください。", "Retry with the saved startup settings."));
  }
  if (checkpointMode === "restore" && !saved) {
    throw new Error(tr("保存したセッションを開けませんでした。別のタブで利用中か、すでに復元済みです。", "Could not open the saved session. It may be in use in another tab or already restored."));
  }
  const bootTimes = await boot(provider, sessionCpus, saved);
  reportCpus(sessionCpus);
  if (storage) bootTimes.tab = { storage, profile, options };
  if (embedded && !managed) window.addEventListener("madobe-focus", () => {
    if (framebuffer) document.querySelector("#desktop canvas")?.focus();
    else viewer?.windows()[0]?.raise();
  }, {signal:lifetime.signal});
  if(framebuffer){
    if(bootTimes.checkpoint) {
      const {cache,key}=bootTimes.checkpoint;
      try {
        await readIdentity(bootTimes);
        const bytes=runtime==="odin"?await vm.snapshot({format:"bytes"}):provider.encodeSnapshot(await captureGuest(vm));
        lifetime.signal.throwIfAborted();
        cache.writeCheckpoint(key,bytes);status.dataset.checkpoint="stored";
      } catch(error) {lifetime.signal.throwIfAborted();append("起動チェックポイントを保存できませんでした　"+error+"\n");}
    }
    if (diskName !== null) {
      const mount = await vm.exec("sh", ["-ec", "mkdir -p /data && mount -t ext4 -o sync /dev/wda /data"]);
      if (mount.exitCode !== 0) throw new Error(mount.stderr);
    }
    document.querySelector("h1").textContent="Linux フレームバッファ";
    return (await import("./framebuffer-demo.js")).runFramebuffer({vm,options:bootTimes.options,runtime,loadProvider,handoff,signal:lifetime.signal,status,append,machine});
  }
  const desktop = document.querySelector("#desktop");
  installKeyboardLayout(desktop, params.get("keymap") ?? "browser", lifetime.signal);
  if (embedded && !managed) {
    // Mapping a late first frame must not take focus back from Notes.
    desktop.addEventListener("pointerdown", () => viewer?.windows()[0]?.raise(), {capture:true});
    // The default pointer-down action can move focus back to the frame body
    // when the Wayland canvas is being resized by the desktop.
    desktop.addEventListener("pointerup", () => {
      if (document.activeElement === document.body) viewer?.windows()[0]?.raise();
    }, {capture:true});
  }
  let resume = bootTimes.saved && { tty: bootTimes.saved.tty, identity: bootTimes.saved.identity, saved: bootTimes.saved };
  for (;;) {
    const closeDesktop = app === "foot" ? connectDesktopCommands() : undefined;
    let transfer;
    try {
      transfer = await runWayland(wayland, provider, bootTimes, resume, loadProvider);
    } finally {
      closeDesktop?.();
    }
    if (!transfer) return;
    viewer?.dispose();
    viewer = undefined;
    desktop.replaceChildren();
    delete status.dataset.ready;
    delete status.dataset.shell;
    const options = {...bootTimes.options,restore:transfer.snapshot,onProgress:undefined,
      ...(sharedTree ? {mounts:{"/opt/wayland/shared":sharedTree}} : {})};
    if (transfer.suspend) {
      vm = await restoreSuspended(provider, options);
    } else {
      try {
        vm = await transfer.provider.createKernel(options);
        runtime = transfer.target;
        provider = transfer.provider;
      } catch(error) {
        lifetime.signal.throwIfAborted();
        append("移行先を起動できなかったため元のホストで再開します　" + error + "\n");
        vm = await provider.createKernel(options);
      }
    }
    status.dataset.runtime = runtime;
    resume = {tty:transfer.tty,identity:transfer.identity,start:transfer.start};
  }
}

async function runWayland({ createStreamLink, createWland, ROLE_TOPLEVEL },provider,bootTimes,resume,loadProvider) {
  const listener = vm.vsock.listen(1023);
  const startViewer = performance.now();
  let launched = resume?.start;
  let connected;
  let identity = resume?.identity;
  const desktop = document.querySelector("#desktop");
  const embedded = params.has("tile");
  const tiles = managed && (await import("./wayland-tiles.js")).waylandTiles(managed, desktop);
  const replayed = Promise.withResolvers();
  const buffers = kwshm ? (await import("./wayland-buffers.js")).waylandBuffers(vm.shm,status) : undefined;
  const viewing = createWland({
    buffers,
    container: desktop, autoFocus: !embedded,
    scale: window.frameElement?.madobeOutputScale ?? undefined,
    link: createStreamLink({
      async *[Symbol.asyncIterator]() {
        for await (const stream of listener) {
          connected = performance.now();
          timing("link", "コンテナ起動から Wayland 接続まで", launched);
          if (browserCompositor) {
            let received = 0;
            const readable = stream.readable.pipeThrough(new TransformStream({
              transform(chunk, controller) {
                status.dataset.relayBytes = String(received += chunk.length);
                controller.enqueue(chunk);
              },
            }));
            yield {readable, writable:stream.writable, close:()=>stream.close()};
          } else yield stream;
        }
      },
      close: () => listener.close(),
    }),
    webgl: "never", clipboard: false, dnd: false,
    ...tiles?.options,
    onEvent(event) {
      if (event.type === "synced") replayed.resolve();
      tiles?.event(event);
      if (event.type === "error") append(event.detail+"\n");
      if (event.type === "title") {
        document.title = event.title;
        if (event.title === "Linux shell") shellReady = true;
      }
      if (event.type === "commit" && event.role === ROLE_TOPLEVEL && !status.dataset.ready && (browserCompositor || viewer?.engine.session())) {
        status.dataset.ready = "true";
        status.dataset.memoryMiB = String(vm.memoryMiB);
        timing("client", "Wayland 接続からアプリの初回描画まで", connected);
        status.dataset.firstFrameMs = String(timing("firstFrame", "ページ開始 → 初回描画"));
        const details = (handoff ? " · " + runtime : "") + (diskName ? " · /data: " + diskName : "");
        setText(status, identity + " · Wayland 接続済み" + details, identity + " · Wayland connected" + details);
        if (cpu !== "kwemu" && runtime === "odin") {
          vm.cpuStats().then(stats => {
            status.dataset.cpuInstructions = String(stats.instructions);
            status.dataset.cpuFallbacks = String(stats.fallbacks);
            status.dataset.cpuBulk=String(stats.bulkInstructions??0);
            status.dataset.cpuCompiled=String(stats.compiledInstructions??0);
            status.dataset.cpuReference = String(stats.referenceInstructions);
            if(stats.fallbackOpcodes) {status.dataset.cpuProfile=JSON.stringify(stats.fallbackOpcodes);status.dataset.hotLoops=JSON.stringify(stats.hotLoops); }
            append("初回描画までの AArch64 命令数　Odin " + stats.instructions + " · kwemu " + stats.referenceInstructions + "\n");
          }).catch(() => {});
        }
        if (resume) timing("handoff","ホスト切替 → Wayland の再描画",resume.start);
      }
      if (shellReady && status.dataset.ready && !status.dataset.shell) {
        status.dataset.shell = "true";
        timing("shell", "ページ開始 → シェル初期化・初回描画");
      }
    },
  }).then(session => {
    if (lifetime.signal.aborted) {
      session.dispose();
      return;
    }
    viewer = session;
    timing("viewer", "Wayland ビューアの準備", startViewer);
  });
  // A resumed relay may reconnect before createWland() resolves.
  if (resume) {
    await viewing;
  } else [identity] = await Promise.all([readIdentity(bootTimes),viewing]);
  if (!resume && bootTimes.checkpoint) {
    const {cache,key} = bootTimes.checkpoint;
    const captureStart = performance.now();
    try {
      const bytes = runtime === "odin"
        ? await vm.snapshot({format:"bytes"})
        : provider.encodeSnapshot(await captureGuest(vm));
      lifetime.signal.throwIfAborted();
      status.dataset.checkpointBytes = String(bytes.length);
      cache.writeCheckpoint(key,bytes);
      status.dataset.checkpoint = "stored";
      timing("checkpoint","起動チェックポイントの保存",captureStart);
    } catch(error) {
      lifetime.signal.throwIfAborted();
      append("起動チェックポイントを作成できませんでした　" + error + "\n");
    }
  }
  if (fetchNetwork && !resume) {
    append("ゲストの HTTP 接続を試す　wget -qO- http://madobe.test/boot-revisions.json\n");
    status.dataset.network=wispNetwork?"wisp":"fetch";
  }
  if (share && !resume) sharedTree=await (await import("./shared-files.js")).shareFiles(vm,lifetime.signal);
  if (!resume) launched = performance.now();
  const container = resume ? await vm.attach(resume.tty,{replay:false}) : await vm.spawn("/bin/sh", ["-ec", `
    ${diskName !== null ? "mkdir -p /opt/wayland/data && mount -t ext4 -o sync /dev/wda /opt/wayland/data" : ""}
    ${fetchNetwork ? "ip link set eth0 up && ip addr replace 10.0.2.15/24 dev eth0 && ip route replace default via 10.0.2.2 && mkdir -p /opt/wayland/etc && echo nameserver 10.0.2.3 > /opt/wayland/etc/resolv.conf" : ""}
    ${window.frameElement?.madobeUiRequest && memoryMiB >= 256 ? "mkdir -p /opt/wayland/root/.madobe-tools && mount -t tmpfs -o size=192m,mode=0700 tmpfs /opt/wayland/root/.madobe-tools" : ""}
    cp /bin/busybox /opt/wayland/bin/
    echo "guest pidns=$(readlink /proc/self/ns/pid) mntns=$(readlink /proc/self/ns/mnt)"
    exec /bin/unshare -mupif /bin/chroot /opt/wayland /bin/busybox sh /init "$1" "$2" "$3" "$4"
  `, "sh", app, bufferMode, soundEnabled ? "sound" : "", managed ? "managed" : ""],{detachable:!browserCompositor});
  const guest = vm;
  const button = document.querySelector("#handoff");
  const changed = Promise.withResolvers();
  let switching;
  let parking;
  async function saveTab(windows) {
    const { storage, profile, options } = bootTimes.tab;
    machine.state("saving");
    parking = (async () => {
      await guestProcesses.wait();
      return captureGuest(guest, async (snapshot, signal) => {
        const tty = snapshot.ttys?.find(entry => entry.id === container.sessionId);
        if (!tty || tty.pid !== container.pid || tty.pts !== container.pts) throw new Error(tr("Wayland セッションの PTY を保存できませんでした。", "Could not save the Wayland session PTY."));
        await storage.write({ snapshot, tty, profile, options, identity, windows }, signal);
      });
    })();
    try {
      await parking;
      dispose();
    } catch (error) {
      parking = undefined;
      machine.state("running");
      throw error;
    }
  }
  function capture(target, suspend) {
    if (switching || machine.powering) return;
    button.disabled = true;
    machine.state("saving");
    setText(status, suspend ? "Linux を一時停止しています…" : "端末を " + target + " へ引き継ぎ中…",
      suspend ? "Suspending Linux…" : "Transferring the terminal to " + target + "…");
    switching = (async () => {
      await Promise.all([machine.waitForInspection(), guestProcesses.wait()]);
      const start = performance.now();
      const nextProvider = suspend ? provider : await loadProvider(target);
      let tty;
      const snapshot = await captureGuest(guest, state => {
        tty = state.ttys?.find(entry => entry.id === container.sessionId);
        if (!tty) throw new Error(tr("ゲストの端末を保存できませんでした", "Could not save the guest terminal."));
      });
      return {provider:nextProvider,target,snapshot,tty,identity,start,suspend};
    })();
    switching.then(changed.resolve,error => {
      switching = undefined;
      if (lifetime.signal.aborted) return;
      machine.state("running");
      button.disabled = !handoff;
      setText(status, "スナップショットを保存できませんでした　" + error, "Could not save the snapshot. " + error);
    });
  }
  machine.attach(guest, container.sessionId ? () => capture(runtime, true) : undefined);
  if (resume?.saved) {
    await Promise.race([
      replayed.promise,
      new Promise((_, reject) => AbortSignal.timeout(10000).addEventListener("abort", () => reject(new Error(tr("Wayland の再接続がタイムアウトしました。", "Wayland reconnection timed out."))))),
    ]);
    const scene = new Set(viewer.windows().map(window => window.key));
    if (resume.saved.windows.some(window => !scene.has(window.key))) throw new Error(tr("保存した Wayland 窓を再接続できませんでした。保存データは保持しています。", "Could not reconnect the saved Wayland windows. The saved data is still available."));
    await bootTimes.tab.storage.consume().catch(error => managed.notice("復元しました。保存データの片付けに失敗しました。 " + error.message, "The session was restored, but removing the saved checkpoint failed. " + error.message));
    status.dataset.restored = "true";
    managed.checkpointChanged();
  }
  tiles?.attach(viewer, guest, machine, status, bootTimes.tab && container.sessionId ? saveTab : undefined, resume?.saved?.windows);
  if (handoff && container.sessionId) {
    const target = runtime === "odin" ? "unkernel" : "odin";
    const destination = target === "odin" ? "Odin" : "unkernel";
    setText(button, destination + " へ引き継ぐ", "Transfer to " + destination);
    button.hidden = false;
    button.disabled = false;
    button.onclick = () => capture(target, false);
  }
  async function watchContainer() {
    for await (const chunk of container.output.pipeThrough(new TextDecoderStream())) append(chunk);
    return await container.ended;
  }
  // Stopping at a snapshot also closes the old terminal connection. Wait for
  // its handoff result before interpreting that close as an application exit.
  const ended = watchContainer().then(result => ({result}),error => ({error}));
  const event = await Promise.race([changed.promise,ended]);
  button.onclick = null;
  button.disabled = true;
  const transfer = switching && await switching.catch(() => undefined);
  if (transfer) return transfer;
  if (parking) {
    await parking;
    dispose();
    return;
  }
  button.hidden = true;
  if (machine.powering || lifetime.signal.aborted) return;
  if (event.error) throw event.error;
  if (event.result?.type === "exit" && event.result.code === 0) {
    setText(status, "終了しました。", "Linux exited.");
    document.querySelector("#restart").hidden = false;
    dispose();
    return;
  }
  throw new Error("コンテナが終了しました " + JSON.stringify(event.result));

}

document.querySelector("#restart").onclick = restart;
window.addEventListener("pagehide", dispose, { once: true });
main().catch(error => {
  if (lifetime.signal.aborted || machine.powering) return;
  status.dataset.error = "true";
  setText(status, String(error), String(error));
  managed?.fail(status.textContent);
  document.querySelector("#restart").hidden = false;
  dispose();
});
