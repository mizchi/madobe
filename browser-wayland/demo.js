import kernelURL from "./kernel-asset.js";
import { openGuestDisk } from "./guest-disk.js";
import { guestBootImage } from "./guest-agent.js";
import { createStreamLink, createWland, ROLE_TOPLEVEL } from "./node_modules/wland/dist/client.mjs";

const status = document.querySelector("#status");
const log = document.querySelector("#log");
const params = new URLSearchParams(location.search);
const runtime = params.get("runtime") ?? "unkernel";
status.dataset.runtime = runtime;
const diskName = params.get("disk");
const agent = params.get("agent") ?? (runtime === "odin" ? "odin" : "kwbox");
status.dataset.agent = agent;
const app = params.get("app") === "foot" ? "foot" : "wev";
const lifetime = new AbortController();
let viewer;
let vm;
let shellReady = false;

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
  if (!cache) return kernelURL;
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

async function boot({ createKernel, loadKernelModule }) {
  const start = performance.now();
  let kernelStart;
  const initrd = app === "foot" ? "foot.cpio.gz" : "guest.cpio.gz";
  const [kernel, image, volume] = await Promise.all([
    kernelForLaunch(loadKernelModule),
    guestBootImage(new URL(initrd, import.meta.url), agent, lifetime.signal),
    openGuestDisk(diskName, import.meta.url, lifetime.signal),
  ]);
  vm = await createKernel({
    kernel, ...image, disks:volume.disks,
    worker: true, cpus: 1, jit: params.get("jit") !== "0", memoryMiB: 96, memoryFallbackMiB: [], signal: lifetime.signal,
    onProgress(event) {
      if (event.stage === "download" && event.what === "initrd" && event.done) {
        timing("assets", "VM 作成 → initramfs 受信完了", start);
      }
      if (event.stage === "start") {
        kernelStart = performance.now();
        timing("load", "VM 作成 → カーネル開始", start);
      }
    },
  });
  return { start, kernelStart };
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
  if (!crossOriginIsolated || typeof WebAssembly.Suspending !== "function") {
    throw new Error("cross-origin isolation と WebAssembly JSPI に対応したブラウザが必要です。");
  }
  if (runtime !== "unkernel" && runtime !== "odin") throw new Error("Unknown Linux runtime: " + runtime);
  const provider = await (runtime === "odin"
    ? import("./odin-runtime/runtime.mjs")
    : import("./node_modules/unkernel/dist/web.mjs"));
  timing("modules", "ページと JS モジュール");
  const bootTimes = await boot(provider);
  const listener = vm.vsock.listen(1023);
  const startViewer = performance.now();
  let launched;
  let connected;
  let identity;
  const desktop = document.querySelector("#desktop");
  if (embedded) {
    // Mapping a late first frame must not take focus back from Notes.
    desktop.addEventListener("pointerdown", () => viewer?.windows()[0]?.raise(), { capture: true });
  }
  const viewing = createWland({
    container: desktop, autoFocus: !embedded,
    link: createStreamLink({
      async *[Symbol.asyncIterator]() {
        for await (const stream of listener) {
          connected = performance.now();
          timing("link", "コンテナ起動から Wayland 接続まで", launched);
          yield stream;
        }
      },
      close: () => listener.close(),
    }),
    webgl: "never", clipboard: false, dnd: false,
    onEvent(event) {
      if (event.type === "title") {
        document.title = event.title;
        if (event.title === "Linux shell") shellReady = true;
      }
      if (event.type === "commit" && event.role === ROLE_TOPLEVEL && !status.dataset.ready && viewer.engine.session()) {
        status.dataset.ready = "true";
        status.dataset.memoryMiB = String(vm.memoryMiB);
        timing("client", "Wayland 接続からアプリの初回描画まで", connected);
        status.dataset.firstFrameMs = String(timing("firstFrame", "ページ開始 → 初回描画"));
        status.textContent = identity + " · Wayland 接続済み" + (diskName ? " · /data: " + diskName : "");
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
  [identity] = await Promise.all([readIdentity(bootTimes), viewing]);
  launched = performance.now();
  const container = await vm.spawn("/bin/sh", ["-ec", `
    ${diskName !== null ? "mkdir -p /opt/wayland/data && mount -t ext4 -o sync /dev/wda /opt/wayland/data" : ""}
    cp /bin/busybox /opt/wayland/bin/
    echo "guest pidns=$(readlink /proc/self/ns/pid) mntns=$(readlink /proc/self/ns/mnt)"
    exec /bin/unshare -mupif /bin/chroot /opt/wayland /bin/busybox sh /init "$1"
  `, "sh", app]);
  const stream = container.output.pipeThrough(new TextDecoderStream());
  for await (const chunk of stream) append(chunk);
  const result = await container.ended;
  if (result.type === "exit" && result.code === 0) {
    status.textContent = "終了しました。";
    document.querySelector("#restart").hidden = false;
    dispose();
  } else {
    throw new Error("コンテナが終了しました " + JSON.stringify(result));
  }
}

document.querySelector("#restart").onclick = () => location.reload();
window.addEventListener("pagehide", dispose, { once: true });
main().catch(error => {
  if (lifetime.signal.aborted) return;
  status.dataset.error = "true";
  status.textContent = String(error);
  document.querySelector("#restart").hidden = false;
  dispose();
});
