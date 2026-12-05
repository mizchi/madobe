import type { AppId, Measure, NodeId } from './protocol.ts';
import type { SelectableText } from './render.ts';
import { TextEditor } from './text-edit.ts';
import type { SemanticTree } from './tree.ts';

export interface TextPosition { node: NodeId; offset: number }
export interface ReadSelection {
  app: AppId;
  anchor: TextPosition;
  cursor: TextPosition;
}

export function positionInText(block: SelectableText, x: number, y: number, measure: Measure): TextPosition {
  const { rect, lines, size, weight } = block;
  const row = Math.min(lines.length - 1, Math.max(0, Math.floor((y - rect.y) * lines.length / rect.h)));
  const line = lines[row];
  const offset = new TextEditor(line.text).offsetAt(x - rect.x, prefix => measure(prefix, size, weight));
  return { node: block.node, offset: line.start + [...line.text].slice(0, offset).join('').length };
}

export function selectedRanges(tree: SemanticTree, { anchor, cursor }: ReadSelection) {
  const nodes = tree.walk().filter(node => node.selectable && node.label !== undefined);
  const a = nodes.findIndex(node => node.id === anchor.node);
  const b = nodes.findIndex(node => node.id === cursor.node);
  const ranges = new Map<NodeId, { start: number; end: number }>();
  if (a < 0 || b < 0 || (a === b && anchor.offset === cursor.offset)) return ranges;
  const forward = a < b || (a === b && anchor.offset < cursor.offset);
  const first = Math.min(a, b), last = Math.max(a, b);
  for (let i = first; i <= last; i++) {
    const node = nodes[i];
    ranges.set(node.id, {
      start: i === first ? (forward ? anchor.offset : cursor.offset) : 0,
      end: i === last ? (forward ? cursor.offset : anchor.offset) : node.label!.length,
    });
  }
  return ranges;
}
