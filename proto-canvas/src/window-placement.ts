import type { AppId, Rect } from './protocol.ts';

export type WindowSize = Pick<Rect, 'w' | 'h'>;

export interface WindowPlacement {
  app: AppId;
  rect: Rect;
  /** Tiles and filled vacancies retain their bounds until dragged out. */
  attached?: boolean;
}

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const RESIZE_BORDER = 6;
const RESIZE_SNAP_DISTANCE = 12;

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

export function fitWindow(rect: Rect, area: Rect, visibleHeight?: number): Rect {
  const w = Math.max(1, Math.min(rect.w, area.w));
  const h = Math.max(1, Math.min(rect.h, area.h));
  return { x: clamp(rect.x, area.x, area.x + area.w - w), y: clamp(rect.y, area.y, area.y + area.h - Math.min(h, visibleHeight ?? h)), w, h };
}

export function defaultWindowSize(attached: Rect, area: Rect, minimum: WindowSize): WindowSize {
  return {
    w: Math.max(minimum.w, Math.round(Math.min(attached.w * 0.82, area.w * 0.68, 840))),
    h: Math.max(minimum.h, Math.round(Math.min(attached.h * 0.8, area.h * 0.66, 620))),
  };
}

/** Find the largest empty rectangle containing the pointer, bounded by the work area or other windows. */
export function vacantWindowSlot(area: Rect, occupied: Rect[], pointer: Pick<Rect, 'x' | 'y'>, minimum: Pick<Rect, 'w' | 'h'>): Rect | null {
  const { x, y } = pointer;
  const rightEdge = area.x + area.w, bottomEdge = area.y + area.h;
  if (!occupied.length || x < area.x || x >= rightEdge || y < area.y || y >= bottomEdge) return null;

  const obstacles = occupied.map(r => ({ left: r.x, right: r.x + r.w, top: r.y, bottom: r.y + r.h }));
  const lefts = new Set([area.x]), rights = new Set([rightEdge]);
  for (const r of obstacles) {
    if (x > r.left && x < r.right && y > r.top && y < r.bottom) return null;
    if (r.right > area.x && r.right <= x) lefts.add(r.right);
    if (r.left >= x && r.left < rightEdge) rights.add(r.left);
  }

  let slot: Rect | null = null;
  let bestArea = 0;
  for (const left of lefts) for (const right of rights) {
    const w = right - left;
    if (w < minimum.w) continue;
    // For each horizontal span, the nearest overlapping edges above and below give its full free height.
    let top = area.y, bottom = bottomEdge;
    for (const r of obstacles) {
      if (r.right <= left || r.left >= right) continue;
      if (r.bottom <= y) top = Math.max(top, r.bottom);
      else if (r.top >= y) bottom = Math.min(bottom, r.top);
      else {
        bottom = top;
        break;
      }
    }
    const h = bottom - top;
    if (h < minimum.h || w * h <= bestArea) continue;
    slot = { x: left, y: top, w, h };
    bestArea = w * h;
  }
  return slot;
}

export function resizeEdge(rect: Rect, x: number, y: number): ResizeEdge | undefined {
  const vertical = y < rect.y + RESIZE_BORDER ? 'n' : y >= rect.y + rect.h - RESIZE_BORDER ? 's' : '';
  const horizontal = x < rect.x + RESIZE_BORDER ? 'w' : x >= rect.x + rect.w - RESIZE_BORDER ? 'e' : '';
  return (vertical + horizontal || undefined) as ResizeEdge | undefined;
}

export function resizeWindow(
  rect: Rect, area: Rect, edge: ResizeEdge, dx: number, dy: number,
  minimum: Pick<Rect, 'w' | 'h'>, neighbors: readonly Rect[], gap: number,
): Rect {
  let { x, y } = rect;
  let right = x + rect.w, bottom = y + rect.h;
  const minWidth = Math.min(rect.w, minimum.w), minHeight = Math.min(rect.h, minimum.h);
  const areaRight = area.x + area.w, areaBottom = area.y + area.h;
  const west = edge.includes('w'), east = edge.includes('e');
  const north = edge.includes('n'), south = edge.includes('s');
  const leftTarget = x + dx, rightTarget = right + dx;
  const topTarget = y + dy, bottomTarget = bottom + dy;
  if (west) x = clamp(leftTarget, area.x, right - minWidth);
  if (east) right = clamp(rightTarget, x + minWidth, areaRight);
  if (north) y = clamp(topTarget, area.y, bottom - minHeight);
  if (south) bottom = clamp(bottomTarget, y + minHeight, areaBottom);

  // Use the pointer-driven rectangle to pick neighbors on both axes before applying either snap.
  const beside = neighbors.filter(r => y <= r.y + r.h + gap && bottom + gap >= r.y);
  const stacked = neighbors.filter(r => x <= r.x + r.w + gap && right + gap >= r.x);
  if (west) x = snapResizeEdge(leftTarget, area.x, right - minWidth, [area.x, ...beside.flatMap(r => [r.x, r.x + r.w + gap])]);
  if (east) right = snapResizeEdge(rightTarget, x + minWidth, areaRight, [areaRight, ...beside.flatMap(r => [r.x + r.w, r.x - gap])]);
  if (north) y = snapResizeEdge(topTarget, area.y, bottom - minHeight, [area.y, ...stacked.flatMap(r => [r.y, r.y + r.h + gap])]);
  if (south) bottom = snapResizeEdge(bottomTarget, y + minHeight, areaBottom, [areaBottom, ...stacked.flatMap(r => [r.y + r.h, r.y - gap])]);
  return { x, y, w: right - x, h: bottom - y };
}

function snapResizeEdge(target: number, low: number, high: number, guides: number[]): number {
  let edge = clamp(target, low, high);
  let closest = Infinity;
  for (const guide of guides) {
    const distance = Math.abs(guide - target);
    if (guide < low || guide > high || distance > RESIZE_SNAP_DISTANCE || distance >= closest) continue;
    edge = guide;
    closest = distance;
  }
  return edge;
}
