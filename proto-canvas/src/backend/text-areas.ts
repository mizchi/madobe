import type { Frame, Shell } from '../shell.ts';
import { layoutKey } from './keys.ts';
import { clipSurface } from './surface-clip.ts';

/** Browser widgets for editable multiline semantic nodes. Each control keeps its own IME and selection. */
export function textAreas(stage: HTMLElement, activeShell: () => Shell, focusShell: () => void) {
  const controls = new Map<string, HTMLTextAreaElement>();
  const key = (app: string, node: string) => JSON.stringify([app, node]);

  function focus(app?: string) {
    const target = activeShell().textTarget();
    const control = target && (!app || target.app === app) && controls.get(key(target.app, target.node));
    if (!control) return false;
    control.focus({ preventScroll: true });
    return true;
  }

  function create(field: Frame['textAreas'][number], owner: Shell) {
    const { app, node } = field;
    const element = document.createElement('textarea');
    element.className = 'desktop-text-area';
    element.dataset.window = app;
    element.dataset.node = node.id;
    element.spellcheck = false;
    let composing = false;
    const available = () => activeShell() === owner && owner.windows().some(window => window.id === app);
    const update = () => {
      if (!available()) return;
      const shell = owner;
      const current = shell.tree(app).get(node.id);
      if (current && !current.disabled && current.value !== element.value) {
        shell.dispatch({ app, target: node.id, action: 'setValue', data: element.value, by: 'human' });
      }
    };
    const activate = () => { if (available()) owner.activate(app, node.id); };
    element.addEventListener('pointerdown', activate);
    element.addEventListener('focus', activate);
    element.addEventListener('compositionstart', () => { composing = true; });
    element.addEventListener('compositionend', () => { composing = false; update(); });
    element.addEventListener('input', () => { if (!composing) update(); });
    element.addEventListener('keydown', event => {
      if (!available() || event.isComposing || composing) return;
      const shell = activeShell();
      const saveTarget = shell.tree(app).get(node.id)?.saveTarget;
      if ((event.ctrlKey || event.metaKey) && event.code === 'KeyS' && saveTarget) {
        event.preventDefault();
        update();
        const save = shell.tree(app).get(saveTarget);
        if (save?.actions?.includes('click') && !save.disabled) {
          shell.dispatch({ app, target: save.id, action: 'click', by: 'human' });
        }
        return;
      }
      const shortcut = layoutKey({ code: event.code, key: event.key, alt: event.altKey, shift: event.shiftKey });
      if (!shortcut && event.key !== 'Tab') return;
      event.preventDefault();
      shell.input(shortcut ?? { t: 'key', key: event.shiftKey ? 'ShiftTab' : 'Tab' });
      if (!focus()) focusShell();
    });
    stage.append(element);
    controls.set(key(app, node.id), element);
    return { element, sync(value: string) { if (!composing && element.value !== value) element.value = value; } };
  }

  const widgets = new Map<string, ReturnType<typeof create>>();
  function draw(frame: Frame, shell: Shell) {
    const seen = new Set<string>();
    for (const field of frame.textAreas) {
      const id = key(field.app, field.node.id);
      seen.add(id);
      const widget = widgets.get(id) ?? create(field, shell);
      widgets.set(id, widget);
      const { element } = widget;
      const windowIndex = frame.windows.findIndex(w => w.app === field.app);
      const above = frame.windows.slice(windowIndex + 1).filter(w => w.content).map(w => w.tile);
      const { x, y, w, h } = field.rect;
      element.setAttribute('aria-label', field.node.label ?? '');
      element.disabled = Boolean(field.node.disabled);
      element.hidden = Boolean(shell.windowDrag()?.active);
      Object.assign(element.style, {
        left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px',
        clipPath: clipSurface(field.rect, [...above, ...frame.overlays]),
      });
      widget.sync(field.node.value ?? '');
    }
    for (const [id, widget] of widgets) {
      if (seen.has(id)) continue;
      widget.element.remove();
      widgets.delete(id);
      controls.delete(id);
    }
  }
  return { draw, focus };
}
