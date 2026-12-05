import type { GuestUiFrame, GuestUiRequest } from './guest-ui.ts';
import { desktopLocale, text } from '../locale.ts';
import type { MonitorFrame } from './process-monitor.ts';
import type { DocumentFiles } from '../apps/files.ts';
import { clipSurface } from './surface-clip.ts';
import type { OperationStatus, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { AppManifest } from '../platform/types.ts';
import { layoutKey } from './keys.ts';
import type { Frame, Shell } from '../shell.ts';

function launchUrl() {
  const guestURL = new URL('linux/?tile', document.baseURI);
  const params = new URLSearchParams(location.search);
  guestURL.searchParams.set('app', params.get('terminal') === 'foot' ? 'foot' : 'pty');
  for (const name of ['runtime', 'jit', 'memory', 'agent', 'disk', 'boot', 'handoff', 'cpu', 'cpus', 'quantum', 'cpujit', 'profile', 'buffers', 'share', 'net', 'display', 'sound', 'keymap']) {
    const value = params.get(name);
    if (value !== null) guestURL.searchParams.set(name, value);
  }
  for (const relay of params.getAll('relay')) guestURL.searchParams.append('relay', relay);
  return guestURL.href;
}

/** The iframe owns the guest Worker. Keep it mounted across layout changes, and remove it on close. */
export function linuxTile(stage: HTMLElement, activeShell: () => Shell, focusShell: () => void, requestUi: GuestUiRequest) {
  let compiled: { url: string; module: WebAssembly.Module } | undefined;
  let checkpoint: { key: string; bytes: Uint8Array } | undefined;
  // Keep immutable Wasm code in this desktop's realm. A closed iframe and its VM can be collected.
  const kernelCache = {
    read: (url: string) => compiled?.url === url ? compiled.module : undefined,
    readCheckpoint: (key: string) => checkpoint?.key === key ? checkpoint.bytes : undefined,
    writeCheckpoint(key: string, data: Uint8Array) {
      checkpoint = { key, bytes: structuredClone(data, { transfer: [data.buffer as ArrayBuffer] }) };
    },
    write(url: string, module: WebAssembly.Module) {
      compiled = { url, module: structuredClone(module) };
    },
  };
  type GuestFrame = MonitorFrame & GuestUiFrame & {
    madobeDocumentFiles?: () => Promise<DocumentFiles>;
    madobeOutputScale?: number | null;
    madobeSetScale?: (scale: number | null) => void;
  };
  let scale: number | null = null;
  function setScale(next: number | null) {
    scale = next;
    for (const surface of surfaces.values()) {
      surface.madobeOutputScale = next;
      surface.madobeSetScale?.(next);
    }
  }
  const surfaces = new Map<string, GuestFrame>();
  const manifest: AppManifest = {
    id: 'linux', title: 'Linux ターミナル', kind: 'js', capabilities: [], multiInstance: false,
    description: 'ブラウザ内の Linux コンテナで端末を起動する',
    create(id) {
      const surface: GuestFrame = document.createElement('iframe');
      surface.title = text('Linux ターミナル', 'Linux Terminal');
      surface.lang = desktopLocale();
      surface.madobeOutputScale = scale;
      surface.className = 'linux-surface';
      Object.assign(surface, { madobeKernelCache: kernelCache, madobeLaunchUrl: launchUrl, madobeUiRequest: requestUi });
      surface.src = launchUrl();
      let observer: MutationObserver | undefined;
      let emit: ((update: TreeUpdate) => void) | undefined;
      let sent = '';
      let previousIds: string[] = [];
      function publish() {
        const doc = surface.contentDocument;
        const status = doc?.querySelector<HTMLElement>('#status');
        const phase = status?.dataset.phase ?? 'starting';
        const ready = status?.dataset.ready !== undefined;
        const failed = status?.dataset.error !== undefined;
        const state: OperationStatus['state'] = failed ? 'failed' : phase === 'running' && ready ? 'succeeded'
          : ['starting', 'saving', 'resuming', 'stopping'].includes(phase) || phase === 'running' ? 'running' : 'ready';
        const children: SemanticNode[] = [
          { id: 'status', role: 'paragraph', label: status?.textContent?.trim() || text('Linux を起動中…', 'Starting Linux…'), value: phase, operation: { state, code: failed ? 'guest_failed' : phase } },
        ];
        if (status?.dataset.runtime) children.push({
          id: 'runtime', role: 'paragraph', label: text('Linux の実行環境', 'Linux runtime'),
          value: [status.dataset.runtime, status.dataset.cpu].filter(Boolean).join(' / '),
        });
        const title = ready && doc?.title;
        if (title) children.push({ id: 'guest-title', role: 'paragraph', label: text('ゲストのウィンドウ名', 'Guest window title'), value: title });
        // This is the VM startup log, separate from the interactive terminal.
        const log = doc?.querySelector('#log')?.textContent?.slice(-4096);
        if (log) children.push({ id: 'diagnostics', role: 'log', label: text('Linux の起動ログ', 'Linux boot log'), value: log });
        const ids = children.map(node => node.id);
        const nodes: SemanticNode[] = [{ id: 'root', role: 'x-window', label: surface.title, children: ids }, ...children];
        const json = JSON.stringify(nodes);
        if (json === sent || !emit) return;
        emit({ t: 'tree-update', app: id, root: 'root', focus: null, nodes, remove: previousIds.filter(id => !ids.includes(id)) });
        sent = json;
        previousIds = ids;
      }
      surface.addEventListener('load', () => {
        observer?.disconnect();
        if (!emit) return;
        const doc = surface.contentDocument;
        if (doc) {
          observer = new MutationObserver(publish);
          for (const selector of ['#status', '#log', 'title']) {
            const node = doc.querySelector(selector);
            if (node) observer.observe(node, { attributes: true, childList: true, characterData: true, subtree: true });
          }
        }
        publish();
        surface.contentWindow?.addEventListener('keydown', e => {
          if (e.key === 'F6') {
            e.preventDefault();
            e.stopImmediatePropagation();
            document.querySelector<HTMLElement>('#panel:not([hidden]) #close-center')?.focus();
            if (document.getElementById('panel')?.hidden) document.getElementById('center-toggle')?.focus();
            return;
          }
          if (!e.altKey) return;
          const key = layoutKey({ key: e.key, code: e.code, shift: e.shiftKey, alt: true });
          if (!key) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          activeShell().input(key);
          if (key.t !== 'key' || key.key !== 'Equalize') focusShell();
        }, { capture: true });
        // Pointer events stay in the child browsing context. Notify the shell when the user enters it.
        surface.contentDocument?.addEventListener('pointerdown', () => {
          const shell = activeShell();
          shell.activate(id, 'root');
        }, { capture: true });
      });
      return {
        id,
        start(send) {
          emit = send;
          surfaces.set(id, surface);
          publish();
        },
        onLocaleChange() { surface.title = text('Linux ターミナル', 'Linux Terminal'); publish(); },
        onAction() {},
        stop() {
          emit = undefined;
          observer?.disconnect();
          surfaces.delete(id);
          surface.remove();
        },
      };
    },
  };

  function draw(frame: Frame, shell: Shell) {
    const windows = frame.windows.filter(w => w.content);
    for (const [id, surface] of surfaces) {
      const index = windows.findIndex(w => w.app === id);
      const visible = windows[index]?.content;
      surface.hidden = !visible || Boolean(shell.windowDrag()?.active);
      if (!visible || surface.hidden) continue;
      const { x, y, w, h } = visible;
      const blockers = [...windows.slice(index + 1).map(window => window.tile), ...frame.overlays];
      Object.assign(surface.style, {
        left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px',
        clipPath: clipSurface(visible, blockers),
      });
      if (!surface.isConnected) stage.append(surface);
    }
  }
  function focus(id: string) {
    const surface = surfaces.get(id);
    if (surface?.isConnected && !surface.hidden) surface.contentWindow?.dispatchEvent(new Event('madobe-focus'));
  }
  async function documents(id: string): Promise<DocumentFiles> {
    const surface = surfaces.get(id);
    if (!surface) throw new Error(text('Linux ターミナルを開いてください。', 'Open Linux Terminal.'));
    if (!surface.isConnected) {
      surface.hidden = true;
      stage.append(surface);
    }
    const until = performance.now() + 20000;
    for (;;) {
      if (surfaces.get(id) !== surface) throw new Error(text('Linux ターミナルが閉じられました。', 'Linux Terminal was closed.'));
      const status = surface.contentDocument?.querySelector<HTMLElement>('#status');
      if (status?.dataset.error) throw new Error(status.textContent ?? text('Linux の起動に失敗しました。', 'Could not start Linux.'));
      if (status?.dataset.phase === 'off' || status?.dataset.phase === 'suspended') throw new Error(text('Linux を起動または再開してください。', 'Start or resume Linux.'));
      if (status?.dataset.ready && !surface.madobeDocumentFiles) {
        throw new Error(text('「Linux の起動設定」で永続ディスク名と Wayland 端末を選び、Linux を再起動してください。', 'Select a persistent disk and Wayland terminal in Linux startup settings, then restart Linux.'));
      }
      if (status?.dataset.shell && status.dataset.phase === 'running' && surface.madobeDocumentFiles) {
        return surface.madobeDocumentFiles();
      }
      if (performance.now() >= until) throw new Error(text('Linux の準備を待っています。「更新」でやり直せます。', 'Linux is still starting. Select Refresh to retry.'));
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  }
  function monitor(id: string) {
    const surface = surfaces.get(id);
    return surface?.contentDocument?.querySelector('#status[data-phase="running"][data-ready]') ? surface.madobeProcessMonitor : undefined;
  }
  return { manifest, draw, focus, documents, monitor, setScale };
}
