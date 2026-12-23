// Unified microphone for dictation across fields.
// Attach one floating microphone to the focused app text field. The dictation shortcut or button inserts speech at its caret.
// dictation.ts records field audio. Manage targeting, one app-wide floating button and pill, focus tracking, settings and push-to-talk here.
// Receive functions through wireDictationAnywhere to avoid importing dictation.ts cyclically. Avoid Node and Electron for web workspace compatibility.
import { t as shellText } from '../shared/i18n/shell.js';
import { registerContextMenu } from './context-menu.js';
import { HOLD_MS, dictationTargetOf, type DictationField } from './dictation-field.js';
import { icon } from './icon-render.js';
import { setDictationKeyHandler } from './keybindings.js';
import { MODALS, toast } from './modals.js';

// Settings.

const SETTINGS_KEY = 'lair-next.dictation-anywhere.v1';

export interface AnywhereSettings {
  /** Dictate into any field. Disabling limits targeting to the chat composer. */
  enabled: boolean;
  /** Show the floating field microphone. When disabled, use only the shortcut and keep the recording pill visible. */
  button: boolean;
}

let cachedSettings: AnywhereSettings | null = null;
/** Settings subscribers reevaluate the floating button and redraw settings rows. */
const settingsListeners = new Set<() => void>();

/** Notify on local setAnywhereSettings and other windows' storage events. Return an unsubscribe function. */
export function onAnywhereSettingsChange(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

const notifySettings = (): void => { for (const listener of Array.from(settingsListeners)) listener(); };

function readSettings(): AnywhereSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const value = JSON.parse(raw) as Partial<AnywhereSettings> | null;
      return { enabled: value?.enabled !== false, button: value?.button !== false };
    }
  } catch { /* Fall back to defaults on read failure. */ }
  return { enabled: true, button: true };
}

/** Current settings, both enabled by default. */
export function anywhereSettings(): AnywhereSettings {
  cachedSettings ??= readSettings();
  return { ...cachedSettings };
}

/** Save changes and reevaluate the floating button. Keep changes in this view even if persistence fails. */
export function setAnywhereSettings(patch: Partial<AnywhereSettings>): void {
  const next = anywhereSettings();
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.button === 'boolean') next.button = patch.button;
  cachedSettings = next;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* Keep using changes locally on save failure. */ }
  notifySettings();
}

// Check targets with a few selectors once on focus.

const PROMPT_ID = 'prompt-input';
/** Return the eligible text field or null using centralized dictation-field.ts rules. */
const targetOf = dictationTargetOf;

/** Recheck attachment, eligibility, accessibility (fields outside modals are inert) and visibility immediately before starting. */
function validTarget(field: DictationField): boolean {
  return field.isConnected && targetOf(field) === field && !field.closest('[inert]') && field.checkVisibility();
}

/** Lightweight recording check after full validation at start. */
const stillUsable = (field: DictationField): boolean => field.isConnected && !field.disabled && !field.readOnly;

// External dependencies.

export interface AnywhereFieldState {
  phase: 'starting' | 'recording' | 'finishing';
  /** Text destination or null if closed. */
  field: DictationField | null;
  elapsedMs: number;
}

/** Functions supplied by dictation.ts to avoid importing it cyclically. */
export interface AnywhereDeps {
  /** Device dictation support required for the floating microphone. */
  available(): boolean;
  /** 'dictation' means composer or field recording. 'other' means conversation recording or voice chat. */
  busy(): 'none' | 'dictation' | 'other';
  fieldState(): AnywhereFieldState | null;
  startField(field: DictationField): Promise<boolean>;
  startPrompt(): Promise<boolean>;
  finish(): void;
  cancel(): void;
  hold(held: boolean): void;
  /** Notify on recording state changes and every 500ms during field recording. Return an unsubscribe function. */
  onChange(listener: (tick?: boolean) => void): () => void;
  openSpeechSettings(): void;
}

// State.

type Mode = 'none' | 'mic' | 'pill';
interface Press { at: number; code: string | null; pointerId: number | null; ended: boolean; held: boolean; detach: () => void }
interface Elements { mic: HTMLButtonElement; pill: HTMLElement; text: HTMLElement; time: HTMLElement; stop: HTMLButtonElement; cancel: HTMLButtonElement }

let deps: AnywhereDeps | null = null;
let elements: Elements | null = null;
/** Focused target retained when focus moves to the button. */
let focused: DictationField | null = null;
let press: Press | null = null;
/** Floating microphone context menu is open. Restore field focus if closing leaves no focus target. */
let micMenuOpen = false;
let frame = 0;
let watched: DictationField | null = null;
let observer: ResizeObserver | null = null;
/** Actual field visibility including ancestor scroll clipping. Until the first notification use null and viewport bounds alone. */
let visibility: IntersectionObserver | null = null;
let fieldVisible: boolean | null = null;
let watching = false;
let recordingMark: DictationField | null = null;
let roomMark: DictationField | null = null;
// Track fields with horizontal anchor drift requiring JS placement and the last field placed by anchor. Clear when the watched field changes.
let anchorFailedFor: DictationField | null = null;
let anchoredLast: DictationField | null = null;
/** Consecutive frames of horizontal anchor drift. Allow one or two frames after switching fields and fall back beyond this threshold (about 160ms). */
let anchorMissFrames = 0;
const ANCHOR_MISS_LIMIT = 10;
/** Cache whether roomMark is drag-resizable in markRoom once per field change. Use only this value during repositioning. */
let roomResizable = false;

/** Detect touch screens once per module to preserve hit target size. */
const coarse = window.matchMedia('(pointer: coarse)');
/** Prefer CSS anchors for browser-managed scroll tracking. Fall back to JS positioning when unsupported. */
const anchorable = typeof CSS !== 'undefined' && CSS.supports('anchor-name: --a') && CSS.supports('position-visibility: anchors-visible');
const clock = (ms: number): string => { const seconds = Math.floor(ms / 1000); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };

// Rendering.

function build(): Elements {
  const mic = document.createElement('button');
  mic.type = 'button';
  mic.className = 'icon-btn dict-float-mic';
  mic.hidden = true;
  mic.innerHTML = icon('microphone', 16);
  mic.title = shellText('shell.dictationAnywhere.floatTitle');
  mic.setAttribute('aria-label', shellText('shell.dictationAnywhere.title'));

  const pill = document.createElement('div');
  pill.className = 'dict-pill';
  pill.hidden = true;
  pill.setAttribute('role', 'group');
  pill.setAttribute('aria-label', shellText('shell.dictationAnywhere.title'));
  const dot = document.createElement('span');
  dot.className = 'dict-pill-dot';
  dot.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.className = 'dict-pill-text';
  const time = document.createElement('span');
  time.className = 'dict-pill-time';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'dict-pill-btn';
  stop.dataset.act = 'stop';
  stop.textContent = shellText('shell.dictationAnywhere.stop');
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'dict-pill-btn';
  cancel.dataset.act = 'cancel';
  cancel.textContent = shellText('shell.dictationAnywhere.cancel');
  pill.append(dot, text, time, stop, cancel);

  // Prevent default pointerdown to preserve field focus, caret and selection on button presses.
  mic.addEventListener('pointerdown', onMicPointerDown);
  mic.addEventListener('click', onMicClick);
  mic.addEventListener('contextmenu', onMicContextMenu);
  pill.addEventListener('pointerdown', event => { event.preventDefault(); });
  pill.addEventListener('click', onPillClick);
  return { mic, pill, text, time, stop, cancel };
}

/**
 * Mount floating controls in the highest applicable layer. Inside an open modal use its focus trap root (role=dialog directly under the overlay, openModal root in modals.ts),
 * otherwise body. Mounting outside the trap makes pill stop and cancel unreachable by Tab.
 * For an open native dialog such as the command palette, mount inside it. showModal leaves body content inert and inaccessible below the top layer.
 */
function layerOf(anchor: DictationField | null): HTMLElement {
  const overlay = anchor?.closest<HTMLElement>(`${MODALS}, dialog[open]`);
  return overlay?.querySelector<HTMLElement>(':scope > [role="dialog"]') ?? overlay ?? document.body;
}

function markRecording(field: DictationField | null): void {
  if (recordingMark === field) return;
  recordingMark?.classList.remove('dict-recording-field');
  recordingMark = field;
  field?.classList.add('dict-recording-field');
}

/**
 * Add a padding class to prevent text overlap. Use fixed right padding for single-line fields.
 * Use bottom padding (dict-mic-room-below) for multiline fields to avoid changing wrap width and shifting text on focus.
 * If bottom padding changes an auto-sized field's height, revert to right padding (dict-mic-room).
 * Read original padding into --dict-room-base before adding the class. Return early for unchanged roomMark to read layout only on field changes.
 */
function markRoom(field: DictationField | null): void {
  if (roomMark === field) return;
  roomMark?.classList.remove('dict-mic-room', 'dict-mic-room-below');
  roomMark?.style.removeProperty('--dict-room-base');
  roomMark = field;
  roomResizable = false;
  if (!field) return;
  if (!(field instanceof HTMLTextAreaElement)) {
    field.classList.add('dict-mic-room');
    return;
  }
  // Read computed styles first since the live object changes when the class is applied.
  const style = getComputedStyle(field);
  const blockEnd = style.paddingBlockEnd;
  const inlineEnd = style.paddingInlineEnd;
  // Check resizability once on the same style object to keep the microphone clear of the resize handle.
  roomResizable = style.resize !== 'none';
  const heightBefore = field.offsetHeight;
  field.style.setProperty('--dict-room-base', blockEnd);
  field.classList.add('dict-mic-room-below');
  if (field.offsetHeight === heightBefore) return;
  field.classList.remove('dict-mic-room-below');
  roomResizable = false;
  field.style.setProperty('--dict-room-base', inlineEnd);
  field.classList.add('dict-mic-room');
}

/** Observe target size, capture-phase scroll and window resize for repositioning only while the button or pill is visible. */
function watch(field: DictationField | null): void {
  if (field === watched) return;
  unwatch();
  if (!field) return;
  watched = field;
  if (anchorable) field.style.setProperty('anchor-name', '--dict-float-field');
  observer = new ResizeObserver(schedule);
  observer.observe(field);
  // Detect fields clipped by scrolling ancestors. A null root accounts for ancestor clipping.
  visibility = new IntersectionObserver(entries => {
    const visible = (entries[entries.length - 1]?.intersectionRatio ?? 0) > 0;
    if (visible === fieldVisible) return;
    fieldVisible = visible;
    schedule();
  });
  visibility.observe(field);
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule);
  watching = true;
}

function unwatch(): void {
  observer?.disconnect();
  observer = null;
  visibility?.disconnect();
  visibility = null;
  fieldVisible = null;
  if (watching) {
    window.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
    watching = false;
  }
  if (anchorable) watched?.style.removeProperty('anchor-name');
  watched = null;
  // Forget anchor drift on field change or observation teardown.
  anchorFailedFor = null;
  anchoredLast = null;
  anchorMissFrames = 0;
}

/** Coalesce checks and measurements into one requestAnimationFrame. */
function schedule(): void {
  if (frame || !deps) return;
  frame = requestAnimationFrame(apply);
}

function apply(): void {
  frame = 0;
  const wired = deps;
  if (!wired) return;
  const state = wired.fieldState();
  const settings = anywhereSettings();
  if (focused && !stillUsable(focused)) focused = null;
  let mode: Mode = 'none';
  let anchor: DictationField | null = null;
  if (state) { mode = 'pill'; anchor = state.field; }
  else if (focused && focused.id !== PROMPT_ID && settings.enabled && settings.button && wired.available() && wired.busy() !== 'other') { mode = 'mic'; anchor = focused; }

  markRecording(state && state.phase !== 'finishing' ? anchor : null);
  markRoom(mode === 'mic' ? anchor : null);
  watch(mode !== 'none' ? anchor : null);
  if (mode === 'none') {
    if (elements) { elements.mic.hidden = true; elements.pill.hidden = true; }
    return;
  }

  // Read field bounds and window size before any writes in this pass.
  const rect = anchor?.getBoundingClientRect() ?? null;
  // Single-line inputs have no vertical scrollbar. Recent Chrome excludes padding including the 36px mic space from clientWidth. Treating the offsetWidth gap as a scrollbar shifts the mic inward.
  const scrollbar = anchor && !(anchor instanceof HTMLInputElement) ? anchor.offsetWidth - anchor.clientWidth : 0;
  const viewWidth = document.documentElement.clientWidth;
  const viewHeight = document.documentElement.clientHeight;
  // Switch to JS placement after persistent horizontal anchor drift over 2px. Read immediately after field bounds before writes to avoid extra layout. Ignore temporary vertical differences from next-paint anchor scrolling.
  // Anchors can lag one or two frames after field changes. Recheck next frame before falling back.
  if (mode === 'mic' && rect && elements && !elements.mic.hidden && elements.mic.classList.contains('is-anchored') && anchoredLast === anchor) {
    const micClass = elements.mic.classList;
    const expectedRight = rect.right - scrollbar - 4 - (micClass.contains('is-multiline') && micClass.contains('is-resizable') ? 16 : 0);
    if (Math.abs(elements.mic.getBoundingClientRect().right - expectedRight) <= 2) anchorMissFrames = 0;
    else if (++anchorMissFrames > ANCHOR_MISS_LIMIT) anchorFailedFor = anchor;
    else schedule();
  } else {
    anchorMissFrames = 0;
  }

  // Write visibility, mounting layer and pill text. During a press keep the mic invisible but mounted to preserve pointer capture for release.
  const ui = elements ??= build();
  ui.mic.classList.toggle('is-resizable', roomResizable);
  const holdingMic = mode === 'pill' && press?.pointerId != null;
  ui.mic.hidden = mode !== 'mic' && !holdingMic;
  ui.pill.hidden = mode !== 'pill';
  if (holdingMic) ui.mic.style.visibility = 'hidden';
  const shown = mode === 'mic' ? ui.mic : ui.pill;
  const layer = layerOf(anchor);
  if (shown.parentElement !== layer) layer.append(shown);
  if (state) paintPill(ui, state);
  // Shrink the microphone to fit single-line fields such as 26px direct answers. Preserve a 32px touch target.
  if (mode === 'mic') {
    const size = anchor instanceof HTMLInputElement && rect && !coarse.matches ? Math.max(18, Math.min(28, Math.floor(rect.height) - 4)) : 0;
    const value = size ? `${size}px` : '';
    if (ui.mic.style.width !== value) { ui.mic.style.width = value; ui.mic.style.height = value; }
  }

  // Measure button and pill once after writing text and visibility, before writing position.
  const width = shown.offsetWidth;
  const height = shown.offsetHeight;
  // Include ancestor scroll clipping via IntersectionObserver. Use only viewport bounds until its first notification (null).
  const inView = Boolean(rect && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < viewHeight && rect.right > 0 && rect.left < viewWidth) && fieldVisible !== false;

  // For fields with bottom padding, keep the mic inside that padding without lifting it at the viewport bottom. markRoom already ran above.
  const below = mode === 'mic' && Boolean(anchor?.classList.contains('dict-mic-room-below'));
  anchoredLast = mode === 'mic' && rect && anchorable && anchorFailedFor !== anchor ? anchor : null;
  if (anchoredLast) {
    // Anchor to the field in CSS for native scroll tracking. CSS position-visibility hides offscreen controls.
    ui.mic.classList.add('is-anchored');
    ui.mic.classList.toggle('is-multiline', anchor instanceof HTMLTextAreaElement);
    ui.mic.classList.toggle('is-below', below);
    const end = `${scrollbar + 4}px`;
    if (ui.mic.style.getPropertyValue('--dict-float-end') !== end) ui.mic.style.setProperty('--dict-float-end', end);
    ui.mic.style.visibility = holdingMic ? 'hidden' : '';
    // Remove previous inline JS coordinates since they override anchor positioning (left:auto).
    if (ui.mic.style.left) { ui.mic.style.left = ''; ui.mic.style.top = ''; }
  } else if (mode === 'mic' && rect) {
    ui.mic.classList.remove('is-anchored', 'is-below');
    // Position inside the lower right for multiline fields and center vertically on the right for single-line fields.
    const left = rect.right - scrollbar - width - 4 - (ui.mic.classList.contains('is-resizable') ? 16 : 0);
    const top = anchor instanceof HTMLTextAreaElement
      ? below ? rect.bottom - height - 4 : Math.max(rect.top + 4, Math.min(rect.bottom - height - 4, viewHeight - height - 4))
      : rect.top + (rect.height - height) / 2;
    const onScreen = inView && top >= 0 && top + height <= viewHeight && left >= 0 && left + width <= viewWidth;
    ui.mic.style.left = `${Math.round(left)}px`;
    ui.mic.style.top = `${Math.round(top)}px`;
    ui.mic.style.visibility = onScreen ? '' : 'hidden';
  } else if (mode === 'pill') {
    // Place below the field or pin inside the viewport edge (is-pinned) if offscreen or closed.
    const pinned = !rect || !inView;
    ui.pill.classList.toggle('is-pinned', pinned);
    ui.pill.style.left = pinned || !rect ? '' : `${Math.round(Math.max(4, Math.min(rect.left, viewWidth - width - 4)))}px`;
    ui.pill.style.top = pinned || !rect ? '' : `${Math.round(Math.max(4, Math.min(rect.bottom + 4, viewHeight - height - 4)))}px`;
  }
}

/** Update only pill text every 500ms without remeasuring. */
function tickPill(): void {
  const state = deps?.fieldState();
  if (state && elements && !elements.pill.hidden) paintPill(elements, state);
}

function paintPill(ui: Elements, state: AnywhereFieldState): void {
  const transcribing = state.phase === 'finishing';
  const label = transcribing ? shellText('shell.dictationAnywhere.transcribing') : shellText('shell.dictationAnywhere.listening', { time: '' }).trim();
  if (ui.text.textContent !== label) ui.text.textContent = label;
  const time = transcribing ? '' : clock(state.elapsedMs);
  if (ui.time.textContent !== time) ui.time.textContent = time;
  ui.pill.classList.toggle('is-convert', transcribing);
  ui.stop.hidden = transcribing;
}

// Starting and push-to-talk.

type Pick = { kind: 'prompt' } | { kind: 'field'; field: DictationField } | null;

/** Check focused target eligibility. Always allow the chat composer and require the feature for other fields. */
function pick(active: Element | null): Pick {
  if (active instanceof HTMLElement && active.id === PROMPT_ID) return { kind: 'prompt' };
  if (!anywhereSettings().enabled) return null;
  const field = targetOf(active);
  return field ? { kind: 'field', field } : null;
}

/** On failure explain disabled dictation if a field is focused and the feature is off. Otherwise prompt for field focus first. */
function refuse(active: Element | null): void {
  const off = !anywhereSettings().enabled && targetOf(active) !== null;
  toast(shellText(off ? 'shell.dictationAnywhere.off' : 'shell.dictationAnywhere.needField'), 3000);
}

/** Lock the target on press. On failure show a brief hint without redirecting to chat. */
async function begin(picked: Pick, active: Element | null): Promise<void> {
  const wired = deps;
  if (!wired) return;
  if (!picked || (picked.kind === 'field' && !validTarget(picked.field))) { refuse(active); return; }
  if (picked.kind === 'prompt') await wired.startPrompt();
  else await wired.startField(picked.field);
}

/** For keys and buttons use the retained field when our button or pill has focus, otherwise the active element. */
function activeTarget(): Element | null {
  const active = document.activeElement;
  if (elements && active && (elements.mic.contains(active) || elements.pill.contains(active))) return focused;
  return active;
}

/** On press stop active recording or select the target and start. pressEnd handles release of this press. */
function pressStart(source: { code: string } | { pointerId: number }, active: Element | null): void {
  const wired = deps;
  if (!wired || press) return;
  const busy = wired.busy();
  if (busy === 'dictation') { wired.finish(); return; }
  if (busy === 'other') return; // Never start during voice chat or another recording.
  const picked = pick(active);
  if (!picked) { refuse(active); return; }
  const entry: Press = { at: performance.now(), code: 'code' in source ? source.code : null, pointerId: 'pointerId' in source ? source.pointerId : null, ended: false, held: false, detach: () => {} };
  // Watch release only for the duration of the press.
  const remove: Array<() => void> = [];
  const on = <K extends keyof WindowEventMap>(type: K, handler: (event: WindowEventMap[K]) => void, capture = false) => {
    window.addEventListener(type, handler, capture);
    remove.push(() => window.removeEventListener(type, handler, capture));
  };
  if (entry.code !== null) {
    on('keyup', event => { if (event.code === entry.code || event.key === 'Shift' || event.key === 'Meta' || event.key === 'Control') pressEnd(false); }, true);
  } else {
    on('pointerup', event => { if (event.pointerId === entry.pointerId) pressEnd(false); });
    on('pointercancel', event => { if (event.pointerId === entry.pointerId) pressEnd(true); });
    // Treat lost capture as release, including release in another window. Normally pointerup already ended the press.
    on('lostpointercapture', event => { if (event.pointerId === entry.pointerId) pressEnd(false); });
  }
  // End both key and pointer presses on window blur or closure because release may be missed.
  on('blur', () => pressEnd(false));
  on('pagehide', () => pressEnd(false));
  entry.detach = () => { for (const off of remove) off(); };
  press = entry;
  wired.hold(true);
  // If released during model checks or microphone setup, apply the release once startup completes.
  void begin(picked, active).then(() => { if (entry.ended && entry.held && deps?.busy() === 'dictation') deps.finish(); });
}

/** End on release after at least 400ms (push-to-talk). Keep shorter presses recording as a toggle. Discard recording on a canceled short press. */
function pressEnd(cancelled: boolean): void {
  const entry = press;
  if (!entry) return;
  press = null;
  entry.detach();
  entry.ended = true;
  entry.held = performance.now() - entry.at >= HOLD_MS;
  deps?.hold(false);
  if (entry.held) deps?.finish();
  else if (cancelled) deps?.cancel();
  schedule(); // Clean up the microphone kept invisible during the press.
}

/** keybindings.ts forwards dictation keydown before modal or overlayOpen filtering. Return true if handled. */
function onDictationKey(event: KeyboardEvent): boolean {
  if (!deps) return false;
  event.preventDefault();
  pressStart({ code: event.code }, activeTarget());
  return true;
}

/** Command execution, including the palette, toggles the focused field without push-to-talk. */
export function dictateAtFocus(): void {
  const wired = deps;
  if (!wired) return;
  const busy = wired.busy();
  if (busy === 'dictation') { wired.finish(); return; }
  if (busy === 'other') return;
  const active = activeTarget();
  void begin(pick(active), active);
}

// Floating button and pill events.

function onMicPointerDown(event: PointerEvent): void {
  // Preserve field focus even on right-click so closing the menu can restore it.
  if (event.button === 2) { event.preventDefault(); return; }
  if (event.button !== 0) return;
  event.preventDefault();
  pressStart({ pointerId: event.pointerId }, focused);
  // Capture the pointer for pointerup or lostpointercapture even on release outside the button or in another window.
  if (press?.pointerId === event.pointerId) {
    try { elements?.mic.setPointerCapture(event.pointerId); } catch { /* For an ended pointer, rely on window events alone without capture. */ }
  }
}

/** Toggle on Enter or Space. pointerdown already handled pointer clicks. */
function onMicClick(event: MouseEvent): void {
  if (event.detail !== 0 || (event as PointerEvent).pointerType) return;
  event.preventDefault();
  const wired = deps;
  if (!wired || wired.busy() !== 'none') return;
  const target = focused;
  target?.focus({ preventScroll: true }); // Restore field focus before hiding the button to preserve keyboard focus.
  void begin(pick(target), target);
}

/** Block native and shared menus during presses (including touch holds) and recording. */
function onMicContextMenu(event: MouseEvent): void {
  if (press || deps?.busy() !== 'none') event.preventDefault();
  else micMenuOpen = true;
}

function onPillClick(event: MouseEvent): void {
  const act = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-act]')?.dataset.act : undefined;
  if (!act || !deps) return;
  deps.fieldState()?.field?.focus({ preventScroll: true }); // Restore field focus before hiding the pill.
  if (act === 'stop') deps.finish();
  else deps.cancel();
}

// Focus tracking with one document listener each for focusin and focusout.

/** Watch only the focused field. Recheck when initially read-only or disabled fields become editable, as after loading a note. */
let lockWatch: MutationObserver | null = null;
function watchLock(node: EventTarget | null): void {
  lockWatch?.disconnect();
  lockWatch = null;
  if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) || !(node.readOnly || node.disabled)) return;
  lockWatch = new MutationObserver(() => {
    const field = document.activeElement === node ? targetOf(node) : null;
    if (!field) return;
    watchLock(null);
    focused = field;
    schedule();
  });
  lockWatch.observe(node, { attributes: true, attributeFilter: ['readonly', 'disabled'] });
}

function onFocusIn(event: FocusEvent): void {
  const target = event.target;
  if (target instanceof Node && elements && (elements.mic.contains(target) || elements.pill.contains(target))) {
    // When closing the mic menu returns focus to the mic, restore the previous field. Keep focus for Tab navigation to the mic.
    if (micMenuOpen && elements.mic.contains(target) && focused?.isConnected) {
      micMenuOpen = false;
      const field = focused;
      queueMicrotask(() => { if (document.activeElement === elements?.mic && field.isConnected) field.focus({ preventScroll: true }); });
    }
    return;
  }
  // Retain the field when entering the microphone context menu, as on focusout.
  if (target instanceof Element && target.closest('.lair-ctx-host')) return;
  micMenuOpen = false;
  // Recheck even the same field since hiding it, such as closing a note, can lose focus without focusout before reopening.
  focused = targetOf(target);
  watchLock(focused ? null : target);
  schedule();
}

function onFocusOut(event: FocusEvent): void {
  const to = event.relatedTarget;
  // Restore the prior field if dismissing the mic menu by Escape or outside click leaves focus nowhere.
  if (micMenuOpen && !to && event.target instanceof Element && event.target.closest('.lair-ctx-host')) {
    micMenuOpen = false;
    const field = focused;
    // Avoid moving focus inside focus events. Restore only after menu closure if nothing has focus.
    if (field?.isConnected) { queueMicrotask(() => { if (field.isConnected && (!document.activeElement || document.activeElement === document.body)) field.focus({ preventScroll: true }); }); return; }
  }
  if (to instanceof Node) {
    // Moving to the floating button, pill or their context menu keeps the field active.
    if (to === focused || (elements && (elements.mic.contains(to) || elements.pill.contains(to)))) return;
    if (to instanceof Element && to.closest('.lair-ctx-host')) return;
  }
  if (!focused) return;
  focused = null;
  schedule();
}

// Wiring.

/**
 * Register document events, shortcuts and context menus once at startup. Return cleanup for pagehide.
 */
export function wireDictationAnywhere(wired: AnywhereDeps): () => void {
  deps = wired;
  const offSettings = onAnywhereSettingsChange(schedule);
  const offChange = wired.onChange(tick => { if (tick) tickPill(); else schedule(); });
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== SETTINGS_KEY && event.key !== null) return;
    cachedSettings = null;
    notifySettings();
  };
  document.addEventListener('focusin', onFocusIn);
  document.addEventListener('focusout', onFocusOut);
  window.addEventListener('storage', onStorage);
  setDictationKeyHandler(onDictationKey);
  // Offer only Open Voice Settings on microphone right-click, matching settings-speech. Block during recording.
  const offMenu = registerContextMenu({
    selector: '.dict-float-mic',
    build: () => (press || wired.busy() !== 'none') ? null : [[{
      label: shellText('shell.dictationAnywhere.openSpeech'),
      icon: 'microphone',
      run: () => wired.openSpeechSettings(),
    }]],
  });
  focused = targetOf(document.activeElement);
  schedule();

  return () => {
    offChange();
    offSettings();
    offMenu();
    document.removeEventListener('focusin', onFocusIn);
    document.removeEventListener('focusout', onFocusOut);
    watchLock(null);
    window.removeEventListener('storage', onStorage);
    setDictationKeyHandler(null);
    pressEnd(false);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    unwatch();
    markRecording(null);
    markRoom(null);
    elements?.mic.remove();
    elements?.pill.remove();
    elements = null;
    focused = null;
    deps = null;
  };
}
