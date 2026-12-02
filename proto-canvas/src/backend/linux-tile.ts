import type { Rect } from '../protocol.ts';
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

/** A DOM guest is painted above the canvas. Clip it wherever the shell paints over it. */
function clipGuest(rect: Rect, blockers: Rect[]): string {
  let visible = [rect];
  for (const blocker of blockers) visible = visible.flatMap(part => {
    const left = Math.max(part.x, blocker.x), top = Math.max(part.y, blocker.y);
    const right = Math.min(part.x + part.w, blocker.x + blocker.w);
    const bottom = Math.min(part.y + part.h, blocker.y + blocker.h);
    if (right <= left || bottom <= top) return [part];
    return [
      { ...part, h: top - part.y },
      { ...part, y: bottom, h: part.y + part.h - bottom },
      { x: part.x, y: top, w: left - part.x, h: bottom - top },
      { x: right, y: top, w: part.x + part.w - right, h: bottom - top },
    ].filter(p => p.w > 0 && p.h > 0);
  });
  if (visible[0] === rect) return '';
  if (!visible.length) return 'inset(100%)';
  return 'path("' + visible.map(p => {
    const x = p.x - rect.x, y = p.y - rect.y;
    return `M ${x.toFixed(3)} ${y.toFixed(3)} h ${p.w.toFixed(3)} v ${p.h.toFixed(3)} h -${p.w.toFixed(3)} Z`;
  }).join(' ') + '")';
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
        clipPath: clipGuest(visible, blockers),
      });
      if (!surface.isConnected) stage.append(surface);
    }
  }
  function focus(id: string) {
    const surface = surfaces.get(id);
    if (surface?.isConnected && !surface.hidden) surface.contentWindow?.dispatchEvent(new Event('madobe-focus'));
  }
  return { manifest, draw, focus };
}
