// ネイティブのホストのパネル: ブラウザでは DOM のパネルが受け持つ「人だけが答える」口 (許可の要求・agent の提案・持ち込み) を、
// ホストが自分で描く。shell の描画命令のあと (窓より上)、shell に渡す幅の外 (右端) に描くので、アプリはここに描けない。
// キーボード: F6 でパネルへ移り、Tab / Shift+Tab でボタンを移り、Enter / Space で押す。F6 / Escape で戻る。
// 縦に収まらないときはスクロールする (ホイール。フォーカスしたボタンは見える位置まで送る)。
// 提案と持ち込みは、手順・変更をすべて出す (承認する前に、実行されるものを全部見られるように)。
import type { MergeRequest, StorageChange } from '../src/platform/types.ts';
import type { DrawOp, Measure, Rect } from '../src/protocol.ts';

export const PANEL_W = 320;
const PAD = 14;

export interface PanelState {
  workspace: 1 | 2;
  merges: Pick<MergeRequest, 'id' | 'by' | 'intent' | 'changes'>[];
  prompts: { id: string; text: string }[];
  /** アプリどうしの書き込みの依頼 (説明は受ける側のアプリが作る) */
  intents: { id: string; text: string }[];
  proposals: { id: string; intent: string; steps: string[]; sensitive: boolean }[];
  status: string[];
  mergeResult?: string;
  windows?: { id: string; title: string; focused: boolean; minimized: boolean; floating?: boolean }[];
  zoomed?: string | null;
  apps?: { id: string; title: string }[];
}

export interface PanelButton {
  /** 押したときの動作 ('ws:1' / 'grant:<id>:1' / 'merge:<id>:0' / 'prop:<id>:1' ...) */
  action: string;
  label: string;
  rect: Rect;
  /** パネルの見えている範囲に、ボタン全体が入っている */
  visible: boolean;
  /** ボタンが答える対象の全文 (スクリーンリーダーに説明として渡す。「実行する」だけでは何に答えるか分からないので) */
  context?: string;
}

export interface PanelFrame {
  ops: DrawOp[];
  buttons: PanelButton[];
  /** 中身の高さ (スクロールの上限に使う) */
  contentH: number;
}

/** 幅に収まるように、文字単位で折り返す (最大 maxLines 行。超えたら … で切る) */
export function wrap(str: string, w: number, size: number, measure: Measure, maxLines = 3): string[] {
  const out: string[] = [];
  let line = '';
  for (const ch of str) {
    if (line && measure(line + ch, size, 400) > w) {
      out.push(line);
      line = ch;
      if (out.length === maxLines) break;
    } else line += ch;
  }
  if (out.length < maxLines && line) out.push(line);
  else if (out.length === maxLines && line) {
    let last = out[maxLines - 1];
    while (last && measure(last + '…', size, 400) > w) last = [...last].slice(0, -1).join('');
    out[maxLines - 1] = last + '…';
  }
  return out;
}

// 持ち込みの値は提案時のスナップショット。長い値をスクロールのたびに計測し直さない。
const mergeLines = new WeakMap<StorageChange, { measure: Measure; lines: string[]; description: string }>();
function reviewChange(c: StorageChange, measure: Measure) {
  const cached = mergeLines.get(c);
  if (cached?.measure === measure) return cached;
  // 引用符とエスケープで、未設定・空文字・空白や改行だけの変更も区別できる。
  const fields = [
    `${c.app} / ${c.key}`,
    `変更前　${c.before === undefined ? '（未設定）' : JSON.stringify(c.before)}`,
    `変更後　${JSON.stringify(c.after)}`,
  ];
  const lines = fields.flatMap((s) => wrap(s, PANEL_W - 2 * PAD - 20, 12, measure, Infinity));
  const review = { measure, lines, description: fields.join('。') };
  mergeLines.set(c, review);
  return review;
}

/** focus: フォーカスしているボタンの action。scroll: 中身を上へ送る量 */
export function drawPanel(s: PanelState, x0: number, h: number, measure: Measure, focus: string | null, scroll = 0): PanelFrame {
  const ops: DrawOp[] = [];
  const buttons: PanelButton[] = [];
  const w = PANEL_W;
  const inner = w - PAD * 2;
  ops.push(['rect', { x: x0, y: 0, w, h, fill: 'surface' }]);
  ops.push(['rect', { x: x0, y: 0, w: 1, h, fill: 'border' }]);
  ops.push(['clip', { x: x0, y: 0, w, h }]);
  let y = PAD - scroll;
  const text = (str: string, size: number, weight: number, color: 'text' | 'muted', x = x0 + PAD) => {
    ops.push(['text', { x, y: y + size * 0.7, str, size, weight, color }]);
    y += Math.round(size * 1.5);
  };
  const lines = (str: string, size: number, color: 'text' | 'muted', max = 3) => {
    for (const l of wrap(str.replace(/\s+/g, ' '), inner - 20, size, measure, max)) text(l, size, 400, color, x0 + PAD + 10);
  };
  /** ボタンを横に並べる */
  /** 人が答える文は、切らずに全部出す (縦に収まらなければパネルをスクロールする) */
  const ALL = 1000;
  const row = (items: { action: string; label: string; primary?: boolean; pressed?: boolean }[], x = x0 + PAD, context?: string) => {
    let bx = x;
    for (const it of items) {
      const bw = Math.ceil(measure(it.label, 13, 600)) + 22;
      const r = { x: bx, y, w: bw, h: 28 };
      const filled = it.primary || it.pressed;
      ops.push(['rect', { ...r, radius: 6, fill: filled ? 'accent' : 'surface', stroke: filled ? undefined : 'border' }]);
      ops.push(['text', { x: r.x + 11, y: r.y + 14, str: it.label, size: 13, weight: 600, color: filled ? 'accentText' : 'text' }]);
      if (focus === it.action) ops.push(['rect', { x: r.x - 3, y: r.y - 3, w: r.w + 6, h: r.h + 6, radius: 8, stroke: 'accent', lineWidth: 2 }]);
      buttons.push({ action: it.action, label: it.label, rect: r, visible: r.y >= 0 && r.y + r.h <= h, context });
      bx += bw + 8;
    }
    y += 28 + 10;
  };
  /** 枠を描く (中身を描き終えてから高さが決まるので、あとから枠の命令を差し込む) */
  const card = (danger: boolean, body: () => void) => {
    const at = ops.length;
    const top = y;
    y += 10;
    body();
    const r = { x: x0 + PAD - 2, y: top, w: inner + 4, h: y - top };
    ops.splice(at, 0, ['rect', { ...r, radius: 8, stroke: danger ? 'danger' : 'border', lineWidth: danger ? 1.5 : 1 }]);
    y += 10;
  };

  text('システム (ホストの UI)', 13, 600, 'text');
  y += 4;
  row([
    { action: 'ws:1', label: '人 (Alt+1)', pressed: s.workspace === 1 },
    { action: 'ws:2', label: 'agent (Alt+2)', pressed: s.workspace === 2 },
  ]);
  if (s.mergeResult) lines(s.mergeResult, 13, 'text', Infinity);

  if (s.merges.length) text('F6 → Page Up / Down で変更を読む', 12, 400, 'muted');
  for (const m of s.merges)
    card(true, () => {
      text(`持ち込みの提案 ${m.id} (${m.by === 'agent' ? 'agent' : '人'})`, 13, 600, 'text', x0 + PAD + 10);
      lines(m.intent, 12, 'muted', ALL);
      const reviews = m.changes.map((c) => reviewChange(c, measure));
      const lineH = 18; // text(size=12) の行の高さ
      for (const { lines } of reviews) {
        // 画面外の字形で Odin のフレームのインスタンス枠を使い切らない。
        const top = y;
        const first = Math.max(0, Math.floor(-top / lineH));
        const end = Math.min(lines.length, Math.ceil((h - top) / lineH));
        y = top + first * lineH;
        for (let i = first; i < end; i++) text(lines[i], 12, 400, 'text', x0 + PAD + 10);
        y = top + lines.length * lineH + 6;
      }
      row([{ action: `merge:${m.id}:1`, label: '人のワークスペースに書く', primary: true }, { action: `merge:${m.id}:0`, label: '却下' }], x0 + PAD + 10, `持ち込みの提案 ${m.id}: ${m.intent}。変更: ${reviews.map((r) => r.description).join('。')}`);
    });
  for (const i of s.intents)
    card(true, () => {
      text(`アプリの依頼 ${i.id}`, 13, 600, 'text', x0 + PAD + 10);
      lines(i.text, 13, 'text', ALL);
      row([{ action: `intent:${i.id}:1`, label: '実行する', primary: true }, { action: `intent:${i.id}:0`, label: '断る' }], x0 + PAD + 10, `アプリの依頼 ${i.id}: ${i.text}`);
    });
  for (const p of s.prompts)
    card(true, () => {
      lines(p.text, 13, 'text', ALL);
      row([{ action: `grant:${p.id}:1`, label: '許可', primary: true }, { action: `grant:${p.id}:0`, label: '拒否' }], x0 + PAD + 10, p.text);
    });
  for (const p of s.proposals)
    card(p.sensitive, () => {
      text(`AI の提案 ${p.id}${p.sensitive ? ' (sensitive)' : ''}`, 13, 600, 'text', x0 + PAD + 10);
      lines(p.intent, 13, 'text', ALL);
      p.steps.forEach((st, i) => lines(`${i + 1}. ${st}`, 12, 'muted', ALL));
      row([{ action: `prop:${p.id}:1`, label: '承認', primary: true }, { action: `prop:${p.id}:0`, label: '却下' }], x0 + PAD + 10, `AI の提案 ${p.id}${p.sensitive ? ' (sensitive)' : ''}: ${p.intent}。${p.steps.map((st, i) => `${i + 1}. ${st}`).join(' ')}`);
    });
  if (!s.merges.length && !s.intents.length && !s.prompts.length && !s.proposals.length) text('答えを待っているものは無い', 12, 400, 'muted');
  y += 6;
  for (const l of s.status) text(l, 12, 400, 'muted');
  if (s.windows?.length) {
    text('ウィンドウ', 13, 600, 'text');
    row([{ action: 'launcher', label: 'アプリを開く' }, { action: 'equalize', label: '自動整列' }]);
    for (const app of s.apps ?? []) row([{ action: `launch:${app.id}`, label: wrap(app.title, inner - 32, 13, measure, 1)[0] ?? app.id }]);
    for (const win of s.windows) {
      const label = wrap(win.title, inner - 76, 13, measure, 1)[0] ?? win.id;
      row([{ action: `show:${win.id}`, label: label + (win.minimized ? '（最小化）' : ''), pressed: win.focused }], x0 + PAD, win.title);
    }
    const current = s.windows.find(win => win.focused);
    if (current) {
      const canHide = s.windows.some(w => w.id !== current.id && !w.minimized);
      row([
        ...(current.floating === undefined ? [] : [{ action: `floating:${current.id}`, label: current.floating ? '固定する' : '固定解除' }]),
        { action: `zoom:${current.id}`, label: s.zoomed === current.id ? '元の大きさ' : '最大化' },
        ...(canHide ? [{ action: `min:${current.id}`, label: '最小化' }, { action: `close:${current.id}`, label: '閉じる' }] : []),
      ], x0 + PAD, current.title);
    }
  }
  text('F6 でパネルへ。Tab で移り、Enter で押す', 12, 400, 'muted');
  ops.push(['pop']);
  return { ops, buttons, contentH: y + scroll + PAD };
}
