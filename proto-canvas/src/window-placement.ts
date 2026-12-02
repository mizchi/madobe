import type { AppId, Rect } from './protocol.ts';

export interface WindowPlacement {
  app: AppId;
  rect: Rect;
}

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const RESIZE_BORDER = 6;

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

export function fitWindow(rect: Rect, area: Rect): Rect {
  const w = Math.max(1, Math.min(rect.w, area.w));
  const h = Math.max(1, Math.min(rect.h, area.h));
  return { x: clamp(rect.x, area.x, area.x + area.w - w), y: clamp(rect.y, area.y, area.y + area.h - h), w, h };
}

export function resizeEdge(rect: Rect, x: number, y: number): ResizeEdge | undefined {
  const vertical = y < rect.y + RESIZE_BORDER ? 'n' : y >= rect.y + rect.h - RESIZE_BORDER ? 's' : '';
  const horizontal = x < rect.x + RESIZE_BORDER ? 'w' : x >= rect.x + rect.w - RESIZE_BORDER ? 'e' : '';
  return (vertical + horizontal || undefined) as ResizeEdge | undefined;
}

export function resizeWindow(rect: Rect, area: Rect, edge: ResizeEdge, dx: number, dy: number, minWidth: number, minHeight: number): Rect {
  let { x, y } = rect;
  let right = x + rect.w, bottom = y + rect.h;
  minWidth = Math.min(rect.w, minWidth);
  minHeight = Math.min(rect.h, minHeight);
  if (edge.includes('w')) x = clamp(x + dx, area.x, right - minWidth);
  if (edge.includes('e')) right = clamp(right + dx, x + minWidth, area.x + area.w);
  if (edge.includes('n')) y = clamp(y + dy, area.y, bottom - minHeight);
  if (edge.includes('s')) bottom = clamp(bottom + dy, y + minHeight, area.y + area.h);
  return { x, y, w: right - x, h: bottom - y };
}
