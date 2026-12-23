// Measure positions and determine docking direction when rearranging panes along another pane's edge. Avoid importing state.ts to prevent cycles.
import type { DockEdge } from '../logic/pane-layout-tree.js';
import { DOCK_EDGES } from '../shared/screen-ai-commands.js';

/** Edge band width is 20% of the shorter side, at least 24 px and at most one third of the side. */
const EDGE_RATIO = 0.2;
const EDGE_MIN_PX = 24;

interface RectLike { left: number; top: number; width: number; height: number }

/** Return the edge containing (x, y) in its band or null at the center or outside. At overlapping corners choose the closer edge. */
export function edgeAt(rect: RectLike, x: number, y: number): DockEdge | null {
  const short = Math.min(rect.width, rect.height);
  if (short <= 0) return null;
  const band = Math.min(Math.max(short * EDGE_RATIO, EDGE_MIN_PX), short / 3);
  const distances: Array<[DockEdge, number]> = [
    ['left', x - rect.left],
    ['right', rect.left + rect.width - x],
    ['top', y - rect.top],
    ['bottom', rect.top + rect.height - y],
  ];
  let best: [DockEdge, number] | null = null;
  for (const entry of distances) {
    if (entry[1] < 0) return null;
    if (entry[1] <= band && (!best || entry[1] < best[1])) best = entry;
  }
  return best ? best[0] : null;
}

let lastBox: { width: number; height: number; ratio: number; zoom: string } | null = null;

/** Store resize observations and command-time measurements at the same scale. */
export function rememberGridBox(width: number, height: number) {
  if (width > 0 && height > 0) lastBox = { width, height, ratio: window.devicePixelRatio, zoom: document.documentElement.style.getPropertyValue('--ui-zoom') };
}

export function paneGridBox() {
  const workspace = document.getElementById('workspace');
  const visible = !document.hidden && workspace?.style.contentVisibility !== 'hidden' && !workspace?.inert;
  const rect = document.querySelector('.pane-grid')?.getBoundingClientRect();
  if (rect && rect.width > 0 && rect.height > 0) {
    rememberGridBox(rect.width, rect.height);
    return { width: rect.width, height: rect.height, visible };
  }
  if (visible) {
    const view = document.getElementById('view-container');
    if (!view || view.clientWidth <= 0 || view.clientHeight <= 0) {
      return { width: window.innerWidth, height: window.innerHeight, visible: true };
    }
    const style = getComputedStyle(view);
    const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const gaps = (parseFloat(style.getPropertyValue('--ui-gap')) || 0) * (view.closest('#app.sidebar-docked') ? 1 : 2);
    return { width: view.clientWidth - Math.max(padding, gaps), height: view.clientHeight, visible: true };
  }
  if (!lastBox || lastBox.ratio !== window.devicePixelRatio || lastBox.zoom !== document.documentElement.style.getPropertyValue('--ui-zoom')) return null;
  return { width: lastBox.width, height: lastBox.height, visible: false };
}

/** Read pane rectangles once to find the nearest pane ID in each direction with overlapping horizontal or vertical span, or null if absent. */
export function panesAround(sourceId: string): Record<DockEdge, string | null> {
  const result: Record<DockEdge, string | null> = { left: null, right: null, top: null, bottom: null };
  const rects: Array<{ id: string; rect: DOMRect }> = [];
  for (const host of Array.from(document.querySelectorAll<HTMLElement>('.pane-host[data-pane-id]'))) {
    const id = host.dataset.paneId;
    if (id) rects.push({ id, rect: host.getBoundingClientRect() });
  }
  const from = rects.find(item => item.id === sourceId)?.rect;
  if (!from) return result;
  for (const edge of DOCK_EDGES) {
    let bestGap = Infinity;
    let bestOverlap = 0;
    for (const { id, rect } of rects) {
      if (id === sourceId || rect.width <= 0 || rect.height <= 0) continue;
      const horizontal = edge === 'left' || edge === 'right';
      const overlap = horizontal
        ? Math.min(from.bottom, rect.bottom) - Math.max(from.top, rect.top)
        : Math.min(from.right, rect.right) - Math.max(from.left, rect.left);
      if (overlap <= 0) continue;
      const gap = edge === 'left' ? from.left - rect.right
        : edge === 'right' ? rect.left - from.right
          : edge === 'top' ? from.top - rect.bottom
            : rect.top - from.bottom;
      // Treat 1–2 px border discrepancies as adjacent.
      if (gap < -2) continue;
      if (gap < bestGap - 0.5 || (Math.abs(gap - bestGap) <= 0.5 && overlap > bestOverlap)) {
        result[edge] = id;
        bestGap = gap;
        bestOverlap = overlap;
      }
    }
  }
  return result;
}

/** Nearest pane ID in the edge direction, or null if absent. */
export function paneInDirection(sourceId: string, edge: DockEdge): string | null {
  return panesAround(sourceId)[edge];
}
