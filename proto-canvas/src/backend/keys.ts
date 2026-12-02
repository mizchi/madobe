// キー入力 → shell への入力 (P5)。ブラウザ (canvas backend) とネイティブのホスト (SDL3) で同じ対応を使う。
// code はブラウザの KeyboardEvent.code の名前 (mac の Option は key を変えるので、レイアウトのキーは code で見る)。
import type { ImeFromHost, LayoutKey, TextMotion } from '../protocol.ts';

export interface KeyInput {
  code: string;
  key: string;
  alt: boolean;
  shift: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

const LAYOUT: Record<string, LayoutKey> = {
  ArrowLeft: 'MoveLeft',
  ArrowRight: 'MoveRight',
  ArrowUp: 'MoveUp',
  ArrowDown: 'MoveDown',
  Enter: 'Zoom',
  KeyM: 'Minimize',
  KeyE: 'Equalize',
  KeyL: 'Launcher',
  Digit1: 'Workspace1',
  Digit2: 'Workspace2',
};
const TEXT_MOTION: Record<string, TextMotion> = { ArrowLeft: 'left', ArrowRight: 'right', Home: 'home', End: 'end' };

/** Layout shortcuts reserved by the desktop, including when a guest surface has focus. */
export function layoutKey(e: KeyInput): ImeFromHost | null {
  if (e.alt && e.code === 'Backquote') return { t: 'key', key: e.shift ? 'PreviousWindow' : 'NextWindow' };
  return e.alt && LAYOUT[e.code] ? { t: 'key', key: LAYOUT[e.code] } : null;
}

/** shell に渡すキー。渡さないキー (文字は文字入力として別に届く) は null */
export function mapKey(e: KeyInput, imeEnabled: boolean): ImeFromHost | null {
  const layout = layoutKey(e);
  if (layout) return layout;
  if (imeEnabled && !e.alt) {
    if ((e.ctrl || e.meta) && e.code === 'KeyA') return { t: 'text-motion', motion: 'all', extend: false };
    const motion = TEXT_MOTION[e.key];
    if (motion) return { t: 'text-motion', motion, extend: e.shift };
    if (e.key === 'Delete') return { t: 'key', key: 'Delete' };
  }
  const key = e.key === 'Tab' ? (e.shift ? 'ShiftTab' : 'Tab') : e.key === ' ' && !imeEnabled ? 'Space' : e.key;
  if (key === 'Tab' || key === 'ShiftTab' || key === 'Space' || key === 'Enter' || key === 'Escape' || (key === 'Backspace' && imeEnabled)) return { t: 'key', key };
  return null;
}
