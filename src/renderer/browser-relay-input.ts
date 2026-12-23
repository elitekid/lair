// Forward clicks, drags, wheel, keys and paste from the remote browser image. Moved unchanged from browser-panel.ts.
// Read panel state only through deps. The panel queues sendInput calls.
import type { PreviewBrowserBridge, RemoteBrowserInput, RemoteBrowserRelay } from '../shared/contracts.js';
import type { PreviewZoomStep } from '../shared/preview-tab.js';
import { browserKeyAction, isPaneSetKey, runBrowserKeyAction } from './browser-shortcuts.js';
import { MAC_KEYS } from './mac-keys.js';
import { remoteCopyReceiver } from './browser-relay-copy.js';
import { t } from '../shared/i18n/browser.js';
import { node } from './util.js';
import { inputBlockReason, onInputOpenChangeFor } from './view-only.js';

/** Shared web browser pane input state. Show the same reason over embedded and connected Chrome tabs. */
export function relayInputNotice(): HTMLParagraphElement {
  const line = node('p', 'browser-line browser-notice browser-remote-input-notice');
  line.setAttribute('role', 'status');
  const update = () => {
    const reason = inputBlockReason();
    line.hidden = !reason;
    line.textContent = reason;
  };
  update();
  onInputOpenChangeFor(line, update);
  return line;
}

/** Drag move interval and wheel batching window. */
const RELAY_MOVE_MS = 50;
const RELAY_WHEEL_MS = 80;

/** Generate a right-click prefix once per view. Avoid crypto.randomUUID because the web may use HTTP. Limit press to 64 characters. */
const PRESS_OWNER = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
let pressSeq = 0;

const buttonOf = (button: number): 'left' | 'right' | 'middle' => (button === 1 ? 'middle' : button === 2 ? 'right' : 'left');

function modifiersOf(event: KeyboardEvent | MouseEvent): Array<'shift' | 'control' | 'alt' | 'meta'> {
  const list: Array<'shift' | 'control' | 'alt' | 'meta'> = [];
  if (event.shiftKey) list.push('shift');
  // Swap Control and Meta when exactly one device is a Mac. The receiver interprets editing shortcuts locally. Read on every send because web values change after connection.
  const swap = MAC_KEYS !== (window.lair.hostPlatform === 'darwin');
  if (event.ctrlKey) list.push(swap ? 'meta' : 'control');
  if (event.altKey) list.push('alt');
  if (event.metaKey) list.push(swap ? 'control' : 'meta');
  return list;
}

/** Inner CSS size of the image container (root's parent), excluding padding, and its window's device scale. Used locally to select capture size. Omit nonpositive sizes.
 *  Round fractional sizes down to keep the image within its container. */
export function relayViewport(root: HTMLElement): { width: number; height: number; scale: number } | undefined {
  const stage = root.parentElement;
  if (!stage) return undefined;
  const win = stage.ownerDocument.defaultView ?? window;
  const style = win.getComputedStyle(stage);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const borderX = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
  const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  const rect = stage.getBoundingClientRect();
  const barX = Math.max(0, stage.offsetWidth - stage.clientWidth - Math.round(borderX));
  const barY = Math.max(0, stage.offsetHeight - stage.clientHeight - Math.round(borderY));
  const width = Math.min(stage.clientWidth - padX, Math.floor(rect.width - borderX - barX - padX));
  const height = Math.min(stage.clientHeight - padY, Math.floor(rect.height - borderY - barY - padY));
  return width > 0 && height > 0 ? { width, height, scale: win.devicePixelRatio || 1 } : undefined;
}

const unit = (value: number): number => Math.min(1, Math.max(0, value));

/** Normalize image coordinates to 0–1 as for input transmission. Return null before the image exists. */
export function imagePoint(image: HTMLImageElement, event: MouseEvent): { x: number; y: number } | null {
  const rect = image.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return null;
  return { x: unit((event.clientX - rect.left) / rect.width), y: unit((event.clientY - rect.top) / rect.height) };
}

/** Remote view read and written by wireRelayInput. Pass the panel's RelayView unchanged. */
export interface RelayInputView {
  tabId: string;
  image: HTMLImageElement;
  keys: HTMLTextAreaElement;
  /** Send up to finish an active press on the image. */
  releasePress?: () => void;
  /** Whether the view stopped. Never send buffered wheel events after stopping. */
  stopped: boolean;
  /** Queue input calls so each waits for its predecessor to finish. */
  queue: Promise<void>;
}

export interface RelayInputDeps {
  /** Whether this device can send input (outside view-only mode). */
  inputOpen(): boolean;
  /** Tab ID currently being picked or null. Query on every read because it can change. */
  picking(): string | null;
  /** Queue one input. If supplied, call copied once with the response selection or undefined. */
  sendInput(view: RelayInputView, input: RemoteBrowserInput, copied?: (text: string | undefined) => void): void;
  /** Relay rendering and handling input for this tab, or undefined. Find and page menus require corresponding relay methods. */
  relay(tabId: string): RemoteBrowserRelay | undefined;
  /** Whether this view's find bar is open. */
  findOpen(): boolean;
  /** Bridge for basic user controls on the visible tab, or undefined. Zoom requires its zoom method. */
  basics(): PreviewBrowserBridge | undefined;
  /** Report failure in the notification bar. */
  fail(reason: unknown): void;
}

/** Return cleanup for ending the remote view. Remove registered listeners and cancel the batched wheel timer. */
export function wireRelayInput(view: RelayInputView, deps: RelayInputDeps): () => void {
  const { inputOpen, sendInput } = deps;
  const { image, keys } = view;
  const removers: Array<() => void> = [];
  const on = <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions): void => {
    target.addEventListener(type, handler, options);
    removers.push(() => target.removeEventListener(type, handler, options));
  };
  const point = (event: MouseEvent): { x: number; y: number } | null => imagePoint(image, event);

  // Send presses, drags and releases. Skip hover.
  let pressed = false;
  let downButton: 'left' | 'right' | 'middle' = 'left';
  let downCount = 1;
  let movedAt = 0;
  let last = { at: 0, x: 0, y: 0, count: 0 };
  let heldAt = { x: 0, y: 0 };
  // Include a right-click ID from down through up to retrieve only the resulting page menu. Skip generation for bridges without page menus.
  let press: string | undefined;
  // Forward event modifiers as for keys, omitting absent fields for older peers. When picking ends a press, use its initial modifiers.
  const withModifiers = (list: Array<'shift' | 'control' | 'alt' | 'meta'>) => (list.length ? { modifiers: list } : {});
  let downModifiers: Array<'shift' | 'control' | 'alt' | 'meta'> = [];
  // When picking starts, end the active press at its last position without invoking the menu.
  view.releasePress = () => {
    if (!pressed) return;
    pressed = false;
    sendInput(view, { type: 'mouse', phase: 'up', x: heldAt.x, y: heldAt.y, button: downButton, clickCount: downCount, ...(press ? { press } : {}), ...withModifiers(downModifiers) });
  };
  on(image, 'pointerdown', event => {
    // Never convert unsupported buttons such as back and forward (3 and 4) into left clicks.
    if (event.button > 2) return;
    if (!inputOpen() || deps.picking() === view.tabId) return;
    const at = point(event);
    if (!at) return;
    heldAt = at;
    event.preventDefault();
    keys.focus({ preventScroll: true });
    try { image.setPointerCapture(event.pointerId); } catch { /* Send the press even if capture fails. */ }
    // Count successive presses at the same position because some browsers report zero pointer event detail.
    const near = event.timeStamp - last.at < 500 && Math.abs(event.clientX - last.x) < 5 && Math.abs(event.clientY - last.y) < 5;
    const count = near ? Math.min(3, last.count + 1) : 1;
    last = { at: event.timeStamp, x: event.clientX, y: event.clientY, count };
    pressed = true;
    downButton = buttonOf(event.button);
    downCount = event.detail > 0 ? event.detail : count;
    movedAt = event.timeStamp;
    press = downButton === 'right' && deps.relay(view.tabId)?.pageMenu ? `${PRESS_OWNER}-${++pressSeq}` : undefined;
    downModifiers = modifiersOf(event);
    sendInput(view, { type: 'mouse', phase: 'down', x: at.x, y: at.y, button: downButton, clickCount: downCount, ...(press ? { press } : {}), ...withModifiers(downModifiers) });
  });
  on(image, 'pointermove', event => {
    if (!pressed || event.timeStamp - movedAt < RELAY_MOVE_MS) return;
    const at = point(event);
    if (!at) return;
    heldAt = at;
    movedAt = event.timeStamp;
    sendInput(view, { type: 'mouse', phase: 'move', x: at.x, y: at.y, button: downButton, ...withModifiers(modifiersOf(event)) });
  });
  const release = (event: PointerEvent) => {
    if (!pressed) return;
    pressed = false;
    try { image.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
    const at = point(event);
    if (!at) return;
    sendInput(view, { type: 'mouse', phase: 'up', x: at.x, y: at.y, button: downButton, clickCount: downCount, ...(press ? { press } : {}), ...withModifiers(modifiersOf(event)) });
    // Retrieve this press's page menu after right-button up completes on the same queue. Ignore cancellation and failure.
    const relay = deps.relay(view.tabId);
    if (press && event.type === 'pointerup' && relay?.pageMenu && inputOpen()) {
      const id = press;
      const tabId = view.tabId;
      view.queue = view.queue.then(() => (view.stopped ? undefined : relay.pageMenu?.(tabId, id, event.clientX, event.clientY))).catch(() => undefined);
    }
  };
  on(image, 'pointerup', release);
  on(image, 'pointercancel', release);
  // Suppress the local context menu because the press goes to the connected computer.
  on(image, 'contextmenu', event => { if (inputOpen()) event.preventDefault(); });

  // Batch wheel events for 80 ms before sending.
  let wheel: { x: number; y: number; dx: number; dy: number } | null = null;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;
  on(image, 'wheel', event => {
    if (!inputOpen() || deps.picking() === view.tabId) return;
    const at = point(event);
    if (!at) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? image.getBoundingClientRect().height : 1;
    wheel = { x: at.x, y: at.y, dx: (wheel?.dx ?? 0) + event.deltaX * scale, dy: (wheel?.dy ?? 0) + event.deltaY * scale };
    if (wheelTimer) return;
    wheelTimer = setTimeout(() => {
      wheelTimer = undefined;
      const batch = wheel;
      wheel = null;
      if (batch && !view.stopped) sendInput(view, { type: 'wheel', x: batch.x, y: batch.y, dx: batch.dx, dy: batch.dy });
    }, RELAY_WHEEL_MS);
  }, { passive: false });

  // Send named keys and Ctrl/Cmd combinations via key and text via input or compositionend, including Korean IME input.
  let composing = false;
  const flushText = () => {
    const text = keys.value;
    keys.value = '';
    if (text) sendInput(view, { type: 'text', text });
  };
  on(keys, 'keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229 || deps.picking() === view.tabId) return;
    // Check find before input permissions so view-only devices can search. Intercept only if the bridge supports find. Match desktop pageShortcut.
    const mod = !event.altKey && (MAC_KEYS ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
    const lower = event.key.toLowerCase();
    const relay = deps.relay(view.tabId);
    if (mod && relay?.findShortcut) {
      if (lower === 'f' && !event.shiftKey) { event.preventDefault(); relay.findShortcut(view.tabId, 'open'); return; }
      if (lower === 'g' && deps.findOpen()) { event.preventDefault(); relay.findShortcut(view.tabId, event.shiftKey ? 'previous' : 'next'); return; }
    }
    if (!inputOpen()) return;
    // Route reload, hard reload, F5, address bar and back/forward to panel actions instead of the page. Keep bindings in browser-shortcuts.ts.
    const browserAction = browserKeyAction(event, false);
    const browserDone = browserAction ? runBrowserKeyAction(browserAction) : false;
    if (browserDone) { event.preventDefault(); event.stopPropagation(); return; }
    if (browserAction === 'devtools') return;
    // Active pane-set-1…9 bindings take precedence. Let them bubble to keybindings.ts without forwarding to the remote page.
    if (isPaneSetKey(event)) return;
    // Only with input enabled and bridge zoom available, intercept zoom shortcuts for this tab instead of sending them to the page.
    if (mod) {
      const step: PreviewZoomStep | null = lower === '=' || lower === '+' ? 'in' : (lower === '-' || lower === '_') && !event.shiftKey ? 'out' : lower === '0' && !event.shiftKey ? 'reset' : null;
      const lair = step ? deps.basics() : undefined;
      if (step && lair?.zoom) { event.preventDefault(); void lair.zoom(view.tabId, step).catch(deps.fail); return; }
    }
    if (event.key === ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      const spaceModifiers = modifiersOf(event);
      sendInput(view, { type: 'key', key: 'Space', ...(spaceModifiers.length ? { modifiers: spaceModifiers } : {}) });
      return;
    }
    const named = /^(Enter|Backspace|Delete|Tab|Escape|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(event.key);
    const shortcut = !event.getModifierState?.('AltGraph') && (event.ctrlKey || event.metaKey) && event.key.length === 1 && event.key.toLowerCase() !== 'v';
    if (!named && !shortcut) return;
    event.preventDefault();
    const modifiers = modifiersOf(event);
    // For copy and cut, also write the returned remote selection to this device's clipboard. Begin the write inside this key handler.
    const copied = mod && !event.shiftKey && (lower === 'c' || lower === 'x') ? remoteCopyReceiver(keys, () => deps.fail(new Error(t('browser.panel.relayCopyFailed')))) : undefined;
    sendInput(view, { type: 'key', key: event.key, ...(modifiers.length ? { modifiers } : {}) }, copied);
  });
  on(keys, 'compositionstart', () => { composing = true; });
  on(keys, 'compositionend', () => { composing = false; flushText(); });
  on(keys, 'input', event => { if (composing || (event as InputEvent).isComposing) return; flushText(); });
  on(keys, 'paste', event => {
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (text) sendInput(view, { type: 'text', text });
  });

  return () => {
    for (const remove of removers) remove();
    removers.length = 0;
    if (wheelTimer) clearTimeout(wheelTimer);
    wheelTimer = undefined;
    wheel = null;
  };
}
