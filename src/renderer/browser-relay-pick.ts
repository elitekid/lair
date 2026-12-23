// Wire element and region picking over the remote browser image, preserving browser-panel.ts behavior.
// Access panel state only through deps, as in browser-relay-input.ts.
import type { PreviewPick, RemoteBrowserPickAt, RemoteBrowserRect, RemoteBrowserRelay } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { imagePoint } from './browser-relay-input.js';
import { node } from './util.js';

/** Remote view fields used by wireRelayPick. Pass the panel's RelayView directly. */
export interface RelayPickView {
  tabId: string;
  root: HTMLElement;
  image: HTMLImageElement;
  natural: { width: number; height: number } | null;
  stopped: boolean;
}

export interface RelayPickDeps {
  /** Read the current picking tab ID each time, or null if idle. */
  picking(): string | null;
  /** Check each time whether picking a region. */
  pickArea(): boolean;
  /** Collected elements in the tray, always the same array */
  picks(): Array<{ pick: PreviewPick; note: string }>;
  /** Element limit per batch */
  pickMax: number;
  /** Relay rendering this tab and sending input */
  relay(tabId: string): RemoteBrowserRelay | undefined;
  attachAreaSource(source: { tabId: string; rect: RemoteBrowserRect; name: string }): Promise<void>;
  imageName(kind: 'area-'): string;
  stopPick(): Promise<void>;
  /** Redraw the panel if present */
  repaint(): void;
  paintTray(): void;
  toast(message: string, duration?: number): void;
  /** Show failure in the notification bar */
  fail(reason: unknown): void;
  /** Rendering document at view creation */
  drawDoc(): Document;
  /** Does the panel, including its header, contain this node? */
  panelHas(target: Element): boolean;
  composingKey(event: KeyboardEvent): boolean;
}

/** Position the rectangle as percentages of image dimensions. */
function placeRect(element: HTMLElement, rect: RemoteBrowserRect) {
  const percent = (value: number): string => `${(value * 100).toFixed(2)}%`;
  element.style.left = percent(rect.x);
  element.style.top = percent(rect.y);
  element.style.width = percent(rect.width);
  element.style.height = percent(rect.height);
  // Place labels inside boxes touching the top edge.
  element.classList.toggle('is-top', rect.y < 0.04);
}

/**
 * While picking elements or regions on this tab, handle image input locally without forwarding it to the connected computer.
 * Element mode uses peek on move to highlight and pick-at on click to add to the tray. Region mode sends the dragged rectangle via attach.
 * sync updates or removes the overlay. Call dispose on teardown to detach document keydown immediately, otherwise it persists until the next key.
 */
export function wireRelayPick(view: RelayPickView, deps: RelayPickDeps): { sync: () => void; dispose: () => void } {
  const { attachAreaSource, imageName, stopPick, repaint, paintTray, toast, fail, composingKey } = deps;
  const { image, root } = view;
  const layer = node('div', 'browser-relay-pick-layer');
  const box = node('div', 'browser-relay-pick-box');
  const boxLabel = node('span', 'browser-relay-pick-label');
  box.append(boxLabel);
  const area = node('div', 'browser-relay-area');
  const areaLabel = node('span', 'browser-relay-pick-label');
  area.append(areaLabel);
  const hint = node('div', 'browser-relay-hint', t('browser.remote.areaHint'));
  box.hidden = true;
  area.hidden = true;
  hint.hidden = true;
  layer.append(box, area, hint);
  root.append(layer);

  const on = (): boolean => deps.picking() === view.tabId && !view.stopped;
  /** Match overlay height to the top-aligned image in the vertically scrolling pane. */
  const placeLayer = () => { layer.style.height = `${image.offsetHeight}px`; };

  let peeking = false;
  let queued: { x: number; y: number } | null = null;
  let clicking = false;
  let drag: { id: number; x: number; y: number; cx: number; cy: number } | null = null;
  /** Increment on each activation. Discard late peek and pickAt responses from earlier generations. */
  let generation = 0;
  let wasOn = false;

  const syncPick = () => {
    const picked = on();
    if (picked && !wasOn) generation += 1;
    wasOn = picked;
    // Track image height changes when fitting the remote image.
    placeLayer();
    root.classList.toggle('is-picking', picked);
    root.classList.toggle('is-area', picked && deps.pickArea());
    hint.hidden = !(picked && deps.pickArea() && !drag);
    if (!picked || deps.pickArea()) { box.hidden = true; queued = null; }
    if (!picked || !deps.pickArea()) { area.hidden = true; drag = null; }
  };

  // Allow one element request at a time. Retain only the latest intervening position for one follow-up request.
  const peek = (at: { x: number; y: number }) => {
    if (peeking) { queued = at; return; }
    peeking = true;
    const tabId = view.tabId;
    const born = generation;
    void deps.relay(tabId)!.pickAt(tabId, at.x, at.y, true).then((result: RemoteBrowserPickAt | null) => {
      if (born !== generation || !on() || deps.pickArea()) return;
      if (!result) { box.hidden = true; return; }
      placeLayer();
      placeRect(box, result.box);
      boxLabel.textContent = result.tag;
      box.hidden = false;
    }, () => undefined).finally(() => {
      peeking = false;
      const next = queued;
      queued = null;
      if (next && on() && !deps.pickArea()) peek(next);
    });
  };

  const dragRect = (start: { x: number; y: number }, end: { x: number; y: number }): RemoteBrowserRect =>
    ({ x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) });

  const drawDrag = (end: { x: number; y: number }) => {
    if (!drag) return;
    const rect = dragRect(drag, end);
    // Approximate size by multiplying normalized coordinates by capture dimensions.
    const size = view.natural ?? { width: image.offsetWidth, height: image.offsetHeight };
    placeLayer();
    placeRect(area, rect);
    areaLabel.textContent = `${Math.round(rect.width * size.width)}x${Math.round(rect.height * size.height)}`;
    area.hidden = false;
  };

  image.addEventListener('pointermove', event => {
    if (!on()) return;
    const at = imagePoint(image, event);
    if (!at) return;
    if (deps.pickArea()) { if (drag && drag.id === event.pointerId) drawDrag(at); return; }
    peek(at);
  });
  image.addEventListener('pointerleave', () => {
    if (!on() || deps.pickArea()) return;
    queued = null;
    box.hidden = true;
  });
  image.addEventListener('pointerdown', event => {
    if (!on() || event.button !== 0) return;
    const at = imagePoint(image, event);
    if (!at) return;
    event.preventDefault();
    if (deps.pickArea()) {
      try { image.setPointerCapture(event.pointerId); } catch { /* Dragging continues without capture. */ }
      drag = { id: event.pointerId, x: at.x, y: at.y, cx: event.clientX, cy: event.clientY };
      hint.hidden = true;
      drawDrag(at);
      return;
    }
    if (clicking) return;
    clicking = true;
    const tabId = view.tabId;
    const born = generation;
    void deps.relay(tabId)!.pickAt(tabId, at.x, at.y, false).then((result: RemoteBrowserPickAt | null) => {
      if (born !== generation || !on() || deps.pickArea()) return;
      if (!result?.pick) { toast(t('browser.remote.pickNothing'), 3000); return; }
      // Match lair.onPick for local tabs.
      if (deps.picks().length >= deps.pickMax) { toast(t('browser.panel.pickMax', { n: deps.pickMax }), 3000); return; }
      deps.picks().push({ pick: result.pick, note: '' });
      paintTray();
    }, fail).finally(() => { clicking = false; });
  });

  const release = (event: PointerEvent, cancelled: boolean) => {
    const start = drag;
    if (!start || start.id !== event.pointerId) return;
    drag = null;
    try { image.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
    area.hidden = true;
    const end = imagePoint(image, event);
    if (cancelled || !end || !on() || !deps.pickArea()) { syncPick(); return; }
    // Allow reselection below 4 displayed pixels.
    if (Math.abs(event.clientX - start.cx) < 4 || Math.abs(event.clientY - start.cy) < 4) { syncPick(); return; }
    void attachAreaSource({ tabId: view.tabId, rect: dragRect(start, end), name: imageName('area-') });
    void stopPick().then(() => repaint());
  };
  image.addEventListener('pointerup', event => release(event, false));
  image.addEventListener('pointercancel', event => release(event, true));

  // Escape ends picking unless an input outside the browser panel has focus.
  // Bind to the rendering document at creation. Recreate the view when the target changes.
  const keyDoc = deps.drawDoc();
  const onKey = (event: KeyboardEvent) => {
    if (view.stopped) { keyDoc.removeEventListener('keydown', onKey, true); return; }
    if (event.key !== 'Escape' || composingKey(event) || !on()) return;
    const active = keyDoc.activeElement;
    if (active !== keyDoc.body && !(active && (root.contains(active) || deps.panelHas(active)))) return;
    // Prevent the terminating Escape from reaching the remote page through the keyboard input.
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    void stopPick().then(() => repaint());
  };
  keyDoc.addEventListener('keydown', onKey, true);

  return { sync: syncPick, dispose: () => keyDoc.removeEventListener('keydown', onKey, true) };
}
