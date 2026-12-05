// portable な flex 部分集合の最小レイアウト。後で crater-layout / Taffy に置き換え、veriss で同じ意味を証明する。
import type { ViewNode } from './expand.ts';
import type { Measure, Rect } from './protocol.ts';

export const M = {
  check: 18,
  rowH: 26,
  fieldH: 32,
  fieldMinW: 160,
  btnPadX: 14,
  btnH: 32,
  switchW: 36,
  switchH: 20,
  labelGap: 8,
  fontSize: 14,
  stepBtn: 24,
  /** ターミナル: 1 桁の幅・1 行の高さ・文字の大きさ・内側の余白・最小の幅 (はみ出す桁は切り取る) */
  termCell: 8,
  termLine: 17,
  termSize: 13,
  termPad: 8,
  termMinW: 240,
} as const;

/** slider / spinbutton の表示値 */
export function stepperValue(n: { valueNow?: number; value?: string }): string {
  return n.valueNow !== undefined ? String(Math.round(n.valueNow * 100) / 100) : (n.value ?? '');
}

export interface LaidOut {
  view: ViewNode;
  rect: Rect;
  children: LaidOut[];
  lines?: TextLine[];
}

/** A visual line and its UTF-16 offset into the unwrapped source. */
export interface TextLine { text: string; start: number }

export interface Overflow {
  /** はみ出した box の矩形 */
  rect: Rect;
  required: number;
  available: number;
}

export interface LayoutResult {
  root: LaidOut;
  /** はみ出さずに描ける最小の幅 (= tile が守るべき下限) */
  minWidth: number;
  height: number;
  overflow: Overflow[];
}

const lineH = (size: number) => Math.ceil(size * 1.4);
export const wrapsButton = (v: ViewNode): v is ViewNode & { kind: 'widget'; widget: 'button'; node: { multiline: true } } =>
  v.kind === 'widget' && v.widget === 'button' && v.node.multiline === true;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

function wrapLines(text: string, width: number, measure: (line: string) => number): TextLine[] {
  const lines: TextLine[] = [];
  const parts = text.split(/(\r\n|\r|\n)/u);
  let paragraphStart = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const paragraph = parts[i];
    let line = '';
    let start = paragraphStart;
    for (const { segment: word, index } of words.segment(paragraph)) {
      if (line && measure(line + word) > width) {
        lines.push({ text: line.trimEnd(), start });
        line = '';
        if (!word.trim()) continue;
      }
      if (!line) start = paragraphStart + index;
      if (measure(word) <= width) {
        line += word;
      } else {
        for (const { segment, index: withinWord } of graphemes.segment(word)) {
          if (line && measure(line + segment) > width) {
            lines.push({ text: line, start });
            line = '';
            start = paragraphStart + index + withinWord;
          }
          line += segment;
        }
      }
    }
    lines.push({ text: line.trimEnd(), start });
    paragraphStart += paragraph.length + (parts[i + 1]?.length ?? 0);
  }
  return lines;
}

export function layout(view: ViewNode, width: number, measure: Measure, origin = { x: 0, y: 0 }, minHeight = 0): LayoutResult {
  const cache = new Map<ViewNode, { w: number; h: number }>();
  const overflow: Overflow[] = [];

  const intrinsic = (v: ViewNode): { w: number; h: number } => {
    const hit = cache.get(v);
    if (hit) return hit;
    let r: { w: number; h: number };
    if (v.kind === 'text') r = { w: v.wrap ? 48 : Math.ceil(measure(v.str, v.size, v.weight)), h: lineH(v.size) };
    else if (v.kind === 'widget') {
      const label = v.node.label ?? '';
      switch (v.widget) {
        case 'checkbox':
        case 'radio':
          r = { w: M.check + M.labelGap + Math.ceil(measure(label, M.fontSize, 400)), h: M.rowH };
          break;
        case 'stepper':
          r = { w: Math.ceil(measure(label, M.fontSize, 400)) + M.labelGap + 2 * M.stepBtn + 2 * M.labelGap + Math.ceil(measure(stepperValue(v.node), M.fontSize, 600)), h: M.rowH };
          break;
        case 'switch':
          r = { w: M.switchW + M.labelGap + Math.ceil(measure(label, M.fontSize, 400)), h: M.rowH };
          break;
        case 'textField':
          r = { w: M.fieldMinW, h: v.node.multiline ? 240 : M.fieldH };
          break;
        case 'terminal':
          // 横は窓に合わせて伸び、狭ければ右の桁を切り取る (タイルの最小幅を押し上げない)
          r = { w: M.termMinW, h: (v.node.screen?.rows ?? 1) * M.termLine + 2 * M.termPad };
          break;
        case 'button':
        case 'action':
          r = { w: wrapsButton(v) ? 2 * M.btnPadX + M.fontSize : Math.ceil(measure(label, M.fontSize, 600)) + 2 * M.btnPadX, h: M.btnH };
          break;
      }
    } else {
      const p = v.style.padding ?? 0;
      const gap = v.style.gap ?? 0;
      const kids = v.children.map(intrinsic);
      const gaps = gap * Math.max(0, kids.length - 1);
      if ((v.style.axis ?? 'vertical') === 'vertical')
        r = { w: Math.max(0, ...kids.map((k) => k.w)) + 2 * p, h: kids.reduce((s, k) => s + k.h, 0) + gaps + 2 * p };
      else if (v.style.equal) r = { w: Math.max(0, ...kids.map((k) => k.w)) * kids.length + gaps + 2 * p, h: Math.max(0, ...kids.map((k) => k.h)) + 2 * p };
      else r = { w: kids.reduce((s, k) => s + k.w, 0) + gaps + 2 * p, h: Math.max(0, ...kids.map((k) => k.h)) + 2 * p };
    }
    cache.set(v, r);
    return r;
  };

  const fills = (v: ViewNode) => v.kind === 'widget' && (v.widget === 'textField' || v.widget === 'terminal');
  const stretches = (v: ViewNode) => v.kind === 'box' || fills(v) || wrapsButton(v) || (v.kind === 'text' && v.wrap);
  const growOf = (v: ViewNode) => (v.kind === 'box' ? (v.style.grow ?? 0) : stretches(v) ? 1 : 0);

  const arrange = (v: ViewNode, x: number, y: number, w: number, fitHeight = 0): LaidOut => {
    if (v.kind !== 'box') {
      if (v.kind === 'text' && v.wrap) {
        const lines = wrapLines(v.str, w, (line) => measure(line, v.size, v.weight));
        return { view: v, rect: { x, y, w, h: lines.length * lineH(v.size) }, children: [], lines };
      }
      if (wrapsButton(v)) {
        const label = v.node.label ?? '';
        const measureLabel = (line: string) => Math.ceil(measure(line, M.fontSize, 600));
        const width = Math.min(w, measureLabel(label) + 2 * M.btnPadX);
        const lines = wrapLines(label, width - 2 * M.btnPadX, measureLabel);
        const height = M.btnH + (lines.length - 1) * lineH(M.fontSize);
        return { view: v, rect: { x, y, w: width, h: height }, children: [], lines };
      }
      return { view: v, rect: { x, y, w, h: intrinsic(v).h }, children: [] };
    }
    const p = v.style.padding ?? 0;
    const gap = v.style.gap ?? 0;
    const inner = w - 2 * p;
    const children: LaidOut[] = [];
    if ((v.style.axis ?? 'vertical') === 'vertical') {
      let cy = y + p;
      const required = intrinsic(v).w;
      for (const c of v.children) {
        const ci = intrinsic(c);
        const cw = stretches(c) ? Math.max(inner, ci.w) : ci.w;
        const child = arrange(c, x + p, cy, cw);
        children.push(child);
        cy += child.rect.h + gap;
      }
      const rect = { x, y, w, h: cy - y + p - (children.length ? gap : 0) };
      if (fitHeight > rect.h) {
        const total = v.children.reduce((sum, child) => sum + (child.kind === 'box' ? child.style.grow ?? 0 : 0), 0);
        if (total > 0) {
          const free = fitHeight - rect.h;
          let offset = 0;
          for (const child of children) {
            shift(child, offset);
            const grow = child.view.kind === 'box' ? child.view.style.grow ?? 0 : 0;
            const extra = free * grow / total;
            child.rect.h += extra;
            offset += extra;
          }
          rect.h = fitHeight;
        }
      }
      if (required > w) overflow.push({ rect, required, available: w });
      return { view: v, rect, children };
    } else {
      const kids = v.children.map(intrinsic);
      const used = kids.reduce((s, k) => s + k.w, 0) + gap * Math.max(0, kids.length - 1);
      const free = inner - used;
      const grows = v.children.map(growOf);
      const total = grows.reduce((s, g) => s + g, 0);
      const share = v.style.equal && kids.length
        ? Math.max(Math.max(...kids.map(k => k.w)), (inner - gap * (kids.length - 1)) / kids.length)
        : undefined;
      let cx = x + p;
      v.children.forEach((c, i) => {
        const extra = free > 0 && total > 0 ? (free * grows[i]) / total : 0;
        const cw = share ?? kids[i].w + extra;
        children.push(arrange(c, cx, y + p, cw));
        cx += cw + gap;
      });
      const height = Math.max(0, ...children.map(child => child.rect.h));
      for (const child of children) {
        const dy = (height - child.rect.h) / 2;
        if (dy) shift(child, dy);
      }
      const rect = { x, y, w, h: height + 2 * p };
      const required = intrinsic(v).w;
      if (required > w + (share === undefined ? 0 : 0.5)) overflow.push({ rect, required, available: w });
      return { view: v, rect, children };
    }
  };

  const shift = (child: LaidOut, dy: number) => {
    if (!dy) return;
    child.rect.y += dy;
    child.children.forEach(nested => shift(nested, dy));
  };

  // 根が箱でない (template が部品 1 つに展開した) ときも、幅が足りなければはみ出しとして報告する
  if (view.kind !== 'box' && intrinsic(view).w > width) overflow.push({ rect: { x: origin.x, y: origin.y, w: width, h: intrinsic(view).h }, required: intrinsic(view).w, available: width });
  const root = arrange(view, origin.x, origin.y, width, minHeight);
  return { root, minWidth: intrinsic(view).w, height: root.rect.h, overflow };
}
