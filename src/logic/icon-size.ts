/**
 * Align imported icons' viewBox grids to screen pixels to reduce blur.
 * - For crispEdges, choose a nearby size whose device pixel width is a multiple of half the viewBox width (2px cells).
 * - For line icons, thicken strokes that would scale below 1.5px.
 * An explicit theme icons.scale simply multiplies the requested size and bypasses automatic corrections.
 */
import type { ThemeIcon } from '../shared/theme-catalog';

const MIN_STROKE_PX = 1.5;
const MIN_SIZE = 8;

/** Keep the requested size if snapping to the grid would exceed this relative deviation. */
const MAX_DRIFT = 1.5;

const crispCache = new WeakMap<ThemeIcon, boolean>();
/** Cache one scan per icon object created when loading the pack. */
function isCrisp(item: ThemeIcon): boolean {
  const known = crispCache.get(item);
  if (known !== undefined) return known;
  const crisp = item.root['shape-rendering'] === 'crispEdges' || item.els.some(function has(el): boolean { return el.a['shape-rendering'] === 'crispEdges' || !!el.c?.some(has); });
  crispCache.set(item, crisp);
  return crisp;
}

/** Root-level thickening cannot compensate for per-element stroke widths or non-scaling-stroke. */
function strokeAdjustable(item: ThemeIcon): boolean {
  if (item.root['vector-effect'] === 'non-scaling-stroke') return false;
  return !item.els.some(function own(el): boolean { return 'stroke-width' in el.a || el.a['vector-effect'] === 'non-scaling-stroke' || !!el.c?.some(own); });
}

/** base is the requested size in px, scale is the theme multiplier (null for automatic), and dpr is the device pixel ratio. Include strokeWidth only for root adjustments. */
export function iconDrawSize(item: ThemeIcon, base: number, scale: number | null, dpr: number): { size: number; strokeWidth?: number } {
  if (!(base > 0)) return { size: base };
  if (scale !== null) return { size: Math.max(MIN_SIZE, Math.round(base * scale * 100) / 100) };
  const ratio = dpr > 0 ? dpr : 1;
  const grid = item.vb[2] / 2;
  if (isCrisp(item) && grid > 0) {
    const cells = Math.max(1, Math.round(base * ratio / grid));
    const snapped = Math.max(MIN_SIZE, Math.round(cells * grid / ratio * 100) / 100);
    // Keep the requested size if no grid size is close, as with a 256-unit grid at 16px.
    return { size: snapped > base * MAX_DRIFT || snapped * MAX_DRIFT < base ? base : snapped };
  }
  const raw = item.root['stroke-width'];
  // A root stroke without an explicit width uses the SVG default of 1.
  const width = raw === undefined || raw === null || raw === '' ? (item.root.stroke ? 1 : NaN) : Number(raw);
  if (Number.isFinite(width) && width > 0) {
    const px = width * base / item.vb[2];
    if (px < MIN_STROKE_PX && strokeAdjustable(item)) return { size: base, strokeWidth: Math.round(MIN_STROKE_PX * item.vb[2] / base * 100) / 100 };
  }
  return { size: base };
}
