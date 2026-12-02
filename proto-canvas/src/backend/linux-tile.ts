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
  const surfaces = new Map<string, HTMLIFrameElement>();
  const manifest: AppManifest = {
    id: 'linux', title: 'Linux ターミナル', kind: 'js', capabilities: [], multiInstance: false,
    description: 'ブラウザ内の Linux コンテナで Wayland 端末を起動する',
    create(id) {
      const surface = document.createElement('iframe');
      surface.title = 'Linux ターミナル';
      surface.className = 'linux-surface';
      Object.assign(surface, { madobeKernelCache: kernelCache, madobeLaunchUrl: launchUrl });
      surface.src = launchUrl();
      surface.addEventListener('load', () => {
        surface.contentWindow?.addEventListener('keydown', e => {
          if (e.key === 'F6') {
            e.preventDefault();
            e.stopImmediatePropagation();
            document.querySelector<HTMLElement>('#panel button:not(:disabled), #panel select')?.focus();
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
          shell.onChange();
        }, { capture: true });
      });
      return {
        id,
        start(emit) {
          surfaces.set(id, surface);
          emit({ t: 'tree-update', app: id, root: 'root', focus: null, nodes: [{ id: 'root', role: 'x-window', label: surface.title }] });
        },
        onAction() {},
        stop() {
          surfaces.delete(id);
          surface.remove();
        },
      };
    },
  };

  function draw(frame: Frame, shell: Shell) {
    for (const [id, surface] of surfaces) {
      const visible = frame.windows.find(w => w.app === id)?.content;
      surface.hidden = !visible || Boolean(shell.windowDrag()?.active);
      if (!visible || surface.hidden) continue;
      const { x, y, w, h } = visible;
      Object.assign(surface.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: Math.max(0, h) + 'px' });
      if (!surface.isConnected) stage.append(surface);
    }
  }
  function focus(id: string) {
    const surface = surfaces.get(id);
    if (surface?.isConnected && !surface.hidden) surface.contentWindow?.dispatchEvent(new Event('madobe-focus'));
  }
  return { manifest, draw, focus };
}
