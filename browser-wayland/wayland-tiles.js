import { launchGuestApp } from "./document-files.js";
import { EDGE_BOTTOM, EDGE_LEFT, EDGE_RIGHT, EDGE_TOP, ROLE_POPUP, readSelectionText, setSelectionText } from "./node_modules/wland/dist/engine.mjs";

// One browsing context owns the VM and all of its live Wayland canvases.
export function waylandTiles(host, desktop) {
  const views = new Map();
  const popups = new Map();
  let viewer;
  let queued = false;
  let selectionChanged;
  const isTerminal = appId => appId === "foot" || appId.startsWith("madobe-terminal-") || appId.startsWith("madobe-editor-");

  function clipboardKey(view, key, shift) {
    // Linux evdev codes for Left Control, Left Shift and the requested key.
    const chord = shift ? [29, 42, key] : [29, key];
    const time = Math.trunc(performance.now());
    for (const code of chord) viewer.engine.key(view.conn, time, code, true);
    for (const code of chord.reverse()) viewer.engine.key(view.conn, time, code, false);
  }

  function clipboardView(key) {
    const view = views.get(key);
    if (!view || view.slot.hidden || viewer.engine.selectionBridged() !== true)
      throw new Error("表示中の Wayland 窓を選んでください。");
    return view;
  }

  async function copyText(key, appId) {
    const view = clipboardView(key);
    if (isTerminal(appId)) {
      await new Promise(resolve => {
        const timeout = setTimeout(() => done(), 350);
        const done = () => {
          clearTimeout(timeout);
          selectionChanged = undefined;
          resolve();
        };
        selectionChanged = event => { if (event.conn === view.conn) done(); };
        focus(key);
        clipboardKey(view, 46, true);
      });
    }
    if (viewer.engine.selection().conn !== view.conn) return null;
    return await readSelectionText(viewer.engine, { maxBytes: 1024 * 1024, timeout: 1500 });
  }

  function pasteText(key, appId, text) {
    const view = clipboardView(key);
    if (!text || !setSelectionText(viewer.engine, text)) return false;
    focus(key);
    clipboardKey(view, 47, isTerminal(appId));
    return true;
  }
  function report() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (viewer) host.update(viewer.windows().map(({ key, title, appId }) => ({ key, title, appId })));
    });
  }

  function focus(key) {
    const view = views.get(key);
    if (view && !view.slot.hidden) viewer.input.focus(view.conn, view.surface);
  }

  const surfaceKey = (conn, surface) => "c" + conn + "s" + surface;
  function dismissPopups() {
    if (!viewer || !popups.size) return false;
    // Nested popups get their dismissal before the parent menu.
    for (const { conn, surface } of [...popups.values()].reverse()) viewer.engine.popupDismiss(conn, surface);
    return true;
  }

  desktop.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing || !dismissPopups()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });

  return {
    event(event) {
      if (event.type === "selection") selectionChanged?.(event);
      if (!["surface", "commit", "position", "destroy", "disconnect"].includes(event.type)) return;
      const key = surfaceKey(event.conn, event.surface);
      const wasPopup = popups.has(key);
      if (event.type === "disconnect") {
        for (const [id, popup] of popups) if (popup.conn === event.conn) popups.delete(id);
        host.invalidate();
      } else if (event.role === ROLE_POPUP) {
        popups.set(key, { conn: event.conn, surface: event.surface, owner: surfaceKey(event.conn, event.root) });
        host.invalidate();
      } else if (wasPopup) {
        if (event.type !== "position") popups.delete(key);
        host.invalidate();
      }
    },
    options: {
      decorations: "server",
      shortcuts: false,
      manageDisplay: false,
      onWindowsChange: report,
      mount(win) {
        const slot = document.createElement("div");
        slot.className = "wayland-tile";
        slot.hidden = true;
        win.element.style.left = "0";
        win.element.style.top = "0";
        slot.append(win.element);
        desktop.append(slot);
        views.set(win.key, { conn: win.conn, surface: win.surface, slot });
        slot.addEventListener("pointerdown", () => {
          host.activate(win.key);
          focus(win.key);
        }, { capture: true });
      },
      unmount(win) {
        views.get(win.key)?.slot.remove();
        views.delete(win.key);
      },
    },
    attach(session, vm, machine, status, save, restoredWindows) {
      viewer = session;
      host.attach({
        setScale(scale) { viewer.output.setScale(scale); },
        openTerminal(appId, config) {
          return launchGuestApp(vm, appId, config);
        },
        layout(windows, animating) {
          status.dataset.scale = String(viewer.output.state().scale);
          const arranged = new Map(windows.map(window => [window.key, window]));
          for (const [key, view] of views) {
            const window = arranged.get(key);
            const { slot, conn, surface } = view;
            if (slot.hidden === Boolean(window)) {
              slot.hidden = !window;
              viewer.engine.setVisible(conn, surface, Boolean(window));
            }
            if (!window) continue;
            const { id, rect, index } = window;
            const { x, y, w, h } = rect;
            slot.dataset.waylandTile = id;
            Object.assign(slot.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px", zIndex: index });
            viewer.engine.setWindowPosition(conn, surface, Math.round(x), Math.round(y));
            // Wait for the final bounds so Wayland clients only allocate buffers for the final size.
            if (animating) continue;
            const width = Math.max(1, Math.round(w)), height = Math.max(1, Math.round(h));
            if (view.width === width && view.height === height) continue;
            view.width = width;
            view.height = height;
            viewer.engine.setTiled(conn, surface, EDGE_BOTTOM | EDGE_LEFT | EDGE_RIGHT | EDGE_TOP, width, height);
          }
          const rectangles = [];
          for (const { conn, surface, owner } of popups.values()) {
            if (!arranged.has(owner)) continue;
            const canvas = viewer.view.canvas(conn, surface);
            if (!canvas?.isConnected) continue;
            const { x, y, width: w, height: h } = canvas.getBoundingClientRect();
            if (!w || !h) continue;
            canvas.dataset.waylandPopup = "";
            rectangles.push({ owner, rect: { x, y, w, h } });
          }
          return rectangles;
        },
        clip(key, path) {
          const view = views.get(key);
          if (view) view.slot.style.clipPath = path;
        },
        dismissPopups,
        focus,
        clipboardReady(key) {
          const view = views.get(key);
          return Boolean(view && !view.slot.hidden && viewer.engine.selectionBridged() === true);
        },
        copyText,
        pasteText,
        close(key) {
          viewer.windows().find(window => window.key === key)?.close();
        },
        async shutdown() {
          await machine.shutdown();
          if (status.dataset.phase !== "off") throw new Error("Wayland セッションを停止できませんでした。");
        },
        save,
      }, restoredWindows);
      report();
    },
  };
}
