import { desktopCapturer, screen, type Display, type Rectangle } from 'electron';
import { processes } from '../backend/process-native';
import type { CaptureNative } from '../backend/process-native-capture';
import { CAPTURE_MIN_SELECTION } from '../shared/board-video';
import type { BoardScreenCaptureKind } from '../shared/board-types';
import { wire, wireLocal, WireError } from '../shared/i18n/wire';
import type { CaptureAiTarget } from '../shared/requests/app-setting-actions';
import { displayBounds, displayRow, isWayland, measureDisplay, pairDisplays, type CapturePreset, type RecordRegion, type RecordTarget } from './capture-overlay';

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

const native = (): CaptureNative => processes() as unknown as CaptureNative;
const rectOf = (value: Rectangle): CaptureRect => ({ x: value.x, y: value.y, width: value.width, height: value.height });
/** Strip order in the native layout. */
const EDGES: readonly StripEdge[] = ['top', 'bottom', 'left', 'right'];

/** Display order, DIP bounds and reserved strips from one native layout call. */
function layOut(displays: readonly Display[]): { order: number[]; laid: Array<{ bounds: CaptureRect; reserved: ReservedStrip[] }> } {
  const out = native().capLayout(process.platform === 'win32', displays.flatMap(displayRow));
  const count = displays.length;
  const rect = (at: number): CaptureRect => ({ x: out[at]!, y: out[at + 1]!, width: out[at + 2]!, height: out[at + 3]! });
  const order = displays.map((_item, place) => out[place]!);
  // A block of 27 numbers per display: bounds first, four strips of five (present and rectangle) from offset 7.
  const laid = displays.map((_item, index) => {
    const at = count + index * 27;
    const reserved = EDGES.flatMap((edge, side) => {
      const strip = at + 7 + side * 5;
      return out[strip] ? [{ edge, rect: rect(strip + 1) }] : [];
    });
    return { bounds: rect(at), reserved };
  });
  return { order, laid };
}

/** Top and bottom strips span display width. Side strips span only work area height to avoid overlap. */
export function reservedStrips(display: Display): ReservedStrip[] {
  return layOut([display]).laid[0]!.reserved;
}

/** Local displays from left to right, then top to bottom for matching x. */
export function listCaptureDisplays(): CaptureDisplayInfo[] {
  const primary = screen.getPrimaryDisplay().id;
  const displays = screen.getAllDisplays();
  const { order, laid } = layOut(displays);
  return order.map((index, position) => {
    const item = displays[index]!;
    return {
      index: position + 1,
      id: String(item.id),
      label: item.label || wireLocal(wire('wireRemote.screen.displayLabel', { n: position + 1 }), `Display ${position + 1}`),
      primary: item.id === primary,
      bounds: laid[index]!.bounds,
      workArea: rectOf(item.workArea),
      scaleFactor: item.scaleFactor,
      reserved: laid[index]!.reserved,
    };
  });
}

/** Ready-made area targets for visible preview pages, clipped to their display. Wayland has no area targets. */
export function previewTargets(areas: ReadonlyArray<{ url: string; bounds: Rectangle }>): Array<{ url: string; target: CaptureAiTarget }> {
  if (isWayland()) return [];
  const matched = areas.map(({ url, bounds }) => {
    const display = screen.getDisplayMatching(bounds);
    const whole = displayBounds(display);
    return { url, displayId: String(display.id), row: [bounds.x, bounds.y, bounds.width, bounds.height, whole.x, whole.y, whole.width, whole.height] };
  });
  const clipped = native().capClip(CAPTURE_MIN_SELECTION, matched.flatMap(item => item.row));
  return matched.flatMap(({ url, displayId }, index) => {
    const at = index * 5;
    if (!clipped[at]) return [];
    const rect = { x: clipped[at + 1]!, y: clipped[at + 2]!, width: clipped[at + 3]!, height: clipped[at + 4]! };
    return [{ url, target: { kind: 'area' as const, displayId, rect } }];
  });
}

// ---- Validate untrusted model arguments ----

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const absent = (value: unknown): boolean => value === undefined || value === null;
/** UTF-16 length of a string, -2 for undefined or null and -1 for anything else. */
const lengthOf = (value: unknown): number => typeof value === 'string' ? value.length : absent(value) ? -2 : -1;
const numberOf = (value: unknown): number => typeof value === 'number' ? value : NaN;

/** Validate and return target or report captureTargetShape. */
export function parseCaptureTarget(raw: unknown): CaptureAiTarget {
  const value: Record<string, unknown> = isObject(raw) ? raw : {};
  const { kind, displayId, windowId, rect, strip } = value;
  const box: Record<string, unknown> = isObject(rect) ? rect : {};
  const { x, y, width, height } = box;
  const code = native().capTargetCheck({
    isObject: isObject(raw), keys: Object.keys(value), kind: typeof kind === 'string' ? kind : '',
    displayLength: lengthOf(displayId), windowLength: lengthOf(windowId),
    rectState: absent(rect) ? -2 : isObject(rect) ? 1 : 0, rectKeys: Object.keys(box),
    stripAbsent: absent(strip), strip: typeof strip === 'string' ? strip : '',
  }, [x, y, width, height].map(numberOf));
  // Require exactly one of rect and strip.
  if (code === -2) throw new WireError(wire('wireRemote.app.captureAreaChoice'));
  if (code === 1) return { kind: 'window', windowId: windowId as string };
  const shownDisplay = typeof displayId === 'string' ? { displayId } : {};
  if (code === 2) return { kind: 'display', ...shownDisplay };
  if (code === 3) return { kind: 'area', ...shownDisplay, strip: strip as StripEdge };
  if (code === 4) return { kind: 'area', ...shownDisplay, rect: { x: x as number, y: y as number, width: width as number, height: height as number } };
  throw new WireError(wire('wireRemote.app.captureTargetShape'));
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
  if (native().capPlanRoute(false, 'display', false, process.platform === 'win32', displays.length).route === 3) return 'screen:-1:0';
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const pair = pairDisplays(sources, displays).find(item => item.display.id === display.id);
  if (!pair) throw new WireError(wire('wireRemote.app.captureUnsupported'));
  return pair.source.id;
}

const recordTargetOf = (display: Display, sourceId: string): RecordTarget => ({ sourceId, ...measureDisplay(display) });

/** Normalize a global DIP rectangle to 0–1 relative to display bounds. Reject undersized or out-of-bounds regions. */
function areaRegion(bounds: Rectangle, rect: CaptureRect): RecordRegion {
  const out = native().capAreaRegion(CAPTURE_MIN_SELECTION, [bounds.x, bounds.y, bounds.width, bounds.height, rect.x, rect.y, rect.width, rect.height]);
  if (out[0] === 1) throw new WireError(wire('wireRemote.app.captureRectSmall', { min: CAPTURE_MIN_SELECTION }));
  if (out[0] === 2) throw new WireError(wire('wireRemote.app.captureRectOutside'));
  return { x: out[1]!, y: out[2]!, w: out[3]!, h: out[4]! };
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
