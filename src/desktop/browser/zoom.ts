import type { PreviewZoomStep } from '../../shared/preview-tab';

/**
 * Multiply layout scaling for oversized target widths by user zoom in one per-tab calculation.
 * Return display zoom and CSS dimensions for parking and remote emulation without Electron dependencies.
 */

/** Chromium zoom steps. */
export const ZOOM_STEPS: readonly number[] = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 5;
const SAME = 0.001;

export interface ZoomLayout {
  /** View width in window DIPs. */
  viewWidth: number;
  /** Left inset for centering in window DIPs. */
  offset: number;
  /** Effective zoom after clamping. */
  factor: number;
  /** Integer CSS dimensions seen by the page (view size divided by effective zoom). */
  css: { width: number; height: number };
}

/** width and height are available DIPs, target is CSS width (default full), user is user zoom. Center narrower views and scale down wider ones. */
export function zoomLayout(width: number, height: number, target: number | null, user: number): ZoomLayout {
  let viewWidth = width;
  let offset = 0;
  let place = 1;
  if (target && target !== width) {
    if (target < width) { viewWidth = target; offset = Math.floor((width - target) / 2); } else place = width / target;
  }
  const factor = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, place * user));
  return { viewWidth, offset, factor, css: { width: Math.round(viewWidth / factor), height: Math.round(height / factor) } };
}

/** Move to the next higher or lower step even between steps. Clamp at endpoints and reset to 1. */
export function stepZoom(current: number, step: PreviewZoomStep): number {
  if (step === 'reset') return 1;
  if (step === 'in') return ZOOM_STEPS.find(value => value > current + SAME) ?? current;
  for (let index = ZOOM_STEPS.length - 1; index >= 0; index--) {
    const value = ZOOM_STEPS[index]!;
    if (value < current - SAME) return value;
  }
  return current;
}

/** Compare zoom factors to avoid redundant setZoomFactor calls. */
export const sameZoom = (a: number, b: number): boolean => Math.abs(a - b) <= SAME;
