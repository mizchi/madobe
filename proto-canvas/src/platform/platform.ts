// プラットフォームの組み立ての起点。インストール済みのアプリ・システムのサービス・shell をつなぐ。
// DOM に依存しない (ブラウザの描画 backend は main.ts / backends.ts が選ぶ)。
import { createAgentDeskApp } from '../apps/agent-desk.ts';
import type { App } from '../apps/app.ts';
import { memoryStorage } from '../cache.ts';
import type { Storage } from '../cache.ts';
import type { ActionName, Actor, AppId, Measure } from '../protocol.ts';
import { Shell } from '../shell.ts';
import { allApps, leaves } from '../tiling.ts';
import type { TileNode } from '../tiling.ts';
import type { WindowPlacement, WindowSize } from '../window-placement.ts';
import { AppRegistry } from './registry.ts';
import { ServiceHost } from './services.ts';
import type { KeyValue } from './services.ts';
import type { AppManifest } from './types.ts';

export interface PlatformConfig {
  apps: AppManifest[];
  /** 起動時に開くアプリ (保存したセッションが無いとき) */
  initial: string[];
  measure: Measure;
  /** テンプレートのキャッシュの保存先 */
  templates: Storage;
  /** 能力の許可・アプリの保存領域・セッションの保存先 */
  kv: KeyValue;
  /** 前回のセッション (開いていた窓と配置) を復元する */
  restoreSession?: boolean;
  freePlacement?: boolean;
}

/** 保存するセッション */
export interface Session {
  v: 1;
  windows: { id: AppId; app: string }[];
  tiles: TileNode;
  minimized: AppId[];
  zoomed: AppId | null;
  placements?: WindowPlacement[];
  normalWindowSizes?: [AppId, WindowSize][];
  floatingWindows?: AppId[];
  focused?: AppId;
}

export interface Platform {
  /** 人のワークスペース */
  shell: Shell;
  /** agent のワークスペース: agent は直接操作でき、保存領域への書き込みは重ねた層に溜まる (人が持ち込むまで本物は変わらない) */
  agentShell: Shell;
  /** agent の口 (MCP がそのまま使う)。自分のワークスペースでだけ、提案なしで動かせる */
  agent: {
    launch(appId: string): string;
    act(app: AppId, target: string, action: ActionName, data?: string): string;
  };
  registry: AppRegistry;
  services: ServiceHost;
  /** アプリを新しい窓で開く (人の操作として。agent は shell.propose で launch を提案する) */
  launch(appId: string, by?: Actor): string;
  close(windowId: AppId, by?: Actor): string;
  /** アプリを入れる (パッケージなど)。入っている id と同じなら断る。成功なら '' */
  install(m: AppManifest): string;
  /** 今のセッション。変わっていれば保存する */
  saveSession(): Session;
}

const SESSION_KEY = 'platform.session';

export function createPlatform(cfg: PlatformConfig): Platform {
  const services = new ServiceHost(cfg.kv);
  // 起動中に作った窓の id (shell ができる前に、窓の工場が開いている窓を知るため)
  const booting: AppId[] = [];
  let shell: Shell | null = null;
  let agentShell: Shell | null = null;
  // 窓の id は 2 つのワークスペースを通して重ならない
  const registry = new AppRegistry(
    cfg.apps,
    () => [...(shell ? shell.windows().map((w) => w.id) : booting), ...(agentShell ? agentShell.windows().map((w) => w.id) : [])],
    (app, win, workspace) => services.servicesFor(app, win, workspace),
  );
  services.registry = registry;

  // 前回のセッションを読む。窓のアプリがすべてインストール済みで、木と窓が一致するときだけ使う
  let session: Session | null = null;
  if (cfg.restoreSession) {
    try {
      const s = JSON.parse(cfg.kv.get(SESSION_KEY) ?? 'null') as Session | null;
      const ids = new Set(s?.windows.map((w) => w.id));
      const placed = s ? [...allApps(s.tiles), ...s.minimized] : [];
      if (s && s.v === 1 && s.windows.every((w) => registry.manifest(w.app)) && placed.length === ids.size && placed.every((id) => ids.has(id))) session = s;
    } catch {
      session = null;
    }
  }

  const apps: App[] = [];
  const open = (app: string, id: AppId) => {
    booting.push(id);
    apps.push(registry.create(app, id));
  };
  if (session) for (const w of session.windows) open(w.app, w.id);
  else for (const app of cfg.initial) open(app, registry.nextId(app));

  shell = new Shell(apps, cfg.measure, cfg.templates);
  shell.freePlacement = cfg.freePlacement ?? false;
  shell.factory = registry;
  shell.onWindowClosed = (id) => registry.forget(id);
  if (session) {
    shell.tiles = session.tiles;
    shell.minimized = session.minimized;
    shell.zoomed = session.zoomed;
    if (shell.freePlacement && Array.isArray(session.placements)) {
      const ids = new Set(session.windows.map(w => w.id));
      shell.placements = session.placements.filter(p => {
        if (!p?.rect || !ids.has(p.app)) return false;
        const { x, y, w, h } = p.rect;
        if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return false;
        ids.delete(p.app);
        return true;
      }).map(({ app, rect, attached }) => ({ app, rect, ...(typeof attached === 'boolean' && { attached }) }));
    }
    if (shell.freePlacement && Array.isArray(session.normalWindowSizes)) {
      const ids = new Set(apps.map(app => app.id));
      for (const entry of session.normalWindowSizes) {
        if (!Array.isArray(entry)) continue;
        const [id, size] = entry;
        if (ids.has(id) && size && Number.isFinite(size.w) && Number.isFinite(size.h) && size.w > 0 && size.h > 0) {
          shell.normalWindowSizes.set(id, { w: size.w, h: size.h });
        }
      }
    }
    if (shell.freePlacement && Array.isArray(session.floatingWindows)) {
      for (const app of apps) if (session.floatingWindows.includes(app.id)) shell.floatingWindows.add(app.id);
    }
    const shown = leaves(shell.tiles);
    shell.showWindow(shell.zoomed ?? (session.focused && shown.includes(session.focused) ? session.focused : shown[0]));
  }
  const sh = shell;
  services.launch = (appId, by) => {
    if (!registry.manifest(appId)?.multiInstance) {
      const existing = sh.windows().find(w => registry.appOf(w.id) === appId);
      if (existing) return sh.showWindow(existing.id);
    }
    return sh.applyLayout({ type: 'launch', app: appId }, by);
  };

  // agent のワークスペース (セッションには残さない。重ねた層も起動ごとに空から)
  const desk = createAgentDeskApp('agent-desk', services) as App & { refresh(): void };
  const ash = new Shell([desk], cfg.measure, memoryStorage()); // template の保存先は分ける (2 つの cache が同じ場所を上書きしないように)
  agentShell = ash;
  ash.freePlacement = sh.freePlacement;
  ash.policy.agentDirect = true;
  ash.badge = 'agent のワークスペース';
  ash.factory = {
    nextId: (a) => registry.nextId(a),
    has: (a) => !registry.manifest(a)?.humanOnly && registry.has(a),
    title: (a) => registry.title(a),
    create: (a, w) => registry.create(a, w, 'agent'),
  };
  ash.onWindowClosed = (id) => registry.forget(id);
  services.onOverlayChange = () => desk.refresh();

  // 通知は、どちらのワークスペースを見ていても、窓より上の層に出す (出どころの名前は manifest から付ける)
  const noticeSeen = new Map<number, number>();
  for (const s of [sh, ash]) {
    s.notices = () =>
      services.notifications.map(n => ({ ...n, source: registry.manifest(n.app)?.title ?? n.app }));
    s.noticeSeen = noticeSeen;
    s.onDismissNotice = (id) => services.dismiss(id);
  }

  let lastSaved = '';
  return {
    shell: sh,
    agentShell: ash,
    agent: {
      launch: (appId) => registry.manifest(appId)?.humanOnly
        ? 'このアプリは人のワークスペース専用です。propose で起動を提案できます。'
        : ash.applyLayout({ type: 'launch', app: appId }, 'agent'),
      act: (app, target, action, data) => {
        const e = ash.dispatch({ app, target, action, data, by: 'agent' });
        return e.result === 'ok' ? '' : (e.reason ?? 'denied');
      },
    },
    registry,
    services,
    launch: (appId, by = 'human') => sh.applyLayout({ type: 'launch', app: appId }, by),
    close: (id, by = 'human') => sh.applyLayout({ type: 'close', app: id }, by),
    install(m) {
      try {
        registry.install(m);
        sh.onChange();
        return '';
      } catch (e) {
        return String((e as Error).message ?? e);
      }
    },
    saveSession() {
      const l = sh.getLayout();
      const s: Session = { v: 1, windows: sh.windows().map((w) => ({ id: w.id, app: registry.appOf(w.id) ?? w.id })), tiles: l.tiles, minimized: l.minimized, zoomed: l.zoomed, placements: l.placements, focused: sh.focusedWindow };
      if (sh.normalWindowSizes.size) s.normalWindowSizes = [...sh.normalWindowSizes];
      if (sh.floatingWindows.size) s.floatingWindows = [...sh.floatingWindows];
      const json = JSON.stringify(s);
      if (json !== lastSaved) {
        cfg.kv.set(SESSION_KEY, json);
        lastSaved = json;
      }
      return s;
    },
  };
}
