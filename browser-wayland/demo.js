import { machineControls } from "./machine-controls.js";
import referenceKernel, {hybridKernel,odinKernel} from "./kernel-asset.js";
import { openGuestDisk } from "./guest-disk.js";
import { guestBootImage } from "./guest-agent.js";
import { createStreamLink, createWland, ROLE_TOPLEVEL } from "./node_modules/wland/dist/client.mjs";

const status = document.querySelector("#status");
const log = document.querySelector("#log");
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
const kernelURL = cpu==="odin" ? odinKernel : cpu === "hybrid" ? hybridKernel : referenceKernel;
let runtime = params.get("runtime") ?? (cpu !== "kwemu" || kwshm || share || fetchNetwork || framebuffer || soundEnabled ? "odin" : "unkernel");
status.dataset.cpu = cpu;
const handoff = params.get("handoff") === "1";
status.dataset.runtime = runtime;
const diskName = params.get("disk");
const agent = params.get("agent") ?? (runtime === "odin" ? "odin" : "kwbox");
status.dataset.agent = agent;
const memoryMiB = Number(params.get("memory") ?? 96);
const app = framebuffer ? "fb" : params.get("app") === "foot" ? "foot" : "wev";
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
const machine = machineControls({signal:lifetime.signal, status, stopPage:dispose, restart});
status.dataset.phase = "starting";

if (diskName !== null && app === "foot" && window.frameElement) {
  let filesystem;
  window.frameElement.madobeDocumentFiles = async () => {
    if (status.dataset.phase !== "running" || !status.dataset.shell) throw new Error("Linux が利用できる状態になってからやり直してください。");
    const getVm = () => {
      lifetime.signal.throwIfAborted();
      if (status.dataset.phase !== "running" || !status.dataset.shell) throw new Error("Linux を起動または再開してください。");
      return vm;
    };
    filesystem ??= import("./document-files.js").then(module => module.documentFiles(diskName, getVm, lifetime.signal));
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
  item.textContent = label + "　" + Math.round(entry.duration) + " ms";
  document.querySelector("#timings").append(item);
  return Math.round(entry.duration);
}

function append(text) {
  log.textContent = (log.textContent + text.replace(/\x1b\[[0-9;]*m/g, "")).slice(-16000);
  log.scrollTop = log.scrollHeight;
}

function dispose() {
  viewer?.dispose();
  viewer = undefined;
  lifetime.abort();
}

async function kernelForLaunch(loadKernelModule) {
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

async function readCheckpoint(initrd) {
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
  const key = [runtime,agent,bufferMode,memoryMiB,handoff,fetchNetwork,JSON.stringify(relayServers),params.get("jit") !== "0",...inputs.map(name => versions[name])].join("/");
  const bytes = cache.readCheckpoint(key);
  return {cache,key,bytes:bytes && new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength)};
}

async function boot(provider) {
  if (![96, 128, 256].includes(memoryMiB)) throw new Error("メモリは 96、128、256 MiB から指定してください");
  if(wispNetwork && !relayServers.length) throw new Error("Wisp 中継サーバーの URL を relay で指定してください");
  const start = performance.now();
  let kernelStart;
  const initrd = app === "foot" ? "foot.cpio.gz" : "guest.cpio.gz";
  const checkpointEnabled = params.get("boot") === "checkpoint" && params.has("tile") && diskName === null;
  const loading = checkpointEnabled ? readCheckpoint(initrd).catch(() => {
    lifetime.signal.throwIfAborted();
    return undefined;
  }) : undefined;
  const layers = [];
  if(framebuffer) layers.push(new URL("odin-fb/demo.cpio.gz",import.meta.url));
  if(soundEnabled) layers.push(new URL("odin-pcm/demo.cpio.gz",import.meta.url));
  const image = () => guestBootImage(new URL(initrd, import.meta.url), agent, lifetime.signal, layers);
  const [kernel, checkpoint, volume, initialImage] = await Promise.all([
    kernelForLaunch(provider.loadKernelModule), loading,
    openGuestDisk(diskName, import.meta.url, lifetime.signal), checkpointEnabled ? undefined : image(),
  ]);
  const options = {
    kernel, cpu, cpuJit:params.get("cpujit")==="1", cpuProfile:params.get("profile")==="1", cpuQuantum:params.has("quantum") ? Number(params.get("quantum")) : undefined, disks:volume.disks, worker:true, cpus:1, jit:params.get("jit") !== "0", memoryMiB,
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

async function readIdentity({ start, kernelStart }) {
  const identity = await vm.exec("uname", ["-smr"]);
  if (identity.exitCode !== 0) throw new Error(identity.stderr);
  if (kernelStart !== undefined) timing("bootToUname", "カーネル開始 → uname 応答", kernelStart);
  timing("kernel", "VM 作成 → uname 応答（rootfs 展開込み）", start);
  append(identity.stdout);
  return identity.stdout.trim();
}

async function main() {
  const embedded = params.has("tile");
  document.documentElement.classList.toggle("tile", embedded);
  document.querySelector("#foot-help").hidden = app !== "foot";
  document.querySelector("#wev-help").hidden = app === "foot";
  document.querySelector("h1").textContent = app === "foot" ? "Linux ターミナル" : "Linux / Wayland 入力デモ";
  if (browserCompositor && handoff) throw new Error("ホスト引き継ぎを使うには、リレーが画面を保持する session モードを選択してください。");
  if (!crossOriginIsolated || typeof WebAssembly.Suspending !== "function") {
    throw new Error("cross-origin isolation と WebAssembly JSPI に対応したブラウザが必要です。");
  }
  if(cpu==="odin" && (handoff||runtime!=="odin"))throw new Error("独立 CPU は Odin 専用カーネルを使います。ホストの引き継ぎには共通カーネルを選択してください。");
  if (cpu !== "kwemu" && cpu !== "hybrid" && cpu !== "odin") throw new Error("Unknown AArch64 CPU: "+cpu);
  if (runtime !== "unkernel" && runtime !== "odin") throw new Error("Unknown Linux runtime: " + runtime);
  const loadProvider = name => name === "odin"
    ? import("./odin-runtime/runtime.mjs")
    : import("./node_modules/unkernel/dist/web.mjs");
  let provider = await loadProvider(runtime);
  timing("modules", "ページと JS モジュール");
  const bootTimes = await boot(provider);
  if (embedded) window.addEventListener("madobe-focus", () => {
    if (framebuffer) document.querySelector("#desktop canvas")?.focus();
    else viewer?.windows()[0]?.raise();
  }, {signal:lifetime.signal});
  if(framebuffer){
    if(bootTimes.checkpoint) {
      const {cache,key}=bootTimes.checkpoint;
      try {
        await readIdentity(bootTimes);
        const bytes=runtime==="odin"?await vm.snapshot({format:"bytes"}):provider.encodeSnapshot(await vm.snapshot());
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
  if (embedded) {
    // Mapping a late first frame must not take focus back from Notes.
    desktop.addEventListener("pointerdown", () => viewer?.windows()[0]?.raise(), {capture:true});
    // The default pointer-down action can move focus back to the frame body
    // when the Wayland canvas is being resized by the desktop.
    desktop.addEventListener("pointerup", () => {
      if (document.activeElement === document.body) viewer?.windows()[0]?.raise();
    }, {capture:true});
  }
  let resume;
  for (;;) {
    const transfer = await runWayland(provider, bootTimes, resume, loadProvider);
    if (!transfer) return;
    viewer?.dispose();
    viewer = undefined;
    desktop.replaceChildren();
    delete status.dataset.ready;
    delete status.dataset.shell;
    const options = {...bootTimes.options,restore:transfer.snapshot,onProgress:undefined,
      ...(sharedTree ? {mounts:{"/opt/wayland/shared":sharedTree}} : {})};
    if (transfer.suspend) {
      for (;;) {
        await machine.waitForResume();
        lifetime.signal.throwIfAborted();
        try {
          vm = await provider.createKernel(options);
          break;
        } catch (error) {
          lifetime.signal.throwIfAborted();
          append("復元できませんでした　" + error + "\n");
          document.querySelector("#machine output").textContent = "復元できませんでした　" + error;
        }
      }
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

async function runWayland(provider,bootTimes,resume,loadProvider) {
  const listener = vm.vsock.listen(1023);
  const startViewer = performance.now();
  let launched = resume?.start;
  let connected;
  let identity = resume?.identity;
  const desktop = document.querySelector("#desktop");
  const embedded = params.has("tile");
  const buffers = kwshm ? (await import("./wayland-buffers.js")).waylandBuffers(vm.shm,status) : undefined;
  const viewing = createWland({
    buffers,
    container: desktop, autoFocus: !embedded,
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
    onEvent(event) {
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
        status.textContent = identity + " · Wayland 接続済み" + (handoff ? " · " + runtime : "") + (diskName ? " · /data: " + diskName : "");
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
        : provider.encodeSnapshot(await vm.snapshot());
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
    cp /bin/busybox /opt/wayland/bin/
    echo "guest pidns=$(readlink /proc/self/ns/pid) mntns=$(readlink /proc/self/ns/mnt)"
    exec /bin/unshare -mupif /bin/chroot /opt/wayland /bin/busybox sh /init "$1" "$2" "$3"
  `, "sh", app, bufferMode, soundEnabled ? "sound" : ""],{detachable:!browserCompositor});
  const guest = vm;
  const button = document.querySelector("#handoff");
  const changed = Promise.withResolvers();
  let switching;
  function capture(target, suspend) {
    if (switching || machine.powering) return;
    button.disabled = true;
    machine.state("saving");
    status.textContent = suspend ? "Linux を一時停止しています…" : "端末を " + target + " へ引き継ぎ中…";
    switching = (async () => {
      await machine.waitForInspection();
      const start = performance.now();
      const nextProvider = suspend ? provider : await loadProvider(target);
      let tty;
      for (;;) {
        try {
          const snapshot = await guest.snapshot({commit: state => {
            tty = state.ttys?.find(entry => entry.id === container.sessionId);
            if (!tty) throw new Error("ゲストの端末を保存できませんでした");
          }});
          return {provider:nextProvider,target,snapshot,tty,identity,start,suspend};
        } catch (error) {
          if (runtime !== "unkernel" || tty || performance.now()-start > 7000 ||
              !/snapshot: (?:errno 16\b|.* in flight\b)/i.test(error.message)) throw error;
          await new Promise(resolve => setTimeout(resolve,70));
          lifetime.signal.throwIfAborted();
        }
      }
    })();
    switching.then(changed.resolve,error => {
      switching = undefined;
      if (lifetime.signal.aborted) return;
      machine.state("running");
      button.disabled = !handoff;
      status.textContent = "スナップショットを保存できませんでした　" + error;
    });
  }
  machine.attach(guest, container.sessionId ? () => capture(runtime, true) : undefined);
  if (handoff && container.sessionId) {
    const target = runtime === "odin" ? "unkernel" : "odin";
    button.textContent = (target === "odin" ? "Odin" : "unkernel") + " へ引き継ぐ";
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
  button.hidden = true;
  if (machine.powering || lifetime.signal.aborted) return;
  if (event.error) throw event.error;
  if (event.result?.type === "exit" && event.result.code === 0) {
    status.textContent = "終了しました。";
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
  status.textContent = String(error);
  document.querySelector("#restart").hidden = false;
  dispose();
});
