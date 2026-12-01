import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { DrawOp, Measure, Rect } from '../src/protocol.ts';

export interface ImeUpdate {
  handled: boolean;
  mode: 'kana' | 'latin';
  preedit: string;
  cursor: number;
  candidates: string[];
  selected: number;
  candidateOffset?: number;
  conversionID?: number;
  totalCandidates?: number;
  commit: string;
}

/** The host orders keyboard events before calling key(), so at most one response is outstanding. */
export async function openAzookey(path: string) {
  const child = spawn(path, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  await once(child, 'spawn');
  let pending: { resolve: (value: ImeUpdate) => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined;
  let notifyStopped!: (error: Error) => void;
  const stopped = new Promise<Error>(resolve => { notifyStopped = resolve; });
  function fail(error: Error) {
    if (failure) return;
    failure = error;
    pending?.reject(error);
    pending = undefined;
    notifyStopped(error);
  }
  child.stdin.on('error', fail);
  child.on('error', fail);
  child.on('exit', (code, signal) => fail(new Error(`madobe-ime が終了しました (${signal ?? code})`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const value = JSON.parse(line) as ImeUpdate;
      if (typeof value.preedit !== 'string' || typeof value.commit !== 'string' || !Array.isArray(value.candidates)) throw new Error('madobe-ime の応答を読めません');
      pending?.resolve(value);
      pending = undefined;
    } catch (e) {
      fail(e as Error);
    }
  });
  return {
    stopped,
    key(session: number, key: string, shift: boolean): Promise<ImeUpdate> {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        if (pending) return reject(new Error('madobe-ime is processing another key'));
        pending = { resolve, reject };
        child.stdin.write(JSON.stringify({ session, key, shift }) + '\n');
      });
    },
    close: () => child.kill(),
  };
}

/** Anchor the candidate list to the caret and keep it inside the desktop. */
export function candidateMenu(state: ImeUpdate | null, caret: Rect, width: number, height: number, measure: Measure) {
  if (!state?.candidates.length) return null;
  const rows = state.candidates.map((candidate, i) => `${i + 1}  ${candidate}`);
  const offset = state.candidateOffset ?? 0;
  const total = state.totalCandidates ?? rows.length;
  const pageLabel = total > rows.length ? `候補 ${offset + 1}–${offset + rows.length} / ${total}` : '';
  const headingHeight = pageLabel ? 20 : 0;
  const w = Math.min(width, Math.max(100, measure(pageLabel, 12, 400) + 16, ...rows.map(s => measure(s, 14, 400) + 20)));
  const h = 8 + headingHeight + 22 * rows.length;
  const x = Math.max(0, Math.min(caret.x, width - w));
  const y = caret.y + caret.h + h <= height ? caret.y + caret.h : Math.max(0, caret.y - h);
  const ops: DrawOp[] = [
    ['rect', { x, y, w, h, radius: 4, fill: 'surface', stroke: 'border', lineWidth: 1 }],
    ['clip', { x, y, w, h }],
  ];
  if (pageLabel) ops.push(['text', { x: x + 8, y: y + 16, str: pageLabel, size: 12, color: 'muted' }]);
  const items = rows.map((str, i) => {
    const top = y + 4 + headingHeight + 22 * i;
    const rect = { x: x + 2, y: top, w: w - 4, h: 22 };
    if (i === state.selected) ops.push(['rect', { ...rect, fill: 'accent' }]);
    ops.push(['text', { x: x + 8, y: top + 15, str, size: 14, weight: 400, color: i === state.selected ? 'accentText' : 'text' }]);
    return { index: i, label: state.candidates[i], rect };
  });
  ops.push(['pop']);
  return { state, ops, items, rect: { x, y, w, h } };
}
