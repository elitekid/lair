// Draw the extension's Chrome tab stream on canvas in the browser pane and forward mouse, wheel, keyboard and IME input to Chrome.
// Use only bridge.chrome (src/shared/browser-chrome.ts). browser-chrome-tabs.ts handles the strip, status and guide.
import { CHROME_PENDING_STREAM_ID, CHROME_TEXT_MAX, type ChromeBridgeApi, type ChromeBridgeTab, type ChromeFrame, type ChromeFrameMeta, type ChromeInput, type ChromeStalled } from '../shared/browser-chrome.js';
import { t } from '../shared/i18n/browser.js';
import { createAgentPointer, type AgentPointerSize } from './browser-agent-pointer.js';
import { button } from './browser-buttons.js';
import { createDialogPopup } from './browser-dialog-popup.js';
import { siteBlockRow, type SiteBlockKind } from './browser-site-block.js';
import { relayViewport } from './browser-relay-input.js';
import { isPaneSetKey } from './browser-shortcuts.js';
import { node } from './util.js';

/** Minimum mouse move and wheel interval (at most 30 per second) */
const SEND_MS = 34;
/** Delay before restarting the stream after a pane resize */
const RESIZE_MS = 300;
/** Keep text sharp in larger panes sharing the tab even if a small pane opens first. */
const MIN_FRAME_SIDE = 1280;
const SIZE_MAX = 4000;

type MouseParams = Extract<ChromeInput, { kind: 'mouse' }>['params'];

export interface ChromeView {
  /** Initially hidden element for the pane body */
  el: HTMLElement;
  /** Show this Chrome tab (chrome:<browserId>:<tabId>). Leave it alone if already viewed. */
  /** Use front=false when following manual Chrome tab changes to avoid raising the tab again */
  show(id: string, front?: boolean): void;
  /** Stop and hide the view, sending stream stop */
  stop(): void;
  /** Current Chrome tab ID or null */
  current(): string | null;
  /** Visible Chrome tab ID, or null while opening (including before the first frame), after failure or when streaming ends */
  shown(): string | null;
  /** Stop viewing and remove all subscriptions, listeners and timers */
  dispose(): void;
  /** Reveal an obscured or minimized Chrome window from the strip context menu */
  showWindow(): void;
  /** Block or login card and page dialog for the viewed tab, or null. busy means AI is working on the tab. Redraw only on changes. */
  setAccess(kind: SiteBlockKind | null, tab?: ChromeBridgeTab, browser?: string, viewOnly?: boolean, busy?: boolean): void;
  /** The person opened this tab, so show its dialog even while AI works on it. */
  releaseDialog(tab: ChromeBridgeTab): void;
}

const modifiersOf = (event: KeyboardEvent | MouseEvent): number => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
const buttonOf = (code: number): 'left' | 'right' | 'middle' => (code === 1 ? 'middle' : code === 2 ? 'right' : 'left');
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/** Call follow when the user changes Chrome's active tab and the view should follow. The strip decides selection.
 * Call onClick after input that can make the page open a window, with null when that input asks for a background tab. */
export function createChromeView(chrome: ChromeBridgeApi, follow: (id: string) => void, onClick: (id: string | null) => void): ChromeView {
  const el = node('div', 'browser-chrome-view');
  el.hidden = true;
  const canvas = node('canvas', 'browser-chrome-canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', t('browser.chrome.canvasAria'));
  const keys = node('textarea', 'browser-relay-keys');
  keys.setAttribute('aria-label', t('browser.chrome.keysAria'));
  keys.setAttribute('autocomplete', 'off');
  keys.setAttribute('autocapitalize', 'off');
  keys.spellcheck = false;
  const band = node('div', 'browser-line browser-notice browser-chrome-band');
  band.hidden = true;
  band.setAttribute('role', 'alert');
  const bandText = node('span', 'browser-line-text');
  const bandShow = button(t('browser.chrome.showWindow'));
  band.append(bandText, bandShow);
  // Overlay the image and AI pointer in equal boxes so pointer and displayed image coordinates match
  const surface = node('div', 'browser-chrome-surface');
  const pointer = createAgentPointer();
  surface.append(canvas, pointer.el);
  // Measure body for image size. The access card occupies a separate row before body inside el.
  const body = node('div', 'browser-chrome-body');
  const popup = createDialogPopup();
  body.append(surface, popup.el);
  const turn = node('div', 'browser-line browser-handoff browser-chrome-turn');
  turn.hidden = true;
  turn.setAttribute('role', 'status');
  const task = node('span', 'browser-line-text');
  const give = button(t('browser.chrome.return'), 'btn');
  turn.append(task, give);
  el.append(turn, band, body, keys);
  const dialogKeyOf = (tab: ChromeBridgeTab): string => `${tab.id}:${tab.dialog?.seq ?? ''}`;
  let dialogOpen = false;
  const paintDialog = (tab: ChromeBridgeTab | undefined, locked: boolean, held: boolean): void => {
    const dialog = tab?.dialog;
    dialogOpen = Boolean(dialog);
    if (dialogOpen && stalledBand) setBand('', false);
    popup.set(tab && dialog ? {
      key: dialogKeyOf(tab), dialog, url: tab.url, held, locked,
      answer: (accept, text) => {
        chrome.input({ id: tab.id, streamId, kind: 'dialog', params: { seq: dialog.seq, accept, ...(text === undefined ? {} : { text: text.slice(0, CHROME_TEXT_MAX) }) } });
        // The page may go on to open a window, as after a click.
        onClick(tab.id);
      },
    } : null);
  };
  let turnId: string | undefined;
  let readOnly = false;
  let inputFailed = false;
  give.addEventListener('click', () => {
    if (currentId && !give.disabled && turnId) chrome.input({ id: currentId, streamId, kind: 'return', params: { callId: turnId } });
  });

  let currentId: string | null = null;
  let streamId = '';
  /** Increment on each new view to discard late view responses */
  let generation = 0;
  /** Outstanding view request count */
  let opening = 0;
  let asked = '';
  let meta: ChromeFrameMeta | null = null;
  let pending: ChromeFrame | null = null;
  let early: ChromeFrame | null = null;
  /** Preserve termination reasons even for events preceding the start response. */
  let endedEarly: ChromeStalled | null = null;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeAfter = 0;
  let decoding = false;
  let ctx: CanvasRenderingContext2D | null = null;
  let drawn = '';
  let shownSize = '';
  let shownWidth = 0;
  let shownHeight = 0;
  let observer: ResizeObserver | null = null;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let moveAt = 0;
  let wheel: { cx: number; cy: number; dx: number; dy: number; px: number; py: number; modifiers: number } | null = null;
  /** Start failure state (click the same tab to retry) */
  let failed = false;
  /** Whether the current tab's first frame is visible. Preserve during resize restarts. */
  let live = false;
  /** Have the next start() raise the tab in Chrome once immediately after manual selection */
  let front = false;
  /** Remove listeners from the current window and document */
  let offWindow: (() => void) | null = null;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;
  const removers: Array<() => void> = [];
  const on = <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions): void => {
    target.addEventListener(type, handler, options);
    removers.push(() => target.removeEventListener(type, handler, options));
  };

  /** Check window-opening capability on each use as Chrome switches between local and connected computers. Web omits Show Chrome window because the window belongs to the pane host. */
  const canShowWindow = (): boolean => chrome.canShowWindow !== false;

  /** Reuse the Lair tab card when AI encounters a block or login here. Chrome tabs replace takeover with Show Chrome window. */
  let card: HTMLElement | null = null;
  let cardKind: SiteBlockKind | null = null;
  let cardCanShow = false;
  let cardBrowser = '';
  const setAccess = (kind: SiteBlockKind | null, tab?: ChromeBridgeTab, browser = '', viewOnly = false, busy = false): void => {
    if (turnId !== tab?.handoff?.callId) {
      turnId = tab?.handoff?.callId;
      turn.hidden = !turnId;
      task.textContent = tab?.handoff ? t('browser.chrome.turn', { reason: tab.handoff.reason }) : '';
      task.title = task.textContent;
    }
    if (give.disabled !== viewOnly) give.disabled = viewOnly;
    paintDialog(tab, viewOnly, busy);
    if (readOnly !== (viewOnly || tab?.canInput === false)) {
      readOnly = viewOnly || tab?.canInput === false;
      if (readOnly) releaseInput();
      canvas.inert = keys.inert = readOnly || inputFailed;
      if (!stalledBand && !failed) setBand('', false);
    }
    const canShow = canShowWindow();
    if (kind === cardKind && (!kind || canShow === cardCanShow && cardBrowser === browser)) return;
    cardBrowser = browser;
    cardKind = kind;
    cardCanShow = canShow;
    card?.remove();
    const external = canShow ? { external: { label: t('browser.chrome.showWindow'), run: () => { if (currentId && canShowWindow()) void chrome.showWindow(currentId); } } } : {};
    card = kind ? siteBlockRow(kind, { body: kind === 'challenge' ? t('browser.chrome.challenge', { browser }) : undefined, button: (label, className) => button(label, className), ...external }) : null;
    if (card) body.before(card);
  };

  /** Whether the banner reports a stall. Clear when frames resume. Show the button only if the window can open. */
  let stalledBand = false;
  const setBand = (text: string, stalled: boolean): void => {
    stalledBand = stalled && Boolean(text);
    bandText.textContent = text || (inputFailed ? t('browser.chrome.inputFailed') : readOnly ? t('browser.chrome.readOnly') : '');
    bandShow.hidden = !(stalled || readOnly || inputFailed || failed) || !canShowWindow();
    band.hidden = !bandText.textContent;
  };

  // Keep only the latest frame received during decoding. Immediately acknowledge even skipped frames to keep streaming.

  /** Fit to the pane while preserving aspect ratio. Write styles only on change. */
  function fit(): void {
    if (!canvas.width || !canvas.height) return;
    const size = relayViewport(surface);
    if (!size) return;
    const scale = Math.min(size.width / canvas.width, size.height / canvas.height);
    const width = Math.max(1, Math.round(canvas.width * scale));
    const height = Math.max(1, Math.round(canvas.height * scale));
    const next = `${width}x${height}`;
    if (next === shownSize) return;
    shownSize = next;
    shownWidth = width;
    shownHeight = height;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    pointer.resize(pointerSize());
  }

  /** Map AI pointer page CSS pixels to displayed image pixels, reversing point() without layout reads. */
  const pointerSize = (): AgentPointerSize | null =>
    meta && shownWidth && shownHeight ? { pageWidth: meta.deviceWidth, pageHeight: meta.deviceHeight, width: shownWidth, height: shownHeight } : null;

  function decode(data: string): Promise<HTMLImageElement> {
    const image = new Image();
    image.src = `data:image/jpeg;base64,${data}`;
    return image.decode().then(() => image);
  }

  async function drain(): Promise<void> {
    decoding = true;
    try {
      while (pending) {
        const frame = pending;
        pending = null;
        if (frame.streamId !== streamId) continue;
        try {
          const image = await decode(frame.data);
          if (frame.streamId !== streamId) continue;
          ctx ??= canvas.getContext('2d');
          const size = `${image.naturalWidth}x${image.naturalHeight}`;
          // Resize canvas only on frame dimension changes because resizing costs time and clears the image
          const resized = size !== drawn;
          if (resized) { drawn = size; canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; shownSize = ''; }
          ctx?.drawImage(image, 0, 0);
          const before = meta;
          meta = frame.meta;
          // Reveal only after drawing the first frame to avoid flashing the previous tab
          canvas.style.visibility = '';
          live = true;
          // Save layout reads by computing display size only on frame size changes or before the first fit
          if (resized || !shownSize) fit();
          else if (before && (before.deviceWidth !== meta.deviceWidth || before.deviceHeight !== meta.deviceHeight)) pointer.resize(pointerSize());
          if (stalledBand) setBand('', false);
        } catch { /* Skip corrupt frames */ }
        chrome.stream(frame.streamId, 'ack', frame.frameId);
      }
    } finally {
      decoding = false;
    }
  }

  function accept(frame: ChromeFrame): void {
    if (frame.streamId !== streamId) return;
    // Discard but acknowledge the previous undrawn frame
    if (pending) chrome.stream(pending.streamId, 'ack', pending.frameId);
    pending = frame;
    if (!decoding) void drain();
  }

  // Stream lifecycle

  function stopStream(cancelOpening = false): void {
    generation += 1;
    // Cancel unanswered start requests too when the document hides or ends.
    if (cancelOpening && opening) chrome.stream(CHROME_PENDING_STREAM_ID, 'stop');
    // Release buttons and keys on the original stream and discard scheduled wheel input before changing currentId or streamId to prevent leaks to the new tab.
    releaseInput();
    if (wheelTimer) clearTimeout(wheelTimer);
    wheelTimer = undefined;
    wheel = null;
    if (streamId) chrome.stream(streamId, 'stop');
    streamId = '';
    inputFailed = false;
    canvas.inert = keys.inert = readOnly;
    pending = null;
    early = null;
    endedEarly = null;
    if (resumeTimer) clearTimeout(resumeTimer);
    resumeTimer = undefined;
    meta = null;
    pointer.clear();
    composing = false;
    keys.value = '';
  }

  /** Request the full view and fit only the image to the body in fit so showing the bar avoids reopening the stream. */
  function askSize(): { maxWidth: number; maxHeight: number } {
    const size = relayViewport(body);
    const scale = size?.scale ?? 1;
    return {
      maxWidth: clamp(Math.round((size?.width ?? 1280) * scale), MIN_FRAME_SIDE, SIZE_MAX),
      maxHeight: clamp(Math.round((size?.height ?? 800) * scale), MIN_FRAME_SIDE, SIZE_MAX),
    };
  }

  async function start(): Promise<void> {
    const id = currentId;
    if (!id || el.ownerDocument.hidden) return;
    const gen = ++generation;
    const size = askSize();
    asked = `${size.maxWidth}x${size.maxHeight}`;
    let result: { ok: boolean; streamId?: string } = { ok: false };
    const toFront = front;
    front = false;
    opening += 1;
    try { result = await chrome.view({ id, ...size, ...(toFront ? { front: true } : {}) }); } catch { /* Handle as failure below */ } finally { opening -= 1; }
    if (gen !== generation) {
      // Close the newly opened stream immediately if the user switched tabs or left while waiting
      if (result.streamId) chrome.stream(result.streamId, 'stop');
      return;
    }
    if (!result.ok || !result.streamId) { failed = true; live = false; setBand(t('browser.chrome.viewFailed'), false); return; }
    streamId = result.streamId;
    if (streamId === endedEarly?.streamId) { ended(endedEarly); return; }
    failed = false;
    setBand('', false);
    if (early) { const frame = early; early = null; accept(frame); }
  }

  /** Recover only while the tab exists and the extension stays connected. Avoid mutual reopening loops even with repeated replacements. */
  function ended(event: ChromeStalled): void {
    stopStream();
    failed = true;
    live = false;
    const id = currentId;
    const gen = generation;
    const showEnd = () => setBand(t('browser.chrome.ended'), false);
    if (!id || event.reason === 'tab_closed') { showEnd(); return; }
    // Allow time for tab removal or detachment events and list updates. Cancel on tab switch or document hiding.
    resumeTimer = setTimeout(async () => {
      resumeTimer = undefined;
      const state = await chrome.state().catch(() => null);
      if (gen !== generation || id !== currentId || el.hidden || el.ownerDocument.hidden) return;
      if (!state?.tabs.some(tab => tab.id === id && tab.attached)) { showEnd(); return; }
      resumeAfter = Date.now() + 5000;
      void start();
    }, Math.max(400, resumeAfter - Date.now()));
  }

  function restart(): void {
    if (!currentId) return;
    const id = currentId;
    stopStream();
    currentId = id;
    void start();
  }

  function onResize(): void {
    if (!currentId || el.hidden) return;
    fit();
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      const size = askSize();
      if (currentId && !failed && `${size.maxWidth}x${size.maxHeight}` !== asked) restart();
    }, RESIZE_MS);
  }

  const offFrame = chrome.onFrame(frame => {
    if (!currentId) return;
    // Briefly retain the first frame if it precedes the view response
    if (!streamId) { early = frame; return; }
    accept(frame);
  });
  const offStalled = chrome.onStalled(stalled => {
    if (!streamId && opening && stalled.ended && currentId) { endedEarly = stalled; return; }
    if (!streamId || stalled.streamId !== streamId) return;
    if (stalled.ended) { ended(stalled); return; }
    if (stalled.reason === 'input_failed') {
      if (inputFailed) return;
      inputFailed = true;
      releaseInput();
      canvas.inert = keys.inert = true;
      setBand('', false);
      return;
    }
    // A page waiting for an answer sends no frames.
    if (dialogOpen) return;
    // Outside minimized windows and hidden tabs, the extension reports unknown (e.g. blank tabs or the first Windows command-line tab). Do not report occlusion then.
    setBand(t(stalled.reason === 'unknown' ? 'browser.chrome.noFrames' : 'browser.chrome.stalled'), true);
  });
  const offPointer = chrome.onPointer(at => {
    if (!streamId || at.streamId !== streamId) return;
    pointer.place(at, pointerSize());
  });
  const offActivated = chrome.onActivated(activated => {
    if (streamId && activated.streamId === streamId) follow(activated.id);
  });
  // All streams disconnected on web reconnection. Reopen the viewed tab's stream.
  const offReset = chrome.onReset?.(() => { if (currentId && !el.hidden) restart(); });
  bandShow.addEventListener('click', () => { if (currentId && canShowWindow()) void chrome.showWindow(currentId); });

  // Map user input from canvas display coordinates to page CSS pixels (meta.deviceWidth and deviceHeight use CSS units)

  function pointAt(clientX: number, clientY: number): { x: number; y: number } | null {
    if (!meta || inputFailed || readOnly) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    return {
      x: clamp((clientX - rect.left) / rect.width, 0, 1) * meta.deviceWidth,
      y: clamp((clientY - rect.top) / rect.height, 0, 1) * meta.deviceHeight,
    };
  }
  const point = (event: MouseEvent): { x: number; y: number } | null => pointAt(event.clientX, event.clientY);

  const sendMouse = (params: MouseParams): void => { if (currentId && streamId) chrome.input({ id: currentId, streamId, kind: 'mouse', params }); };
  const withModifiers = (event: KeyboardEvent | MouseEvent): { modifiers?: number } => {
    const modifiers = modifiersOf(event);
    return modifiers ? { modifiers } : {};
  };

  let pressed: 'left' | 'right' | 'middle' | null = null;
  let releaseDoc: (() => void) | null = null;
  const endPress = (): void => { pressed = null; releaseDoc?.(); releaseDoc = null; };
  /** Last pressed button coordinates for forced up events */
  let pressAt: { x: number; y: number } | null = null;
  /** Send up to the original tab for any held button and end the press */
  const releasePress = (): void => {
    const button = pressed;
    const at = pressAt;
    endPress();
    pressAt = null;
    if (button && at) sendMouse({ kind: 'up', ...at, button, clickCount: 1 });
  };
  /** Release all buttons and keys held on this stream */
  const releaseInput = (): void => {
    releasePress();
    if (currentId && streamId) {
      for (const [code, key] of sentDown) chrome.input({ id: currentId, streamId, kind: 'key', params: { kind: 'up', key, code } });
    }
    sentDown.clear();
  };

  on(canvas, 'mousedown', event => {
    // Avoid duplicate document listeners during a press (one pair per active drag)
    if (event.button > 2 || pressed) return;
    const at = point(event);
    if (!at) return;
    event.preventDefault();
    keys.focus({ preventScroll: true });
    pressed = buttonOf(event.button);
    pressAt = at;
    sendMouse({ kind: 'down', ...at, button: pressed, clickCount: event.detail > 0 ? event.detail : 1, ...withModifiers(event) });
    // Listen on the document temporarily to catch releases outside canvas. Remove immediately afterward.
    const doc = canvas.ownerDocument;
    const move = (later: MouseEvent): void => {
      // Throttle before reading coordinates
      if (!pressed || later.timeStamp - moveAt < SEND_MS) return;
      const to = point(later);
      if (!to) return;
      moveAt = later.timeStamp;
      pressAt = to;
      sendMouse({ kind: 'move', ...to, button: pressed, ...withModifiers(later) });
    };
    const up = (later: MouseEvent): void => {
      // Releasing another button must not end the drag
      if (!pressed || buttonOf(later.button) !== pressed) return;
      const to = point(later) ?? pressAt;
      const button = pressed;
      endPress();
      pressAt = null;
      // A modified or middle click asks for a background tab.
      if (to && currentId && streamId) onClick(button === 'left' && !later.metaKey && !later.ctrlKey ? currentId : null);
      if (to && button) sendMouse({ kind: 'up', ...to, button, clickCount: later.detail > 0 ? later.detail : 1, ...withModifiers(later) });
    };
    doc.addEventListener('mousemove', move);
    doc.addEventListener('mouseup', up);
    releaseDoc = () => { doc.removeEventListener('mousemove', move); doc.removeEventListener('mouseup', up); };
  });
  on(canvas, 'mousemove', event => {
    if (pressed || event.timeStamp - moveAt < SEND_MS) return;
    const at = point(event);
    if (!at) return;
    moveAt = event.timeStamp;
    sendMouse({ kind: 'move', ...at, button: 'none', ...withModifiers(event) });
  });
  // Send right clicks to Chrome and suppress the Lair menu
  on(canvas, 'contextmenu', event => { event.preventDefault(); event.stopPropagation(); });
  on(canvas, 'wheel', event => {
    if (!meta) return;
    event.preventDefault();
    // Accumulate values without per-event layout reads. Compute coordinates once on send.
    const line = event.deltaMode === 1 ? 16 : 1;
    const page = event.deltaMode === 2 ? 1 : 0;
    wheel = {
      cx: event.clientX, cy: event.clientY,
      dx: (wheel?.dx ?? 0) + event.deltaX * line, dy: (wheel?.dy ?? 0) + event.deltaY * line,
      px: (wheel?.px ?? 0) + event.deltaX * page, py: (wheel?.py ?? 0) + event.deltaY * page,
      modifiers: modifiersOf(event),
    };
    if (wheelTimer) return;
    wheelTimer = setTimeout(() => {
      wheelTimer = undefined;
      const batch = wheel;
      wheel = null;
      if (!batch) return;
      const deltaX = batch.dx + batch.px * shownHeight;
      const deltaY = batch.dy + batch.py * shownHeight;
      const at = pointAt(batch.cx, batch.cy);
      if (!at) return;
      sendMouse({ kind: 'wheel', x: at.x, y: at.y, deltaX, deltaY, ...(batch.modifiers ? { modifiers: batch.modifiers } : {}) });
    }, SEND_MS);
  }, { passive: false });

  // Send named keys and Ctrl/Cmd/Alt combinations as key and characters as text via input and compositionend (IME result).
  /** Map sent key down codes to keys for forced up events */
  const sentDown = new Map<string, string>();
  let composing = false;
  /** Send chunks up to CHROME_TEXT_MAX in order without splitting surrogate pairs. The remote gateway rejects longer text. */
  const sendText = (text: string): void => {
    if (!text || !currentId || !streamId) return;
    for (let from = 0; from < text.length;) {
      let to = Math.min(text.length, from + CHROME_TEXT_MAX);
      const last = text.charCodeAt(to - 1);
      if (to < text.length && last >= 0xd800 && last <= 0xdbff) to -= 1;
      chrome.input({ id: currentId, streamId, kind: 'text', params: { text: text.slice(from, to) } });
      from = to;
    }
  };
  const flushText = (): void => {
    const text = keys.value;
    keys.value = '';
    sendText(text);
  };
  on(keys, 'keydown', event => {
    if (event.isComposing || composing || event.keyCode === 229 || !currentId || !streamId) return;
    // Let app shortcuts such as pane sets bubble up and take precedence
    if (isPaneSetKey(event)) return;
    const named = /^(Enter|Backspace|Delete|Tab|Escape|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(event.key);
    const combo = !event.getModifierState?.('AltGraph') && (event.ctrlKey || event.metaKey) && event.key.length === 1 && event.key.toLowerCase() !== 'v';
    if (!named && !combo) return;
    event.preventDefault();
    sentDown.set(event.code, event.key);
    if (event.key === 'Enter') onClick(event.metaKey || event.ctrlKey ? null : currentId);
    chrome.input({ id: currentId, streamId, kind: 'key', params: { kind: 'down', key: event.key, code: event.code, ...(event.key === 'Enter' ? { text: '\r' } : {}), ...withModifiers(event) } });
  });
  on(keys, 'keyup', event => {
    if (!currentId || !streamId || !sentDown.delete(event.code)) return;
    event.preventDefault();
    chrome.input({ id: currentId, streamId, kind: 'key', params: { kind: 'up', key: event.key, code: event.code, ...withModifiers(event) } });
  });
  on(keys, 'compositionstart', () => { composing = true; });
  on(keys, 'compositionend', () => { composing = false; flushText(); });
  on(keys, 'input', event => { if (composing || (event as InputEvent).isComposing) return; flushText(); });
  on(keys, 'paste', event => {
    event.preventDefault();
    const text = event.clipboardData?.getData('text/plain') ?? '';
    sendText(text);
  });

  function stop(): void {
    stopStream(true);
    currentId = null;
    drawn = '';
    shownSize = '';
    asked = '';
    failed = false;
    live = false;
    endPress();
    pressAt = null;
    offWindow?.();
    offWindow = null;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = undefined;
    if (wheelTimer) clearTimeout(wheelTimer);
    wheelTimer = undefined;
    wheel = null;
    observer?.disconnect();
    observer = null;
    setBand('', false);
    setAccess(null);
    el.hidden = true;
  }

  function show(id: string, toFront = true): void {
    // Retry failed starts on another click of the same tab
    // Reselecting the viewed tab alone does not mark the browser as last used. Clicking or typing inside does.
    if (currentId === id && !el.hidden && !failed && !inputFailed) return;
    stopStream();
    currentId = id;
    resumeAfter = 0;
    failed = false;
    live = false;
    front = toFront;
    drawn = '';
    shownSize = '';
    // Clear the previous tab image and hide until the first frame
    ctx ??= canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    canvas.style.visibility = 'hidden';
    setBand('', false);
    el.hidden = false;
    const doc = el.ownerDocument;
    const win = (doc.defaultView ?? window) as Window & typeof globalThis;
    if (!observer) {
      // Use the rendering window's observer (child window when detached)
      observer = new win.ResizeObserver(onResize);
      observer.observe(body);
    }
    if (!offWindow) {
      const onBlur = (): void => releasePress();
      const onVisibility = (): void => {
        if (doc.hidden) stopStream(true);
        else if (!streamId) void start();
      };
      win.addEventListener('blur', onBlur);
      doc.addEventListener('visibilitychange', onVisibility);
      offWindow = () => {
        win.removeEventListener('blur', onBlur);
        doc.removeEventListener('visibilitychange', onVisibility);
      };
    }
    void start();
  }

  return {
    el,
    show,
    stop,
    current: () => currentId,
    shown: () => (live ? currentId : null),
    showWindow: () => { if (currentId) void chrome.showWindow(currentId); },
    setAccess,
    releaseDialog: tab => popup.release(dialogKeyOf(tab)),
    dispose: () => {
      stop();
      offFrame();
      offStalled();
      offPointer();
      offActivated();
      offReset?.();
      pointer.dispose();
      for (const remove of removers.splice(0)) remove();
    },
  };
}
