import { desktopCapturer, screen, type Display, type Rectangle } from 'electron';
import { CAPTURE_MIN_SELECTION } from '../shared/board-video';
import type { BoardScreenCaptureKind } from '../shared/board-types';
import { wire, wireLocal, WireError } from '../shared/i18n/wire';
import type { CaptureAiTarget } from '../shared/requests/app-setting-actions';
import { displayBounds, isWayland, pairDisplays, type CapturePreset, type RecordRegion, type RecordTarget } from './capture-overlay';

// Convert AI app.board-capture-screen and app.board-record targets to CapturePreset for existing capture and recording paths.
// Skip the picker. Share display listing and reserved strip calculations with app.capture-state. Run only in the host main process.
// Use localized WireError keys for all errors. Never branch on message text.

export type StripEdge = 'top' | 'bottom' | 'left' | 'right';
export interface CaptureRect { x: number; y: number; width: number; height: number }
/** OS-reserved strips (taskbar, Dock and menu bar) outside workArea within display bounds. */
export interface ReservedStrip { edge: StripEdge; rect: CaptureRect }
export interface CaptureDisplayInfo {
  /** One-based order from left to right, then top to bottom for matching x. */
  index: number;
  id: string;
  label: string;
  primary: boolean;
  /** Global coordinates in DIPs. */
  bounds: CaptureRect;
  workArea: CaptureRect;
  scaleFactor: number;
  reserved: ReservedStrip[];
}

/** Resolved kind, source ID and preset for capture or recording. Wayland uses the system picker without a preset. */
export interface ResolvedCaptureTarget { kind: BoardScreenCaptureKind; sourceId: string | undefined; preset: CapturePreset | undefined }

const rectOf = (value: Rectangle): CaptureRect => ({ x: value.x, y: value.y, width: value.width, height: value.height });
/** Boundary tolerance for fractional DIP coordinates. */
const EPSILON = 0.5;

/** Top and bottom strips span display width. Side strips span only work area height to avoid overlap. */
export function reservedStrips(display: Display): ReservedStrip[] {
  const bounds = displayBounds(display);
  const work = display.workArea;
  const strips: ReservedStrip[] = [];
  const top = work.y - bounds.y;
  const bottom = bounds.y + bounds.height - (work.y + work.height);
  const left = work.x - bounds.x;
  const right = bounds.x + bounds.width - (work.x + work.width);
  if (top > 0) strips.push({ edge: 'top', rect: { x: bounds.x, y: bounds.y, width: bounds.width, height: top } });
  if (bottom > 0) strips.push({ edge: 'bottom', rect: { x: bounds.x, y: work.y + work.height, width: bounds.width, height: bottom } });
  if (left > 0) strips.push({ edge: 'left', rect: { x: bounds.x, y: work.y, width: left, height: work.height } });
  if (right > 0) strips.push({ edge: 'right', rect: { x: work.x + work.width, y: work.y, width: right, height: work.height } });
  return strips;
}

/** Local displays from left to right, then top to bottom for matching x. */
export function listCaptureDisplays(): CaptureDisplayInfo[] {
  const primary = screen.getPrimaryDisplay().id;
  const sorted = [...screen.getAllDisplays()].sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
  return sorted.map((item, position) => ({
    index: position + 1,
    id: String(item.id),
    label: item.label || wireLocal(wire('wireRemote.screen.displayLabel', { n: position + 1 }), `Display ${position + 1}`),
    primary: item.id === primary,
    bounds: rectOf(displayBounds(item)),
    workArea: rectOf(item.workArea),
    scaleFactor: item.scaleFactor,
    reserved: reservedStrips(item),
  }));
}

/** Ready-made area targets for visible preview pages, clipped to their display. Wayland has no area targets. */
export function previewTargets(areas: ReadonlyArray<{ url: string; bounds: Rectangle }>): Array<{ url: string; target: CaptureAiTarget }> {
  if (isWayland()) return [];
  return areas.flatMap(({ url, bounds }) => {
    const display = screen.getDisplayMatching(bounds);
    const whole = displayBounds(display);
    const x = Math.max(bounds.x, whole.x);
    const y = Math.max(bounds.y, whole.y);
    const width = Math.min(bounds.x + bounds.width, whole.x + whole.width) - x;
    const height = Math.min(bounds.y + bounds.height, whole.y + whole.height) - y;
    if (width < CAPTURE_MIN_SELECTION || height < CAPTURE_MIN_SELECTION) return [];
    return [{ url, target: { kind: 'area' as const, displayId: String(display.id), rect: { x, y, width, height } } }];
  });
}

// ---- Validate untrusted model arguments ----

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const absent = (value: unknown): boolean => value === undefined || value === null;
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key));
const EDGES: readonly StripEdge[] = ['top', 'bottom', 'left', 'right'];
const ID_MAX = 512;

/** Validate and return target or report captureTargetShape. */
export function parseCaptureTarget(raw: unknown): CaptureAiTarget {
  const bad = (): WireError => new WireError(wire('wireRemote.app.captureTargetShape'));
  if (!isObject(raw)) throw bad();
  const { displayId, windowId } = raw;
  if (raw.kind === 'window') {
    if (!onlyKeys(raw, ['kind', 'windowId']) || !text(windowId, ID_MAX)) throw bad();
    return { kind: 'window', windowId };
  }
  if (raw.kind !== 'display' && raw.kind !== 'area') throw bad();
  if (!absent(displayId) && !text(displayId, ID_MAX)) throw bad();
  const shownDisplay = text(displayId, ID_MAX) ? { displayId } : {};
  if (raw.kind === 'display') {
    if (!onlyKeys(raw, ['kind', 'displayId'])) throw bad();
    return { kind: 'display', ...shownDisplay };
  }
  if (!onlyKeys(raw, ['kind', 'displayId', 'rect', 'strip'])) throw bad();
  const { rect, strip } = raw;
  // Require exactly one of rect and strip.
  if (absent(rect) === absent(strip)) throw new WireError(wire('wireRemote.app.captureAreaChoice'));
  if (!absent(strip)) {
    if (!EDGES.includes(strip as StripEdge)) throw bad();
    return { kind: 'area', ...shownDisplay, strip: strip as StripEdge };
  }
  if (!isObject(rect) || !onlyKeys(rect, ['x', 'y', 'width', 'height'])) throw bad();
  const { x, y, width, height } = rect;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' || ![x, y, width, height].every(Number.isFinite)) throw bad();
  return { kind: 'area', ...shownDisplay, rect: { x, y, width, height } };
}

// ---- Source lookup ----

function displayOf(displayId: string | undefined): Display {
  if (displayId === undefined) return screen.getPrimaryDisplay();
  const found = screen.getAllDisplays().find(item => String(item.id) === displayId);
  if (!found) throw new WireError(wire('wireRemote.app.captureDisplayGone'));
  return found;
}

/** On single-display Windows systems use the full desktop source directly as in capture-overlay to avoid blocking the main process. */
async function displaySourceId(display: Display): Promise<string> {
  const displays = screen.getAllDisplays();
  if (process.platform === 'win32' && displays.length === 1) return 'screen:-1:0';
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const pair = pairDisplays(sources, displays).find(item => item.display.id === display.id);
  if (!pair) throw new WireError(wire('wireRemote.app.captureUnsupported'));
  return pair.source.id;
}

const recordTargetOf = (display: Display, sourceId: string): RecordTarget => {
  const bounds = displayBounds(display);
  return { sourceId, bounds, width: Math.round(bounds.width * display.scaleFactor), height: Math.round(bounds.height * display.scaleFactor) };
};

/** Normalize a global DIP rectangle to 0–1 relative to display bounds. Reject undersized or out-of-bounds regions. */
function areaRegion(bounds: Rectangle, rect: CaptureRect): RecordRegion {
  if (rect.width < CAPTURE_MIN_SELECTION || rect.height < CAPTURE_MIN_SELECTION) throw new WireError(wire('wireRemote.app.captureRectSmall', { min: CAPTURE_MIN_SELECTION }));
  if (rect.x < bounds.x - EPSILON || rect.y < bounds.y - EPSILON
    || rect.x + rect.width > bounds.x + bounds.width + EPSILON || rect.y + rect.height > bounds.y + bounds.height + EPSILON) throw new WireError(wire('wireRemote.app.captureRectOutside'));
  const x = Math.min(1, Math.max(0, (rect.x - bounds.x) / bounds.width));
  const y = Math.min(1, Math.max(0, (rect.y - bounds.y) / bounds.height));
  return { x, y, w: Math.min(rect.width / bounds.width, 1 - x), h: Math.min(rect.height / bounds.height, 1 - y) };
}

/**
 * Resolve target for direct capture or recording without a picker.
 * Wayland accepts only display and uses the manual system picker. Reject window and area. Default to the primary display when ID is omitted.
 */
export async function resolveCaptureTarget(raw: unknown): Promise<ResolvedCaptureTarget> {
  const target = parseCaptureTarget(raw);
  if (isWayland()) {
    if (target.kind !== 'display') throw new WireError(wire('wireRemote.app.captureWaylandDisplayOnly'));
    return { kind: 'display', sourceId: undefined, preset: undefined };
  }
  if (target.kind === 'window') {
    // Verify the window against the list once per request because source queries briefly block the Windows main process.
    const windows = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
    if (!windows.some(item => item.id === target.windowId)) throw new WireError(wire('wireRemote.app.captureWindowGone'));
    const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    return { kind: 'window', sourceId: target.windowId, preset: { target: { sourceId: target.windowId, bounds: cursor.bounds, width: 0, height: 0 }, region: null } };
  }
  const display = displayOf(target.displayId);
  const bounds = displayBounds(display);
  if (target.kind === 'display') {
    return { kind: 'display', sourceId: undefined, preset: { target: recordTargetOf(display, await displaySourceId(display)), region: null } };
  }
  let rect: CaptureRect;
  if (target.strip) {
    const strip = reservedStrips(display).find(item => item.edge === target.strip);
    if (!strip) throw new WireError(wire('wireRemote.app.captureStripNone', { edge: target.strip }));
    rect = strip.rect;
  } else rect = target.rect!;
  const region = areaRegion(bounds, rect);
  return { kind: 'area', sourceId: undefined, preset: { target: recordTargetOf(display, await displaySourceId(display)), region } };
}
