import type { GuestUiFrame, GuestUiRequest } from './guest-ui.ts';
import { desktopLocale, text } from '../locale.ts';
import type { MonitorFrame } from './process-monitor.ts';
import type { DocumentFiles } from '../apps/files.ts';
import type { Rect, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { Frame, Shell } from '../shell.ts';
import type { AppManifest } from '../platform/types.ts';
import { layoutKey } from './keys.ts';
import { clipPath, visibleParts } from './surface-clip.ts';

interface GuestWindow {
  key: string;
  appId: string;
  title: string;
}

interface SavedWindow {
  id: string;
  key: string;
  request?: string;
  returnFocus?: string;
}

interface Checkpoint {
  savedAt: number | null;
  diskName: string | null;
  windowCount: number;
  options: Record<string, string>;
}

const launchKeys = ['runtime', 'agent', 'cpu', 'cpus', 'jit', 'cpujit', 'memory', 'buffers', 'keymap', 'disk'];

interface Guest {
  setScale(scale: number | null): void;
  openTerminal(appId: string, config: string): Promise<void>;
  layout(windows: { key: string; id: string; rect: Rect; index: number }[], animating: boolean): { owner: string; rect: Rect }[];
  clip(key: string, path: string): void;
  dismissPopups(): boolean;
  focus(key: string): void;
  clipboardReady(key: string): boolean;
  copyText(key: string, appId: string): Promise<string | null>;
  pasteText(key: string, appId: string, text: string): boolean;
  close(key: string): void;
  shutdown(): Promise<void>;
  save?(windows: SavedWindow[]): Promise<void>;
}

interface Tile {
  request?: string;
  window?: GuestWindow;
  restoredKey?: string;
  returnFocus?: string;
  error?: string;
  closed?: boolean;
  emit(update: TreeUpdate): void;
}

interface Session {
  frame: MonitorFrame & GuestUiFrame & {
    madobeDocumentFiles?: () => Promise<DocumentFiles>;
    madobeTerminalConfig?: () => string;
    madobeWayland?: {
    attach(guest: Guest, windows?: SavedWindow[]): void;
    update(windows: GuestWindow[]): void;
    activate(key: string): void;
    fail(message: string): void;
    notice(message: string, english?: string): void;
    invalidate(): void;
    checkpointChanged(): void;
  } };
  guest?: Guest;
  tiles: Map<string, Tile>;
  nextTerminal: number;
  stopping: boolean;
  temporary?: boolean;
  parked?: boolean;
  saving?: boolean;
  notice?: [string, string];
  recovered?: Map<string, SavedWindow>;
  focusNext?: string;
  failure?: string;
}

// ANSI red, green, yellow, blue, magenta and cyan keep their meaning in both modes.
const ansi = {
  light: ['1d2230', 'a62521', '23652e', '805900', '2348a8', '80307d', '00666c', '536075',
    '555d70', 'ad392d', '357442', '79570b', '3258bc', '923b89', '0b6b65', '414c60'],
  dark: ['15171d', 'ff7a70', '74d38b', 'e9bf64', '7d97ff', 'e48ad0', '6bd8c9', 'e6e8ef',
    '9aa1b2', 'ff9a92', '9ee7a8', 'f4d38a', 'a4b6ff', 'f1a9e2', '93e6dc', 'ffffff'],
};

function terminalConfig(): string {
  const root = document.documentElement;
  const theme = root.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const colors = getComputedStyle(root);
  const hex = (token: string) => colors.getPropertyValue('--c-' + token).trim().slice(1);
  return ['[colors]', 'background=' + hex('surface'), 'foreground=' + hex('text'),
    ...ansi[theme === 'dark' ? 'dark' : 'light'].map((value, i) => (i < 8 ? 'regular' : 'bright') + (i % 8) + '=' + value),
  ].join('\n') + '\n';
}

export function waylandSession(stage: HTMLElement, humanShell: () => Shell, focusShell: () => void, changed: () => void, requestUi: GuestUiRequest) {
  let current: Session | undefined;
  let scale: number | null = null;
  let checkpoint: Checkpoint | undefined;
  let checkpointError = '';
  let metadataRequest = 0;
  const metadataUrl = new URL('linux/tab-session.js', document.baseURI).href;
  const scope = new URL('.', document.baseURI).pathname;
  async function refreshCheckpoint() {
    const request = ++metadataRequest;
    try {
      const storage = await import(metadataUrl);
      const found: Checkpoint | undefined = await storage.readTabSessionMetadata(scope);
      if (request !== metadataRequest) return;
      checkpoint = found;
      checkpointError = '';
    } catch (error) {
      if (request !== metadataRequest) return;
      checkpointError = String(error);
    }
    changed();
  }
  const recoverable = () => !current || !current.stopping && Boolean(current.parked || current.failure);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshCheckpoint();
  });
  void refreshCheckpoint();

  let incoming: { window: GuestWindow; returnFocus?: string; request?: string } | undefined;
  const connection = (key: string) => key.slice(0, key.indexOf('s'));

  document.addEventListener('pointerdown', () => current?.guest?.dismissPopups(), { capture: true });

  function publish(id: string, tile: Tile) {
    const number = tile.request?.slice('madobe-terminal-'.length);
    const defaultTitle = text('Wayland 端末', 'Wayland terminal') + (number ? ' ' + number : '');
    const guestTitle = tile.window?.title;
    const title = guestTitle && (guestTitle !== 'Linux shell' || !number) ? guestTitle : defaultTitle;
    const status = tile.error || (tile.closed ? text('Wayland 窓を閉じました。', 'Wayland window closed.') : text('Wayland 端末を起動中…', 'Starting Wayland terminal…'));
    const nodes: SemanticNode[] = [{ id: 'root', role: 'x-window', label: title, children: tile.window ? [] : ['status'] }];
    if (!tile.window) nodes.push({ id: 'status', role: 'paragraph', label: status });
    tile.emit({ t: 'tree-update', app: id, root: 'root', focus: null, nodes, remove: tile.window ? ['status'] : [] });
  }

  function startTerminal(session: Session, id: string, tile: Tile) {
    if (!session.guest || session.stopping || session.saving || session.parked || tile.window || tile.request || tile.restoredKey || tile.closed) return;
    const appId = 'madobe-terminal-' + ++session.nextTerminal;
    tile.request = appId;
    const guest = session.guest;
    void guest.openTerminal(appId, terminalConfig()).catch(error => {
      if (current !== session || session.guest !== guest || session.tiles.get(id) !== tile || tile.window) return;
      tile.error = String(error);
      publish(id, tile);
    });
  }

  function update(session: Session, windows: GuestWindow[]) {
    if (current !== session || session.stopping || session.saving || session.parked) return;
    const shell = humanShell();
    const shown = new Map(windows.map(window => [window.key, window]));
    for (const [id, tile] of session.tiles) {
      if (!tile.window) continue;
      const window = shown.get(tile.window.key);
      if (!window) {
        const focused = shell.focusedWindow === id;
        tile.window = undefined;
        tile.closed = true;
        if (shell.applyLayout({ type: 'close', app: id }, 'human')) publish(id, tile);
        else if (focused && tile.returnFocus && session.tiles.get(tile.returnFocus)?.window) {
          session.focusNext = tile.returnFocus;
          shell.showWindow(tile.returnFocus);
        }
      } else if (window.title !== tile.window.title || window.appId !== tile.window.appId) {
        tile.window = window;
        publish(id, tile);
      }
    }
    for (const window of windows) {
      if ([...session.tiles.values()].some(tile => tile.window?.key === window.key)) continue;
      const saved = session.recovered?.get(window.key);
      const awaiting = [...session.tiles].find(([, tile]) => (tile.restoredKey === window.key || tile.request === window.appId) && !tile.closed);
      if (awaiting) {
        const [id, tile] = awaiting;
        tile.window = window;
        publish(id, tile);
      } else if (window.appId.startsWith('madobe-terminal-') && !saved) {
        // The host window may have been closed while foot was starting.
        session.guest?.close(window.key);
      } else if (window.appId || ![...session.tiles.values()].some(tile => tile.request && !tile.window && !tile.error && !tile.closed)) {
        const active = session.tiles.get(shell.focusedWindow)?.window;
        const returnFocus = saved?.returnFocus ?? (active && connection(active.key) === connection(window.key) ? shell.focusedWindow : undefined);
        incoming = { window, returnFocus, request: saved?.request };
        try {
          shell.applyLayout({ type: 'launch', app: 'wayland' }, 'human');
        } finally {
          incoming = undefined;
        }
      }
    }
    if (session.recovered) {
      session.recovered = undefined;
      for (const [id, tile] of session.tiles) if (tile.restoredKey && !tile.window) {
        tile.restoredKey = undefined;
        tile.request = undefined;
        startTerminal(session, id, tile);
      }
    }
  }

  function createSession(mode?: 'keep' | 'restore', saved?: Checkpoint): Session {
    const frame: Session['frame'] = document.createElement('iframe');
    const session = mode === 'restore' && current
      ? current
      : { frame, tiles: new Map<string, Tile>(), nextTerminal: 0, stopping: false };
    session.frame.remove();
    Object.assign(session, {
      frame, guest: undefined, nextTerminal: 0, parked: false, saving: false, temporary: mode === 'keep',
      notice: undefined, failure: undefined, recovered: undefined, focusNext: undefined,
    });
    for (const [id, tile] of session.tiles) {
      Object.assign(tile, { window: undefined, restoredKey: undefined, request: undefined, returnFocus: undefined, error: undefined, closed: false });
      publish(id, tile);
    }
    const url = new URL('linux/?app=foot&tile&windows=wayland', document.baseURI);
    const params = saved ? new URLSearchParams(saved.options) : new URLSearchParams(location.search);
    for (const key of launchKeys) {
      const value = params.get(key);
      if (value !== null && (key !== 'disk' || mode !== 'keep')) url.searchParams.set(key, value);
    }
    if (mode) url.searchParams.set('checkpoint', mode);
    const attached = () => current === session && session.frame === frame;
    frame.title = text('Wayland セッション', 'Wayland session');
    frame.lang = desktopLocale();
    frame.madobeTerminalConfig = terminalConfig;
    frame.madobeUiRequest = requestUi;
    frame.className = 'wayland-session';
    frame.hidden = true;
    frame.madobeWayland = {
      attach(guest, windows) {
        if (!attached()) return;
        session.guest = guest;
        guest.setScale(scale);
        if (windows) {
          session.recovered = new Map(windows.map(window => [window.key, window]));
          const focused = humanShell().focusedWindow;
          if (session.tiles.has(focused)) session.focusNext = focused;
          for (const { id, key, request, returnFocus } of windows) {
            const tile = session.tiles.get(id);
            if (tile) Object.assign(tile, { restoredKey: key, request, returnFocus });
            if (request) session.nextTerminal = Math.max(session.nextTerminal, Number(request.slice('madobe-terminal-'.length)) || 0);
          }
        }
        for (const [id, tile] of session.tiles) startTerminal(session, id, tile);
        changed();
      },
      update: windows => { if (attached()) update(session, windows); },
      invalidate: changed,
      checkpointChanged() { if (attached()) void refreshCheckpoint(); },
      notice(message, english = message) { if (attached()) { session.notice = [message, english]; changed(); } },
      activate(key) {
        if (!attached()) return;
        const id = [...session.tiles].find(([, tile]) => tile.window?.key === key)?.[0];
        if (id) humanShell().activate(id, 'root');
      },
      fail(message) {
        if (!attached()) return;
        session.failure = message;
        for (const [id, tile] of session.tiles) {
          tile.window = undefined;
          tile.error = message;
          publish(id, tile);
        }
        session.guest = undefined;
        changed();
      },
    };
    frame.addEventListener('load', () => {
      frame.contentWindow?.addEventListener('keydown', event => {
        const key = event.altKey && layoutKey({ key: event.key, code: event.code, shift: event.shiftKey, alt: true });
        if (!key && event.key !== 'F6') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (key) {
          humanShell().input(key);
          if (key.t !== 'key' || key.key !== 'Equalize') focusShell();
        } else {
          const control = document.querySelector<HTMLElement>('#panel:not([hidden]) #close-center')
            ?? document.getElementById('center-toggle');
          control?.focus();
        }
      }, { capture: true });
    });
    frame.src = url.href;
    stage.append(frame);
    changed();
    return session;
  }

  const manifest: AppManifest = {
    id: 'wayland', title: 'Wayland 端末', description: '同じ Linux セッションに端末の窓を開く',
    kind: 'js', capabilities: [], multiInstance: true, humanOnly: true,
    create(id) {
      const session = current ??= createSession();
      let tile: Tile;
      return {
        id,
        start(emit) {
          tile = { emit, ...incoming, error: session.failure };
          session.tiles.set(id, tile);
          if (incoming?.returnFocus) session.focusNext = id;
          publish(id, tile);
          startTerminal(session, id, tile);
        },
        onLocaleChange() { publish(id, tile); },
        onAction() {},
        requestClose() {
          if (!tile.window || session.stopping || !session.guest) return false;
          session.guest.close(tile.window.key);
          return true;
        },
        stop() {
          session.tiles.delete(id);
        },
      };
    },
  };

  function draw(frame: Frame, shell: Shell) {
    const session = current;
    if (!session) return;
    const { guest, tiles } = session;
    const parts: Rect[] = [];
    const layout: { key: string; id: string; rect: Rect; index: number; blockers: Rect[]; visible: Rect[] }[] = [];
    if (guest && !session.saving && !session.parked && shell === humanShell() && !shell.windowDrag()?.active) {
      for (const [index, win] of frame.windows.entries()) {
        const key = tiles.get(win.app)?.window?.key;
        if (!key || !win.content) continue;
        // Align the logical position sent to Wayland with the iframe's CSS origin.
        const bounds = win.content;
        const x = Math.round(bounds.x), y = Math.round(bounds.y);
        const rect = { x, y, w: Math.max(1, Math.round(bounds.x + bounds.w) - x), h: Math.max(1, Math.round(bounds.y + bounds.h) - y) };
        const blockers = [...frame.windows.slice(index + 1).filter(w => w.content).map(w => w.tile), ...frame.overlays];
        const visible = visibleParts(win.content, blockers);
        const order = win.app === shell.focusedWindow ? frame.windows.length : index;
        if (visible.length) layout.push({ key, id: win.app, rect, index: order, blockers, visible });
      }
    }
    const popups = guest?.layout(layout, frame.animating) ?? [];
    for (const { key, id, rect, visible, blockers } of layout) {
      const regions = [...visible];
      const popupBlockers = id === shell.focusedWindow ? frame.overlays : blockers;
      for (const popup of popups) if (popup.owner === key) regions.push(...visibleParts(popup.rect, popupBlockers));
      guest?.clip(key, clipPath(regions, rect.x, rect.y));
      parts.push(...regions);
    }
    session.frame.style.clipPath = clipPath(parts);
    session.frame.hidden = !parts.length;
    if (session.focusNext && shell === humanShell()) {
      const focus = layout.find(({ id }) => id === session.focusNext);
      if (shell.focusedWindow !== session.focusNext || focus) session.focusNext = undefined;
      if (focus && focus.id === shell.focusedWindow) guest?.focus(focus.key);
    }
  }

  async function shutdown() {
    const session = current;
    if (!session || session.stopping || session.saving) return;
    session.stopping = true;
    changed();
    try {
      if (!session.parked) await session.guest?.shutdown();
      current = undefined;
      session.frame.remove();
      for (const [id, tile] of session.tiles) {
        tile.window = undefined;
        tile.closed = true;
        if (humanShell().applyLayout({ type: 'close', app: id }, 'human')) publish(id, tile);
      }
      void refreshCheckpoint();
    } finally {
      session.stopping = false;
      changed();
    }
  }

  function clipboardTarget() {
    const session = current;
    if (!session?.guest || session.frame.hidden || session.saving || session.parked || session.stopping || !navigator.clipboard) return;
    const { guest, tiles } = session;
    const window = tiles.get(humanShell().focusedWindow)?.window;
    if (window && guest.clipboardReady(window.key)) return { guest, window };
  }

  return {
    manifest, draw, shutdown,
    setScale(next: number | null) {
      scale = next;
      current?.guest?.setScale(next);
      changed();
    },
    monitor: () => current?.guest && !current.stopping && !current.parked && !current.saving
      ? current.frame.madobeProcessMonitor : undefined,
    async documents() {
      const session = current;
      if (!session?.frame.madobeDocumentFiles || session.failure || session.stopping) return;
      if (!session.guest || session.parked || session.saving) throw new Error(text('Linux セッションを起動または再開してください。', 'Start or resume the Linux session.'));
      return session.frame.madobeDocumentFiles();
    },
    canClipboard: () => Boolean(clipboardTarget()),
    async copy() {
      const target = clipboardTarget();
      if (!target) return false;
      const { guest, window } = target;
      const value = await guest.copyText(window.key, window.appId);
      const active = clipboardTarget();
      if (value === null || active?.window.key !== window.key || active.guest !== guest) return false;
      await navigator.clipboard.writeText(value);
      return true;
    },
    async paste() {
      const target = clipboardTarget();
      if (!target) return false;
      const value = await navigator.clipboard.readText();
      const active = clipboardTarget();
      if (active?.window.key !== target.window.key || active.guest !== target.guest) return false;
      return active.guest.pasteText(active.window.key, active.window.appId, value);
    },
    checkpoint: () => checkpoint,
    recoverable,
    status: () => !current ? 'idle' : current.stopping ? 'stopping' : current.saving ? 'saving' :
      current.parked ? 'parked' : current.failure ? 'failed' :
      !current.guest ? 'starting' : current.temporary ? 'temporary' : 'running',
    resume() {
      if (!checkpoint || !recoverable()) return;
      current = createSession('restore', checkpoint);
    },
    async startTemporary() {
      if (!checkpoint || !recoverable()) return;
      await shutdown();
      current = createSession('keep');
      const error = humanShell().applyLayout({ type: 'launch', app: 'wayland' }, 'human');
      if (error) throw new Error(error);
    },
    canSave: () => Boolean(current?.guest?.save && !current.saving && !current.parked && !current.stopping),
    notice: () => current?.notice ? text(...current.notice) : current?.failure ?? checkpointError,
    async save() {
      const session = current;
      if (!session?.guest?.save || session.saving || session.parked || session.stopping) return;
      const windows: SavedWindow[] = [];
      for (const [id, tile] of session.tiles) if (tile.window) {
        windows.push({ id, key: tile.window.key, request: tile.request, returnFocus: tile.returnFocus });
      }
      session.saving = true;
      changed();
      try {
        await session.guest.save(windows);
        session.parked = true;
        await refreshCheckpoint();
      } finally {
        session.saving = false;
        changed();
      }
    },
    focus(id: string) {
      const key = current?.tiles.get(id)?.window?.key;
      if (key && current && !current.frame.hidden) current.guest?.focus(key);
    },
  };
}
