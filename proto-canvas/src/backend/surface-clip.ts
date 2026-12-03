import type { Rect } from '../protocol.ts';

/** DOM controls share the canvas workspace and must respect its window stack. */
export function visibleParts(rect: Rect, blockers: Rect[]): Rect[] {
  let visible = [rect];
  for (const blocker of blockers) visible = visible.flatMap(part => {
    const left = Math.max(part.x, blocker.x), top = Math.max(part.y, blocker.y);
    const right = Math.min(part.x + part.w, blocker.x + blocker.w);
    const bottom = Math.min(part.y + part.h, blocker.y + blocker.h);
    if (right <= left || bottom <= top) return [part];
    return [
      { ...part, h: top - part.y },
      { ...part, y: bottom, h: part.y + part.h - bottom },
      { x: part.x, y: top, w: left - part.x, h: bottom - top },
      { x: right, y: top, w: part.x + part.w - right, h: bottom - top },
    ].filter(p => p.w > 0 && p.h > 0);
  });
  return visible;
}

/** The same path clips both painting and hit-testing, including between disjoint windows. */
export function clipPath(parts: Rect[], x = 0, y = 0): string {
  if (!parts.length) return 'inset(100%)';
  return 'path("' + parts.map(p => {
    const left = p.x - x, top = p.y - y;
    return `M ${left.toFixed(3)} ${top.toFixed(3)} h ${p.w.toFixed(3)} v ${p.h.toFixed(3)} h -${p.w.toFixed(3)} Z`;
  }).join(' ') + '")';
}

export function clipSurface(rect: Rect, blockers: Rect[]): string {
  const parts = visibleParts(rect, blockers);
  return parts[0] === rect ? '' : clipPath(parts, rect.x, rect.y);
}
