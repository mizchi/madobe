import type { DocumentFiles } from '../apps/files.ts';
import { clipSurface } from './surface-clip.ts';
import type { OperationStatus, SemanticNode, TreeUpdate } from '../protocol.ts';
import type { AppManifest } from '../platform/types.ts';
import { layoutKey } from './keys.ts';
import type { Frame, Shell } from '../shell.ts';

function launchUrl() {
  const guestURL = new URL('linux/?app=foot&tile', document.baseURI);
  const params = new URLSearchParams(location.search);
  for (const name of ['runtime', 'jit', 'memory', 'agent', 'disk', 'boot', 'handoff', 'cpu', 'quantum', 'cpujit', 'profile', 'buffers', 'share', 'net', 'display', 'sound']) {
    const value = params.get(name);
    if (value !== null) guestURL.searchParams.set(name, value);
  }
  for (const relay of params.getAll('relay')) guestURL.searchParams.append('relay', relay);
  return guestURL.href;
}

/** The iframe owns the guest Worker. Keep it mounted across layout changes, and remove it on close. */
export function linuxTile(stage: HTMLElement, activeShell: () => Shell, focusShell: () => void) {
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
  type GuestFrame = HTMLIFrameElement & { madobeDocumentFiles?: () => Promise<DocumentFiles> };
  const surfaces = new Map<string, GuestFrame>();
  const manifest: AppManifest = {
    id: 'linux', title: 'Linux ターミナル', kind: 'js', capabilities: [], multiInstance: false,
    description: 'ブラウザ内の Linux コンテナで Wayland 端末を起動する',
    create(id) {
      const surface: GuestFrame = document.createElement('iframe');
      surface.title = 'Linux ターミナル';
      surface.className = 'linux-surface';
      Object.assign(surface, { madobeKernelCache: kernelCache, madobeLaunchUrl: launchUrl });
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
          { id: 'status', role: 'paragraph', label: status?.textContent?.trim() || 'Linux を起動中…', value: phase, operation: { state, code: failed ? 'guest_failed' : phase } },
        ];
        if (status?.dataset.runtime) children.push({
          id: 'runtime', role: 'paragraph', label: 'Linux の実行環境',
          value: [status.dataset.runtime, status.dataset.cpu].filter(Boolean).join(' / '),
        });
        const title = ready && doc?.title;
        if (title) children.push({ id: 'guest-title', role: 'paragraph', label: 'ゲストのウィンドウ名', value: title });
        // This is the VM startup log. The interactive PTY is owned by foot.
        const log = doc?.querySelector('#log')?.textContent?.slice(-4096);
        if (log) children.push({ id: 'diagnostics', role: 'log', label: 'Linux の起動ログ', value: log });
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
          focusShell();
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
    if (!surface) throw new Error('Linux ターミナルを開いてください。');
    if (!surface.isConnected) {
      surface.hidden = true;
      stage.append(surface);
    }
    const until = performance.now() + 20000;
    for (;;) {
      if (surfaces.get(id) !== surface) throw new Error('Linux ターミナルが閉じられました。');
      const status = surface.contentDocument?.querySelector<HTMLElement>('#status');
      if (status?.dataset.error) throw new Error(status.textContent ?? 'Linux の起動に失敗しました。');
      if (status?.dataset.phase === 'off' || status?.dataset.phase === 'suspended') throw new Error('Linux を起動または再開してください。');
      if (status?.dataset.ready && !surface.madobeDocumentFiles) {
        throw new Error('「Linux の起動設定」で永続ディスク名と Wayland 端末を選び、Linux を再起動してください。');
      }
      if (status?.dataset.shell && status.dataset.phase === 'running' && surface.madobeDocumentFiles) {
        return surface.madobeDocumentFiles();
      }
      if (performance.now() >= until) throw new Error('Linux の準備を待っています。「更新」でやり直せます。');
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  }
  return { manifest, draw, focus, documents };
}
