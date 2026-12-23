// Measure viewports for screenshot baselines and coordinate clicks.
import { engineText } from '../../shared/engine-text';
import { BROWSER_RESULT_TEXT as RT } from '../../shared/engine-text-browser-results';
import type { BrowserCall, BrowserOutcome, BrowserResult } from '../../shared/preview-agent';
import { zoomLayout } from './zoom';

/** Screenshot state includes document generation, viewport, scroll, emulated width, parking and surface generation. */
export interface ViewState {
  doc: number; viewW: number; viewH: number; scrollX: number; scrollY: number; width: number | null; parked: boolean; surfaceGen: number;
}

/** Viewport measurement fields. */
interface ViewportReading { w: number; h: number; x: number; y: number }

/** Required tab fields. */
export interface AgentViewportTab {
  doc: number;
  width: number | null;
  parked: boolean;
  shots: Map<string, ViewState & { imageW: number; imageH: number }>;
  shown: boolean;
  lastBounds: { width: number; height: number } | null;
  userZoom: number;
  emulated: boolean;
  emuSize: { width: number; height: number } | null;
}

/** Get integer CSS viewport dimensions without querying the page. Use visible bounds and zoom or parked emulation size, otherwise null. */
export function tabCssSize(tab: AgentViewportTab): { width: number; height: number } | null {
  // Emulated dimensions are actual page dimensions for parked tabs and visible tabs sized by remote views.
  if (tab.emulated && tab.emuSize && (tab.parked || tab.shown)) return { width: Math.round(tab.emuSize.width), height: Math.round(tab.emuSize.height) };
  if (tab.shown && tab.lastBounds) {
    const css = zoomLayout(tab.lastBounds.width, tab.lastBounds.height, tab.width, tab.userZoom).css;
    return { width: Math.round(css.width), height: Math.round(css.height) };
  }
  return null;
}

/** Required call context fields. */
export interface AgentViewportContext {
  language: BrowserCall['language'];
}

export interface AgentViewportDeps<T extends AgentViewportTab, C extends AgentViewportContext> {
  evalIso(tab: T, ctx: C, expression: string): Promise<unknown>;
  /** Read the measurement expression lazily since preview-browser defines it later. */
  viewportExpression(): string;
  /** Rethrow cancellation errors. */
  rethrowAbort(error: unknown): void;
  /** Read the changing surface generation via a getter. */
  surfaceGen(): number;
  pageResult(call: BrowserCall, tab: T, ctx: C, outcome: BrowserOutcome, body: string): BrowserResult;
}

export function createAgentViewport<T extends AgentViewportTab, C extends AgentViewportContext>(deps: AgentViewportDeps<T, C>) {
  const { evalIso, viewportExpression, rethrowAbort, surfaceGen, pageResult } = deps;

  /** Current document generation, viewport, scroll, width emulation and parking, or null if unavailable. */
  async function measureView(tab: T, ctx: C): Promise<ViewState | null> {
    try {
      const view = await evalIso(tab, ctx, viewportExpression()) as ViewportReading | undefined;
      if (!view || typeof view.w !== 'number' || typeof view.h !== 'number') return null;
      return { doc: tab.doc, viewW: view.w, viewH: view.h, scrollX: view.x, scrollY: view.y, width: tab.width, parked: tab.parked, surfaceGen: surfaceGen() };
    } catch (error) {
      rethrowAbort(error);
      return null;
    }
  }
  const sameView = (a: ViewState, b: ViewState): boolean => a.doc === b.doc && a.viewW === b.viewW && a.viewH === b.viewH && a.scrollX === b.scrollX
    && a.scrollY === b.scrollY && a.width === b.width && a.parked === b.parked && a.surfaceGen === b.surfaceGen;

  /** Convert screenshot pixels (x, y) to CSS coordinates. Report missing or changed baselines and out-of-image points. */
  async function shotPoint(call: BrowserCall, tab: T, ctx: C, x: unknown, y: unknown): Promise<{ x: number; y: number } | BrowserResult> {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return pageResult(call, tab, ctx, 'refused', engineText(RT.needsXY, ctx.language));
    const base = tab.shots.get(call.sessionId);
    if (!base) return pageResult(call, tab, ctx, 'refused', engineText(RT.needShot, ctx.language));
    if (x < 0 || y < 0 || x >= base.imageW || y >= base.imageH) return pageResult(call, tab, ctx, 'refused', engineText(RT.outsideImage, ctx.language)(base.imageW, base.imageH));
    const now = await measureView(tab, ctx);
    if (!now || !sameView(base, { ...now })) return pageResult(call, tab, ctx, 'stale', engineText(RT.shotStale, ctx.language));
    return { x: x * base.viewW / base.imageW, y: y * base.viewH / base.imageH };
  }

  /** Limit conversations per tab like screenshot baselines. Evict oldest insertions first. */
  const SESSION_LIMIT = 20;

  /** Track last reported CSS size per tab and conversation. Entries disappear with the tab. */
  const lastReported = new WeakMap<T, Map<string, { width: number; height: number }>>();

  /**
   * Before returning a result, report a size change since the previous result for this conversation or return null.
   * Record known sizes silently for AI resizing. If room in bytes is insufficient, preserve previous size to notify next time.
   */
  function viewportNotice(tab: T, sessionId: string, language: BrowserCall['language'], resizing: boolean, room: number): string | null {
    const now = tabCssSize(tab);
    if (!now) return null;
    let bySession = lastReported.get(tab);
    if (!bySession) { bySession = new Map(); lastReported.set(tab, bySession); }
    const before = bySession.get(sessionId);
    if (!before || resizing || (before.width === now.width && before.height === now.height)) {
      bySession.delete(sessionId);
      bySession.set(sessionId, now);
      if (bySession.size > SESSION_LIMIT) bySession.delete(bySession.keys().next().value as string);
      return null;
    }
    const line = engineText(RT.viewportChanged, language)(before.width, before.height, now.width, now.height);
    if (Buffer.byteLength(line) > room) return null;
    bySession.delete(sessionId);
    bySession.set(sessionId, now);
    return line;
  }

  return { measureView, sameView, shotPoint, viewportNotice };
}
