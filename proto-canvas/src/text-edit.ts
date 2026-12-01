import type { ActionName, TextMotion } from './protocol.ts';

/** Offsets count Unicode code points, as in P5 and AT-SPI. Keyboard steps
 * and pointer selection stop at extended grapheme boundaries. */
export interface TextRange { anchor: number; cursor: number }
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export class TextEditor implements TextRange {
  value: string;
  anchor: number;
  cursor: number;
  private confirmed: string;
  private pending: string[] = [];
  private stops: number[] | null = null;

  constructor(value: string) {
    this.value = this.confirmed = value;
    this.anchor = this.cursor = [...value].length;
  }
  get boundaries() {
    if (!this.stops) {
      let offset = 0;
      this.stops = [0];
      for (const { segment } of segmenter.segment(this.value)) this.stops.push(offset += [...segment].length);
    }
    return this.stops;
  }
  get end() { return this.boundaries.at(-1)!; }

  /** A component may acknowledge several edits after more keys have arrived.
   * A different authoritative value (paste, external edit, reset) starts a new range. */
  receive(value: string) {
    if (value === this.confirmed && value !== this.pending[0]) return false;
    const ack = this.pending.indexOf(value);
    if (ack >= 0) {
      this.pending.splice(0, ack + 1);
      this.confirmed = value;
    } else if (value !== this.confirmed) {
      this.pending = [];
      this.value = this.confirmed = value;
      this.stops = null;
      this.anchor = this.cursor = this.end;
      return true;
    }
    return false;
  }

  setRange(anchor: number, cursor: number) {
    const snap = (n: number) => this.boundaries.find(b => b >= Math.max(0, n)) ?? this.end;
    this.anchor = snap(anchor);
    this.cursor = snap(cursor);
  }

  move(motion: TextMotion, extend: boolean) {
    if (motion === 'all') { this.anchor = 0; this.cursor = this.end; return; }
    const lo = Math.min(this.anchor, this.cursor);
    const hi = Math.max(this.anchor, this.cursor);
    const i = this.boundaries.indexOf(this.cursor);
    switch (motion) {
      case 'home': this.cursor = 0; break;
      case 'end': this.cursor = this.end; break;
      case 'left': this.cursor = !extend && lo !== hi ? lo : this.boundaries[i - 1] ?? 0; break;
      case 'right': this.cursor = !extend && lo !== hi ? hi : this.boundaries[i + 1] ?? this.end; break;
    }
    if (!extend) this.anchor = this.cursor;
  }

  /** Map edits to the existing P2 operations, including older WIT apps. */
  replace(text: string, actions: ActionName[], erase?: 'backward' | 'forward'): { action: ActionName; data: string } | null {
    const points = [...this.value];
    let lo = Math.min(this.anchor, this.cursor);
    let hi = Math.max(this.anchor, this.cursor);
    if (erase && lo === hi) {
      const i = this.boundaries.indexOf(lo);
      if (erase === 'backward') lo = this.boundaries[i - 1] ?? 0;
      else hi = this.boundaries[i + 1] ?? this.end;
    }
    if (lo === hi && !text) return null;
    const append = lo === points.length && hi === lo && actions.includes('replaceSelectedText');
    if (!append && !actions.includes('setValue')) return null;
    const value = points.slice(0, lo).join('') + text + points.slice(hi).join('');
    this.value = value;
    this.stops = null;
    this.pending.push(value);
    const cursor = lo + [...text].length;
    this.setRange(cursor, cursor);
    return append ? { action: 'replaceSelectedText', data: text } : { action: 'setValue', data: value };
  }

  /** Find the grapheme boundary nearest to a measured horizontal position. */
  offsetAt(x: number, width: (prefix: string) => number) {
    if (x <= 0) return 0;
    const points = [...this.value];
    const advance = (i: number) => width(points.slice(0, this.boundaries[i]).join(''));
    let lo = 0;
    let hi = this.boundaries.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (advance(mid) < x) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && x - advance(lo - 1) < advance(lo) - x) return this.boundaries[lo - 1];
    return this.boundaries[lo];
  }
}
