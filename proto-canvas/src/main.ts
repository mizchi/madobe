import { guestUiBridge } from './backend/guest-ui.ts';
import { documentApps } from './apps/files.ts';
import { textAreas } from './backend/text-areas.ts';
import { builtinManifests, todoManifest } from './apps/manifests.ts';
import { createChatManifest } from './apps/chat.ts';
import { localChatProvider } from './apps/chat-provider.ts';
import { chromeChoice } from './backend/chat/chrome.ts';
import { onnxChoice } from './backend/chat/onnx.ts';
import { openRouterChoice } from './backend/chat/openrouter.ts';
import { terminalManifest } from './apps/terminal/terminal.ts';
import { wsPtyConnector } from './apps/terminal/pty-link.ts';
import { createTodoApp } from './apps/todo.ts';
import { createAriaMirror } from './backend/aria.ts';
import { mountLinuxSettings } from './backend/linux-settings.ts';
import { linuxTile } from './backend/linux-tile.ts';
import { mountProcessMonitor } from './backend/process-monitor.ts';
import { waylandSession } from './backend/wayland-session.ts';
import { createCanvasBackend } from './backend/canvas.ts';
import { controlCenter, navigation } from './backend/control-center.ts';
import { desktopAppIcon, desktopIcon } from './backend/desktop-icons.ts';
import { desktopLocale, selectDesktopLocale, appTitle } from './locale.ts';
import { desktopChatTools } from './backend/chat/desktop.ts';
import { setDesktopLocale, text } from './backend/desktop-locale.ts';
import type { CacheEntry, Storage } from './cache.ts';
import type { ViewTemplate } from './catalog.ts';
import type { ActionName, Measure } from './protocol.ts';
import type { DesktopNotification, NotificationCenterSnapshot } from './notifications.ts';
import { layout } from './layout.ts';
import { LOWER_FONT, lower } from './lower.ts';
import { connectMcp } from './mcp-link.ts';
import { createPlatform } from './platform/platform.ts';
import { memoryKeyValue, mergeDecisionLabel } from './platform/services.ts';
import type { KeyValue } from './platform/services.ts';
import type { AppManifest } from './platform/types.ts';
import { isLayoutStep } from './shell.ts';
import type { AuditEntry, Shell, Step } from './shell.ts';
import { leaves } from './tiling.ts';

const KEY = 'ai-native-desktop.templates.v1';
const storage: Storage = {
  load() {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '[]') as CacheEntry[];
    } catch {
      return [];
    }
  },
  save(entries) {
    try {
      localStorage.setItem(KEY, JSON.stringify(entries));
    } catch {
      /* 保存できなくても動く */
    }
  },
};

const canvas = document.getElementById('screen') as HTMLCanvasElement;
const sink = document.getElementById('sink') as HTMLTextAreaElement;
const panel = document.getElementById('panel')!;

let shell!: Shell;
let dirty = true;
const schedule = () => {
  if (dirty) return;
  dirty = true;
  requestAnimationFrame(render);
};

let measureImpl: Measure = () => 0;
// Font and backend selection can suspend before the first workspace is ready.
const backend = createCanvasBackend(canvas, sink, {
  copySelection: () => shell?.copySelection() ?? '',
  textTarget: () => {
    const target = shell?.textTarget();
    return target ? JSON.stringify([workspace, target.app, target.node, target.generation]) : null;
  },
  pointerDown: (x, y) => shell?.pointerDown(x, y),
  pointerMove: (x, y) => shell?.pointerMove(x, y),
  pointerUp: () => shell?.pointerUp(),
  pointerCancel: () => shell?.pointerCancel(),
  doubleClick: (x, y) => shell?.doubleClick(x, y),
  wheel: (x, y, dy) => shell?.wheel(x, y, dy),
  input: (m) => {
    shell?.input(m);
    if (m.t === 'key' && (m.key === 'Tab' || m.key === 'ShiftTab')) {
      requestAnimationFrame(() => { if (document.activeElement === sink) editors.focus(); });
    }
  },
  resize: () => schedule(),
});
measureImpl = backend.measure;
// ?font=fonts/ipaexg.ttf: shell の計測を veriss と同じ mizchi/font にし、Canvas も同じフォントで描く (証明と描画の計測を一致させる)
const fontUrl = new URLSearchParams(location.search).get('font');
let lowerFamily = LOWER_FONT;
if (fontUrl) {
  const { loadFontMeasure } = await import('./backend/font-metrics.ts');
  measureImpl = await loadFontMeasure(fontUrl, 'ShellFont');
  backend.setFontFamily('ShellFont');
  lowerFamily = 'ShellFont';
}
// ?backend=odin-gpu&font=...: 描画と計測を Odin + wgpu (ブラウザでは WebGPU) に差し替える
if (new URLSearchParams(location.search).get('backend') === 'odin-gpu') {
  if (!fontUrl) throw new Error('backend=odin-gpu には font= が要る');
  const { createOdinGpu } = await import('./backend/odin-gpu.ts');
  const gpu = await createOdinGpu('gpu.wasm', fontUrl, { offscreen: new URLSearchParams(location.search).has('gpu-offscreen') });
  measureImpl = gpu.measure;
  const draw2d = backend.draw;
  backend.draw = (ops) => gpu.draw(ops, backend.colors(), backend.canvas);
  /** 検証用: 同じ描画命令を GPU (読み戻し) と Canvas 2D (上の canvas に一時的に描く) で描き、画素を比べる */
  const compareGpu = async () => {
    const c = backend.canvas;
    const { w, h } = backend.size();
    const ops = shell.frame(w, h, performance.now()).ops;
    gpu.draw(ops, backend.colors(), c);
    const g = await gpu.capture();
    draw2d(ops);
    const ctx = c.getContext('2d')!;
    const cpu = ctx.getImageData(0, 0, c.width, c.height);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    let n = 0;
    for (let i = 0; i < cpu.data.length; i += 4)
      if (Math.abs(cpu.data[i] - g.data[i]) + Math.abs(cpu.data[i + 1] - g.data[i + 1]) + Math.abs(cpu.data[i + 2] - g.data[i + 2]) > 24) n++;
    return { diff: n / (cpu.data.length / 4), width: g.width, height: g.height, gpuPng: await toPng(g), cpuPng: await toPng(cpu) };
  };
  const toPng = (img: ImageData) => {
    const cv = document.createElement('canvas');
    cv.width = img.width;
    cv.height = img.height;
    cv.getContext('2d')!.putImageData(img, 0, 0);
    return cv.toDataURL('image/png');
  };
  Object.assign(window, { odinMeasure: gpu.measure, gpuInstances: gpu.lastInstances, compareGpu });
}
// ?backend=odin&font=...: 描画と計測を Odin (js_wasm32) に差し替える。入力と IME は canvas backend のまま
if (new URLSearchParams(location.search).get('backend') === 'odin') {
  if (!fontUrl) throw new Error('backend=odin には font= が要る');
  const { createOdinRaster } = await import('./backend/odin.ts');
  const odin = await createOdinRaster('raster.wasm', fontUrl);
  measureImpl = odin.measure;
  backend.draw = (ops) => odin.draw(ops, backend.colors(), backend.canvas);
  Object.assign(window, { odinMeasure: odin.measure });
}
// ?todos=1000&extra=7 で件数と窓の数を増やせる (性能の計測用。このときは保存も復元もしない)
const params = new URLSearchParams(location.search);
const perf = params.has('todos') || params.has('extra');
const perfTodo: AppManifest = { ...todoManifest, create: (id) => createTodoApp({ id, items: id === 'todo' ? Number(params.get('todos') ?? 3) : 20 }) };
/** 能力の許可・アプリの保存領域・セッションは localStorage に置く */
const KV_PREFIX = 'ai-native-desktop.kv.';
const localKeyValue: KeyValue = {
  get: (k) => {
    try {
      return localStorage.getItem(KV_PREFIX + k) ?? undefined;
    } catch {
      return undefined;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(KV_PREFIX + k, v);
    } catch {
      /* 保存できなくても動く */
    }
  },
  keys: () => {
    try {
      return Object.keys(localStorage)
        .filter((k) => k.startsWith(KV_PREFIX))
        .map((k) => k.slice(KV_PREFIX.length));
    } catch {
      return [];
    }
  },
};
// Terminal: libghostty-vt (ghostty-web の ghostty-vt.wasm) は最初の窓を開くときに読み込む
const terminal = terminalManifest(async () => {
  const { loadVtFactory } = await import('./apps/terminal/vt.ts');
  const res = await fetch('ghostty-vt.wasm');
  if (!res.ok) throw new Error(`ghostty-vt.wasm: ${res.status}`);
  return loadVtFactory(await res.arrayBuffer());
});
// 入れたパッケージ (app.json の URL) は、セッションを復元する前に読み込む (窓のアプリが入っていないと復元できない)
const PACKAGES_KEY = 'platform.packages';
// コンポーネントは Worker で動かす (応答しなければ止める)。?component-timeout=ms で操作の期限を変えられる (検証用)
let runner: import('./platform/packages.ts').ComponentRunner | null = null;
async function packageRunner() {
  if (runner) return runner;
  const { workerRunner } = await import('./platform/worker-runner.ts');
  const actionMs = Number(params.get('component-timeout') ?? 2000);
  runner = workerRunner(
    () => new Worker(new URL('platform/component-worker.js', location.href), { type: 'module' }),
    () => ({ grant: (app, cap) => platform.services.grant(app, cap) }),
    { actionMs },
  );
  return runner;
}
async function readPackage(url: string) {
  const { loadPackage } = await import('./platform/packages.ts');
  const { urlPackageSource } = await import('./platform/package-source.ts');
  const { hostPackageTools } = await import('./platform/package-tools.ts');
  const src = urlPackageSource(url);
  if (typeof src === 'string') return { ok: false as const, errors: [src] };
  return loadPackage(src, hostPackageTools, await packageRunner());
}
const packageUrls: string[] = (() => {
  try {
    // 手で書き換えられた・壊れた値でも起動できるように、文字列の配列のときだけ使う
    const v: unknown = perf ? [] : JSON.parse(localKeyValue.get(PACKAGES_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
})();
const packageManifests: AppManifest[] = [];
// 同梱のアプリと、先に読んだパッケージの id は使わせない (後から同じ id を返すようになったパッケージで、起動が止まらないように)
// The combined static server mounts the guest at linux/. The regular shell can also run alone.
const linuxAvailable = crossOriginIsolated && await fetch('linux/index.html', { method: 'HEAD' })
  .then(r => r.ok && r.headers.get('Content-Type')?.includes('text/html')).catch(() => false);
const DOCUMENT_DISK_KEY = 'platform.documents.disk';
if (linuxAvailable && !perf && !params.has('disk') && params.get('session') !== 'off') {
  const previousDisk = localKeyValue.get(DOCUMENT_DISK_KEY);
  if (previousDisk && /^[a-z0-9][a-z0-9-]{0,47}$/.test(previousDisk)) {
    const url = new URL(location.href);
    url.searchParams.set('disk', previousDisk);
    history.replaceState(history.state, '', url);
  }
}
selectDesktopLocale(!perf ? localKeyValue.get('platform.locale') ?? 'ja' : 'ja');
const requestGuestUi = (args: string[]) => guestUi.request(args);
const linux = linuxAvailable ? linuxTile(document.getElementById('stage')!, () => shell, backend.focusInput, requestGuestUi) : null;
const wayland = linux ? waylandSession(document.getElementById('stage')!, () => platform.shell, backend.focusInput, schedule, requestGuestUi) : null;
const editors = textAreas(document.getElementById('stage')!, () => shell, backend.focusInput);
const filePicker = document.createElement('input');
filePicker.type = 'file';
filePicker.multiple = filePicker.hidden = true;
document.body.append(filePicker);
const fileApps = linux && wayland ? documentApps({
  async connect() {
    // A persisted editor can request its file while createPlatform is still restoring the windows.
    await Promise.resolve();
    const managed = await wayland.documents();
    if (managed) return managed;
    const human = platform.shell;
    let linuxId = human.windows().find(w => platform.registry.appOf(w.id) === 'linux')?.id;
    if (!linuxId) {
      const url = new URL(location.href);
      if (!url.searchParams.has('disk')) {
        url.searchParams.set('disk', 'workspace');
        history.replaceState(history.state, '', url);
        const volume = document.querySelector<HTMLInputElement>('#guest-settings [name="volume"]');
        if (volume && !volume.value) volume.value = 'workspace';
      }
      const focused = human.focusedWindow;
      const error = platform.launch('linux');
      if (error) throw new Error(error);
      human.showWindow(focused);
      linuxId = human.windows().find(w => platform.registry.appOf(w.id) === 'linux')?.id;
    }
    if (!linuxId) throw new Error(text('Linux ターミナルを起動できませんでした。', 'Could not start Linux Terminal.'));
    const activeId = linuxId;
    const fs = await linux.documents(activeId);
    if (!perf && new URL(location.href).searchParams.get('disk') === fs.disk) localKeyValue.set(DOCUMENT_DISK_KEY, fs.disk);
    return {
      ...fs,
      async openInLinux(path) {
        await fs.openInLinux(path);
        const error = human.showWindow(activeId);
        if (error) throw new Error(error);
      },
    };
  },
  openEditor() {
    const human = platform.shell;
    const current = human.windows().find(w => platform.registry.appOf(w.id) === 'editor');
    return current ? human.showWindow(current.id) : platform.launch('editor');
  },
  arrange(editorId) {
    const human = platform.shell;
    const terminal = human.windows().find(w => platform.registry.appOf(w.id) === 'linux');
    if (!terminal) return text('Linux ターミナルを開いてください。', 'Open Linux Terminal.');
    return human.arrangePair(terminal.id, editorId);
  },
  chooseFiles(id) {
    filePicker.dataset.window = id;
    filePicker.click();
  },
  download(name, data) {
    const link = document.createElement('a');
    const url = URL.createObjectURL(data);
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
}) : undefined;
const browserApps: AppManifest[] = linux && wayland && fileApps
  ? [terminal, linux.manifest, wayland.manifest, ...fileApps.manifests] : [terminal];
filePicker.addEventListener('change', () => {
  const id = filePicker.dataset.window;
  if (id && filePicker.files) fileApps?.importFiles(id, Array.from(filePicker.files));
  filePicker.value = '';
});
const takenIds = new Set([...builtinManifests.map((m) => m.id), ...browserApps.map(m => m.id)]);
const runChatTool = desktopChatTools(() => platform);
const routerChat = openRouterChoice(runChatTool);
const browserChat = createChatManifest(undefined, {
  resume: routerChat.resume,
  choices: [
    routerChat.choice, chromeChoice(runChatTool), onnxChoice(runChatTool),
    { id: 'demo', label: localChatProvider.label, detail: () => text('接続なしで画面を試す', 'Try the interface offline'), connect: async () => localChatProvider },
  ],
});
// 起動の見張り: コンポーネントは UI スレッドで同期に動くので、止まらないコンポーネントは画面ごと固める (期限では止められない)。
// 読み込み中のパッケージを記録し、起動が終わったら消す。前回の起動が終わらなかったら、そのパッケージを隔離して読み込まない。
// (根本の対策は、コンポーネントを Worker で動かして止められるようにすること。PLATFORM.md)
const STARTUP_KEY = 'platform.packages.loading';
const QUARANTINE_KEY = 'platform.packages.quarantine';
const readList = (k: string): string[] => {
  try {
    const v: unknown = JSON.parse(localKeyValue.get(k) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
const quarantined = new Set([...readList(QUARANTINE_KEY), ...readList(STARTUP_KEY)]);
if (quarantined.size) localKeyValue.set(QUARANTINE_KEY, JSON.stringify([...quarantined]));
const packageWarnings: string[] = [];
// ?safe でパッケージを 1 つも読み込まずに起動する
const safeMode = params.has('safe');
for (const url of packageUrls) {
  if (safeMode) {
    packageWarnings.push(`安全モード (?safe): パッケージ ${url} を読み込まなかった`);
    continue;
  }
  if (quarantined.has(url)) {
    packageWarnings.push(`前回の起動が終わらなかったので、パッケージ ${url} を隔離した (読み込まない)`);
    continue;
  }
  localKeyValue.set(STARTUP_KEY, JSON.stringify([url]));
  const r = await readPackage(url);
  if (!r.ok) console.warn(`パッケージ ${url} を読めない: ${r.errors.join(' / ')}`);
  else if (takenIds.has(r.manifest.id)) console.warn(`パッケージ ${url} の id ${r.manifest.id} はすでに使われている。読み込まない`);
  else {
    takenIds.add(r.manifest.id);
    packageManifests.push(r.manifest);
  }
}
// 窓の復元でもコンポーネントを動かすので、読み込んだパッケージ全体を見張りに入れておく
localKeyValue.set(STARTUP_KEY, JSON.stringify(packageUrls.filter((u) => !quarantined.has(u) && !safeMode)));
const platform = createPlatform({
  apps: [...builtinManifests.map(m => m.id === 'chat' ? browserChat : perf && m.id === 'todo' ? perfTodo : m), ...browserApps, ...packageManifests],
  initial: ['todo', 'settings', 'notes', ...Array.from({ length: Number(params.get('extra') ?? 0) }, () => 'todo')],
  measure: (s, z, w) => measureImpl(s, z, w),
  templates: storage,
  kv: perf ? memoryKeyValue() : localKeyValue,
  // ?session=off で前回の窓を復元しない
  restoreSession: !perf && params.get('session') !== 'off',
  freePlacement: params.get('layout') !== 'tile',
});
shell = platform.shell;
function openChat(target: Shell) {
  if (!target.windows().some(window => window.id === 'chat')) target.applyLayout({ type: 'launch', app: 'chat' }, 'human');
  if (!target.showWindow('chat') && matchMedia('(max-width: 760px)').matches) {
    target.applyLayout({ type: 'zoom', app: 'chat' }, 'human');
  }
}
if (routerChat.returning || params.get('chat') === '1') openChat(shell);
// 窓・配置が変わったら、すぐにセッションを保存する (変わっていなければ書かない)
shell.onChange = () => {
  schedule();
  if (!perf) platform.saveSession();
};
platform.services.onChange = schedule;
platform.agentShell.onChange = schedule;
// ワークスペース: Alt+1 で人の、Alt+2 で agent のワークスペースを見る (どちらの窓も動き続ける)
let workspace: 1 | 2 = 1;
const guestUi = guestUiBridge(platform, () => workspace === 2 ? 'agent' : 'personal');
function switchWorkspace(n: number) {
  shell.pointerCancel();
  workspace = n === 2 ? 2 : 1;
  shell = workspace === 1 ? platform.shell : platform.agentShell;
  Object.assign(window, { shell });
  aria.announce(workspace === 1 ? text('人のワークスペース', 'Personal workspace') : text('agent のワークスペース', 'Agent workspace'));
  schedule();
}
for (const sh of [platform.shell, platform.agentShell]) {
  sh.onWorkspaceKey = switchWorkspace;
  sh.onWindowShown = id => {
    requestAnimationFrame(() => {
      if (shell !== sh || shell.focusedWindow !== id) return;
      if (linux && platform.registry.appOf(id) === 'linux') linux.focus(id);
      else if (wayland && platform.registry.appOf(id) === 'wayland') wayland.focus(id);
      else editors.focus(id);
    });
  };
}
// ?pty=ws://127.0.0.1:8140/?token=... で、Terminal から本物のシェルにつなげる (pty/server.ts)
const ptyUrl = params.get('pty');
if (ptyUrl) platform.services.pty = wsPtyConnector(ptyUrl);

// スクリーンリーダー向けのミラー DOM (意味ツリーから作る)
const aria = createAriaMirror(
  document.getElementById('a11y')!,
  (app, node) => {
    shell.activate(app, node);
    if (!editors.focus(app)) backend.focusInput();
  },
  (app) => shell.restoreApp(app, 'human'),
);
/** 読み上げた数は shell (ワークスペース) ごとに持つ。切り替えで飛ばしたり、読み直したりしないように */
const seen = new Map<Shell, { proposals: number; audit: number }>();
let seenPrompts = 0;
let seenNotes = 0;
let seenIntents = 0;
/** AI の提案と、拒否された操作を読み上げる (承認の判断を音声でもできるように) */
function announce() {
  const sn = seen.get(shell) ?? seen.set(shell, { proposals: 0, audit: 0 }).get(shell)!;
  for (const p of shell.proposals.slice(sn.proposals)) aria.announce(text(
    `AI の提案 ${p.id}: ${p.intent}。${p.sensitive ? '承認が必要です。' : ''}`,
    `AI proposal ${p.id}: ${p.intent}.${p.sensitive ? ' Approval required.' : ''}`,
  ));
  sn.proposals = shell.proposals.length;
  const denied = shell.audit.slice(sn.audit).filter((a) => a.result === 'denied');
  const rejected = denied.at(-1);
  if (rejected) aria.announce(text('拒否', 'Denied') + ' · ' + (rejected.reason ?? ''));
  sn.audit = shell.audit.length;
  const sv = platform.services;
  for (const p of sv.prompts.slice(seenPrompts)) aria.announce(text(
    `${p.appTitle} が ${capLabel(p.capability)} の許可を求めています`,
    `${p.appTitle} requests ${capLabel(p.capability)} permission`,
  ));
  for (const i of sv.intents.slice(seenIntents)) aria.announce(text(
    `${i.fromTitle} が ${i.toTitle} に頼んでいます: ${i.summary}`, `${i.fromTitle} asks ${i.toTitle}: ${i.summary}`,
  ));
  seenIntents = sv.intents.length;
  seenPrompts = sv.prompts.length;
  const last = sv.notifications.at(-1);
  if (last && last.id > seenNotes) {
    const count = sv.notifications.filter(n => n.id > seenNotes).length;
    const label = count > 1 ? text(`新着通知 ${count} 件`, `${count} new notifications`) : text('通知', 'Notification');
    aria.announce(`${label} ${last.title}: ${last.body ?? ''}`);
    seenNotes = last.id;
  }
}
const CAP_LABEL: Record<string, [string, string]> = {
  storage: ['保存領域', 'storage'],
  'clipboard.read': ['クリップボードの読み取り', 'clipboard read'],
  'clipboard.write': ['クリップボードへの書き込み', 'clipboard write'],
  notifications: ['通知', 'notifications'],
  'apps.launch': ['アプリの起動', 'app launch'],
  'terminal.pty': ['ホストのシェル (擬似端末)', 'host shell (PTY)'],
};
/** 能力の名前。ほかのアプリのデータ (data:<topic>) は、提供するアプリと中身を示す */
function capLabel(cap: string): string {
  if (!cap.startsWith('data:')) return text(...(CAP_LABEL[cap] ?? [cap, cap]));
  const topic = cap.slice('data:'.length);
  const m = platform.registry.list({ includeSystem: true }).find(x => x.provides?.[topic]);
  return m
    ? text(`${m.title} の「${m.provides![topic].description}」の読み取り`, `read “${m.provides![topic].description}” from ${appTitle(m.id, m.title)}`)
    : text(`${topic} の読み取り`, `read ${topic}`);
}

// ---- agent API: MCP の tool にそのまま写せる形で window に出す ----
// 人のワークスペースへは提案 (人が承認)、agent のワークスペースでは直接。持ち込みは提案 (人が承認)
const agent = {
  getTree: (app?: string) => platform.shell.getTree(app),
  getLayout: () => platform.shell.getLayout(),
  getNotifications: () => platform.shell.getNotifications(),
  propose: (intent: string, steps: Step[]) => platform.shell.propose(intent, steps),
  proposals: () => platform.shell.proposals,
  workspace: {
    getTree: (app?: string) => platform.agentShell.getTree(app),
    windows: () => platform.agentShell.windows(),
    launch: (appId: string) => platform.agent.launch(appId),
    act: (app: string, target: string, action: ActionName, data?: string) => platform.agent.act(app, target, action, data),
    proposeMerge: (intent: string) => platform.services.proposeMerge(intent, 'agent'),
    merge: (id: string) => platform.services.merges.find((m) => m.id === id),
  },
};
// ---- veriss への lowering (e2e/veriss-diff.cjs が使う)。計測は lowering 先の CSS と同じ font で行う ----
const lowerCtx = document.createElement('canvas').getContext('2d')!;
const lowerMeasure: Measure = (s, size, weight) => {
  if (fontUrl) return measureImpl(s, size, weight);
  lowerCtx.font = `${weight} ${size}px ${LOWER_FONT}`;
  return lowerCtx.measureText(s).width;
};
const lowerFor = (app: string, pxIntrinsic = false) => {
  const { view } = shell.viewOf(app);
  return { ...lower(view, lowerMeasure, { pxIntrinsic, fontFamily: lowerFamily }), minWidth: layout(view, 1000, lowerMeasure).minWidth };
};
Object.assign(window, { shell, platform, agent, lowerFor, shellMeasure: (s: string, z: number, w: number) => measureImpl(s, z, w) });

// ?mcp=ws://127.0.0.1:8130 で、AI 向けの MCP サーバ (mcp/server.ts) とつなぐ
const mcpUrl = params.get('mcp');
if (mcpUrl)
  connectMcp(
    mcpUrl,
    platform.shell,
    (s) => Object.assign(window, { mcpStatus: s }),
    () => platform.registry.list().map((m) => ({ id: m.id, title: m.title, description: m.description, multiInstance: m.multiInstance, capabilities: m.capabilities, workspaces: m.humanOnly ? ['human'] : ['human', 'agent'] })),
    agent.workspace,
  );

// ---- panel ----
const SAMPLE_PROPOSAL = {
  intent: '牛乳を完了にして、卵を追加する',
  steps: [
    { app: 'todo', target: 'i1', action: 'click' },
    { app: 'todo', target: 'input', action: 'setValue', data: '卵を買う' },
    { app: 'todo', target: 'add', action: 'click' },
  ],
};
const SAMPLE_LAYOUT = {
  intent: 'Todo を Notes とタブにまとめ、Settings を最小化して、残りを均等にする',
  steps: [
    { kind: 'layout', op: { type: 'move', app: 'todo', drop: { kind: 'tab', target: 'notes' } } },
    { kind: 'layout', op: { type: 'minimize', app: 'settings' } },
    { kind: 'layout', op: { type: 'equalize' } },
  ],
};
const SAMPLE_CARD: ViewTemplate = {
  type: 'box',
  axis: 'vertical',
  gap: 2,
  padding: 10,
  background: 'bg',
  border: 'border',
  radius: 8,
  children: [
    { type: 'text', text: { bind: 'count', format: '{} 件のタスク' }, size: 12, weight: 700, color: 'muted' },
    { type: 'each', item: { type: 'box', axis: 'horizontal', padding: 4, children: [{ type: 'self' }] } },
  ],
};
const SAMPLE_BAD: ViewTemplate = { type: 'box', axis: 'vertical', children: [{ type: 'text', text: { bind: 'label' }, size: 16 }] };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const header = $('desktop-header');
header.innerHTML = navigation;
panel.innerHTML = controlCenter(Boolean(linux), params.get('layout') === 'tile');
const guestUiAccess = $<HTMLInputElement>('guest-ui-access');
if (guestUiAccess) {
  guestUiAccess.checked = false;
  guestUiAccess.onchange = () => guestUi.enable(guestUiAccess.checked);
}
const windowSearch = $<HTMLInputElement>('window-search');
const openWindows = $('openWins');
const normalizeSearch = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim();
function filterWindows() {
  const query = normalizeSearch(windowSearch.value);
  for (const row of openWindows.querySelectorAll<HTMLElement>('[data-window-search]')) {
    row.hidden = !normalizeSearch(row.dataset.windowSearch ?? '').includes(query);
  }
  $('window-search-empty').hidden = !query || Boolean(openWindows.querySelector('.window-row:not([hidden])'));
}
windowSearch.addEventListener('input', filterWindows);
function navigateWindowSearch(event: KeyboardEvent) {
  if (event.isComposing) return;
  const matches = [...openWindows.querySelectorAll<HTMLButtonElement>('.window-row:not([hidden]) [data-show-win]')];
  const index = matches.indexOf(event.target as HTMLButtonElement);
  if (!matches.length || index < 0 && event.target !== windowSearch) return;
  if (event.key === 'Enter' && event.target === windowSearch) {
    event.preventDefault();
    matches[0].click();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? matches.length - 1 : index - 1;
    (matches[next] ?? windowSearch).focus();
  }
}
windowSearch.addEventListener('keydown', navigateWindowSearch);
openWindows.addEventListener('keydown', navigateWindowSearch);
const syncProcessMonitor = linux && wayland && mountProcessMonitor($<HTMLDetailsElement>('process-monitor'), () => {
  if (workspace !== 1) return [];
  const managed = wayland.monitor();
  const legacy = platform.shell.windows().find(w => platform.registry.appOf(w.id) === 'linux');
  const standalone = legacy && linux.monitor(legacy.id);
  return [
    ...(managed ? [{ id: 'wayland', title: text('Wayland セッション', 'Wayland session'), monitor: managed }] : []),
    ...(standalone ? [{ id: 'linux', title: text('Linux ターミナル', 'Linux terminal'), monitor: standalone }] : []),
  ];
});
if (wayland) {
  const quality = $<HTMLSelectElement>('wayland-scale');
  const storedScale = localKeyValue.get('platform.wayland.scale');
  if (storedScale && [...quality.options].some(option => option.value === storedScale)) quality.value = storedScale;
  const applyScale = () => {
    const value = quality.value === 'auto' ? null : Number(quality.value);
    wayland.setScale(value);
    linux?.setScale(value);
  };
  quality.addEventListener('change', () => {
    if (!perf) localKeyValue.set('platform.wayland.scale', quality.value);
    applyScale();
  });
  applyScale();
  const stop = $<HTMLButtonElement>('stop-wayland');
  const save = $<HTMLButtonElement>('save-wayland');
  const fresh = $<HTMLButtonElement>('fresh-wayland');
  const copy = $<HTMLButtonElement>('copy-wayland');
  const paste = $<HTMLButtonElement>('paste-wayland');
  async function clipboard(action: 'copy' | 'paste') {
    if (!wayland || workspace !== 1 || copy.disabled) return;
    const result = $('wayland-result');
    result.textContent = '';
    copy.disabled = paste.disabled = true;
    try {
      const ok = await wayland[action]();
      result.textContent = action === 'copy'
        ? ok ? text('コピーしました。', 'Copied.') : text('対象の Linux 窓でテキストを選んでコピーしてください。', 'Select and copy some text in the Linux window first.')
        : ok ? text('貼り付けました。', 'Pasted.') : text('貼り付けるテキストと対象の Linux 窓を確認してください。', 'Check the text to paste and the target Linux window.');
    } catch (error) {
      result.textContent = String(error);
    } finally {
      copy.disabled = paste.disabled = false;
    }
  }
  copy.onclick = () => void clipboard('copy');
  paste.onclick = () => void clipboard('paste');
  $('resume-wayland').addEventListener('click', () => {
    $('wayland-result').textContent = '';
    wayland.resume();
  });
  fresh.addEventListener('click', async () => {
    const result = $('wayland-result');
    result.textContent = '';
    fresh.disabled = true;
    try {
      await wayland.startTemporary();
    } catch (error) {
      result.textContent = String(error);
    } finally {
      fresh.disabled = false;
    }
  });
  save.addEventListener('click', async () => {
    const result = $('wayland-result');
    result.textContent = '';
    save.disabled = stop.disabled = true;
    try {
      platform.saveSession();
      await wayland.save();
      result.textContent = text('保存しました。タブを閉じられます。', 'Saved. You can close this tab.');
    } catch (error) {
      result.textContent = String(error);
    } finally {
      save.disabled = stop.disabled = false;
    }
  });
  stop.addEventListener('click', async () => {
    const result = $('wayland-result');
    result.textContent = '';
    stop.disabled = true;
    try {
      await wayland.shutdown();
    } catch (error) {
      result.textContent = String(error);
    } finally {
      stop.disabled = false;
    }
  });
}

const fullscreen = $<HTMLButtonElement>('fullscreen');
fullscreen.hidden = !document.fullscreenEnabled;
const updateFullscreen = () => {
  fullscreen.textContent = document.fullscreenElement
    ? text('全画面表示を終了', 'Exit fullscreen') : text('全画面表示', 'Fullscreen');
};
document.addEventListener('fullscreenchange', updateFullscreen);

const centerToggle = $<HTMLButtonElement>('center-toggle');
function showCenter(show: boolean) {
  panel.hidden = !show;
  document.body.classList.toggle('center-hidden', !show);
  centerToggle.setAttribute('aria-expanded', String(show));
}
function openCenterSection(name: string) {
  showCenter(true);
  const section = $<HTMLDetailsElement>('center-' + name);
  for (const entry of panel.querySelectorAll<HTMLDetailsElement>('.center-section')) entry.open = entry === section;
  section.querySelector('summary')?.focus({ preventScroll: true });
  section.scrollIntoView({ block: 'start' });
}
for (const sh of [platform.shell, platform.agentShell]) {
  sh.onOpenNoticeGroup = app => requestAnimationFrame(() => {
    renderNotifications(platform.shell.getNotifications());
    openCenterSection('notifications');
    const group = panel.querySelector<HTMLDetailsElement>(`details[data-notice-app="${CSS.escape(app)}"]`);
    if (group) {
      group.open = true;
      group.querySelector('summary')?.focus();
    }
  });
}
header.addEventListener('click', (event) => {
  const button = (event.target as Element).closest('button');
  if (!button) return;
  if (button.dataset.ws) {
    switchWorkspace(Number(button.dataset.ws));
    backend.focusInput();
  } else if (button.dataset.center) {
    openCenterSection(button.dataset.center);
  } else if (button === centerToggle) showCenter(panel.hidden);
});
$('close-center').onclick = () => {
  showCenter(false);
  centerToggle.focus();
};

const localeSelect = $<HTMLSelectElement>('locale');
localeSelect.value = desktopLocale();
function applyLocale() {
  setDesktopLocale(localeSelect.value);
  platform.shell.refreshLocale();
  platform.agentShell.refreshLocale();
  platform.agentShell.badge = text('agent のワークスペース', 'Agent workspace');
  for (const frame of document.querySelectorAll<HTMLIFrameElement & { madobeSetLocale?: (language: string) => void }>('iframe.linux-surface, iframe.wayland-session')) {
    frame.lang = desktopLocale();
    frame.madobeSetLocale?.(desktopLocale());
  }
  updateFullscreen();
}
applyLocale();
localeSelect.addEventListener('change', () => {
  applyLocale();
  if (!perf) localKeyValue.set('platform.locale', localeSelect.value);
  schedule();
});
if (linux) mountLinuxSettings($<HTMLFormElement>('guest-settings'), disk => { if (!perf) localKeyValue.set(DOCUMENT_DISK_KEY, disk); });
fullscreen.onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (e) { aria.announce(String(e)); }
};
$<HTMLTextAreaElement>('proposalJson').value = JSON.stringify(SAMPLE_PROPOSAL, null, 2);
$<HTMLTextAreaElement>('tplJson').value = JSON.stringify(SAMPLE_CARD, null, 2);

$<HTMLInputElement>('live')?.addEventListener('change', (e) => {
  shell.previewMode = (e.target as HTMLInputElement).checked ? 'live' : 'overlay';
  backend.focusInput();
});
$('sampleAction').addEventListener('click', () => ($<HTMLTextAreaElement>('proposalJson').value = JSON.stringify(SAMPLE_PROPOSAL, null, 2)));
$('sampleLayout').addEventListener('click', () => ($<HTMLTextAreaElement>('proposalJson').value = JSON.stringify(SAMPLE_LAYOUT, null, 2)));
$<HTMLInputElement>('auto').addEventListener('change', (e) => {
  shell.policy.autoApproveSafe = (e.target as HTMLInputElement).checked;
});
$('propose').addEventListener('click', () => {
  $('proposeErr').textContent = '';
  try {
    const { intent, steps } = JSON.parse($<HTMLTextAreaElement>('proposalJson').value);
    const r = shell.propose(String(intent ?? ''), steps ?? []);
    if (!r.ok) $('proposeErr').textContent = r.errors.join('\n');
  } catch (e) {
    $('proposeErr').textContent = String(e);
  }
  schedule();
});
$('proposals').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b?.dataset.id) return;
  const target = b.dataset.workspace === '2' ? platform.agentShell : platform.shell;
  if (b.dataset.op === 'approve') target.approve(b.dataset.id);
  else target.reject(b.dataset.id);
  backend.focusInput();
});

const sigSel = $<HTMLSelectElement>('sigSel');
const fillSigs = () => {
  const prev = sigSel.value;
  const signatures = openApps()
    .flatMap((app) => shell.signatures(app).map((s) => ({ app, ...s })))
    .filter((s) => s.role !== 'paragraph' && s.role !== 'heading');
  sigSel.innerHTML = signatures.map((s) => `<option value="${escapeHtml(s.sig)}">${escapeHtml(`${s.app}/${s.node}`)} (${s.role}${s.label ? ` "${escapeHtml(s.label)}"` : ''})</option>`)
    .join('');
  if ([...sigSel.options].some((o) => o.value === prev)) sigSel.value = prev;
  else sigSel.value = signatures.find((s) => s.app === 'todo' && s.node === 'list')?.sig ?? sigSel.options[0]?.value ?? '';
};
$('sampleCard').addEventListener('click', () => {
  $<HTMLTextAreaElement>('tplJson').value = JSON.stringify(SAMPLE_CARD, null, 2);
});
$('sampleBad').addEventListener('click', () => {
  $<HTMLTextAreaElement>('tplJson').value = JSON.stringify(SAMPLE_BAD, null, 2);
});
$('applyTpl').addEventListener('click', () => {
  $('tplErr').textContent = '';
  try {
    const r = shell.cache.propose(sigSel.value, JSON.parse($<HTMLTextAreaElement>('tplJson').value), 'human');
    if (!r.ok) $('tplErr').textContent = r.errors.join('\n');
  } catch (e) {
    $('tplErr').textContent = String(e);
  }
  schedule();
});
$('pinTpl').addEventListener('click', () => (shell.cache.setState(sigSel.value, 'pinned'), schedule()));
$('rejectTpl').addEventListener('click', () => (shell.cache.setState(sigSel.value, 'rejected'), schedule()));
$('clearTpl').addEventListener('click', () => (shell.cache.remove(sigSel.value), schedule()));
$('treeApp').addEventListener('change', () => schedule());
// 許可の要求・通知・アプリの起動と終了は、アプリから描けない場所 (ホストの UI) に出す
panel.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  const d = b.dataset;
  if (d.grant) platform.services.answer(d.grant, d.allow === '1', 'human');
  else if (d.dismiss) platform.services.dismiss(Number(d.dismiss));
  else if (d.dismissNoticeGroup) platform.services.dismissNotificationGroup(d.dismissNoticeGroup);
  else if (d.openNotice) {
    const notice = platform.services.notifications.find(n => n.id === Number(d.openNotice));
    if (notice && platform.shell.windows().some(w => w.id === notice.window)) {
      if (workspace !== 1) switchWorkspace(1);
      platform.shell.showWindow(notice.window);
      platform.services.dismiss(notice.id);
    }
  }
  // 開く・閉じるは、今見ているワークスペースで
  else if (d.launch === 'chat') openChat(shell);
  else if (d.launch) shell.applyLayout({ type: 'launch', app: d.launch }, 'human');
  else if (d.showWin) shell.showWindow(d.showWin);
  else if (d.agentWindow) {
    switchWorkspace(2);
    shell.showWindow(d.agentWindow);
  }
  else if (d.minWin) shell.minimizeApp(d.minWin);
  else if (d.floatWin) {
    shell.toggleFloating(d.floatWin);
    return;
  }
  else if (d.zoomWin) {
    shell.showWindow(d.zoomWin);
    shell.applyLayout({ type: 'zoom', app: shell.zoomed === d.zoomWin ? null : d.zoomWin }, 'human');
  }
  else if (d.closeWin) shell.applyLayout({ type: 'close', app: d.closeWin }, 'human');
  else if (d.arrange) shell.applyLayout({ type: 'equalize' }, 'human');
  else if (d.undoArrange) shell.undoArrangement();
  // 持ち込みに答える (人だけ)
  else if (d.merge) platform.services.answerMerge(d.merge, d.ok === '1', 'human');
  // アプリどうしの書き込みの依頼に答える (人だけ)
  else if (d.intent) platform.services.answerIntent(d.intent, d.ok === '1', 'human');
  else return;
  schedule();
  backend.focusInput();
});
const openApps = () => shell.windows().map((w) => w.id);
// パッケージを入れる (人の操作だけ。agent / MCP には口が無い)
if (packageWarnings.length) $('pkgErr').textContent = packageWarnings.join('\n');
$('pkgInstall').addEventListener('click', async () => {
  const url = $<HTMLInputElement>('pkgUrl').value.trim();
  $('pkgErr').textContent = text('読み込み中…', 'Loading…');
  const r = await readPackage(url);
  const why = r.ok ? platform.install(r.manifest) : r.errors.join('\n');
  $('pkgErr').textContent = why;
  if (!why) {
    // 人が入れ直したら隔離を解く
    quarantined.delete(url);
    localKeyValue.set(QUARANTINE_KEY, JSON.stringify([...quarantined]));
    localKeyValue.set(PACKAGES_KEY, JSON.stringify([...new Set([...packageUrls, url])]));
    packageUrls.push(url);
    const title = r.ok ? r.manifest.title : '';
    aria.announce(text(`${title} を入れた`, `Installed ${title}`));
  }
  schedule();
});
// F6: デスクトップ (Canvas) とパネルの間でフォーカスを移す。Canvas の中の Tab はアプリの部品を巡るので、パネルへはこれで行く
window.addEventListener('keydown', (e) => {
  if (e.key !== 'F6') return;
  e.preventDefault();
  if (panel.contains(document.activeElement) || header.contains(document.activeElement)) backend.focusInput();
  else if (panel.hidden) centerToggle.focus();
  else (panel.querySelector<HTMLElement>('#center-activity[open] :is([data-merge], [data-intent], [data-grant], [data-op])') ?? $('close-center')).focus();
});
// テーマ: システムに従う / ライト / ダーク。<html data-theme> を切り替え、Canvas の backend は CSS 変数を読み直す
const THEME_KEY = 'platform.theme';
const applyTheme = (t: string) => {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
};
const themeSel = $<HTMLSelectElement>('theme');
themeSel.value = (perf ? null : localKeyValue.get(THEME_KEY)) ?? 'system';
applyTheme(themeSel.value);
themeSel.addEventListener('change', () => {
  applyTheme(themeSel.value);
  if (!perf) localKeyValue.set(THEME_KEY, themeSel.value);
  schedule();
});

const accent = $<HTMLSelectElement>('accent');
const savedAccent = perf ? null : localKeyValue.get('platform.accent');
accent.value = savedAccent === 'plum' || savedAccent === 'teal' ? savedAccent : 'blue';
function applyAccent() {
  document.documentElement.dataset.accent = accent.value;
}
applyAccent();
accent.addEventListener('change', () => {
  applyAccent();
  if (!perf) localKeyValue.set('platform.accent', accent.value);
  schedule();
});

const NAVIGATION_POSITION_KEY = 'platform.navigation.position';
const navigationPosition = $<HTMLSelectElement>('navigation-position');
navigationPosition.value = (perf ? null : localKeyValue.get(NAVIGATION_POSITION_KEY)) ?? 'top';
navigationPosition.value ||= 'top';
function applyNavigationPosition() {
  document.body.dataset.navigationPosition = navigationPosition.value;
}
applyNavigationPosition();
navigationPosition.addEventListener('change', () => {
  applyNavigationPosition();
  if (!perf) localKeyValue.set(NAVIGATION_POSITION_KEY, navigationPosition.value);
});

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

let renderedNotices = '';
function renderNotifications(snapshot: NotificationCenterSnapshot) {
  const { groups, total } = snapshot;
  const openWindows = new Set(platform.shell.windows().map(w => w.id));
  const signature = JSON.stringify([desktopLocale(), snapshot, [...openWindows]]);
  if (signature === renderedNotices) return;
  renderedNotices = signature;
  const root = $('notices');
  const badge = $('notification-count');
  badge.hidden = total === 0;
  badge.textContent = total ? (total > 99 ? '99+' : String(total)) : '';
  const expanded = new Set([...root.querySelectorAll<HTMLDetailsElement>('details[open]')].map(group => group.dataset.noticeApp));
  const focused = root.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const focusedGroup = focused?.closest<HTMLElement>('[data-notice-app]')?.dataset.noticeApp;
  const clock = new Intl.DateTimeFormat(desktopLocale(), { hour: 'numeric', minute: '2-digit' });
  const time = (at: number) => `<time datetime="${new Date(at).toISOString()}" class="muted">${clock.format(at)}</time>`;
  const item = (n: DesktopNotification) => {
    const title = escapeHtml(n.title);
    return `<article class="notification-entry">
      ${openWindows.has(n.window) ? `<button id="notice-open-${n.id}" class="notification-open" data-open-notice="${n.id}">${title}</button>` : `<strong>${title}</strong>`}
      ${n.body ? `<p>${escapeHtml(n.body)}</p>` : ''}
      ${time(n.at)} <button id="notice-dismiss-${n.id}" data-dismiss="${n.id}" aria-label="${escapeHtml(text(`${n.title} を消去`, `Clear ${n.title}`))}">${text('消去', 'Clear')}</button>
    </article>`;
  };
  root.innerHTML = groups.map(({ app, source, count, notifications }) => {
    const id = escapeHtml(app);
    const name = escapeHtml(appTitle(app, source));
    const latest = notifications[0];
    if (count === 1) return `<section class="notification-card" data-notice-app="${id}"><strong>${name}</strong>${item(latest)}</section>`;
    return `<details class="notification-card notification-stack" data-notice-app="${id}"${expanded.has(app) ? ' open' : ''}>
      <summary>
        <strong>${name}</strong> <span class="muted">${text(`${count} 件`, `${count} notifications`)}</span>
        <span class="notification-preview">${escapeHtml(latest.title)}</span>
      </summary>
      <div class="notification-stack-items"><button data-dismiss-notice-group="${id}">${text('すべて消去', 'Clear all')}</button>
        ${notifications.map(item).join('')}
      </div>
    </details>`;
  }).join('') || `<p class="muted">${text('通知はありません', 'No notifications')}</p>`;
  if (focused) {
    const group = focusedGroup && root.querySelector(`[data-notice-app="${CSS.escape(focusedGroup)}"]`);
    (document.getElementById(focused.id) || (group && group.querySelector<HTMLElement>('summary, button')) ||
      $('center-notifications').querySelector('summary'))?.focus({ preventScroll: true });
  }
}

let previousAttention = new Set<string>();
const proposalStatus = {
  pending: '承認待ち', approved: '承認済み', running: '実行中', rejected: '却下',
  done: '完了', failed: '失敗', stale: '期限切れ',
} as const;
const reviewWorkspaces = [platform.shell, platform.agentShell] as const;

function updatePanelText(id: string, value: string) {
  const container = $(id);
  if (container.textContent !== value) container.textContent = value;
}

function updatePanelHtml(id: string, html: string) {
  const container = $(id);
  if (container.dataset.html === html) return;
  container.innerHTML = html;
  container.dataset.html = html;
}

function shortValue(value: string | undefined) {
  return escapeHtml(value === undefined ? text('(なし)', '(none)') : value.length > 60 ? value.slice(0, 60) + '…' : value);
}

function beforeAfter(before: string | undefined, after: string | undefined, summary = text('全文', 'Full text')) {
  const empty = text('(なし)', '(none)');
  return `<details><summary>${summary}</summary><div class="muted">${text('前', 'Before')}</div><pre>${escapeHtml(before ?? empty)}</pre>
    <div class="muted">${text('後', 'After')}</div><pre>${escapeHtml(after ?? empty)}</pre></details>`;
}

function activityResult(entry: AuditEntry) {
  const labels: Record<AuditEntry['result'], [string, string]> = {
    ok: ['実行済み', 'Completed'], denied: ['実行不可', 'Denied'], running: ['実行中', 'Running'], failed: ['失敗', 'Failed'],
  };
  const title = entry.windowTitle && entry.windowTitle !== entry.app ? entry.windowTitle :
    platform.registry.manifest(platform.registry.appOf(entry.app) ?? entry.app)?.title;
  const windowTitle = title ? `${title} (${entry.app})` : entry.app;
  const subject = entry.app === '*' ? text('ウィンドウ配置', 'Window layout') : windowTitle;
  const action = entry.action === 'layout' ? entry.target : `${entry.action} ${entry.target}`;
  const detail = entry.outcome?.message ?? entry.reason ?? entry.outcome?.path ?? entry.outcome?.code;
  const changed = entry.changes?.map(c => `<li>${escapeHtml(c.target)} · ${shortValue(c.before)} → ${shortValue(c.after)}
    ${[c.before, c.after].some(value => value !== undefined && (value.length > 60 || value.includes('\n'))) ? beforeAfter(c.before, c.after) : ''}</li>`).join('');
  const layout = entry.layoutChange;
  return `<div><strong>${escapeHtml(subject)}</strong> · ${escapeHtml(action)}
    <span class="tag">${text(...labels[entry.result])}</span></div>
    ${detail ? `<div class="${entry.result === 'failed' || entry.result === 'denied' ? 'err' : 'muted'}">${escapeHtml(detail)}</div>` : ''}
    ${changed ? `<ul>${changed}</ul>` : ''}
    ${layout && JSON.stringify(layout.before) !== JSON.stringify(layout.after)
      ? beforeAfter(JSON.stringify(layout.before, null, 2), JSON.stringify(layout.after, null, 2), text('配置の変更前後', 'Arrangement before and after')) : ''}`;
}

function renderPanel(frame: ReturnType<Shell['frame']>) {
  const sv = platform.services;
  const decision = sv.lastMergeDecision;
  const mergeResult = text(mergeDecisionLabel(decision),
    !decision || decision.status === 'pending' ? '' : decision.status === 'stale'
      ? `Merge ${decision.id} conflicted. Personal changes were kept.`
      : `Merge ${decision.id} ${decision.status}.`);
  if ($('merge-result').textContent !== mergeResult) $('merge-result').textContent = mergeResult;
  $('ws1').setAttribute('aria-pressed', String(workspace === 1));
  $('ws2').setAttribute('aria-pressed', String(workspace === 2));
  const attention = [
    ...sv.merges.filter(m => m.status === 'pending').map(m => 'merge:' + m.id),
    ...sv.intents.filter(i => i.status === 'pending').map(i => 'intent:' + i.id),
    ...sv.prompts.filter(p => p.status === 'pending').map(p => 'permission:' + p.id),
    ...reviewWorkspaces.flatMap((sh, i) => sh.proposals.filter(p => p.status === 'pending').map(p => `proposal:${i}:${p.id}`)),
  ];
  const badge = $('attention-count');
  badge.hidden = attention.length === 0;
  badge.textContent = String(attention.length);
  const newlyPending = attention.some(id => !previousAttention.has(id));
  previousAttention = new Set(attention);
  if (newlyPending) $<HTMLDetailsElement>('center-activity').open = true;
  const agentWindows = platform.agentShell.windows().map(w => {
    const app = platform.registry.appOf(w.id);
    const title = w.title === w.id && app ? platform.registry.manifest(app)?.title ?? w.title : w.title;
    return { ...w, title };
  });
  const agentWindowTitles = new Map(agentWindows.map(w => [w.id, w.title]));
  const pending = sv.merges.filter(m => m.status === 'pending');
  const resolved = sv.merges.filter(m => m.status !== 'pending').slice(-4).reverse();
  const mergeStatus: Record<typeof pending[number]['status'], [string, string]> = { pending: ['承認待ち', 'Pending'], applied: ['反映済み', 'Applied'], rejected: ['却下', 'Rejected'], stale: ['競合', 'Conflicted'] };
  updatePanelHtml('merges', [...pending, ...resolved].map(m => {
    const changes = m.changes.map(c => {
      const title = c.window && agentWindowTitles.get(c.window);
      const source = title && title !== c.window ? `${title} (${c.window})` : c.window ?? platform.registry.manifest(c.app)?.title ?? c.app;
      return `<li><strong>${escapeHtml(source)}</strong> · ${escapeHtml(c.app)} / ${escapeHtml(c.key)}
        <div>${shortValue(c.before)} → ${shortValue(c.after)}</div>${beforeAfter(c.before, c.after)}</li>`;
    }).join('');
    return `<div class="card ${m.status === 'pending' ? 'sensitive' : ''}" data-merge-state="${m.status}"
      ${m.status === 'pending' ? `role="alertdialog" aria-label="${text('持ち込みの提案', 'Merge proposal')}"` : ''}>
      <div><b>${text('持ち込みの提案', 'Merge proposal')} ${m.id}</b> <span class="tag">${text(...mergeStatus[m.status])}</span></div>
      <div>${escapeHtml(m.intent)}</div><ol>${changes}</ol>
      ${m.status === 'pending' ? `<div class="row"><button class="primary" data-merge="${m.id}" data-ok="1">${text('人のワークスペースに書く', 'Apply to personal workspace')}</button>
      <button data-merge="${m.id}" data-ok="0">${text('却下', 'Reject')}</button></div>` : ''}</div>`;
  }).join(''));
  updatePanelHtml('agent-windows', agentWindows.map(w => `<button data-agent-window="${escapeHtml(w.id)}">${escapeHtml(w.title)}</button>`).join(''));
  const recent = platform.agentShell.audit.filter(a => a.by === 'agent' && !a.proposal).slice(-6).reverse();
  updatePanelHtml('agent-work', recent.map(a => `<div class="card">${activityResult(a)}</div>`).join('') ||
    `<div class="muted">${text('Agent の操作はまだありません', 'No agent actions yet')}</div>`);
  // 説明 (summary) は受ける側のアプリが作ったもの。頼む側は説明を偽れない
  const intentsHtml = sv.intents
    .filter((i) => i.status === 'pending')
    .map(
      (i) => `<div class="card sensitive" role="alertdialog" aria-label="${text('アプリの依頼', 'App request')}"><div>${text(
        `<b>${escapeHtml(i.fromTitle)}</b> が <b>${escapeHtml(i.toTitle)}</b> に頼んでいる: ${escapeHtml(i.summary)}`,
        `<b>${escapeHtml(i.fromTitle)}</b> asks <b>${escapeHtml(i.toTitle)}</b>: ${escapeHtml(i.summary)}`,
      )}</div>
        <div class="row"><button class="primary" data-intent="${i.id}" data-ok="1">${text('実行する', 'Run')}</button><button data-intent="${i.id}" data-ok="0">${text('断る', 'Decline')}</button></div></div>`,
    )
    .join('');
  // 変わったときだけ書き換える (キーボードのフォーカスを、ほかの更新で失わない)
  if ($('intents').dataset.html !== intentsHtml) {
    $('intents').innerHTML = intentsHtml;
    $('intents').dataset.html = intentsHtml;
  }
  $('prompts').innerHTML = sv.prompts
    .filter((p) => p.status === 'pending')
    .map(
      (p) => `<div class="card sensitive" role="alertdialog" aria-label="${text('許可の要求', 'Permission request')}"><div>${text(
        `<b>${escapeHtml(p.appTitle)}</b> が <b>${escapeHtml(capLabel(p.capability))}</b> の許可を求めている`,
        `<b>${escapeHtml(p.appTitle)}</b> requests <b>${escapeHtml(p.capability)}</b> permission`,
      )}</div>
        <div class="row"><button class="primary" data-grant="${p.id}" data-allow="1">${text('許可', 'Allow')}</button><button data-grant="${p.id}" data-allow="0">${text('拒否', 'Deny')}</button></div></div>`,
    )
    .join('');
  renderNotifications(platform.shell.getNotifications());
  const installed = platform.registry.list().filter(app => workspace === 1 || !app.humanOnly);
  const html = installed.map(m => {
    const title = appTitle(m.id, m.title);
    const label = text(`${m.title} を開く`, `Open ${title}`);
    return `<button data-launch="${m.id}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" ${platform.registry.has(m.id) ? '' : 'disabled'}>${desktopAppIcon(m.id)}<span>${escapeHtml(title)}</span></button>`;
  }).join('');
  updatePanelHtml('installed', html);
  if (wayland) {
    const status = wayland.status();
    const states: Record<typeof status, [string, string]> = {
      idle: ['停止中', 'Stopped'], starting: ['起動中', 'Starting'], running: ['実行中', 'Running'],
      stopping: ['停止処理中', 'Stopping'], saving: ['保存中', 'Saving'], parked: ['休止中', 'Suspended'],
      failed: ['起動に失敗', 'Startup failed'], temporary: ['一時セッションで実行中', 'Running a temporary session'],
    };
    const saved = wayland.checkpoint();
    $('wayland-controls').hidden = workspace !== 1;
    updatePanelText('wayland-state', text(...states[status]));
    $('wayland-state').dataset.state = status;
    if (saved) {
      const date = saved.savedAt === null ? text('日時不明', 'Date unavailable') :
        new Intl.DateTimeFormat(localeSelect.value, { dateStyle: 'medium', timeStyle: 'short' }).format(saved.savedAt);
      const disk = saved.diskName ?? text('一時ディスク', 'Temporary disk');
      updatePanelText('wayland-checkpoint', text(
        `保存済み · ${date} · ${disk} · ${saved.windowCount} 窓`,
        `Saved · ${date} · ${disk} · ${saved.windowCount} windows`,
      ));
    } else {
      updatePanelText('wayland-checkpoint', text('保存済みセッションなし', 'No saved session'));
    }
    $('stop-wayland').hidden = ['idle', 'stopping', 'saving'].includes(status);
    $('resume-wayland').hidden = $('fresh-wayland').hidden = !saved || !wayland.recoverable();
    $('save-wayland').hidden = !wayland.canSave();
    $('wayland-clipboard').hidden = !wayland.canClipboard();
    updatePanelText('wayland-notice', wayland.notice());
    if (syncProcessMonitor) syncProcessMonitor();
  }
  const wins = shell.windows();
  $<HTMLButtonElement>('undo-arrange').disabled = !shell.canUndoArrangement();
  const activeTabs = new Set(leaves(shell.tiles));
  const visibleCount = wins.length - shell.minimized.length;
  const winsHtml = wins.map(w => {
    const id = escapeHtml(w.id), title = escapeHtml(w.title);
    const minimized = shell.minimized.includes(w.id);
    const floating = shell.isFloating(w.id);
    const lockLabel = escapeHtml(text(`${w.title} の位置を固定`, `Lock ${w.title} in place`));
    const status = minimized ? text('最小化中', 'Minimized') : shell.zoomed === w.id ? text('最大化中', 'Maximized') : !activeTabs.has(w.id) ? text('非表示のタブ', 'Inactive tab') : '';
    return `<div class="window-row" role="group" aria-label="${title} (${id})" data-window-search="${title} ${id}">
      <button class="window-title" data-show-win="${id}" aria-pressed="${w.id === shell.focusedWindow}">${title}</button>
      ${status ? `<span class="muted">${status}</span>` : ''}
      <div class="row">${shell.freePlacement ? `<button data-float-win="${id}" aria-label="${lockLabel}" aria-pressed="${!floating}" title="${floating ? text('現在の位置で固定', 'Lock in place') : text('フローティングにする', 'Make floating')}">${desktopIcon(floating ? 'unlock' : 'lock')}</button>` : ''}
      <button data-zoom-win="${id}">${shell.zoomed === w.id ? text('元の大きさ', 'Restore size') : text('最大化', 'Maximize')}</button>
      ${!minimized && visibleCount > 1 ? `<button data-min-win="${id}">${text('最小化', 'Minimize')}</button>` : ''}
      ${minimized || visibleCount > 1 ? `<button data-close-win="${id}">${text('閉じる', 'Close')}</button>` : ''}</div></div>`;
  }).join('');
  if ($('openWins').dataset.html !== winsHtml) {
    const focusedLock = (document.activeElement as HTMLElement | null)?.dataset.floatWin;
    $('openWins').innerHTML = winsHtml;
    $('openWins').dataset.html = winsHtml;
    filterWindows();
    if (focusedLock) $('openWins').querySelector<HTMLElement>(`[data-float-win="${CSS.escape(focusedLock)}"]`)?.focus({ preventScroll: true });
  }
  const treeSel = $<HTMLSelectElement>('treeApp');
  const opts = wins.map((w) => `<option>${escapeHtml(w.id)}</option>`).join('');
  if (treeSel.dataset.opts !== opts) {
    const prev = treeSel.value;
    treeSel.innerHTML = opts;
    treeSel.dataset.opts = opts;
    treeSel.value = wins.some((w) => w.id === prev) ? prev : wins[0].id;
  }
  const proposalHtml = reviewWorkspaces.flatMap((sh, i) => {
    const proposalHistory = sh.proposals.filter(p => ['done', 'failed', 'stale', 'rejected'].includes(p.status)).slice(-4);
    const openProposals = sh.proposals.filter(p => ['pending', 'approved', 'running'].includes(p.status)).reverse();
    const titles = new Map(sh.windows().map(w => [w.id, w.title]));
    return [...openProposals, ...proposalHistory.reverse()].map(p => {
      const review = p.steps.map(s => {
        const id = isLayoutStep(s) ? 'app' in s.op ? s.op.app : null : s.app;
        const title = id && (titles.get(id) ?? platform.registry.manifest(id)?.title);
        const target = isLayoutStep(s) ? JSON.stringify(s.op) : `${s.app}/${s.target} ${s.action}`;
        const data = !isLayoutStep(s) && s.data !== undefined ? ` "${escapeHtml(s.data)}"` : '';
        return `<li>${title ? `<strong>${escapeHtml(title)}</strong> · ` : ''}${escapeHtml(target)}${data}</li>`;
      }).join('');
      const results = sh.audit.filter(a => a.proposal === p.id);
      return `<div class="card ${p.sensitive ? 'sensitive' : ''}">
        <div><b>${p.id}</b> ${escapeHtml(p.intent)} <span class="tag">${text(proposalStatus[p.status], p.status)}</span>
        <span class="muted">${i === 0 ? text('人のワークスペース', 'Personal workspace') : text('Agent のワークスペース', 'Agent workspace')}</span></div>
        <ol>${review}</ol>
        ${results.length ? `<ul>${results.map(a => `<li>${activityResult(a)}</li>`).join('')}</ul>` : ''}
        ${p.status === 'pending' ? `<div class="row"><button class="primary" data-op="approve" data-workspace="${i + 1}" data-id="${p.id}">${text('承認して実行', 'Approve and run')}</button>
        <button data-op="reject" data-workspace="${i + 1}" data-id="${p.id}">${text('却下', 'Reject')}</button></div>` : ''}</div>`;
    });
  }).join('') || `<div class="muted">${text('提案はまだありません', 'No proposals yet')}</div>`;
  updatePanelHtml('proposals', proposalHtml);

  fillSigs();
  $('cache').innerHTML = shell.cache
    .list()
    .map((e) => `<div class="card"><span class="tag">${e.state}</span> <span class="tag">veriss: ${e.verification}</span> <span class="muted">${escapeHtml(e.sig)}</span></div>`)
    .join('');
  $('wins').innerHTML = frame.windows
    .map(
      (w) => `<div class="card"><b>${escapeHtml(w.title)}</b> ${text('幅', 'Width')} ${Math.floor(w.tile.w)}px / ${text('最小', 'Min.')} ${w.minWidth}px
        ${w.overflow.length ? `<span class="tag">${text('はみ出し', 'Overflow')}</span>` : ''}
        ${w.issues.map((i) => `<div class="err">${text('template を既定に戻した', 'Template reset')}: ${escapeHtml(i.reason)}</div>`).join('')}</div>`,
    )
    .join('');
  $('tree').textContent = JSON.stringify(shell.getTree($<HTMLSelectElement>('treeApp').value)[0], null, 1);
  $('audit').textContent = shell.audit
    .slice(-12)
    .reverse()
    .map((a) => `${a.result.toUpperCase().padEnd(7)} ${a.by.padEnd(5)} ${a.app}/${a.target} ${a.action}${a.data !== undefined ? ` "${a.data}"` : ''}${a.proposal ? ` (${a.proposal})` : ''}${a.reason ? ` — ${a.reason}` : ''}`)
    .join('\n');
}

let dropFrame: ReturnType<Shell['frame']> | undefined;
if (fileApps) {
  const stage = document.getElementById('stage')!;
  const fileTarget = (event: DragEvent) => {
    if (workspace !== 1 || !dropFrame) return;
    const bounds = stage.getBoundingClientRect();
    const x = event.clientX - bounds.x, y = event.clientY - bounds.y;
    const contains = (r: { x: number; y: number; w: number; h: number }) =>
      x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
    if (dropFrame.overlays.some(contains)) return;
    const target = dropFrame.windows.findLast(window => contains(window.tile));
    if (target && platform.registry.appOf(target.app) === 'files') return target.app;
  };
  stage.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = fileTarget(event) ? 'copy' : 'none';
  });
  stage.addEventListener('drop', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    const target = fileTarget(event);
    if (target) fileApps.importFiles(target, Array.from(event.dataTransfer.files));
  });
}

function render() {
  dirty = false;
  const { w, h } = backend.size();
  const t0 = performance.now();
  const frame = shell.frame(w, h, t0);
  // 見えていないワークスペースにも画面の大きさを知らせる (agent がそこで窓を開くときの配置の検査に使う)
  (shell === platform.shell ? platform.agentShell : platform.shell).setSize(w, h);
  const t1 = performance.now();
  backend.draw(frame.ops);
  const t2 = performance.now();
  Object.assign(window, { lastFrame: { windows: frame.windows, animating: frame.animating, cursor: frame.cursor, shellMs: t1 - t0, drawMs: t2 - t1, ops: frame.ops.length } });
  linux?.draw(frame, shell);
  dropFrame = frame;
  wayland?.draw(frame, shell);
  editors.draw(frame, shell);
  backend.ime(frame.ime);
  backend.setCursor(frame.cursor);
  // パネルの DOM はアニメーション中は更新しない (重い)。止まったら更新する
  if (!frame.animating && !shell.windowDrag()?.active && !shell.placingWindow) {
    renderPanel(frame);
    aria.update(shell.accessibility(), frame.textAreas);
    announce();
  }
  if (frame.animating) {
    dirty = true;
    requestAnimationFrame(render);
  } else if (frame.wakeAt !== undefined) {
    // 通知が消え始める時刻に描き直す (それまではフレームを回さない)
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(schedule, Math.max(0, frame.wakeAt - performance.now()));
  }
}
let wakeTimer: ReturnType<typeof setTimeout> | undefined;
render();
backend.focusInput();
// 最初のフレームまで来たので、起動の見張りを外す (窓の復元でパッケージの窓も作り終えている)
localKeyValue.set(STARTUP_KEY, '[]');
