// Capture board header button and right split panel.
// Create nothing at module scope. Initialize DOM, subscriptions, timers and IPC on first open (build) and only while open. The IIFE bundle uses an initializer instead of lazy imports.
// The backend owns committed state. The view keeps drag positions, selection and text edits. Build all card nodes together and attach images only to visible cards.
import { BOARD_MAX_CARDS, BOARD_TEXT_MAX_CHARS, BOARD_THUMB_SIDE, type BoardAttachResult, type Board, type BoardCard, type BoardScreenCaptureKind, type BoardChange, type BoardPlacement, type BoardSummary } from '../shared/contracts.js';
import type { BoardRecordResult } from '../shared/board-types.js';
import { BOARD_PICK_GAP, freeBoardSpot } from '../logic/board-spot.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run.js';
import { t } from '../shared/i18n/board.js';
import { canShareScreen, captureByScreenShare, captureLairScreen, pickLairRegion, type LairRegion } from './board-lair-capture.js';
import { BoardImageError, ACCEPTED_IMAGE_TYPES, mergeCards, prepareBoardImage, readingOrder, shrinkOriginal, thumbFromOriginal } from './board-images.js';
import { openBrowserForBoard } from './browser-area.js';
import { clipChrome, closeClipViewer, openClipViewer, saveClip, stopInlineClip, toggleInlineClip } from './board-video.js';
import { resumeWebRecording, startWebRecording, stopWebRecording, webRecordingActive, webRecordingAvailable } from './board-recording.js';
import { captureRelayToBoard, pickRelayAreaToBoard, relayBoardAvailable } from './browser-board.js';
import { formatAccelerator } from './capture-shortcut.js';
import { attachBlocked, createSessionFor } from './composer.js';
import { closeContextMenu, closeContextMenuIn, openContextMenu, registerContextMenu, type MenuContext, type MenuGroup, type MenuItem } from './context-menu.js';
import { copyText, draftTargetFor, focusedDraftTarget, insertDraft, type DraftTarget } from './context-menu-actions.js';
import { createBusy, createBusyGroup } from './busy.js';
import { boardSettingsOpen, runAfterLeavingSettings, setBoardCommandRunner, type BoardCommand } from './board-commands.js';
import { keyLabel } from './keybindings.js';
import { MAC_KEYS } from './mac-keys.js';
import { icon } from './icon-render.js';
import { openViewer } from './image-gallery.js';
import type { ViewerItem } from './image-viewer.js';
import { closeNotepadPanel, notepadPanelOpen } from './notepad-panel.js';
import { refreshTransferPeers, transferMenuGroup } from './transfer-menu.js';
import { confirmDialog, toast } from './modals.js';
import { setPanel } from './panels.js';
import { composingKey, noteOpener } from './right-panels.js';
import { closeSchedulePanel, schedulePanelOpen } from './schedule-panel.js';
import { app, attachSlotsOf, drafts, executionBlock, focusedPane, focusPane, paneSession, peekPane, sessionPanes, refreshAllAndWait, scheduleRender, sessionBlock, setAttachmentBusy } from './state.js';
import { escapeHtml, messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChange, remoteGuestWindow } from './view-only.js';

const LAST_KEY = 'lair-next.board-last';
const CLIP_TYPE = 'application/x-lair-board-clip';
const GRID = 8;
const MIN_W = 48;
const MIN_H = 40;
const DRAG_SLOP = 4;
/** Auto-scroll when the dragged group edge moves toward a board edge within this many pixels. Use the cursor for oversized cards. Speed scales with squared depth from EDGE_MIN_SPEED to EDGE_MAX_SPEED in pixels per second, independent of refresh rate. */
const EDGE_ZONE = 32;
const EDGE_MIN_SPEED = 60;
const EDGE_MAX_SPEED = 280;
/** Wait this many milliseconds after edge entry, then ramp from zero to full speed over EDGE_RAMP_MS. */
const EDGE_DELAY_MS = 120;
const EDGE_RAMP_MS = 200;
/** Return speed beyond content bounds in pixels per second. */
const EDGE_RETURN_SPEED = 200;
/** Minimum pointer displacement in pixels to recognize a direction change. */
const EDGE_DIR_SLOP = 4;
/** Board padding beyond card edges in pixels. */
const BOARD_PAD = 64;
const SAVE_DELAY_MS = 500;
const SYNC_DELAY_MS = 100;
const UNDO_MS = 5000;
const ORIGINAL_WIDTH_PX = 960;
const TEXT_W = 240;
const TEXT_H = 120;
const IMAGE_START_W = 360;
const PICK_GAP = BOARD_PICK_GAP;

type Dir = 'nw' | 'ne' | 'sw' | 'se';
type Rect = { x: number; y: number; w: number; h: number };

/** View state for one card. The in-memory card matches the display except during dragging. */
interface View {
  card: BoardCard;
  el: HTMLElement;
  img: HTMLImageElement | null;
  body: HTMLElement | null;
  /** Current img source. Empty means the URL is detached and decoded memory released. */
  src: '' | 'thumb' | 'original';
  /** Cards using originals after thumbnail load failure */
  fellBack: boolean;
  editing: boolean;
  /** Text save timer, in-flight flag, pending text and last synchronized text */
  timer: number;
  running: boolean;
  job: Promise<void> | null;
  dirty: string | null;
  saved: string;
  /** Hold incoming remote text during edits or saves, then accept or discard it. */
  remote: { text: string; rev: number } | null;
  order: HTMLElement | null;
  /** Visibility reported by the observer. Generate thumbnails only for visible cards. */
  visible: boolean;
}

type PaneOf = ReturnType<typeof focusedPane>;
/** One position save frozen at drop time. Never reread views on execution. */
interface PlacementJob { boardId: string; cards: BoardPlacement[] }

interface DropHost { paneId: string; el: HTMLElement; rect: DOMRect }

interface Gesture {
  kind: 'move' | 'resize' | 'marquee';
  pointerId: number;
  startX: number;
  startY: number;
  /** Screen coordinates of surface origin (0,0), read once at drag start. */
  originX: number;
  originY: number;
  clientX: number;
  clientY: number;
  shift: boolean;
  active: boolean;
  ids: string[];
  base: Map<string, Rect>;
  frame: number;
  // Move
  clickId: string | null;
  /** For gestures starting on Play, defer pointer capture until dragging so a stationary release clicks the button. */
  lazyCapture: boolean;
  /** Called by endGesture to remove temporary document listeners used during deferred capture. */
  offLazy: (() => void) | null;
  /** Cache drop rectangles at drag start and resize. Use only these values during dragging. */
  hosts: DropHost[];
  inputRect: DOMRect | null;
  panelRect: DOMRect | null;
  wrapper: HTMLElement | null;
  /** Highlighted drop target, either a pane, the input ('input') or none (null). */
  drop: DropHost | 'input' | null;
  ghost: HTMLElement | null;
  ghostText: string;
  onResize: (() => void) | null;
  // Resize
  dir: Dir;
  ratio: number;
  // Marquee selection
  rects: (Rect & { id: string })[];
  additive: boolean;
  keep: string[];
  box: HTMLElement | null;
  hit: Set<string>;
  /** Initial scroll offset, cached scroll bounds and edge scroll rAF for moves */
  scrollX: number;
  scrollY: number;
  scrollRect: DOMRect | null;
  edgeFrame: number;
  /** Previous edge scroll frame time in ms (0 if absent) and subpixel remainder */
  edgeTime: number;
  edgeRestX: number;
  edgeRestY: number;
  /** Dragged group bounds in board coordinates and maximum right and bottom edges of stationary cards */
  group: { l: number; t: number; r: number; b: number };
  restR: number;
  restB: number;
  /** Last actual pointer direction (-1, 0 or 1) and reference coordinates */
  dirX: number;
  dirY: number;
  refX: number;
  refY: number;
  /** Edge zone entry time in ms (0 if absent) */
  edgeStart: number;
  /** Visible scroll area dimensions in pixels */
  viewW: number;
  viewH: number;
}

/** Card edges plus padding and last applied minimum board size in pixels */
let contentW = 0;
let contentH = 0;
let surfW = 0;
let surfH = 0;

let open = false;
let built = false;
let wired = false;
let ticket = 0;
/** Initial board load on panel open. Keyboard commands wait for it to target the correct board. */
let initialLoad: Promise<void> = Promise.resolve();
let summaries: BoardSummary[] = [];
let boardId = '';
/** ID of the board rendered with its contents, or '' while loading or on failure. */
let loadedBoardId = '';
/** Board selected by activate for this opening, cleared to '' on close. panels-state reads this because boardId persists for reopening. */
let chosenBoardId = '';
const views = new Map<string, View>();
const viewOf = new WeakMap<Element, View>();
let selected: string[] = [];
/** Card IDs with resize handles and sequence numbers */
const decorated = new Set<string>();
let io: IntersectionObserver | null = null;
let unsubscribe: (() => void) | null = null;
let unsubscribeInput: (() => void) | null = null;
let gesture: Gesture | null = null;
let syncTimer = 0;
let syncBoardNeeded = false;
let syncListNeeded = false;
let syncAfterGesture = false;
const placementQueue: PlacementJob[] = [];
let placementBusy = false;
/** Unsaved text by card ID. Retain across DOM changes and panel closures until saved. */
const unsavedText = new Map<string, string>();
/** Board ID by unsaved card ID. Drop deleted boards' text on list refresh to bound the Map. */
const unsavedBoard = new Map<string, string>();
/** Device storage for text still unsaved at shutdown, carried into the next run */
const UNSAVED_KEY = 'lair.board.unsaved';
/** Track active text saves per card to prevent overlap. */
const textJobs = new Map<string, Promise<void>>();
let closeHooked = false;
/** Generate thumbnails sequentially, once per card per opening. */
const thumbQueue: string[] = [];
const thumbTried = new Set<string>();
let thumbBusy = false;
let thumbEpoch = 0;
let draggableCard: HTMLElement | null = null;
/** Ignore the next playback click if the last gesture actually dragged. */
let afterDrag = false;
let focusOnShow = false;
/** OS capture shortcut label fetched once per panel opening, permission banner and window list present only while open */
let shortcutHint = '';
/** Global recording shortcut label and whether window selection revealed a system picker (Wayland), which hides region recording */
let recordHint = '';
let systemWindowPicker = false;
/** Query Wayland on first open for synchronous menu access. Omit video entries until the answer arrives (null while pending). */
let recordSystemPicker: boolean | null = null;
let permBand: HTMLElement | null = null;
let picker: HTMLElement | null = null;
let pickerReturn: HTMLElement | null = null;
/** Active window list request ID (0 if none) prevents repeated clicks. On board switch stopWindowListing immediately clears its indicator and lock. */
let windowListing = 0;
/** True during local recordClip or recording window selection via captureWindow(true). Press the same key again to stop recording. */
let recordRunning = false;
let windowListSeq = 0;
let stopWindowListing: (() => void) | null = null;

let panel: HTMLElement;
let tabsHost: HTMLElement;
let scroll: HTMLElement;
let surface: HTMLElement;
let emptyEl: HTMLElement;
let selectedEl: HTMLElement;

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---- Pure helpers ----

const snap = (value: number) => Math.round(value / GRID) * GRID;
const isEditable = (target: EventTarget | null) => target instanceof HTMLElement && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable);

function closeMenuIn(host: HTMLElement) {
  closeContextMenuIn(host);
}

/** Reason editing is unavailable, or undefined. */
function writeBlock(): string | undefined {
  if (!boardId) return t('board.blocked.readOnly');
  if (!inputOpen()) return inputBlockReason() || t('board.blocked.readOnly');
  return undefined;
}

function fail(kind: 'read' | 'write' | 'add' | 'attach' | 'capture' | 'list', reason: unknown) {
  const text = messageOf(reason);
  const message = kind === 'read' ? t('board.error.read', { reason: text })
    : kind === 'write' ? t('board.error.write', { reason: text })
      : kind === 'add' ? t('board.error.add', { reason: text })
        : kind === 'attach' ? t('board.error.attach', { reason: text })
          : kind === 'capture' ? t('board.error.capture', { reason: text })
            : t('board.error.list', { reason: text });
  toast(message, 5000);
}

function summary(id: string): BoardSummary | undefined {
  return summaries.find(item => item.id === id);
}

function setCount(id: string, count: number) {
  const item = summary(id);
  if (!item) return;
  item.cardCount = Math.max(0, count);
  const tab = tabsHost?.querySelector<HTMLElement>(`.bd-tab[data-board-id="${CSS.escape(id)}"]`);
  const label = tab?.querySelector<HTMLElement>('.bd-tab-count');
  if (tab && label) { label.textContent = String(item.cardCount); tab.title = t('board.tab.title', { name: item.name, n: item.cardCount }); }
}

// ---- Card DOM ----

function place(view: View, x: number, y: number) {
  view.el.style.transform = `translate(${x}px,${y}px)`;
}

function size(view: View, w: number, h: number) {
  view.el.style.width = `${w}px`;
  view.el.style.height = `${h}px`;
}

function createCard(card: BoardCard): View {
  const root = document.createElement('div');
  root.className = `bd-card bd-card-${card.kind}`;
  root.dataset.cardId = card.id;
  root.style.zIndex = String(card.z);
  root.tabIndex = -1;
  // Show text left unsaved before closing and retry via renderCards.
  const pending = card.kind === 'text' ? unsavedText.get(card.id) : undefined;
  const restored = pending !== undefined && pending !== card.text;
  const view: View = {
    card: restored ? { ...card, text: pending } : card, el: root, img: null, body: null, src: '', fellBack: false, editing: false,
    timer: 0, running: false, job: null, dirty: restored ? pending : null, saved: card.text, remote: null, order: null, visible: false,
  };
  if (card.kind === 'image' || card.kind === 'video') {
    const img = document.createElement('img');
    img.className = 'bd-img';
    img.decoding = 'async';
    // Prevent canvas taint when drawing drag thumbnails.
    img.crossOrigin = 'anonymous';
    img.draggable = false;
    img.alt = card.kind === 'video' ? t('board.card.video') : t('board.card.image');
    img.addEventListener('error', () => onImageError(view));
    root.append(img);
    view.img = img;
    // Video cards show a play button and duration badge. Fetch video only on click.
    if (card.kind === 'video') root.append(...clipChrome(card));
    else if (window.lair.startBoardDrag) {
      const handle = document.createElement('span');
      handle.className = 'bd-drag-handle';
      handle.draggable = true;
      handle.title = t('board.card.dragHandle');
      handle.innerHTML = icon('export', 14);
      // On press, prepare originals for the selection or this card if unselected.
      handle.addEventListener('pointerdown', () => prepareDrag(selected.includes(card.id) ? selected : [card.id]));
      root.append(handle);
    }
  } else {
    const body = document.createElement('div');
    body.className = 'bd-text';
    body.textContent = view.card.text;
    root.append(body);
    view.body = body;
  }
  size(view, card.w, card.h);
  place(view, card.x, card.y);
  viewOf.set(root, view);
  return view;
}

/** Use the original only when scaled card width exceeds thumbnail width. */
function wantedSource(view: View): 'thumb' | 'original' {
  const { card } = view;
  // Always display the poster (thumb) for video, with no original fallback.
  if (card.kind === 'video') return 'thumb';
  if (!card.hasThumb || view.fellBack) return 'original';
  return card.w * (window.devicePixelRatio || 1) > ORIGINAL_WIDTH_PX ? 'original' : 'thumb';
}

function attachSrc(view: View) {
  if (!view.img) return;
  const want = wantedSource(view);
  if (view.src === want) return;
  view.src = want;
  view.el.classList.remove('is-poster-failed');
  view.img.src = window.lair.boardImageUrl(view.card.id, view.card.version, want);
}

function detachSrc(view: View) {
  if (!view.img || !view.src) return;
  view.src = '';
  view.img.removeAttribute('src');
}

function onImageError(view: View) {
  // Use a placeholder for videos without posters. Never fall back to the original image.
  if (view.card.kind === 'video') { view.el.classList.add('is-poster-failed'); return; }
  // Switch once to the original URL for missing thumbnails or a 404.
  if (view.src !== 'thumb') return;
  view.fellBack = true;
  view.src = '';
  attachSrc(view);
}

function observe(view: View) {
  if (view.card.kind !== 'text') io?.observe(view.el);
}

function unobserve(view: View) {
  if (view.card.kind === 'text') return;
  io?.unobserve(view.el);
  detachSrc(view);
}

function makeObserver() {
  io = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const view = viewOf.get(entry.target);
      if (!view) continue;
      view.visible = entry.isIntersecting;
      if (entry.isIntersecting) { attachSrc(view); wantThumb(view); } else detachSrc(view);
    }
  }, { root: scroll, rootMargin: '100% 100% 100% 100%' });
}

// ---- Generate missing thumbnails for visible image cards, one at a time across the board ----

function wantThumb(view: View) {
  const { card } = view;
  // Skip generation in read-only mode or during reconnection because saves would be rejected.
  if (card.kind !== 'image' || card.hasThumb || !window.lair.setBoardThumb || writeBlock()) return;
  // Avoid duplicating post-capture work. On failure, requeue when visible later.
  if (captureThumbPending.has(card.id)) return;
  // Use originals directly for images smaller than thumbnails.
  if (Math.max(card.pxW, card.pxH) <= BOARD_THUMB_SIDE || thumbTried.has(card.id)) return;
  thumbTried.add(card.id);
  thumbQueue.push(card.id);
  void pumpThumbs();
}

function dropThumbQueue() {
  thumbQueue.length = 0;
  thumbTried.clear();
}

async function pumpThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  const epoch = thumbEpoch;
  try {
    while (epoch === thumbEpoch) {
      // Clear the queue and stop if writes become blocked by read-only mode or reconnection. Requeue on visibility once writable.
      if (writeBlock()) { dropThumbQueue(); break; }
      const id = thumbQueue.shift();
      if (!id) break;
      const view = views.get(id);
      // Leaving the viewport while queued is harmless. Requeue on reentry.
      if (!view || view.card.hasThumb) { thumbTried.delete(id); continue; }
      if (!view.visible || !view.img || !view.src) { thumbTried.delete(id); continue; }
      const { card } = view;
      try {
        // Reuse the original loaded by the display <img>. Wait for decoding and skip changed items.
        try { await view.img.decode(); } catch (error) {
          // Requeue requests canceled on viewport exit when visible again, immediately if already back.
          if (epoch === thumbEpoch && !(view.img.complete && !view.img.naturalWidth && view.src)) { thumbTried.delete(id); wantThumb(view); continue; }
          throw error;
        }
        if (epoch !== thumbEpoch) break;
        const now = views.get(id);
        if (!now || now.card.hasThumb || !now.visible || now.card.version !== card.version) { thumbTried.delete(id); continue; }
        if (writeBlock()) { dropThumbQueue(); break; }
        const bytes = await thumbFromOriginal(view.img, card.pxW, card.pxH);
        if (epoch !== thumbEpoch) break;
        if (writeBlock()) { dropThumbQueue(); break; }
        const saved = await window.lair.setBoardThumb!(card.id, card.version, bytes);
        if (epoch !== thumbEpoch) break;
        applyThumb(saved);
      } catch { /* Do not retry this card during this opening */ }
    }
  } finally {
    thumbBusy = false;
    if (thumbQueue.length) void pumpThumbs();
  }
}

/** Update card data with the thumbnail. Keep any attached original until the next attachment. */
function applyThumb(saved: BoardCard) {
  const view = views.get(saved.id);
  if (!view || saved.version !== view.card.version || !saved.hasThumb) return;
  view.card.hasThumb = true;
  view.card.rev = Math.max(view.card.rev, saved.rev);
}

function fitSurface() {
  let right = 0;
  let bottom = 0;
  for (const view of views.values()) {
    right = Math.max(right, view.card.x + view.card.w);
    bottom = Math.max(bottom, view.card.y + view.card.h);
  }
  contentW = right + BOARD_PAD;
  contentH = bottom + BOARD_PAD;
  keepView();
  emptyEl.classList.toggle('hidden', views.size > 0);
}

function sizeSurface(w: number, h: number) {
  if (w !== surfW) { surfW = w; surface.style.minWidth = `max(100%, ${w}px)`; }
  if (h !== surfH) { surfH = h; surface.style.minHeight = `max(100%, ${h}px)`; }
}

/** Always include both content and viewport in board bounds so shrinking cannot clamp the browser scroll position. */
function keepView() {
  sizeSurface(Math.max(contentW, scroll.scrollLeft + scroll.clientWidth), Math.max(contentH, scroll.scrollTop + scroll.clientHeight));
}

/** Insert all card nodes without images in one fragment. */
function renderCards(cards: BoardCard[]) {
  closeMenuIn(surface);
  io?.disconnect();
  // On board change, dismiss inline playback and enlarged views, detaching video URLs to cancel downloads.
  stopInlineClip();
  closeClipViewer();
  for (const view of views.values()) detachSrc(view);
  views.clear();
  selected = [];
  preparedDrag = '';
  const fragment = document.createDocumentFragment();
  for (const card of cards) {
    const view = createCard(card);
    views.set(card.id, view);
    fragment.append(view.el);
  }
  surface.replaceChildren(fragment, emptyEl);
  for (const view of views.values()) {
    observe(view);
    if (view.dirty !== null) void flushText(view);
  }
  fitSurface();
  paintSelection();
}

function insertCard(card: BoardCard) {
  if (card.boardId !== boardId || views.has(card.id)) return;
  const view = createCard(card);
  views.set(card.id, view);
  surface.append(view.el);
  observe(view);
  fitSurface();
  setCount(boardId, views.size);
}

function removeView(id: string) {
  const view = views.get(id);
  if (!view) return;
  window.clearTimeout(view.timer);
  stopInlineClip(id);
  closeClipViewer(id);
  unobserve(view);
  view.el.remove();
  views.delete(id);
  const at = selected.indexOf(id);
  if (at >= 0) selected.splice(at, 1);
}

/** Update one card from the server. Preserve text being edited or saved and buffer remote text in view.remote. */
function applyCard(view: View, card: BoardCard) {
  const old = view.card;
  const versionChanged = card.version !== old.version || card.hasThumb !== old.hasThumb;
  const keepText = view.editing || view.dirty !== null || view.running;
  view.card = keepText ? { ...card, text: old.text } : card;
  // During saves, buffer even matches with saved because it will change soon. Compare against the save response rev.
  view.remote = keepText && (view.running || card.text !== view.saved) ? { text: card.text, rev: card.rev } : null;
  view.el.style.zIndex = String(card.z);
  size(view, card.w, card.h);
  place(view, card.x, card.y);
  if (view.body && !keepText && view.body.textContent !== card.text) { view.body.textContent = card.text; view.saved = card.text; }
  if (versionChanged && view.img) {
    const was = view.src;
    view.fellBack = false;
    view.src = '';
    if (was) attachSrc(view);
  }
}

// ---- Selection ----

function decorate(view: View) {
  decorated.add(view.card.id);
  if (view.order) return;
  view.el.classList.add('is-selected');
  const order = document.createElement('span');
  order.className = 'bd-order';
  view.el.append(order);
  view.order = order;
  for (const dir of ['nw', 'ne', 'sw', 'se'] as Dir[]) {
    const handle = document.createElement('span');
    handle.className = `bd-rz bd-rz-${dir}`;
    handle.dataset.dir = dir;
    view.el.append(handle);
  }
}

function undecorate(view: View) {
  if (!view.order) return;
  view.el.classList.remove('is-selected');
  view.el.querySelectorAll('.bd-order, .bd-rz').forEach(node => node.remove());
  view.order = null;
}

function paintSelection() {
  const many = selected.length > 1;
  selected.forEach((id, index) => {
    const view = views.get(id);
    if (!view) return;
    decorate(view);
    const text = many ? String(index + 1) : '';
    if (view.order && view.order.textContent !== text) {
      view.order.textContent = text;
      view.order.title = many ? t('board.card.order', { n: index + 1 }) : '';
    }
    if (view.order) view.order.hidden = !many;
  });
  // Scan only decorated cards, avoiding a full board scan.
  const keep = new Set(selected);
  for (const id of decorated) {
    if (keep.has(id)) continue;
    decorated.delete(id);
    const view = views.get(id);
    if (view) undecorate(view);
  }
  selectedEl.textContent = selected.length ? t('board.selected', { n: selected.length }) : '';
  selectedEl.classList.toggle('hidden', !selected.length);
}

function setSelection(ids: string[]) {
  const next = ids.filter(id => views.has(id));
  if (next.length === selected.length && next.every((id, index) => id === selected[index])) return;
  selected = next;
  paintSelection();
  if (!selected.length) preparedDrag = '';
  // Call once on confirmation (pointerup), never during marquee selection.
  else if (gesture?.kind !== 'marquee') prepareDrag(selected);
}

/** Last group submitted for drag preparation. Skip repeat requests for the same group. */
let preparedDrag = '';
/**
 * Connected windows with boardPrepareDrag prefetch selected image originals locally before dragging, without waiting or redrawing.
 * Only items ready at drag start can be dragged.
 */
function prepareDrag(ids: readonly string[]) {
  if (!window.lair.boardPrepareDrag) return;
  const items = ids.map(id => views.get(id)?.card).filter((card): card is BoardCard => Boolean(card) && card!.kind === 'image')
    .slice(0, BOARD_MAX_CARDS).map(card => ({ cardId: card.id, version: card.version }));
  const key = items.map(item => `${item.cardId}/${item.version}`).join(',');
  if (!items.length || key === preparedDrag) return;
  preparedDrag = key;
  // Clear on incomplete preparation or failure so the same group can retry.
  void window.lair.boardPrepareDrag(items).then(done => { if (done !== true && preparedDrag === key) preparedDrag = ''; }, () => { if (preparedDrag === key) preparedDrag = ''; });
}

function toggleSelection(id: string) {
  setSelection(selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id]);
}

// ---- Position saves ----

function applyConflicts(cards: BoardCard[]) {
  for (const card of cards) {
    const view = views.get(card.id);
    if (view) applyCard(view, card);
  }
  if (cards.length) { fitSurface(); toast(t('board.toast.conflict'), 4000); }
}

/**
 * Queue changed cards in batches with board ID, positions and rev frozen at drop time. Send sequentially even across board switches and panel closure.
 * Propagate the response rev to subsequent queued entries for the same card.
 */
function commitPlacements(ids: string[]) {
  const target = boardId;
  if (!ids.length || !target) return;
  const cards: BoardPlacement[] = [];
  for (const id of ids) {
    const view = views.get(id);
    if (view) cards.push({ id, x: view.card.x, y: view.card.y, w: view.card.w, h: view.card.h, z: view.card.z, rev: view.card.rev });
  }
  if (!cards.length) return;
  placementQueue.push({ boardId: target, cards });
  void pumpPlacements();
}

async function pumpPlacements() {
  if (placementBusy) return;
  placementBusy = true;
  try {
    for (let job = placementQueue.shift(); job; job = placementQueue.shift()) {
      try {
        const result = await window.lair.moveBoardCards(job.boardId, job.cards);
        const here = open && job.boardId === boardId;
        for (const applied of result.applied) {
          for (const later of placementQueue) {
            if (later.boardId !== job.boardId) continue;
            for (const item of later.cards) if (item.id === applied.id) item.rev = applied.rev;
          }
          const view = here ? views.get(applied.id) : undefined;
          if (view) view.card.rev = applied.rev;
        }
        if (here) applyConflicts(result.conflicts);
      } catch (reason) { fail('write',reason); }
    }
  } finally { placementBusy = false; }
}

// ---- Drag and selection events ----

function surfaceOrigin(): { x: number; y: number } {
  const rect = surface.getBoundingClientRect();
  return { x: rect.left, y: rect.top };
}

function newGesture(kind: Gesture['kind'], event: PointerEvent): Gesture {
  const origin = surfaceOrigin();
  return {
    kind, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: origin.x, originY: origin.y,
    clientX: event.clientX, clientY: event.clientY, shift: event.shiftKey, active: false, ids: [], base: new Map(), frame: 0,
    clickId: null, lazyCapture: false, offLazy: null, hosts: [], inputRect: null, panelRect: null, wrapper: null, drop: null, ghost: null, ghostText: '', onResize: null, dir: 'se', ratio: 1,
    rects: [], additive: false, keep: [], box: null, hit: new Set(),
    scrollX: 0, scrollY: 0, scrollRect: null, edgeFrame: 0, edgeTime: 0, edgeRestX: 0, edgeRestY: 0,
    group: { l: 0, t: 0, r: 0, b: 0 }, restR: 0, restB: 0, dirX: 0, dirY: 0, refX: 0, refY: 0, edgeStart: 0, viewW: 0, viewH: 0,
  };
}

function baseOf(ids: string[]): Map<string, Rect> {
  const base = new Map<string, Rect>();
  for (const id of ids) {
    const view = views.get(id);
    if (view) base.set(id, { x: view.card.x, y: view.card.y, w: view.card.w, h: view.card.h });
  }
  return base;
}

/** Last pressed card ID identifies the card even when pointer capture retargets double-clicks to the surface. */
let lastDownId: string | null = null;

/** On a locked board, explain once when movement while pressed exceeds DRAG_SLOP. Stay silent on clicks. Stop watching on release, cancellation or notification. */
function noteBlockedDrag(down: PointerEvent) {
  const reason = writeBlock();
  if (!reason) return;
  const release = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', stop);
    window.removeEventListener('pointercancel', stop);
  };
  const stop = (event: PointerEvent) => { if (event.pointerId === down.pointerId) release(); };
  const move = (event: PointerEvent) => {
    if (event.pointerId !== down.pointerId || Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < DRAG_SLOP) return;
    release();
    toast(reason, 4000);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', stop);
  window.addEventListener('pointercancel', stop);
}

function onPointerDown(event: PointerEvent) {
  lastDownId = null;
  afterDrag = false;
  if (event.button !== 0 || gesture) return;
  // Treat Ctrl+click on Mac as right-click. Leave selection unchanged for the menu provider.
  if (event.ctrlKey && /Mac/i.test(navigator.platform)) return;
  const target = event.target as Element;
  if (isEditable(target)) return;
  if (target.closest('.bd-drag-handle')) return;
  surface.focus({ preventScroll: true });
  const cardEl = target.closest<HTMLElement>('.bd-card');
  const view = cardEl ? viewOf.get(cardEl) : undefined;
  const additive = event.shiftKey || event.metaKey || event.ctrlKey;
  if (view && cardEl) {
    // On Play, select the card and track motion only. Capture beyond the threshold so a stationary release still clicks Play.
    if (view.card.kind === 'video' && target.closest('.bd-clip-play') && !additive) {
      if (!selected.includes(view.card.id)) setSelection([view.card.id]);
      cardEl.focus({ preventScroll: true });
      if (writeBlock()) return;
      const pg = newGesture('move', event);
      pg.ids = [...selected];
      pg.base = baseOf(pg.ids);
      pg.lazyCapture = true;
      gesture = pg;
      // Temporarily listen on document for initial movement or release outside the board. Remove all listeners on capture or gesture end.
      const detach = () => {
        document.removeEventListener('pointermove', lazyMove);
        document.removeEventListener('pointerup', lazyEnd);
        document.removeEventListener('pointercancel', lazyEnd);
      };
      const lazyMove = (move: PointerEvent) => {
        if (gesture !== pg) { detach(); return; }
        onPointerMove(move);
        if (pg.active || gesture !== pg) detach();
      };
      const lazyEnd = (end: PointerEvent) => {
        if (gesture === pg && end.pointerId === pg.pointerId) onPointerUp(end);
        if (gesture !== pg) detach();
      };
      pg.offLazy = detach;
      document.addEventListener('pointermove', lazyMove);
      document.addEventListener('pointerup', lazyEnd);
      document.addEventListener('pointercancel', lazyEnd);
      return;
    }
    if (!target.closest('.bd-rz')) lastDownId = view.card.id;
    // Alt (Option) dragging an image exports it to another app via HTML dragstart.
    if (event.altKey && view.card.kind === 'image' && window.lair.startBoardDrag) {
      cardEl.draggable = true;
      draggableCard = cardEl;
      // Prepare selected cards here because previous preparation may have failed and onDragStart skips them.
      prepareDrag(selected.includes(view.card.id) ? selected : [view.card.id]);
      return;
    }
    const handle = target.closest<HTMLElement>('.bd-rz');
    if (handle && view.order) {
      if (writeBlock()) { noteBlockedDrag(event); return; }
      const g = newGesture('resize', event);
      g.dir = handle.dataset.dir as Dir;
      g.ids = [view.card.id];
      g.base = baseOf(g.ids);
      g.ratio = view.card.w / Math.max(1, view.card.h);
      begin(g, event);
      return;
    }
    let clickId: string | null = null;
    if (additive) toggleSelection(view.card.id);
    else if (!selected.includes(view.card.id)) setSelection([view.card.id]);
    else if (selected.length > 1) clickId = view.card.id;
    if (!selected.includes(view.card.id)) return;
    // Focus the last pressed card so Shift+F10 opens its context menu.
    cardEl.focus({ preventScroll: true });
    if (writeBlock()) { noteBlockedDrag(event); return; }
    const g = newGesture('move', event);
    g.ids = [...selected];
    g.base = baseOf(g.ids);
    g.clickId = clickId;
    begin(g, event);
    return;
  }
  // Start marquee selection on empty space
  const g = newGesture('marquee', event);
  g.additive = additive;
  g.keep = additive ? [...selected] : [];
  if (!additive) setSelection([]);
  g.rects = [...views.values()].map(item => ({ id: item.card.id, x: item.card.x, y: item.card.y, w: item.card.w, h: item.card.h }));
  begin(g, event);
}

function begin(g: Gesture, event: PointerEvent) {
  gesture = g;
  try { surface.setPointerCapture(event.pointerId); } catch { /* Pointer already ended */ }
}

function onPointerMove(event: PointerEvent) {
  const g = gesture;
  if (!g || event.pointerId !== g.pointerId) return;
  g.clientX = event.clientX;
  g.clientY = event.clientY;
  g.shift = event.shiftKey;
  if (!g.active) {
    if (Math.hypot(g.clientX - g.startX, g.clientY - g.startY) < DRAG_SLOP) return;
    g.active = true;
    // Capture Play gestures now so subsequent clicks reach surface without starting playback.
    if (g.lazyCapture) { try { surface.setPointerCapture(g.pointerId); } catch { /* Pointer already ended */ } }
    if (g.kind === 'move') {
      // Read drop bounds only at drag start, window resize and drop.
      g.scrollX = scroll.scrollLeft;
      g.scrollY = scroll.scrollTop;
      let gl = Infinity, gt = Infinity, gr = -Infinity, gb = -Infinity;
      for (const base of g.base.values()) {
        gl = Math.min(gl, base.x);
        gt = Math.min(gt, base.y);
        gr = Math.max(gr, base.x + base.w);
        gb = Math.max(gb, base.y + base.h);
      }
      if (g.base.size) g.group = { l: gl, t: gt, r: gr, b: gb };
      g.restR = 0;
      g.restB = 0;
      for (const [id, view] of views) {
        if (g.base.has(id)) continue;
        g.restR = Math.max(g.restR, view.card.x + view.card.w);
        g.restB = Math.max(g.restB, view.card.y + view.card.h);
      }
      g.refX = g.clientX;
      g.refY = g.clientY;
      readDropZones(g);
      g.onResize = () => readDropZones(g);
      window.addEventListener('resize', g.onResize);
      surface.classList.add('is-dragging');
      for (const id of g.ids) views.get(id)?.el.classList.add('is-moving');
    } else if (g.kind === 'marquee') {
      const box = document.createElement('div');
      box.className = 'bd-marquee';
      surface.append(box);
      g.box = box;
    } else {
      for (const id of g.ids) views.get(id)?.el.classList.add('is-moving');
    }
  }
  if (g.kind === 'move' && g.active) {
    // Only actual pointer motion changes direction. Ignore auto-scroll.
    if (g.clientX - g.refX >= EDGE_DIR_SLOP) { g.dirX = 1; g.refX = g.clientX; }
    else if (g.clientX - g.refX <= -EDGE_DIR_SLOP) { g.dirX = -1; g.refX = g.clientX; }
    if (g.clientY - g.refY >= EDGE_DIR_SLOP) { g.dirY = 1; g.refY = g.clientY; }
    else if (g.clientY - g.refY <= -EDGE_DIR_SLOP) { g.dirY = -1; g.refY = g.clientY; }
  }
  if (!g.frame) g.frame = requestAnimationFrame(() => paintGesture(g));
}

/** Read visible pane hosts, input and board panel bounds only at drag start, mid-drag resize and drop. */
function readDropZones(g: Gesture) {
  g.hosts = [];
  document.querySelectorAll<HTMLElement>('.pane-host[data-pane-id]').forEach(el => {
    if (peekPane ? el.dataset.paneId !== peekPane.id : el.closest('.set-peek-layer')) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && el.dataset.paneId) g.hosts.push({ paneId: el.dataset.paneId, el, rect });
  });
  const area = document.getElementById('input-area');
  g.inputRect = area ? area.getBoundingClientRect() : null;
  const prompt = document.getElementById('prompt-input');
  g.wrapper = prompt?.closest<HTMLElement>('.input-wrapper') ?? prompt;
  g.panelRect = panel.getBoundingClientRect();
  g.scrollRect = scroll.getBoundingClientRect();
  g.viewW = scroll.clientWidth;
  g.viewH = scroll.clientHeight;
}

/** Card displacement combines cursor movement and board scrolling during the drag. */
function dragDelta(g: Gesture): { dx: number; dy: number } {
  const { scrollLeft, scrollTop } = scroll;
  const stayX = scrollLeft - g.scrollX; // Value preserving the initial screen position
  const stayY = scrollTop - g.scrollY;
  let dx = g.clientX - g.startX + stayX;
  let dy = g.clientY - g.startY + stayY;
  // Hold cards at all four pane edges if scrolling lags. stayX and stayY prevent jumps for cards initially protruding beyond the pane.
  if (g.group.r - g.group.l < g.viewW) {
    dx = Math.min(dx, Math.max(scrollLeft + g.viewW - g.group.r, stayX));
    dx = Math.max(dx, Math.min(scrollLeft - g.group.l, stayX));
  }
  if (g.group.b - g.group.t < g.viewH) {
    dy = Math.min(dy, Math.max(scrollTop + g.viewH - g.group.b, stayY));
    dy = Math.max(dy, Math.min(scrollTop - g.group.t, stayY));
  }
  // Even oversized groups must stay within the board origin.
  dx = Math.max(dx, -g.group.l);
  dy = Math.max(dy, -g.group.t);
  return { dx, dy };
}

function edgeSpeed(depth: number): number {
  const p = Math.min(Math.max(depth / EDGE_ZONE, 0), 1);
  return EDGE_MIN_SPEED + (EDGE_MAX_SPEED - EDGE_MIN_SPEED) * p * p;
}

/** Count dragged cards only at current positions and preserve the viewport to prevent jumps as the board grows or shrinks. */
function fitDragSurface(g: Gesture, extraX: number, extraY: number) {
  const { dx, dy } = dragDelta(g);
  const W = Math.ceil(Math.max(Math.max(g.restR, g.group.r + dx + extraX) + BOARD_PAD, scroll.scrollLeft + extraX + g.viewW) / 8) * 8;
  const H = Math.ceil(Math.max(Math.max(g.restB, g.group.b + dy + extraY) + BOARD_PAD, scroll.scrollTop + extraY + g.viewH) / 8) * 8;
  sizeSurface(W, H);
}

/** Signed edge speed in pixels per second using only cached g.scrollRect. Return zero over panes or input. */
function edgeStep(g: Gesture): { x: number; y: number } {
  const r = g.scrollRect;
  const none = { x: 0, y: 0 };
  if (!r || dropAt(g) !== null) return none;
  const { clientX: cx, clientY: cy, group } = g;
  const withinY = cy >= r.top && cy <= r.bottom;
  const withinX = cx >= r.left && cx <= r.right;
  // Group bounds on screen accounting for scrolling. Use cursor coordinates on oversized axes.
  const offX = cx - g.startX - g.scrollX;
  const offY = cy - g.startY - g.scrollY;
  const bigX = group.r - group.l >= r.width * 0.8;
  const bigY = group.b - group.t >= r.height * 0.8;
  const left = bigX ? cx : r.left + group.l + offX;
  const right = bigX ? cx : r.left + group.r + offX;
  const top = bigY ? cy : r.top + group.t + offY;
  const bottom = bigY ? cy : r.top + group.b + offY;
  let x = 0;
  let y = 0;
  if (g.dirX > 0 && withinY && right > r.right - EDGE_ZONE) x = edgeSpeed(right - (r.right - EDGE_ZONE));
  else if (g.dirX < 0 && withinX && withinY && left < r.left + EDGE_ZONE && scroll.scrollLeft > 0) x = -edgeSpeed(r.left + EDGE_ZONE - left);
  else if (g.dirX < 0 && withinX && withinY && scroll.scrollLeft > 0) {
    const { dx } = dragDelta(g);
    if (scroll.scrollLeft + g.viewW > Math.max(g.restR, g.group.r + dx) + BOARD_PAD) x = -EDGE_RETURN_SPEED;
  }
  if (g.dirY > 0 && withinX && bottom > r.bottom - EDGE_ZONE) y = edgeSpeed(bottom - (r.bottom - EDGE_ZONE));
  else if (g.dirY < 0 && withinX && withinY && top < r.top + EDGE_ZONE && scroll.scrollTop > 0) y = -edgeSpeed(r.top + EDGE_ZONE - top);
  else if (g.dirY < 0 && withinX && withinY && scroll.scrollTop > 0) {
    const { dy } = dragDelta(g);
    if (scroll.scrollTop + g.viewH > Math.max(g.restB, g.group.b + dy) + BOARD_PAD) y = -EDGE_RETURN_SPEED;
  }
  return { x, y };
}

function edgeTick(g: Gesture, now: number) {
  if (gesture !== g) return;
  const speed = edgeStep(g);
  if (!speed.x && !speed.y) { g.edgeFrame = 0; g.edgeTime = 0; g.edgeStart = 0; g.edgeRestX = 0; g.edgeRestY = 0; return; }
  // Stop when all dragged cards have been deleted.
  let alive = false;
  for (const id of g.base.keys()) if (views.has(id)) { alive = true; break; }
  if (!alive) { g.edgeFrame = 0; g.edgeTime = 0; g.edgeStart = 0; g.edgeRestX = 0; g.edgeRestY = 0; return; }
  if (!g.edgeStart) g.edgeStart = now;
  const ramp = Math.min(Math.max((now - g.edgeStart - EDGE_DELAY_MS) / EDGE_RAMP_MS, 0), 1);
  const dt = g.edgeTime ? Math.min(now - g.edgeTime, 50) : 0;
  g.edgeTime = now;
  let sx = speed.x * ramp;
  let sy = speed.y * ramp;
  // Scale both diagonal components equally if combined speed exceeds the maximum.
  const mag = Math.hypot(sx, sy);
  if (mag > EDGE_MAX_SPEED) { sx *= EDGE_MAX_SPEED / mag; sy *= EDGE_MAX_SPEED / mag; }
  const wantX = sx * dt / 1000 + g.edgeRestX;
  const wantY = sy * dt / 1000 + g.edgeRestY;
  const step = { x: Math.trunc(wantX), y: Math.trunc(wantY) };
  g.edgeRestX = wantX - step.x;
  g.edgeRestY = wantY - step.y;
  // Resize the board before scrolling to allow further movement.
  fitDragSurface(g, step.x, step.y);
  if (step.x) scroll.scrollLeft += step.x;
  if (step.y) scroll.scrollTop += step.y;
  if (g.frame) { cancelAnimationFrame(g.frame); g.frame = 0; }
  paintGesture(g);
  if (gesture === g) g.edgeFrame = requestAnimationFrame(time => edgeTick(g, time));
}

function inRect(rect: DOMRect | null, x: number, y: number): boolean {
  return Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
}

/** Use only cached rectangles. Over input target the focused pane ('input'), otherwise the pane under the cursor. */
function dropAt(g: Gesture): DropHost | 'input' | null {
  // In narrow windows the board covers conversation panes. Exclude coordinates inside the board from drop targets.
  if (inRect(g.panelRect, g.clientX, g.clientY)) return null;
  if (inRect(g.inputRect, g.clientX, g.clientY)) return 'input';
  return g.hosts.find(host => inRect(host.rect, g.clientX, g.clientY)) ?? null;
}

/** Move the highlight only on target changes. */
function setDrop(g: Gesture, drop: DropHost | 'input' | null) {
  if (drop === g.drop) return;
  clearDrop(g);
  g.drop = drop;
  if (drop === 'input') {
    if (g.wrapper) { g.wrapper.classList.add('board-drop-ok'); g.wrapper.dataset.boardDrop = t('board.drop.toChat'); }
  } else if (drop) drop.el.classList.add('board-drop-ok');
}

function clearDrop(g: Gesture) {
  if (g.drop && g.drop !== 'input') g.drop.el.classList.remove('board-drop-ok');
  if (g.wrapper) { g.wrapper.classList.remove('board-drop-ok'); delete g.wrapper.dataset.boardDrop; }
  g.drop = null;
}

/** Show a ghost beside the cursor outside the board panel. Position with transform and update text only on change. */
function paintGhost(g: Gesture, over: boolean) {
  if (inRect(g.panelRect, g.clientX, g.clientY)) {
    if (g.ghost && g.ghost.style.display !== 'none') g.ghost.style.display = 'none';
    return;
  }
  if (!g.ghost) {
    g.ghost = document.createElement('div');
    g.ghost.className = 'bd-drag-ghost';
    document.body.append(g.ghost);
  }
  if (g.ghost.style.display === 'none') g.ghost.style.display = '';
  const text = over ? t('board.drop.toChat') : t('board.drag.ghost', { n: g.ids.length });
  if (text !== g.ghostText) {
    g.ghostText = text;
    g.ghost.textContent = text;
  }
  g.ghost.classList.toggle('is-over', over);
  g.ghost.style.transform = `translate(${g.clientX + 14}px, ${g.clientY + 14}px)`;
}

function paintGesture(g: Gesture) {
  g.frame = 0;
  if (gesture !== g || !g.active) return;
  const dx = g.clientX - g.startX;
  const dy = g.clientY - g.startY;
  if (g.kind === 'move') {
    const move = dragDelta(g);
    for (const [id, base] of g.base) {
      const view = views.get(id);
      if (view) place(view, base.x + move.dx, base.y + move.dy);
    }
    fitDragSurface(g, 0, 0);
    const drop = dropAt(g);
    setDrop(g, drop);
    paintGhost(g, drop !== null);
    if (!g.edgeFrame) {
      const step = edgeStep(g);
      if (step.x || step.y) g.edgeFrame = requestAnimationFrame(time => edgeTick(g, time));
    }
  } else if (g.kind === 'resize') {
    const id = g.ids[0];
    const view = views.get(id);
    const base = g.base.get(id);
    if (!view || !base) return;
    const next = resizedRect(base, g.dir, dx, dy, g.shift && view.card.kind === 'image' ? g.ratio : 0);
    size(view, next.w, next.h);
    place(view, next.x, next.y);
  } else if (g.box) {
    const x = Math.min(g.startX, g.clientX) - g.originX;
    const y = Math.min(g.startY, g.clientY) - g.originY;
    const w = Math.abs(g.clientX - g.startX);
    const h = Math.abs(g.clientY - g.startY);
    g.box.style.transform = `translate(${x}px,${y}px)`;
    g.box.style.width = `${w}px`;
    g.box.style.height = `${h}px`;
    // Test intersections against in-memory card rectangles without reading the DOM.
    const hit = new Set<string>();
    for (const rect of g.rects) if (rect.x < x + w && rect.x + rect.w > x && rect.y < y + h && rect.y + rect.h > y) hit.add(rect.id);
    let same = hit.size === g.hit.size;
    if (same) for (const id of hit) if (!g.hit.has(id)) { same = false; break; }
    if (!same) {
      g.hit = hit;
      const ordered = readingOrder(g.rects.filter(rect => hit.has(rect.id))).map(rect => rect.id);
      setSelection([...g.keep, ...ordered.filter(id => !g.keep.includes(id))]);
    }
  }
}

/** Adjust bounds by corner displacement, preserving aspect ratio when ratio is provided. */
function resizedRect(base: Rect, dir: Dir, dx: number, dy: number, ratio: number): Rect {
  const west = dir === 'nw' || dir === 'sw';
  const north = dir === 'nw' || dir === 'ne';
  let w = Math.max(MIN_W, base.w + (west ? -dx : dx));
  let h = Math.max(MIN_H, base.h + (north ? -dy : dy));
  if (ratio > 0) {
    // Derive the other dimension from the axis with greater movement.
    if (Math.abs(w - base.w) / base.w >= Math.abs(h - base.h) / base.h) h = Math.max(MIN_H, w / ratio); else w = Math.max(MIN_W, h * ratio);
  }
  return { x: west ? base.x + base.w - w : base.x, y: north ? base.y + base.h - h : base.y, w, h };
}

function endGesture(g: Gesture) {
  if (g.frame) { cancelAnimationFrame(g.frame); g.frame = 0; }
  if (g.edgeFrame) { cancelAnimationFrame(g.edgeFrame); g.edgeFrame = 0; }
  gesture = null;
  try { surface.releasePointerCapture(g.pointerId); } catch { /* Already released */ }
  surface.classList.remove('is-dragging');
  if (g.kind !== 'marquee') for (const id of g.ids) views.get(id)?.el.classList.remove('is-moving');
  g.box?.remove();
  clearDrop(g);
  g.ghost?.remove();
  g.ghost = null;
  if (g.onResize) { window.removeEventListener('resize', g.onResize); g.onResize = null; }
  if (g.offLazy) { g.offLazy(); g.offLazy = null; }
  if (syncAfterGesture) { syncAfterGesture = false; scheduleSync(); }
}

function onPointerUp(event: PointerEvent) {
  const g = gesture;
  if (!g || event.pointerId !== g.pointerId) return;
  afterDrag = g.active;
  g.clientX = event.clientX;
  g.clientY = event.clientY;
  const dx = g.clientX - g.startX;
  const dy = g.clientY - g.startY;
  // With a physical mouse Chromium may send lostpointercapture before pointerup. Treat buttons equal to zero as a drop.
  // Cancel only if capture is lost with a button down. The later pointerup finds no gesture and does nothing.
  const cancelled = event.type === 'pointercancel' || (event.type === 'lostpointercapture' && event.buttons !== 0);
  if (g.kind === 'move') {
    if (!g.active || cancelled) {
      restoreMoved(g);
      endGesture(g);
      if (!cancelled && g.clickId) setSelection([g.clickId]);
      return;
    }
    // Reread bounds at drop and use final coordinates instead of the last rAF sample.
    const moved = dragDelta(g);
    readDropZones(g);
    const drop = dropAt(g);
    endGesture(g);
    const pane = drop === 'input' ? focusedPane() : drop ? sessionPanes().find(item => item.id === drop.paneId) : undefined;
    if (pane) {
      restoreMoved(g);
      // Freeze the target from pane state before changing focus. Never reselect asynchronously. A new conversation pane must have focus for insertion.
      const target = draftTargetFor(pane);
      if (focusedPane().id !== pane.id) focusPane(pane);
      void sendToChat(g.ids, target);
      return;
    }
    const changed: string[] = [];
    for (const [id, base] of g.base) {
      const view = views.get(id);
      if (!view) continue;
      const x = Math.max(0, snap(base.x + moved.dx));
      const y = Math.max(0, snap(base.y + moved.dy));
      view.card.x = x;
      view.card.y = y;
      place(view, x, y);
      if (x !== base.x || y !== base.y) changed.push(id);
    }
    fitSurface();
    commitPlacements(changed);
  } else if (g.kind === 'resize') {
    const id = g.ids[0];
    const view = views.get(id);
    const base = g.base.get(id);
    const was = g.active;
    const shift = event.shiftKey;
    endGesture(g);
    if (!view || !base) return;
    if (!was || cancelled) { size(view, base.w, base.h); place(view, base.x, base.y); return; }
    const raw = resizedRect(base, g.dir, dx, dy, shift && view.card.kind === 'image' ? g.ratio : 0);
    const w = Math.max(MIN_W, snap(raw.w));
    const h = Math.max(MIN_H, snap(raw.h));
    // Snap to grid on drop. Keep the opposite corner fixed for top or left handles.
    const x = Math.max(0, g.dir === 'nw' || g.dir === 'sw' ? base.x + base.w - w : base.x);
    const y = Math.max(0, g.dir === 'nw' || g.dir === 'ne' ? base.y + base.h - h : base.y);
    view.card.x = x; view.card.y = y; view.card.w = w; view.card.h = h;
    size(view, w, h);
    place(view, x, y);
    if (view.img && view.src && view.src !== wantedSource(view)) attachSrc(view);
    fitSurface();
    if (w !== base.w || h !== base.h || x !== base.x || y !== base.y) commitPlacements([id]);
  } else {
    endGesture(g);
    if (g.kind === 'marquee') prepareDrag(selected);
  }
}

function restoreMoved(g: Gesture) {
  for (const [id, base] of g.base) {
    const view = views.get(id);
    if (view) place(view, base.x, base.y);
  }
  // Restore pre-drag board bounds and viewport after edge scrolling.
  if (g.kind === 'move' && g.active) { scroll.scrollLeft = g.scrollX; scroll.scrollTop = g.scrollY; }
  fitSurface();
}

function onDragStart(event: DragEvent) {
  const bridge = window.lair;
  const cardEl = (event.target as Element).closest<HTMLElement>('.bd-card');
  const view = cardEl ? viewOf.get(cardEl) : undefined;
  // Use HTML dragging only for export to other apps. Electron recommends calling startDrag inside dragstart.
  event.preventDefault();
  if (cardEl) { cardEl.draggable = false; draggableCard = null; }
  if (!view || !bridge.startBoardDrag || view.card.kind !== 'image') return;
  if (!selected.includes(view.card.id)) setSelection([view.card.id]);
  const items = selected.map(id => views.get(id)?.card).filter((card): card is BoardCard => Boolean(card) && card!.kind === 'image')
    .slice(0, BOARD_MAX_CARDS).map(card => ({ cardId: card.id, version: card.version }));
  if (items.length) bridge.startBoardDrag(items, dragIconOf(view));
}

let dragCanvas: HTMLCanvasElement | null = null;
// Build a small drag preview from loaded card images only. Return undefined for the default icon on failure.
function dragIconOf(view: View): string | undefined {
  const img = view.img;
  if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return undefined;
  try {
    const scale = Math.min(1, 80 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = dragCanvas ??= document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } catch { return undefined; }
}

function onDblClick(event: MouseEvent) {
  const target = event.target as Element;
  if (isEditable(target) || target.closest('.bd-rz, .bd-drag-handle, .bd-clip-play')) return;
  // Pointer capture targets the surface, so use the last pressed card.
  const cardEl = target.closest<HTMLElement>('.bd-card');
  const view = (lastDownId ? views.get(lastDownId) : undefined) ?? (cardEl ? viewOf.get(cardEl) : undefined);
  lastDownId = null;
  if (!view) return;
  if (view.card.kind === 'text') startEdit(view);
  else if (view.card.kind === 'video') openBoardClip(view.card.id, view.el);
  else openBoardImage(view.card.id, view.el);
}

/** Delegate Play clicks. Play inline and close any other card already playing. */
function onSurfaceClick(event: MouseEvent) {
  const dragged = afterDrag;
  afterDrag = false;
  // Ignore clicks following a drag. Keep keyboard clicks (detail 0).
  if (dragged && event.detail > 0) return;
  const button = (event.target as Element).closest('.bd-clip-play');
  if (!button) return;
  const cardEl = button.closest<HTMLElement>('.bd-card');
  const view = cardEl ? viewOf.get(cardEl) : undefined;
  if (!view || view.card.kind !== 'video' || !cardEl) return;
  toggleInlineClip(view.card, cardEl);
}

// ---- Editing and saving text cards ----

function startEdit(view: View) {
  if (view.editing || !view.body || writeBlock()) return;
  closeContextMenu();
  view.editing = true;
  view.el.classList.add('is-editing');
  const area = document.createElement('textarea');
  area.className = 'bd-textarea';
  area.value = view.card.text;
  area.maxLength = BOARD_TEXT_MAX_CHARS;
  area.placeholder = t('board.card.textPlaceholder');
  area.setAttribute('aria-label', t('board.card.text'));
  area.addEventListener('input', () => {
    view.card.text = area.value;
    view.dirty = area.value;
    unsavedText.set(view.card.id, area.value);
    unsavedBoard.set(view.card.id, view.card.boardId);
    window.clearTimeout(view.timer);
    view.timer = window.setTimeout(() => { void flushText(view); }, SAVE_DELAY_MS);
  });
  area.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !composingKey(event)) { event.preventDefault(); area.blur(); }
  });
  // Flush pending saves immediately on blur.
  area.addEventListener('blur', () => endEdit(view));
  view.body.replaceChildren(area);
  area.focus({ preventScroll: true });
  area.setSelectionRange(area.value.length, area.value.length);
}

function endEdit(view: View) {
  if (!view.editing) return;
  view.editing = false;
  view.el.classList.remove('is-editing');
  if (view.body) view.body.textContent = view.card.text;
  void flushText(view);
}

function adoptRemote(view: View, text: string) {
  view.card.text = text;
  view.saved = text;
  if (view.body) view.body.textContent = text;
  view.remote = null;
}

/** Allow one save per card at a time. Coalesce intervening edits into one subsequent save and skip identical text. */
function flushText(view: View): Promise<void> {
  window.clearTimeout(view.timer);
  if (view.running && view.job) return view.job;
  view.running = true;
  const id = view.card.id;
  const job = (async () => {
    // After reopening, wait for the previous save before the new card view sends another for the same card.
    const previous = textJobs.get(id);
    if (previous) await previous.catch(() => undefined);
    try {
      while (view.dirty !== null) {
        const text = view.dirty;
        view.dirty = null;
        if (text === (view.remote?.text ?? view.saved)) {
          // Skip text already on the server. If it matches buffered remote text, that becomes the saved text.
          view.saved = text;
          view.remote = null;
          if (unsavedText.get(id) === text) { unsavedText.delete(id); unsavedBoard.delete(id); }
          continue;
        }
        try {
          const saved = await window.lair.saveBoardText(id, text);
          view.saved = text;
          // Preserve the higher rev of a newer read received before the save response.
          view.card.rev = Math.max(view.card.rev, saved.rev);
          if (view.remote && view.remote.rev <= saved.rev) view.remote = null;
          if (unsavedText.get(id) === text) { unsavedText.delete(id); unsavedBoard.delete(id); }
        } catch (reason) {
          // Retry on next input or blur. Keep text in unsavedText.
          view.dirty ??= text;
          fail('write',reason);
          break;
        }
      }
    } finally {
      view.running = false; view.job = null;
      // Accept remote text buffered during saving only when no edits or unsaved changes remain.
      if (!view.editing && view.dirty === null && view.remote) adoptRemote(view, view.remote.text);
    }
  })();
  view.job = job;
  textJobs.set(id, job);
  void job.finally(() => { if (textJobs.get(id) === job) textJobs.delete(id); });
  return job;
}

/** On shutdown await scheduled and active saves. Retry unsent text once for cards absent after panel closure. */
async function settleTexts() {
  for (const view of views.values()) if (view.dirty !== null || view.editing) void flushText(view);
  await Promise.allSettled([...textJobs.values()]);
  const left = [...unsavedText].filter(([id]) => !textJobs.has(id));
  await Promise.allSettled(left.map(async ([id, text]) => {
    await window.lair.saveBoardText(id, text);
    if (unsavedText.get(id) === text) { unsavedText.delete(id); unsavedBoard.delete(id); }
  }));
  // Keep any remaining unsaved text on this device for retry next launch.
  try {
    if (unsavedText.size) localStorage.setItem(UNSAVED_KEY, JSON.stringify([...unsavedText].map(([id, text]) => [id, unsavedBoard.get(id) ?? '', text])));
    else localStorage.removeItem(UNSAVED_KEY);
  } catch { /* Storage unavailable */ }
}

/** Restore unsaved text from the previous run once on first open. renderCards retries when the card appears. */
function restoreUnsaved() {
  let raw: string | null = null;
  try { raw = localStorage.getItem(UNSAVED_KEY); localStorage.removeItem(UNSAVED_KEY); } catch { return; }
  if (!raw) return;
  try {
    const rows = JSON.parse(raw) as unknown;
    if (!Array.isArray(rows)) return;
    for (const row of rows.slice(0, BOARD_MAX_CARDS)) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1] !== 'string' || typeof row[2] !== 'string') continue;
      if (unsavedText.has(row[0])) continue;
      unsavedText.set(row[0], row[2].slice(0, BOARD_TEXT_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, ''));
      if (row[1]) unsavedBoard.set(row[0], row[1]);
    }
  } catch { /* Discard corrupt values */ }
}

/** Discard unsaved text for deleted boards missing from the current list. */
function pruneUnsaved() {
  if (!unsavedText.size) return;
  const live = new Set(summaries.map(item => item.id));
  for (const [id, board] of unsavedBoard) if (!live.has(board)) { unsavedText.delete(id); unsavedBoard.delete(id); }
}

// ---- Adding cards ----

function freeSpot(w: number, h: number): { x: number; y: number } {
  return freeBoardSpot([...views.values()].map(view => view.card), w, h, scroll.clientWidth - 24);
}

function cardLimitReached(): boolean {
  if (views.size < BOARD_MAX_CARDS) return false;
  toast(t('board.toast.cardLimit', { max: BOARD_MAX_CARDS }), 5000);
  return true;
}

/** Prevent duplicate text card additions from buttons or menus while one is in progress. */
const addTextBusy = createBusy(() => document.getElementById('board-add-text'));

async function addText(at?: { x: number; y: number }, text = '') {
  await addTextBusy.run(async () => {
    const block = writeBlock();
    if (block) { toast(block, 4000); return; }
    if (cardLimitReached()) return;
    const target = boardId;
    const spot = at ? { x: Math.max(0, snap(at.x)), y: Math.max(0, snap(at.y)) } : freeSpot(TEXT_W, TEXT_H);
    try {
      const card = await window.lair.addBoardText(target, { text, x: spot.x, y: spot.y, w: TEXT_W, h: TEXT_H });
      if (target !== boardId) return;
      insertCard(card);
      const view = views.get(card.id);
      if (view) { setSelection([card.id]); if (!text) startEdit(view); }
    } catch (reason) { fail('add',reason); }
  });
}

/** Guard paste, file drop and menu image additions against overlap and show a spinner on the board header image button. */
const imageBusy = createBusy(() => document.getElementById('board-capture'));

async function addImages(files: Blob[], source: 'paste' | 'file' | 'screen', at?: { x: number; y: number }) {
  await imageBusy.run(() => insertImages(files, source, at));
}

async function insertImages(files: Blob[], source: 'paste' | 'file' | 'screen', at?: { x: number; y: number }) {
  const block = writeBlock();
  if (block) { toast(block, 4000); return; }
  const target = boardId;
  let index = 0;
  for (const file of files) {
    if (target !== boardId) return;
    if (cardLimitReached()) return;
    const name = file instanceof File && file.name ? file.name : t('board.card.image');
    try {
      if (source === 'file' && file instanceof File && !ACCEPTED_IMAGE_TYPES.includes(file.type)) {
        // Keep text file contents and original paths for other disk files. Local paths are unavailable on the web.
        const readable = file.type.startsWith('text/') || /\.(txt|md|json|csv|log)$/i.test(name);
        const content = readable && file.size <= BOARD_TEXT_MAX_CHARS * 4 ? await file.text() : '';
        if (target !== boardId) return;
        const text = content && content.length <= BOARD_TEXT_MAX_CHARS ? content
          : remoteGuestWindow() ? '' : window.lair.terminal.filePaths([file])[0];
        if (!text) { toast(t('board.toast.notImage'), 4000); continue; }
        await addText(at && { x: at.x + index * PICK_GAP, y: at.y + index * PICK_GAP }, text);
        index += 1;
        continue;
      }
      const prepared = await prepareBoardImage(file);
      const w = Math.max(MIN_W, Math.min(prepared.pxW, IMAGE_START_W));
      const h = Math.max(MIN_H, Math.round(w * prepared.pxH / prepared.pxW));
      const spot = at ? { x: Math.max(0, snap(at.x + index * PICK_GAP)), y: Math.max(0, snap(at.y + index * PICK_GAP)) } : freeSpot(w, h);
      index += 1;
      const card = await window.lair.addBoardImage(target, {
        original: prepared.original, thumb: prepared.thumb, pxW: prepared.pxW, pxH: prepared.pxH, source, x: spot.x, y: spot.y, w, h,
      });
      if (target === boardId) insertCard(card);
    } catch (reason) {
      if (reason instanceof BoardImageError) toast(reason.reason === 'too-big' ? t('board.toast.tooBig', { name }) : t('board.error.decode'), 5000);
      else fail('add',reason);
    }
  }
}

async function pasteFromClipboard() {
  await imageBusy.run(async () => {
    const block = writeBlock();
    if (block) { toast(block, 4000); return; }
    let items: ClipboardItem[];
    try { items = await navigator.clipboard.read(); }
    catch { toast(t('board.toast.pasteDenied'), 5000); return; }
    const blobs: Blob[] = [];
    for (const item of items) {
      const type = item.types.find(candidate => ACCEPTED_IMAGE_TYPES.includes(candidate));
      if (type) blobs.push(await item.getType(type));
    }
    if (!blobs.length) { toast(t('board.toast.pasteHint'), 5000); return; }
    // Already inside the operation. Call the inner function directly to avoid the addImages overlap guard.
    await insertImages(blobs, 'paste');
  });
}

/** On the web, add the entire Lair view or a dragged region as an image. Offer recapture via screen sharing if parts render inaccurately. */
async function captureLairScreenToBoard(pick: boolean) {
  if (writeBlock() || cardLimitReached()) return;
  await imageBusy.run(async () => {
    const target = boardId;
    let region: LairRegion | undefined;
    if (pick) {
      toast(t('board.toast.lairPick'), 6000);
      const picked = await pickLairRegion();
      if (!picked) return;
      region = picked;
    }
    // Record capture dimensions to detect window resizing before the share click.
    const size = { w: window.innerWidth, h: window.innerHeight };
    const share = { label: t('board.toast.lairShare'), run: () => { void shareScreenToBoard(target, region, size); } };
    let result: { blob: Blob; missed: number };
    try { result = await captureLairScreen(region); }
    catch {
      if (canShareScreen()) toast(t('board.error.lairCapture'), 8000, undefined, share);
      else toast(t('board.error.lairCapture'), 5000);
      return;
    }
    if (target !== boardId) return;
    await insertImages([result.blob], 'screen');
    if (result.missed > 0 && canShareScreen()) {
      toast(t('board.toast.lairMissed'), 8000, undefined, share);
    }
  });
}

/** Insert one shared frame using activation from the notification button click. Use the full frame if window dimensions changed since capture. */
async function shareScreenToBoard(target: string, region?: LairRegion, size?: { w: number; h: number }) {
  if (target !== boardId || writeBlock() || cardLimitReached()) return;
  const sameSize = !size || (size.w === window.innerWidth && size.h === window.innerHeight);
  await imageBusy.run(async () => {
    let blob: Blob | null;
    try { blob = await captureByScreenShare(sameSize ? region : undefined); }
    catch { toast(t('board.error.lairCapture'), 5000); return; }
    if (blob && target === boardId) await insertImages([blob], 'screen');
  });
}

/** Open the browser via the header button path. setPanel alone leaves no panel state or visible tabs. Opening the sole right panel closes the board. */
async function openBrowserPanel() {
  openBrowserForBoard();
}

async function captureBrowser() {
  const bridge = window.lair;
  if (!bridge.boardCaptureBrowser || writeBlock()) return;
  if (cardLimitReached()) return;
  const target = boardId;
  const name = summary(target)?.name ?? '';
  try {
    await openBrowserPanel();
    const card = await bridge.boardCaptureBrowser(target);
    toast(t('board.toast.captured', { name }), 3000);
    // The board tracks visibility with module state open independently of app.panel.
    if (open && target === boardId) insertCard(card);
  } catch (reason) { fail('capture',reason); }
}

async function pickBrowserArea() {
  const bridge = window.lair;
  if (!bridge.boardPickBrowserArea || writeBlock()) return;
  if (cardLimitReached()) return;
  const target = boardId;
  const name = summary(target)?.name ?? '';
  // Open the browser for on-page drag selection. This closes the board because only one right panel can open.
  // The main process waits briefly for tab visibility before selection, then adds the selected image to this board.
  toast(t('board.toast.pickArea', { name }), 6000);
  try {
    await openBrowserPanel();
    await bridge.boardPickBrowserArea(target);
  } catch (reason) { fail('capture',reason); }
}

/** On the web, the connected computer captures the browser relay tab for this board. A change event supplies the card and the board panel closes. */
async function captureRelayBrowser() {
  if (writeBlock() || cardLimitReached()) return;
  const target = boardId;
  const name = summary(target)?.name ?? '';
  try {
    await openBrowserPanel();
    await captureRelayToBoard(target, name);
  } catch (reason) { fail('capture', reason); }
}

/** On the web, select a relay tab region for this board. The browser panel shows the notification after selection. */
async function pickRelayBrowserArea() {
  if (writeBlock() || cardLimitReached()) return;
  const target = boardId;
  const name = summary(target)?.name ?? '';
  try {
    await openBrowserPanel();
    await pickRelayAreaToBoard(target, name);
    toast(t('board.toast.pickArea', { name }), 6000);
  } catch (reason) { fail('capture', reason); }
}

// ---- OS capture ----

/** Close the window picker. Clear thumbnail URLs to free memory and remove list nodes and their handlers. */
function closePicker(restoreFocus = true) {
  if (!picker) return;
  for (const img of Array.from(picker.querySelectorAll('img'))) img.removeAttribute('src');
  picker.remove();
  picker = null;
  const back = pickerReturn;
  pickerReturn = null;
  if (restoreFocus && open && back?.isConnected) back.focus({ preventScroll: true });
}

/** Null windows shows a one-line loading view. Call again with the list to reopen it populated. */
function openPicker(windows: { id: string; name: string; thumb: string | null }[] | null, forRecord = false) {
  // Preserve the original focus target when replacing the loading view.
  const carried = picker ? pickerReturn : null;
  closePicker(false);
  pickerReturn = carried ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const box = node('div', 'bd-picker');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', t('board.pick.title'));
  const head = node('div', 'bd-picker-head');
  const closeBtn = node('button', 'icon-btn bd-picker-close');
  closeBtn.type = 'button';
  closeBtn.title = commonText('common.close');
  closeBtn.setAttribute('aria-label', commonText('common.close'));
  closeBtn.innerHTML = icon('x', 14);
  head.append(node('strong', '', t('board.pick.title')), closeBtn);
  const list = node('div', 'bd-picker-list');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', t('board.pick.aria'));
  if (!windows) {
    const loading = node('div', 'bd-picker-empty', t('board.pick.loading'));
    loading.setAttribute('role', 'status');
    list.append(loading);
  } else if (!windows.length) list.append(node('div', 'bd-picker-empty', t('board.pick.empty')));
  for (const item of windows ?? []) {
    const row = node('button', 'bd-pick-row');
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.dataset.sourceId = item.id;
    const frame = node('span', 'bd-pick-thumb');
    if (item.thumb) {
      const img = document.createElement('img');
      img.decoding = 'async';
      img.alt = '';
      img.src = item.thumb;
      frame.append(img);
    }
    row.append(frame, node('span', 'bd-pick-name', item.name || t('board.pick.untitled')));
    list.append(row);
  }
  box.append(head, list);
  box.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('.bd-picker-close')) { closePicker(); return; }
    const id = target.closest<HTMLElement>('.bd-pick-row')?.dataset.sourceId;
    if (!id) return;
    closePicker();
    void (forRecord ? recordClip('window', id) : captureScreen('window', id));
  });
  box.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePicker(); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = Array.from(box.querySelectorAll<HTMLElement>('.bd-pick-row'));
    if (!rows.length) return;
    event.preventDefault();
    event.stopPropagation();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1) : Math.max(0, at < 0 ? 0 : at - 1);
    rows[next].focus({ preventScroll: false });
  });
  picker = box;
  el('board-body').append(box);
  (box.querySelector<HTMLElement>('.bd-pick-row') ?? closeBtn).focus({ preventScroll: true });
}

function closePermBand() {
  permBand?.remove();
  permBand = null;
}

/** Check macOS screen recording permission only on banner clicks, without polling. Discard the banner on panel close. */
function showPermBand() {
  if (permBand || !open) return;
  const band = node('div', 'bd-perm');
  band.setAttribute('role', 'alert');
  band.setAttribute('aria-label', t('board.perm.aria'));
  const text = node('span', 'bd-perm-text', t('board.perm.text'));
  const actions = node('span', 'bd-perm-actions');
  const openBtn = node('button', 'btn btn-sm btn-ghost', t('board.perm.open'));
  openBtn.type = 'button';
  openBtn.dataset.permAction = 'open';
  const recheck = node('button', 'btn btn-sm btn-ghost', t('board.perm.recheck'));
  recheck.type = 'button';
  recheck.dataset.permAction = 'recheck';
  const dismiss = node('button', 'icon-btn bd-perm-close');
  dismiss.type = 'button';
  dismiss.dataset.permAction = 'close';
  dismiss.title = commonText('common.close');
  dismiss.setAttribute('aria-label', commonText('common.close'));
  dismiss.innerHTML = icon('x', 14);
  actions.append(openBtn, recheck, dismiss);
  band.append(text, actions);
  band.addEventListener('click', event => {
    const action = (event.target as Element).closest<HTMLElement>('[data-perm-action]')?.dataset.permAction;
    const bridge = window.lair;
    if (action === 'close') closePermBand();
    else if (action === 'open') void bridge.openBoardCapturePermission?.().catch(reason => fail('capture', reason));
    else if (action === 'recheck') {
      void (async () => {
        try {
          const status = await bridge.boardCapturePermission?.();
          if (status === 'granted') { closePermBand(); toast(t('board.perm.granted'), 4000); }
          else toast(t('board.perm.still'), 5000);
        } catch (reason) { fail('capture', reason); }
      })();
    }
  });
  permBand = band;
  el('board-body').prepend(band);
}

/** Report OS capture and recording results with shared photo and video toasts and permission guidance. */
function showCaptureResult(result: BoardRecordResult, target: string, name: string) {
  if (result.status === 'added') {
    toast(t('board.toast.captured', { name }), 3000);
    if (open && target === boardId) insertCard(result.card);
    else if (!open) openBoardAfterShortcut(target);
  } else if (result.status === 'too-short') {
    toast(t('board.toast.tooShort'), 4000);
  } else if (result.status === 'blocked') {
    if (result.reason === 'permission') runAfterLeavingSettings(showPermBand);
    else if (result.reason === 'busy') toast(t('board.toast.busy'), 3000);
    else if (result.reason === 'unsupported') toast(t('board.toast.unsupported'), 5000);
    else toast(t('board.toast.cardLimit', { max: BOARD_MAX_CARDS }), 5000);
  }
}

async function captureScreen(kind: BoardScreenCaptureKind, sourceId?: string) {
  const bridge = window.lair;
  if (!bridge.boardCaptureScreen || writeBlock()) return;
  if (cardLimitReached()) return;
  const target = boardId;
  const name = summary(target)?.name ?? '';
  try {
    showCaptureResult(await bridge.boardCaptureScreen(target, kind, sourceId), target, name);
  } catch (reason) { fail('capture', reason); }
}

/** Wait for local app recording to finish. The main process returns busy for repeated presses while recording. */
async function recordClip(kind: BoardScreenCaptureKind, sourceId?: string) {
  const bridge = window.lair;
  if (!bridge.boardRecord || writeBlock()) return;
  if (cardLimitReached()) return;
  await recordTo(boardId, summary(boardId)?.name ?? '', kind, sourceId);
}

/** Record video to the selected board and await completion. The main process returns busy for repeated presses during recording. */
async function recordTo(target: string, name: string, kind: BoardScreenCaptureKind, sourceId?: string): Promise<boolean> {
  const bridge = window.lair;
  if (!bridge.boardRecord) return false;
  const owner = !recordRunning;
  recordRunning = true;
  try { const result = await bridge.boardRecord(target, kind, sourceId); showCaptureResult(result, target, name); return result.status === 'added'; }
  catch (reason) { fail('capture', reason); return false; }
  finally { if (owner) recordRunning = false; }
}

/** On the web, start browser screen sharing immediately on click. Report busy if already recording. */
async function recordWeb() {
  if (writeBlock() || cardLimitReached()) return;
  const target = boardId;
  const name = summary(target)?.name ?? '';
  const state = await startWebRecording({
    boardId: target,
    mount: el('board-body'),
    onAdded: card => {
      toast(t('board.toast.captured', { name }), 3000);
      if (open && target === boardId) insertCard(card);
    },
  });
  if (state === 'busy') toast(t('board.toast.busy'), 3000);
}

/** Fetch an uncached window list once per capture click. Capture directly without listing on systems with native pickers. */
async function captureWindow(forRecord = false) {
  const bridge = window.lair;
  if (!bridge.boardListWindows || writeBlock()) return;
  if (forRecord && !bridge.boardRecord) return;
  if (cardLimitReached()) return;
  // This flag alone prevents repeat clicks during listing.
  if (windowListing) return;
  const mine = ++windowListSeq;
  windowListing = mine;
  let cancelled = false;
  const target = boardId;
  let before: string | undefined;
  // Only with prior permission, show the loading picker after 250 ms. Clear the timer on response, failure or board change.
  let loadingTimer: ReturnType<typeof setTimeout> | undefined;
  const shown: { loading: HTMLElement | null } = { loading: null };
  const stopTimer = () => { if (loadingTimer !== undefined) { clearTimeout(loadingTimer); loadingTimer = undefined; } };
  /** Close only the same loading view if still open. Leave dismissed or replaced views alone. */
  const dropLoading = () => { if (shown.loading && picker === shown.loading) closePicker(false); };
  // On board change immediately clear this request's loading view, timer and lock. Discard late lists.
  const stop = () => { cancelled = true; stopTimer(); dropLoading(); if (windowListing === mine) windowListing = 0; };
  stopWindowListing = stop;
  // Show the permission banner after initial denial even if listing throws. Check only twice.
  const refused = async () => before === 'not-determined' && (await bridge.boardCapturePermission?.().catch(() => undefined) ?? 'granted') !== 'granted';
  const owner = forRecord && !recordRunning;
  if (forRecord) recordRunning = true;
  try {
    before = await bridge.boardCapturePermission?.();
    if (before === 'denied' || before === 'restricted') { showPermBand(); return; }
    if (before === 'granted') {
      loadingTimer = setTimeout(() => {
        loadingTimer = undefined;
        if (cancelled || !open || target !== boardId) return;
        openPicker(null, forRecord);
        shown.loading = picker;
      }, 250);
    }
    const list = await (forRecord ? bridge.boardListWindows(true) : bridge.boardListWindows());
    stopTimer();
    if (cancelled) return;
    // Never reopen a dismissed loading view when the list arrives.
    if (shown.loading && picker !== shown.loading) return;
    if (!open || target !== boardId) { dropLoading(); return; }
    if (await refused()) { showPermBand(); return; }
    // Hide region recording on Wayland because the system picker cannot reuse region selection.
    systemWindowPicker = list.picker === 'system';
    if (list.picker === 'system') { dropLoading(); await (forRecord ? recordClip('window') : captureScreen('window')); return; }
    openPicker(list.windows, forRecord);
  } catch (reason) {
    stopTimer();
    if (cancelled) return;
    dropLoading();
    if (await refused()) { showPermBand(); return; }
    fail('capture', reason);
  } finally {
    stopTimer();
    if (owner) recordRunning = false;
    if (windowListing === mine) windowListing = 0;
    if (stopWindowListing === stop) stopWindowListing = null;
  }
}

// ---- Insert into conversation ----

/** Resolve the frozen target pane without reselecting from focus. Return undefined if absent. */
function paneOfTarget(target: DraftTarget): PaneOf | undefined {
  // A new conversation pane remains eligible only while still new. Opening another conversation there invalidates the target.
  if (target.fresh) { const paneId = target.fresh.paneId; return sessionPanes().find(item => item.id === paneId && item.showingNew && !paneSession(item)); }
  return sessionPanes().find(item => paneSession(item)?.id === target.sessionId);
}

/** Recheck attachment eligibility. Explain failures and return undefined. */
function usablePane(target: DraftTarget, ownBusy = false): PaneOf | undefined {
  const pane = paneOfTarget(target);
  if (!pane) { toast(t('board.toast.targetGone'), 4000); return undefined; }
  // Temporarily exclude this attachment's own attachmentBusy flag during rechecks so it cannot block itself.
  const session = ownBusy ? paneSession(pane) : undefined;
  const busy = Boolean(session && app.attachmentBusy.has(session.id));
  if (busy && session) setAttachmentBusy(session.id, false);
  const blocked = attachBlocked(pane);
  if (busy && session) setAttachmentBusy(session.id, true);
  if (blocked) { toast(executionBlock() || sessionBlock(pane) || composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }), 4000); return undefined; }
  return pane;
}

async function attachImages(target: DraftTarget, images: (BoardCard | { id: string; kind: 'video' })[]): Promise<{ target: DraftTarget; result: BoardAttachResult } | null> {
  const bridge = window.lair;
  const pane = usablePane(target);
  if (!pane) return null;
  if (attachSlotsOf(pane) <= 0) { toast(t('board.toast.limit', { n: images.length, max: ATTACHMENTS_PER_REQUEST }), 5000); return null; }
  let session = paneSession(pane);
  if (!session && pane.showingNew) session = await createSessionFor(pane);
  if (!session) return null;
  const id = session.id;
  const fixed: DraftTarget = { sessionId: id };
  setAttachmentBusy(id, true);
  scheduleRender();
  let result: BoardAttachResult;
  try {
    result = await bridge.boardAttach(id, images.map(card => card.id));
    let limit = 0;
    let missing = 0;
    for (const skipped of result.skipped) {
      if (skipped.reason === 'limit') { limit += 1; continue; }
      if (skipped.reason === 'missing') { missing += 1; continue; }
      // Downscale oversized originals in the renderer for image cards only. The backend produces video stills within the limit.
      const card = images.find(item => item.id === skipped.cardId);
      if (!card || card.kind !== 'image') continue;
      try {
        const bytes = await shrinkOriginal(bridge.boardImageUrl(card.id, card.version, 'original'), card.pxW, card.pxH);
        // Recheck immediately before attaching because the target may have become locked or read-only during resizing.
        if (!usablePane(fixed, true)) break;
        await bridge.boardAttachImage(id, bytes, `${card.id.slice(0, 8)}-original.png`);
      } catch (reason) { fail('attach',reason); }
    }
    if (limit) toast(t('board.toast.limit', { n: limit, max: ATTACHMENTS_PER_REQUEST }), 5000);
    if (missing) toast(t('board.toast.missing', { n: missing }), 5000);
  } catch (reason) {
    fail('attach',reason);
    return null;
  } finally {
    await refreshAllAndWait();
    setAttachmentBusy(id, false);
    scheduleRender();
  }
  // Pin text to the conversation now created in the new conversation pane.
  return { target: target.fresh ? { sessionId: id } : target, result };
}

/** Insert selected cards in board reading order. Queue images and video stills as attachments (one input chip per video). Append text after a blank line in the existing draft without sending. */
async function sendToChat(ids: string[] | { clipId: string }, fixed?: DraftTarget) {
  // Attach copied videos by original card ID even if closing the board emptied the view list.
  const picked = Array.isArray(ids) ? readingOrder(ids.map(id => views.get(id)?.card).filter((card): card is BoardCard => Boolean(card))) : [];
  if (Array.isArray(ids) && !picked.length) return;
  let target = fixed ?? focusedDraftTarget();
  const drawer = peekPane?.sessionId === target.sessionId ? peekPane : null;
  if (target.reason) { toast(target.reason, 4000); return; }
  const attachable = Array.isArray(ids)
    ? picked.filter(card => card.kind === 'image' || card.kind === 'video')
    : [{ id: ids.clipId, kind: 'video' as const }];
  if (attachable.length) {
    const next = await attachImages(target, attachable);
    if (!next) return;
    target = next.target;
    let kept = 0;
    let total = 0;
    for (const clip of next.result.clips ?? []) {
      kept += clip.frames.length;
      total += clip.total;
    }
    // Notify when limited space reduces the number of stills.
    if (kept < total) toast(t('board.toast.clipFrames', { n: kept, total }), 5000);
  }
  const parts: string[] = [];
  for (const card of picked) {
    if (card.kind === 'text' && card.text.trim()) parts.push(card.text.trim());
  }
  if (!parts.length) return;
  const text = parts.join('\n\n');
  if (drawer && peekPane !== drawer && (focusedPane().sessionId !== target.sessionId || app.multiPanes.size > 1)) {
    // If the drawer closed during attachment, update only the original draft and preserve focus and multi-pane selection.
    const draft = drafts.get(target.sessionId);
    if (draft && inputOpen()) drafts.edit(target.sessionId, draft.text ? draft.text + '\n\n' + text : text);
  } else await insertDraft(target, text);
}

async function attachMerged(ids: string[], fixed: DraftTarget) {
  if (fixed.reason) { toast(fixed.reason, 4000); return; }
  if (!usablePane(fixed)) return;
  // Exclude videos from composites. Insert their stills separately.
  const cards = ids.map(id => views.get(id)?.card).filter((card): card is BoardCard & { kind: 'image' | 'text' } => card !== undefined && card.kind !== 'video');
  if (!cards.some(card => card.kind === 'image')) return;
  // Resolve the conversation and set busy first to show input progress during composition and prevent overlap.
  let id = '';
  let attached = false;
  try {
    const pane = usablePane(fixed);
    if (!pane) return;
    let session = paneSession(pane);
    if (!session && pane.showingNew) session = await createSessionFor(pane);
    if (!session) return;
    // Return without touching another attachment's busy flag on the conversation.
    if (app.attachmentBusy.has(session.id)) return;
    id = session.id;
    setAttachmentBusy(id, true);
    scheduleRender();
    const bytes = await mergeCards(cards.map(card => ({
      kind: card.kind, x: card.x, y: card.y, w: card.w, h: card.h, z: card.z, text: card.text,
      url: card.kind === 'image' ? window.lair.boardImageUrl(card.id, card.version, 'original') : '',
    })));
    // Recheck the pinned conversation after composition without reselecting by focus. A new conversation pane now has a conversation.
    // Ignore this attachment's own busy state during the check.
    if (!usablePane({ sessionId: id }, true)) return;
    attached = true;
    await window.lair.boardAttachImage(id, bytes, 'board-merged.png');
  } catch (reason) { fail('attach',reason); }
  finally {
    // Clear busy on success, failure or cancellation. Await refresh only if an attachment request was sent.
    if (id) {
      try { if (attached) await refreshAllAndWait(); }
      finally { setAttachmentBusy(id, false); scheduleRender(); }
    }
  }
}

// ---- Card actions ----

/** Find an image card on the open board even behind settings. */
export function hasBoardImage(cardId: string): boolean {
  return open && built && !panel.classList.contains('hidden') && views.get(cardId)?.card.kind === 'image';
}

/** Enlarge a board image. AI screen commands can open it over settings. */
export function openBoardImage(cardId: string, opener: HTMLElement, overSettings = false): boolean {
  const settings = document.getElementById('settings-panel');
  if (!hasBoardImage(cardId) || (!overSettings && settings && !settings.classList.contains('hidden'))) return false;
  const images = readingOrder([...views.values()].map(view => view.card).filter(card => card.kind === 'image'));
  const index = images.findIndex(card => card.id === cardId);
  if (index < 0) return false;
  const bridge = window.lair;
  const items: ViewerItem[] = images.map(card => {
    const original = bridge.boardImageUrl(card.id, card.version, 'original');
    return {
      key: `board:${card.id}:${card.version}`,
      label: t('board.card.image'),
      thumb: card.hasThumb ? bridge.boardImageUrl(card.id, card.version, 'thumb') : undefined,
      load: () => Promise.resolve(original),
      download: () => { saveAs(card); return Promise.resolve(); },
      copy: url => copyImageFrom(url),
    };
  });
  openViewer({ items, index, opener });
  return true;
}

/** Open enlarged video by double-click or menu only for video cards on a visible board. Exclude videos from image viewer navigation. */
function openBoardClip(cardId: string, opener: HTMLElement): boolean {
  const settings = document.getElementById('settings-panel');
  if (!open || !built || panel.classList.contains('hidden') || (settings && !settings.classList.contains('hidden'))) return false;
  const card = views.get(cardId)?.card;
  if (!card || card.kind !== 'video') return false;
  openClipViewer(card, opener);
  return true;
}

async function copyImageFrom(url: string) {
  const blob = fetch(url).then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.blob();
  });
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

function saveAs(card: BoardCard) {
  const link = document.createElement('a');
  link.href = window.lair.boardImageUrl(card.id, card.version, 'original');
  link.download = `capture-${card.id.slice(0, 8)}.png`;
  document.body.append(link);
  link.click();
  link.remove();
}

function reorder(ids: string[], where: 'front' | 'back') {
  const block = writeBlock();
  if (block) { toast(block, 4000); return; }
  const picked = ids.map(id => views.get(id)).filter((view): view is View => Boolean(view)).sort((a, b) => a.card.z - b.card.z);
  if (!picked.length) return;
  const all = [...views.values()].map(view => view.card.z);
  const top = Math.max(...all);
  const bottom = Math.min(...all);
  picked.forEach((view, index) => {
    view.card.z = where === 'front' ? top + 1 + index : bottom - picked.length + index;
    view.el.style.zIndex = String(view.card.z);
  });
  commitPlacements(picked.map(view => view.card.id));
}

/** True during card deletion or transfer. Menu and keyboard actions have no button and only need overlap prevention. */
let cardMoveBusy = false;

async function removeCards(ids: string[]) {
  if (cardMoveBusy) return;
  const block = writeBlock();
  if (block) { toast(block, 4000); return; }
  const target = boardId;
  const list = ids.filter(id => views.has(id));
  if (!list.length) return;
  cardMoveBusy = true;
  try { await window.lair.deleteBoardCards(target, list); }
  catch (reason) { fail('write',reason); return; }
  finally { cardMoveBusy = false; }
  for (const id of list) { unsavedText.delete(id); unsavedBoard.delete(id); }
  if (target === boardId) {
    for (const id of list) removeView(id);
    paintSelection();
    fitSurface();
    setCount(target, views.size);
  }
  toast(t('board.toast.deleted', { n: list.length }), UNDO_MS, undefined, { label: t('board.toast.undo'), run: () => { void restoreCards(target, list); } });
}

async function restoreCards(target: string, ids: string[]) {
  try {
    const cards = await window.lair.restoreBoardCards(target, ids);
    if (target !== boardId) return;
    for (const card of cards) insertCard(card);
    setCount(target, views.size);
  } catch (reason) { fail('write',reason); }
}

async function transferCards(ids: string[], to: string) {
  if (cardMoveBusy) return;
  const block = writeBlock();
  if (block) { toast(block, 4000); return; }
  const from = boardId;
  const list = ids.filter(id => views.has(id));
  if (!list.length || to === from) return;
  cardMoveBusy = true;
  try { await window.lair.transferBoardCards(from, to, list); }
  catch (reason) { fail('write',reason); return; }
  finally { cardMoveBusy = false; }
  if (from === boardId) {
    for (const id of list) removeView(id);
    paintSelection();
    fitSurface();
    setCount(from, views.size);
  }
  const dest = summary(to);
  if (dest) setCount(to, dest.cardCount + list.length);
}

function arrange() {
  const block = writeBlock();
  if (block) { toast(block, 4000); return; }
  const ordered = readingOrder([...views.values()].map(view => view.card));
  const limit = Math.max(scroll.clientWidth - 2 * PICK_GAP, 480);
  const changed: string[] = [];
  let x = PICK_GAP;
  let y = PICK_GAP;
  let rowH = 0;
  for (const card of ordered) {
    if (x > PICK_GAP && x + card.w > limit) { x = PICK_GAP; y += rowH + PICK_GAP; rowH = 0; }
    const view = views.get(card.id)!;
    if (card.x !== x || card.y !== y) { card.x = x; card.y = y; place(view, x, y); changed.push(card.id); }
    x += card.w + PICK_GAP;
    rowH = Math.max(rowH, card.h);
  }
  fitSurface();
  commitPlacements(changed);
}

// ---- Context menu ----

/** Menu Copy and Cmd/Ctrl+C copy a single image or text directly, concatenate only text cards for multiple selections, or copy a single video's card ID for in-app use. */
function copySelectedCards(cards: BoardCard[]) {
  if (cards.length === 1) {
    const card = cards[0];
    if (card.kind === 'image') {
      void copyImageFrom(window.lair.boardImageUrl(card.id, card.version, 'original')).then(() => toast(commonText('common.copied'), 2000), () => toast(t('board.error.copyImage'), 3500));
    } else if (card.kind === 'video') {
      // Use an app-specific format like conversation references without copying paths or video data.
      const copy = (event: ClipboardEvent) => {
        if (!event.clipboardData) return;
        event.preventDefault();
        event.clipboardData.setData(CLIP_TYPE, card.id);
      };
      document.addEventListener('copy', copy, { once: true });
      try { document.execCommand('copy'); }
      finally { document.removeEventListener('copy', copy); }
    } else if (card.kind === 'text' && card.text.trim()) {
      copyText(card.text);
    }
    return;
  }
  const texts = cards.filter(card => card.kind === 'text' && card.text.trim());
  if (!texts.length) return;
  copyText(readingOrder(texts).map(card => card.text.trim()).join('\n\n'));
}

/**
 * With one card selected, Cmd/Ctrl+C prioritizes manually selected text inside the board over the card.
 * Multiple cards take priority over text left selected by Shift+click. Ignore selections outside the board.
 */
function textPickedOnBoard(): boolean {
  const picked = window.getSelection();
  return Boolean(picked && !picked.isCollapsed && picked.anchorNode && surface.contains(picked.anchorNode));
}

/** Menu build reads memory only without IPC or await. Freeze target cards on open. */
function cardGroups(ids: string[]): MenuGroup[] {
  const cards = ids.map(id => views.get(id)?.card).filter((card): card is BoardCard => Boolean(card));
  if (!cards.length) return [];
  const many = cards.length > 1;
  const block = writeBlock();
  const chat = focusedDraftTarget();
  const images = cards.filter(card => card.kind === 'image');
  const videos = cards.filter(card => card.kind === 'video');
  const group = (...items: (MenuItem | null)[]): MenuGroup => items.filter((item): item is MenuItem => item !== null);
  const copyKey = MAC_KEYS ? '⌘C' : 'Ctrl+C';
  const others = summaries.filter(item => item.id !== boardId);
  const moveTo: MenuItem = {
    label: t('board.menu.moveTo'), icon: 'export', disabled: block ?? (others.length ? undefined : t('board.blocked.noOtherBoard')),
    submenu: others.map(item => ({ label: item.name, run: () => { void transferCards(ids, item.id); } })),
  };
  const order: MenuGroup = [
    { label: t('board.menu.front'), icon: 'arrow-up', disabled: block, run: () => reorder(ids, 'front') },
    { label: t('board.menu.back'), icon: 'arrow-down', disabled: block, run: () => reorder(ids, 'back') },
    moveTo,
  ];
  const remove: MenuGroup = [{
    label: many ? t('board.menu.deleteN', { n: cards.length }) : commonText('common.delete'), icon: 'trash', danger: true, disabled: block,
    run: () => { void removeCards(ids); },
  }];
  if (many) {
    const texts = cards.filter(card => card.kind === 'text' && card.text.trim());
    const toChat: MenuGroup = group(
      { label: t('board.menu.toChatN', { n: cards.length }), icon: 'chat-circle', disabled: chat.reason, run: () => { void sendToChat(ids, chat); } },
      // Exclude videos from composites. Keep the item disabled for video-only selections.
      images.length || videos.length
        ? { label: t('board.menu.merge', { n: cards.length - videos.length }), icon: 'image', disabled: chat.reason ?? (images.length ? undefined : t('board.blocked.mergeVideo')), run: () => { void attachMerged(ids, chat); } }
        : null,
    );
    const copy: MenuGroup = [{
      label: t('board.menu.copy'), icon: 'copy', shortcut: copyKey, disabled: texts.length ? undefined : t('board.blocked.noText'),
      run: () => copySelectedCards(cards),
    }];
    return [toChat, copy, order, remove];
  }
  const card = cards[0];
  if (card.kind === 'image') {
    return [
      group(
        { label: t('board.menu.view'), icon: 'image', run: () => { const cardEl = views.get(card.id)?.el; if (cardEl) openBoardImage(card.id, cardEl); } },
        { label: t('board.menu.toChat'), icon: 'chat-circle', disabled: chat.reason, run: () => { void sendToChat(ids, chat); } },
      ),
      group(
        { label: t('board.menu.copyImage'), icon: 'copy', shortcut: copyKey, run: () => copySelectedCards([card]) },
        { label: t('board.menu.saveAs'), icon: 'download-simple', run: () => saveAs(card) },
        { label: t('board.menu.addTextBelow'), icon: 'text-aa', disabled: block, run: () => { void addText({ x: card.x, y: card.y + card.h + PICK_GAP }); } },
      ),
      order, remove,
    ];
  }
  if (card.kind === 'video') {
    return [
      group(
        { label: t('board.menu.view'), icon: 'video-camera', run: () => { const cardEl = views.get(card.id)?.el; if (cardEl) openBoardClip(card.id, cardEl); } },
        { label: t('board.menu.toChat'), icon: 'chat-circle', disabled: chat.reason, run: () => { void sendToChat(ids, chat); } },
        { label: t('board.menu.saveAs'), icon: 'download-simple', run: () => { void saveClip(card); } },
      ),
      order, remove,
    ];
  }
  return [
    group(
      { label: t('board.menu.editText'), icon: 'pencil-simple', disabled: block, run: () => { const view = views.get(card.id); if (view) startEdit(view); } },
      { label: t('board.menu.toChat'), icon: 'chat-circle', disabled: chat.reason ?? (card.text.trim() ? undefined : t('board.blocked.emptyText')), run: () => { void sendToChat(ids, chat); } },
    ),
    [{ label: t('board.menu.copyText'), icon: 'copy', shortcut: copyKey, disabled: card.text.trim() ? undefined : t('board.blocked.emptyText'), run: () => copySelectedCards([card]) }],
    order, remove,
  ];
}

/** Video group uses OS recording locally or one browser sharing option on the web. Read only memory without IPC. The first item's section supplies the heading. */
function recordItems(): MenuItem[] {
  const bridge = window.lair;
  const block = writeBlock();
  const items: MenuItem[] = [];
  if (bridge.boardRecord && recordSystemPicker === null && !systemWindowPicker) return items;
  if (bridge.boardRecord && (recordSystemPicker || systemWindowPicker)) {
    // On Wayland offer one entry that opens the system picker directly.
    items.push({ label: t('board.capture.recordWeb'), icon: 'monitor', shortcut: keyLabel('board-record-display') || undefined, disabled: block, run: () => { void recordClip('display'); } });
  } else if (bridge.boardRecord) {
    items.push({ label: t('board.capture.item.area'), icon: 'crop', shortcut: recordHint || keyLabel('board-record-area') || undefined, disabled: block, run: () => { void recordClip('area'); } });
    if (bridge.boardListWindows) items.push({ label: t('board.capture.item.window'), icon: 'terminal-window', shortcut: keyLabel('board-record-window') || undefined, disabled: block, run: () => { void captureWindow(true); } });
    items.push({ label: t('board.capture.item.display'), icon: 'monitor', shortcut: keyLabel('board-record-display') || undefined, disabled: block, run: () => { void recordClip('display'); } });
  } else if (webRecordingAvailable()) {
    items.push({ label: t('board.capture.recordWeb'), icon: 'monitor', shortcut: keyLabel('board-record-web') || undefined, disabled: block, run: () => { void recordWeb(); } });
  }
  if (items.length) items[0].section = t('board.capture.section.record');
  return items;
}

/** Show the image group where selection methods exist (local desktop). Append two Lair view options on the web. */
function shotItems(): MenuItem[] {
  const bridge = window.lair;
  const block = writeBlock();
  const items: MenuItem[] = [];
  if (bridge.boardCaptureScreen) {
    items.push({ label: t('board.capture.item.area'), icon: 'crop', shortcut: shortcutHint || keyLabel('board-capture-area') || undefined, disabled: block, run: () => { void captureScreen('area'); } });
    if (bridge.boardListWindows) items.push({ label: t('board.capture.item.window'), icon: 'terminal-window', shortcut: keyLabel('board-capture-window') || undefined, disabled: block, run: () => { void captureWindow(); } });
    items.push({ label: t('board.capture.item.display'), icon: 'monitor', shortcut: keyLabel('board-capture-display') || undefined, disabled: block, run: () => { void captureScreen('display'); } });
  }
  // Lair view capture is web-only here. Desktop host windows have OS capture.
  if (window.lair?.appInfo?.version === 'web') {
    items.push({ label: t('board.capture.lairScreen'), icon: 'monitor', shortcut: keyLabel('board-capture-lair-screen') || undefined, disabled: block, run: () => { void captureLairScreenToBoard(false); } });
    items.push({ label: t('board.capture.lairArea'), icon: 'crop', shortcut: keyLabel('board-capture-lair-area') || undefined, disabled: block, run: () => { void captureLairScreenToBoard(true); } });
  }
  if (items.length) items[0].section = t('board.capture.section.shot');
  return items;
}

/** Lair browser group. On the web show this group only when the connected computer advertises relay board insertion. */
function browserItems(): MenuItem[] {
  const bridge = window.lair;
  const block = writeBlock();
  const items: MenuItem[] = [];
  const browserKey = keyLabel('board-capture-browser') || undefined;
  const browserAreaKey = keyLabel('board-capture-browser-area') || undefined;
  if (bridge.boardCaptureBrowser) items.push({ label: t('board.capture.item.visible'), icon: 'globe', shortcut: browserKey, disabled: block, run: () => { void captureBrowser(); } });
  if (bridge.boardPickBrowserArea) items.push({ label: t('board.capture.item.pick'), icon: 'crop', shortcut: browserAreaKey, disabled: block, run: () => { void pickBrowserArea(); } });
  if (!bridge.boardCaptureBrowser && relayBoardAvailable()) {
    items.push({ label: t('board.capture.item.visible'), icon: 'globe', shortcut: browserKey, disabled: block, run: () => { void captureRelayBrowser(); } });
    items.push({ label: t('board.capture.item.pick'), icon: 'crop', shortcut: browserAreaKey, disabled: block, run: () => { void pickRelayBrowserArea(); } });
  }
  if (items.length) items[0].section = t('board.capture.section.browser');
  return items;
}

/** Order capture groups as images, video, then Lair browser. Omit empty groups and their headings. */
function captureGroups(): MenuGroup[] {
  return [shotItems(), recordItems(), browserItems()].filter(items => items.length > 0);
}

function blankGroups(at?: { x: number; y: number }): MenuGroup[] {
  const block = writeBlock();
  const capture = captureGroups();
  const add: MenuGroup = [
    { label: t('board.menu.addTextHere'), icon: 'text-aa', disabled: block, run: () => { void addText(at); } },
    { label: t('board.menu.paste'), icon: 'clipboard', disabled: block, run: () => { void pasteFromClipboard(); } },
  ];
  const empty = views.size ? undefined : t('board.blocked.noEmpty');
  const arrangeGroup: MenuGroup = [
    { label: t('board.menu.selectAll'), icon: 'squares-four', disabled: empty, run: () => setSelection(readingOrder([...views.values()].map(view => view.card)).map(card => card.id)) },
    { label: t('board.menu.arrange'), icon: 'squares-four', disabled: block ?? empty, run: arrange },
  ];
  return [...capture, add, arrangeGroup].filter(items => items.length > 0);
}

/** Reason board list changes are blocked. Tab operations need no open board. */
function tabBlock(): string | undefined {
  return inputOpen() ? undefined : inputBlockReason() || t('board.blocked.readOnly');
}

function tabGroups(id: string): MenuGroup[] {
  const block = tabBlock();
  return [
    [
      { label: t('board.tab.menu.rename'), icon: 'pencil-simple', disabled: block, run: () => startRename(id) },
      { label: t('board.tab.menu.duplicate'), icon: 'copy', disabled: block, run: () => { void duplicateBoard(id); } },
    ],
    boardTransferGroup(id),
    [{ label: t('board.tab.menu.delete'), icon: 'trash', danger: true, disabled: block, run: () => { void deleteBoard(id); } }],
  ];
}

/** Copy an entire board to another computer from tabs or More. Empty group on web and mobile. */
function boardTransferGroup(id: string): MenuGroup {
  return transferMenuGroup({ selection: { kind: 'boards', boardId: id } });
}

/** Copy selected cards on the current board to another computer from the card menu or More. */
function cardTransferGroup(ids: string[]): MenuGroup {
  return boardId ? transferMenuGroup({ selection: { kind: 'boards', boardId, cardIds: ids } }) : [];
}

/** Reuse tab actions for renaming, duplicating and deleting the current board in the header More menu. */
function boardGroups(): MenuGroup[] {
  const id = boardId;
  if (!id || !summary(id)) return [];
  const block = tabBlock();
  return [
    [
      { label: t('board.more.rename'), icon: 'pencil-simple', disabled: block, run: () => startRename(id) },
      { label: t('board.more.duplicate'), icon: 'copy', disabled: block, run: () => { void duplicateBoard(id); } },
    ],
    [{ label: t('board.tab.menu.delete'), icon: 'trash', danger: true, disabled: block, run: () => { void deleteBoard(id); } }],
  ];
}

function moreGroups(): MenuGroup[] {
  // One cross-computer copy item for selected cards or the entire current board when none are selected.
  const transfer = selected.length ? cardTransferGroup([...selected]) : boardId ? boardTransferGroup(boardId) : [];
  return [...(selected.length ? cardGroups([...selected]) : blankGroups()), transfer, ...boardGroups()].filter(group => group.length > 0);
}

function registerMenus() {
  registerContextMenu({
    selector: '#board-panel .bd-card',
    longPress: true,
    build: element => {
      const id = (element as HTMLElement).dataset.cardId;
      if (!id || !views.has(id)) return null;
      // Right-clicking an unselected card selects only it. Right-clicking a selected card preserves the selection.
      if (!selected.includes(id)) setSelection([id]);
      return [...cardGroups([...selected]), cardTransferGroup([...selected])].filter(group => group.length > 0);
    },
  });
  registerContextMenu({
    selector: '#board-panel .bd-tab',
    longPress: true,
    build: element => {
      const id = (element as HTMLElement).dataset.boardId;
      return id ? tabGroups(id) : null;
    },
  });
  registerContextMenu({
    selector: '#board-panel .bd-surface',
    longPress: true,
    build: (_element, ctx: MenuContext) => {
      const origin = surface.getBoundingClientRect();
      return blankGroups({ x: ctx.x - origin.left, y: ctx.y - origin.top });
    },
  });
}

// ---- Board tabs ----

function renderTabs() {
  closeMenuIn(tabsHost);
  tabsHost.innerHTML = summaries.map(item => {
    const on = item.id === boardId;
    const title = escapeHtml(t('board.tab.title', { name: item.name, n: item.cardCount }));
    return `<div class="bd-tab${on ? ' active' : ''}" role="tab" aria-selected="${on}" data-board-id="${escapeHtml(item.id)}" title="${title}">`
      + `<button class="bd-tab-name" type="button"><span class="bd-tab-label">${escapeHtml(item.name)}</span><span class="bd-tab-count">${item.cardCount}</span></button></div>`;
  }).join('') + `<button class="bd-tab-new icon-btn" type="button" title="${escapeHtml(t('board.tab.new'))}" aria-label="${escapeHtml(t('board.tab.new'))}">${icon('plus', 14)}</button>`;
  tabsHost.querySelector('.bd-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const newTab = tabsHost.querySelector<HTMLElement>('.bd-tab-new');
  if (newTab) createBoardBusy.paint(newTab);
  tabsHost.querySelectorAll<HTMLElement>('.bd-tab[data-board-id]').forEach(tab => {
    const key = tab.dataset.boardId;
    if (key) duplicateBusy.paint(key, DUPLICATE_ROLE, tab);
  });
}

function startRename(id: string) {
  const tab = tabsHost.querySelector<HTMLElement>(`.bd-tab[data-board-id="${CSS.escape(id)}"]`);
  const item = summary(id);
  const label = tab?.querySelector<HTMLElement>('.bd-tab-name');
  if (!tab || !item || !label) return;
  const input = document.createElement('input');
  input.className = 'bd-tab-input';
  input.value = item.name;
  input.maxLength = 60;
  input.setAttribute('aria-label', t('board.tab.nameAria'));
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (commit && name && name !== item.name) {
      window.lair.renameBoard(id, name).then(() => { item.name = name; renderTabs(); }, reason => { fail('write',reason); renderTabs(); });
    } else renderTabs();
  };
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    event.stopPropagation();
    if (event.key === 'Enter') { event.preventDefault(); finish(true); } else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  label.replaceWith(input);
  input.focus();
  input.select();
}

/** Track deletion by board ID before confirmation. Menu actions have no button, so block only duplicate deletions of that board. */
const deletingBoards = new Set<string>();
/** Dim duplicating tabs by board ID. Dimming allows clicks, so guard entry with running. Paint after renderTabs builds tabs. */
const duplicateBusy = createBusyGroup({ look: 'dim' });
const DUPLICATE_ROLE = 'tab';

async function duplicateBoard(id: string) {
  if (duplicateBusy.running(id)) return;
  await duplicateBusy.run(id, DUPLICATE_ROLE, async step => {
    try {
      await step('', window.lair.duplicateBoard(id));
      summaries = await step('', window.lair.listBoards());
      pruneUnsaved();
      if (open) renderTabs();
    } catch (reason) { fail('write',reason); }
  }, { manual: true });
}

async function deleteBoard(id: string) {
  if (deletingBoards.has(id)) return;
  deletingBoards.add(id);
  try {
    // Skip confirmation only for a known zero count with no displayed cards if open. Ask when uncertain.
    const empty = summary(id)?.cardCount === 0 && (id !== boardId || views.size === 0);
    const ok = empty || await confirmDialog({ title: t('board.delete.title'), body: t('board.delete.body'), confirmLabel: commonText('common.delete'), danger: true, defaultCancel: true });
    if (!ok) return;
    try {
      await window.lair.deleteBoard(id);
      summaries = await window.lair.listBoards();
      pruneUnsaved();
    } catch (reason) { fail('write',reason); return; }
  } finally { deletingBoards.delete(id); }
  if (!open) return;
  if (id === boardId || !summary(boardId)) { boardId = ''; await activate(summaries[0]?.id ?? ''); } else renderTabs();
}

/** Apply new board progress to the current button even after renderTabs rebuilds it. */
const createBoardBusy = createBusy(() => document.querySelector<HTMLElement>('.bd-tab-new'));

async function createBoard() {
  await createBoardBusy.run(async () => {
    const block = tabBlock();
    if (block) { toast(block, 4000); return; }
    try {
      const created = await window.lair.createBoard();
      summaries = [...summaries.filter(item => item.id !== created.id), created];
      await activate(created.id);
    } catch (reason) { fail('write',reason); }
  });
}

// ---- Loading and change notifications ----

/** Save edits before switching. Clear image URLs, observers and DOM before loading the next board. */
async function activate(id: string): Promise<boolean> {
  const mine = ++ticket;
  loadedBoardId = '';
  for (const view of views.values()) if (view.dirty !== null || view.editing) void flushText(view);
  if (gesture) endGesture(gesture);
  if (id !== boardId) stopWindowListing?.();
  boardId = id;
  chosenBoardId = id;
  // Tell the main process where to insert global shortcut captures once per open or switch without waiting for a reply.
  if (id) window.lair.setBoardCaptureTarget?.(id);
  // Clear old cards immediately to avoid mixing them with the new boardId during loading. unsavedText and save tasks retain edits.
  if (views.size) {
    for (const view of views.values()) window.clearTimeout(view.timer);
    thumbQueue.length = 0;
    thumbTried.clear();
    renderCards([]);
  }
  if (id) emptyEl.classList.add('hidden');
  try { if (id) localStorage.setItem(LAST_KEY, id); } catch { /* The backend keeps the board even without storage */ }
  renderTabs();
  if (!id) { renderCards([]); return false; }
  let board: Board | null = null;
  try { board = await window.lair.readBoard(id); }
  catch (reason) { if (mine === ticket && open) fail('read',reason); return false; }
  if (mine !== ticket || !open) return false;
  if (!board) {
    const next = summaries.find(item => item.id !== id);
    if (next) void activate(next.id); else renderCards([]);
    return false;
  }
  renderCards(board.cards);
  setCount(id, board.cards.length);
  loadedBoardId = id;
  return true;
}

async function loadBoards() {
  const mine = ++ticket;
  let list: BoardSummary[];
  try { list = await window.lair.listBoards(); }
  catch (reason) { if (mine === ticket && open) fail('list',reason); return; }
  if (mine !== ticket || !open) return;
  summaries = list;
  pruneUnsaved();
  let last = '';
  try { last = localStorage.getItem(LAST_KEY) || ''; } catch { /* Storage blocked */ }
  const id = summaries.some(item => item.id === last) ? last : summaries[0]?.id ?? '';
  await activate(id);
}

/** Fetch once on panel open. Menu providers only read this value without IPC. */
async function loadShortcutHint() {
  // Also query Wayland once here because menu providers cannot use IPC.
  try { if (window.lair.boardRecordSystemPicker) { const asked = await window.lair.boardRecordSystemPicker(); if (open) recordSystemPicker = asked === true; } } catch { if (open) recordSystemPicker = false; }
  const api = window.lair.captureShortcut;
  if (!api) return;
  try {
    const state = await api.get();
    shortcutHint = open && state.enabled && state.registered ? formatAccelerator(state.accelerator, window.lair.platform) : '';
    recordHint = open && state.record?.enabled && state.record.registered ? formatAccelerator(state.record.accelerator, window.lair.platform) : '';
  } catch { shortcutHint = ''; recordHint = ''; }
}

function scheduleSync() {
  syncBoardNeeded = true;
  armSync();
}

function armSync() {
  if (syncTimer) return;
  syncTimer = window.setTimeout(() => { syncTimer = 0; void runSync(); }, SYNC_DELAY_MS);
}

/** Batch external changes for 100 ms before reading. Update only cards whose rev changed by ID, preserving the board. */
async function runSync() {
  if (!open) return;
  if (gesture?.active) { syncAfterGesture = true; return; }
  const needList = syncListNeeded;
  const needBoard = syncBoardNeeded;
  syncListNeeded = false;
  syncBoardNeeded = false;
  const mine = ticket;
  if (needList) {
    try {
      const list = await window.lair.listBoards();
      if (!open) return;
      summaries = list;
      pruneUnsaved();
      if (boardId && !summary(boardId)) { void activate(list[0]?.id ?? ''); return; }
      renderTabs();
    } catch (reason) { fail('list',reason); }
  }
  if (!needBoard || !boardId) return;
  const target = boardId;
  let board: Board | null = null;
  try { board = await window.lair.readBoard(target); }
  catch (reason) { fail('read',reason); return; }
  if (!open || mine !== ticket || target !== boardId) return;
  if (!board) { void activate(summaries.find(item => item.id !== target)?.id ?? ''); return; }
  reconcile(board);
  // Mark the board loaded for screen.panels-state boardId when contents are applied here even after initial load failure.
  loadedBoardId = target;
}

function reconcile(board: Board) {
  const seen = new Set<string>();
  let touched = false;
  for (const card of board.cards) {
    seen.add(card.id);
    const view = views.get(card.id);
    if (!view) { touched = true; closeMenuIn(surface); insertCard(card); continue; }
    if (card.rev > view.card.rev || card.version !== view.card.version) {
      // Close menus opened from the list when cards change because their targets change.
      closeMenuIn(surface);
      touched = true;
      applyCard(view, card);
    } else if (card.hasThumb && !view.card.hasThumb) {
      // Thumbnail saves leave rev unchanged to avoid position conflicts. Update the indicator only and use the thumbnail on next image attachment.
      view.card.hasThumb = true;
    }
  }
  for (const id of [...views.keys()]) {
    if (seen.has(id)) continue;
    touched = true;
    closeMenuIn(surface);
    unsavedText.delete(id);
    unsavedBoard.delete(id);
    removeView(id);
  }
  if (touched) { paintSelection(); fitSurface(); }
  setCount(board.id, board.cards.length);
}

function onChanged(change: BoardChange) {
  if (!open) return;
  if (change.boardId === null) syncListNeeded = true;
  else if (change.boardId === boardId) syncBoardNeeded = true;
  else syncListNeeded = true;
  armSync();
}

// ---- Opening and closing ----

function setSplit(on: boolean) {
  document.getElementById('workspace')?.classList.toggle('split', on);
  document.getElementById('app')?.classList.toggle('panel-open', on);
}

function build() {
  if (built) return;
  built = true;
  panel = el('board-panel');
  el('board-title').textContent = t('board.title');
  selectedEl = el('board-selected');
  const capture = el('board-capture');
  capture.innerHTML = `<span>${escapeHtml(t('board.capture'))}</span>${icon('caret-down', 12)}`;
  capture.title = t('board.capture');
  const addTextBtn = el('board-add-text');
  addTextBtn.title = t('board.addText');
  addTextBtn.setAttribute('aria-label', t('board.addText'));
  const more = el('board-more');
  more.title = t('board.more');
  more.setAttribute('aria-label', t('board.more'));
  const close = el('board-panel-close');
  close.title = commonText('common.close');
  close.setAttribute('aria-label', commonText('common.close'));

  tabsHost = node('div', 'bd-tabs');
  tabsHost.setAttribute('role', 'tablist');
  tabsHost.setAttribute('aria-label', t('board.tabs.aria'));
  scroll = node('div', 'bd-scroll');
  surface = node('div', 'bd-surface');
  surfW = 0;
  surfH = 0;
  surface.tabIndex = 0;
  surface.setAttribute('aria-label', t('board.surface.aria'));
  surface.style.setProperty('--bd-placeholder', JSON.stringify(t('board.card.textPlaceholder')));
  emptyEl = node('div', 'bd-empty hidden');
  emptyEl.innerHTML = `<strong>${escapeHtml(t('board.empty'))}</strong><span>${escapeHtml(t('board.empty.hint'))}</span>`;
  surface.append(emptyEl);
  scroll.append(surface);
  el('board-body').replaceChildren(tabsHost, scroll);
  makeObserver();

  // Delegate events to the board surface instead of individual cards.
  surface.addEventListener('pointerdown', onPointerDown);
  surface.addEventListener('pointermove', onPointerMove);
  surface.addEventListener('pointerup', onPointerUp);
  surface.addEventListener('pointercancel', onPointerUp);
  surface.addEventListener('lostpointercapture', onPointerUp);
  surface.addEventListener('dblclick', onDblClick);
  surface.addEventListener('click', onSurfaceClick);
  surface.addEventListener('dragstart', onDragStart);
  document.addEventListener('pointerup', () => {
    if (draggableCard) { draggableCard.draggable = false; draggableCard = null; }
  });

  // Keep files and text dropped on the board out of conversation input.
  const acceptsDrop = (event: DragEvent) => event.dataTransfer?.types.includes('Files')
    || (!isEditable(event.target) && event.dataTransfer?.types.includes('text/plain'));
  const stopDrop = (event: DragEvent) => {
    if (!acceptsDrop(event)) return false;
    event.preventDefault();
    return true;
  };
  // Shrink bounds extended for empty viewport space on user scroll. Avoid scanning cards on this frequent path.
  scroll.addEventListener('scroll', () => {
    if (!gesture && (surfW > contentW || surfH > contentH)) keepView();
  }, { passive: true });
  panel.addEventListener('dragenter', event => { if (stopDrop(event)) scroll.classList.add('is-drop'); });
  panel.addEventListener('dragover', event => {
    if (!stopDrop(event)) { scroll.classList.remove('is-drop'); return; }
    scroll.classList.add('is-drop');
    if (event.dataTransfer) event.dataTransfer.dropEffect = writeBlock() ? 'none' : 'copy';
  });
  panel.addEventListener('dragleave', event => {
    if (!panel.contains(event.relatedTarget as Node | null)) scroll.classList.remove('is-drop');
  });
  for (const kind of ['drop', 'paste'] as const) panel.addEventListener(kind, event => {
    const drop = event instanceof DragEvent;
    if (drop) {
      scroll.classList.remove('is-drop');
      if (!stopDrop(event)) return;
    } else if (isEditable(event.target)) return;
    const data = drop ? event.dataTransfer : event.clipboardData;
    if (!data) return;
    const files = Array.from(data.files).filter(file => drop || ACCEPTED_IMAGE_TYPES.includes(file.type));
    const text = !files.length && drop ? data.getData('text/plain') : '';
    if (!files.length && !text) return;
    event.preventDefault();
    const origin = drop ? surface.getBoundingClientRect() : null;
    const at = drop && origin ? { x: event.clientX - origin.left, y: event.clientY - origin.top } : undefined;
    if (files.length) void addImages(files, drop ? 'file' : 'paste', at);
    else void addText(at, text);
  });

  panel.addEventListener('keydown', event => {
    if (isEditable(event.target) || event.isComposing) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'a' && surface.contains(event.target as Node)) {
      event.preventDefault();
      // Selecting all cards clears residual partial text selection so Cmd/Ctrl+C copies the cards.
      window.getSelection()?.removeAllRanges();
      setSelection(readingOrder([...views.values()].map(view => view.card)).map(card => card.id));
    } else if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c' && selected.length && (selected.length > 1 || !textPickedOnBoard()) && surface.contains(event.target as Node)) {
      event.preventDefault();
      copySelectedCards(selected.map(id => views.get(id)?.card).filter((card): card is BoardCard => Boolean(card)));
    } else if (event.key === 'Escape' && selected.length) {
      event.preventDefault();
      setSelection([]);
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && selected.length && surface.contains(event.target as Node)) {
      event.preventDefault();
      void removeCards([...selected]);
    }
  });

  tabsHost.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('.bd-tab-new')) { void createBoard(); return; }
    if (target.closest('.bd-tab-input')) return;
    const id = target.closest<HTMLElement>('.bd-tab')?.dataset.boardId;
    if (id && id !== boardId) void activate(id);
  });
  tabsHost.addEventListener('dblclick', event => {
    const id = (event.target as Element).closest<HTMLElement>('.bd-tab')?.dataset.boardId;
    if (id && !tabBlock()) startRename(id);
  });

  capture.addEventListener('click', () => {
    const paste: MenuGroup = [{ label: t('board.capture.paste'), icon: 'clipboard', disabled: writeBlock(), run: () => { void pasteFromClipboard(); } }];
    openContextMenu([...captureGroups(), paste], capture);
  });
  addTextBtn.addEventListener('click', () => { void addText(); });
  more.addEventListener('click', () => { openContextMenu(moreGroups(), more); });
  close.addEventListener('click', closeBoardPanel);
  registerMenus();
  // Await queued and active text saves on shutdown. build runs once, preventing duplicate registration.
  if (!closeHooked) { closeHooked = true; restoreUnsaved(); window.lair.onPrepareClose(settleTexts); }
}

function teardown() {
  if (!built) return;
  window.clearTimeout(syncTimer);
  syncTimer = 0;
  syncBoardNeeded = false;
  syncListNeeded = false;
  syncAfterGesture = false;
  if (gesture) endGesture(gesture);
  for (const view of views.values()) {
    // Flush edits immediately before closing.
    if (view.dirty !== null || view.editing) void flushText(view);
    window.clearTimeout(view.timer);
    detachSrc(view);
  }
  io?.disconnect();
  stopInlineClip();
  closeClipViewer();
  // Finish active web recordings and save footage so far because the recording row disappears with the panel.
  stopWebRecording();
  views.clear();
  loadedBoardId = '';
  chosenBoardId = '';
  selected = [];
  preparedDrag = '';
  // Clear the thumbnail queue on close and discard the active result by epoch. Retain only the unsaved text Map.
  thumbEpoch++;
  thumbQueue.length = 0;
  thumbTried.clear();
  closeMenuIn(panel);
  closePicker(false);
  closePermBand();
  shortcutHint = '';
  recordHint = '';
  systemWindowPicker = false;
  recordSystemPicker = null;
  surface.replaceChildren(emptyEl);
  emptyEl.classList.add('hidden');
  unsubscribe?.();
  unsubscribe = null;
  unsubscribeInput?.();
  unsubscribeInput = null;
}

export function openBoardPanel() {

  // Capture the opener before changing state because rendering moves focus to the input.
  noteOpener();
  build();
  // Prefetch destinations for synchronous access from the cross-computer copy menu.
  refreshTransferPeers();
  if (!open) {
    // Close other right panels first to keep only one open.
    if (schedulePanelOpen()) closeSchedulePanel();
    if (notepadPanelOpen()) closeNotepadPanel();
    if (app.panel !== null) setPanel(null);
    open = true;
    focusOnShow = true;
    setSplit(true);
    // Reattach any remaining unsaved web recording row.
    resumeWebRecording(el('board-body'));
    unsubscribe = window.lair.onBoardsChanged(onChanged);
    // Resume thumbnail generation for already visible cards when reconnection or permission changes restore writes.
    unsubscribeInput = onInputOpenChange(isOpen => { if (isOpen) for (const view of views.values()) if (view.visible) wantThumb(view); });
    void loadShortcutHint();
    initialLoad = loadBoards();
  }
  scheduleRender();
}

/** For board screen commands with boardId, open the panel if needed and switch as on tab click. Preserve focus even on first open. */
export async function openBoardById(id: string): Promise<'ok' | 'missing' | 'unavailable'> {

  const list = await window.lair.listBoards();
  if (!list.some(item => item.id === id)) return 'missing';
  const wasOpen = open;
  openBoardPanel();
  if (!wasOpen) focusOnShow = false;
  await initialLoad;
  if (!open) return 'unavailable';
  // Retry unread contents even for the same ID.
  if ((boardId !== id || loadedBoardId !== id) && !await activate(id)) return 'unavailable';
  return open && loadedBoardId === id ? 'ok' : 'unavailable';
}

export function closeBoardPanel() {
  if (!open) return;
  open = false;
  ticket++;
  teardown();
  if (app.panel === null && !schedulePanelOpen() && !notepadPanelOpen()) setSplit(false);
  scheduleRender();
}

export function boardPanelOpen(): boolean { return open; }

/** Loaded and displayed board ID for panels-state. Return null if closed, loading or failed. boardIdPending holds any pending selection. */
export function boardIdNow(): string | null { return open && loadedBoardId ? loadedBoardId : null; }

/** Board selected this opening but still loading or failed. Return null when displayed, unselected or closed. */
export function boardIdPending(): string | null { return open && chosenBoardId && chosenBoardId !== loadedBoardId ? chosenBoardId : null; }

export function renderBoardPanel() {
  const button = el('board-btn');
  // Close when another right panel opens. That panel handles split indicators.
  if (open && (app.panel !== null || schedulePanelOpen() || notepadPanelOpen())) { open = false; ticket++; teardown(); }
  button.classList.toggle('active', open);
  if (!built) return;
  panel.classList.toggle('hidden', !open);
  if (!open) return;
  if (!document.getElementById('workspace')?.classList.contains('split')) setSplit(true);
  // Focus the board surface once when newly visible so paste and Cmd+A work immediately.
  if (focusOnShow) {
    focusOnShow = false;
    surface.focus({ preventScroll: true });
  }
}

/** Queue needThumb capture events throughout app life to generate thumbnails even while closed. */
const captureThumbQueue: { cardId: string; version: number; pxW: number; pxH: number }[] = [];
/** Track cards handled here to prevent simultaneous generation by wantThumb. */
const captureThumbPending = new Set<string>();
let captureThumbBusy = false;

async function pumpCaptureThumbs() {
  if (captureThumbBusy) return;
  captureThumbBusy = true;
  try {
    for (let job = captureThumbQueue.shift(); job; job = captureThumbQueue.shift()) {
      let saved: BoardCard | null = null;
      try {
        if (!inputOpen()) continue;
        const response = await fetch(window.lair.boardImageUrl(job.cardId, job.version, 'original'));
        if (!response.ok) continue;
        const blob = await response.blob();
        const bytes = await thumbFromOriginal(blob, job.pxW, job.pxH);
        saved = await window.lair.setBoardThumb!(job.cardId, job.version, bytes);
      } catch { /* Skip only this card */ } finally {
        captureThumbPending.delete(job.cardId);
      }
      if (saved) { if (open) applyThumb(saved); continue; }
      // On failure let the existing path take over for visible cards.
      const view = open ? views.get(job.cardId) : undefined;
      if (view?.visible) wantThumb(view);
    }
  } finally {
    captureThumbBusy = false;
    if (captureThumbQueue.length) void pumpCaptureThumbs();
  }
}

/** Without the panel, choose the last board, then the first, then create one if none exist. */
async function quickBoardTarget(): Promise<BoardSummary> {
  const bridge = window.lair;
  const list = await bridge.listBoards();
  let last = '';
  try { last = localStorage.getItem(LAST_KEY) || ''; } catch { /* Storage blocked */ }
  return list.find(item => item.id === last) ?? list[0] ?? await bridge.createBoard();
}

/**
 * On the web, capture Lair with the panel closed into the last board, falling back to the first or a new board. Keep the panel closed.
 * This path offers no screen sharing recapture button. imageBusy blocks repeat clicks.
 */
async function quickLairCapture(pick: boolean) {
  if (!inputOpen()) { toast(inputBlockReason() || t('board.blocked.readOnly'), 4000); return; }
  await imageBusy.run(async () => {
    const bridge = window.lair;
    let region: LairRegion | undefined;
    if (pick) {
      toast(t('board.toast.lairPick'), 6000);
      const picked = await pickLairRegion();
      if (!picked) return;
      region = picked;
    }
    // Capture before the view changes, then choose the destination board.
    let blob: Blob;
    let missed = 0;
    try { const shot = await captureLairScreen(region); blob = shot.blob; missed = shot.missed; }
    catch { toast(t('board.error.lairCapture'), 5000); return; }
    try {
      const target = await quickBoardTarget();
      if (target.cardCount >= BOARD_MAX_CARDS) { toast(t('board.toast.cardLimit', { max: BOARD_MAX_CARDS }), 5000); return; }
      const prepared = await prepareBoardImage(blob);
      const w = Math.max(MIN_W, Math.min(prepared.pxW, IMAGE_START_W));
      const h = Math.max(MIN_H, Math.round(w * prepared.pxH / prepared.pxW));
      // Without panel layout to find free space, stagger cards diagonally by card count.
      const shift = snap((target.cardCount % 10) * PICK_GAP);
      const card = await bridge.addBoardImage(target.id, { original: prepared.original, thumb: prepared.thumb, pxW: prepared.pxW, pxH: prepared.pxH, source: 'screen', x: shift, y: shift, w, h });
      if (open && target.id === boardId) insertCard(card);
      const openAction = { label: t('board.toast.openBoard'), run: () => runAfterLeavingSettings(openBoardPanel) };
      if (missed > 0) toast(t('board.toast.lairMissed'), 8000, undefined, openAction);
      else toast(t('board.toast.lairSaved'), 5000, undefined, openAction);
    } catch (reason) {
      if (reason instanceof BoardImageError) toast(reason.reason === 'too-big' ? t('board.toast.tooBig', { name: t('board.card.image') }) : t('board.error.decode'), 5000);
      else fail('add', reason);
    }
  });
}

/** After shortcut capture, open the destination board on the right. Leave open boards, notes and scheduling alone. Replace viewing panels such as files or the library (app.panel). */
function openBoardAfterShortcut(target: string | null): void {
  if (open && boardId && target && target !== boardId && !boardSettingsOpen() && !schedulePanelOpen() && !notepadPanelOpen()) { void activate(target); return; }
  if (open || boardSettingsOpen() || schedulePanelOpen() || notepadPanelOpen()) return;
  if (target) { try { localStorage.setItem(LAST_KEY, target); } catch { /* Storage blocked */ } }
  openBoardPanel();
}

/** For keyboard or palette region and full-screen captures with the panel closed, preserve layout by keeping it closed. Use the last board, then the first or a new one. */
async function quickScreenCapture(kind: 'area' | 'display') {
  const bridge = window.lair;
  if (!bridge.boardCaptureScreen) return;
  if (!inputOpen()) { toast(inputBlockReason() || t('board.blocked.readOnly'), 4000); return; }
  try {
    const target = await quickBoardTarget();
    const result = await bridge.boardCaptureScreen(target.id, kind);
    showCaptureResult(result, target.id, target.name);
    if (result.status === 'added') openBoardAfterShortcut(target.id);
  } catch (reason) { fail('capture', reason); }
}

/** Likewise keep the panel closed for region recording from keyboard or palette. */
async function quickRecordArea() {
  if (!window.lair.boardRecord) return;
  if (!inputOpen()) { toast(inputBlockReason() || t('board.blocked.readOnly'), 4000); return; }
  try { const target = await quickBoardTarget(); if (await recordTo(target.id, target.name, 'area')) openBoardAfterShortcut(target.id); }
  catch (reason) { fail('capture', reason); }
}

/** Keyboard and palette commands open the panel if needed and await initial target board resolution. Explain blocked writes as in the menu. */
async function runCommand(command: BoardCommand): Promise<void> {
  // During recording the same key only asks the main process to stop without opening the panel.
  if (recordRunning && (command === 'record-area' || command === 'record-window' || command === 'record-display')) {
    void window.lair.boardRecordStop?.().catch(() => undefined);
    return;
  }
  // Capture Lair without opening a closed panel so layout changes cannot shift the intended area.
  if (command === 'lair-area' || command === 'lair-screen') {
    const pick = command === 'lair-area';
    if (open && !boardSettingsOpen()) {
      await initialLoad;
      if (open) { await captureLairScreenToBoard(pick); return; }
    }
    await quickLairCapture(pick);
    return;
  }
  // Preserve window layout during captures and region recording by leaving a closed panel closed.
  if (!open && (command === 'capture-area' || command === 'capture-display')) { await quickScreenCapture(command === 'capture-area' ? 'area' : 'display'); return; }
  if (!open && command === 'record-area') { await quickRecordArea(); return; }
  if (!open) openBoardPanel();
  if (!open) return;
  await initialLoad;
  if (!open) return;
  if (command === 'new') { await createBoard(); return; }
  if (command === 'record-web') {
    if (webRecordingActive()) stopWebRecording(false);
    else await recordWeb();
    return;
  }
  const block = writeBlock();
  if (block) { toast(block, 4000); return; }
  if (command === 'add-text') await addText();
  else if (command === 'browser') await (window.lair.boardCaptureBrowser ? captureBrowser() : captureRelayBrowser());
  else if (command === 'browser-area') await (window.lair.boardPickBrowserArea ? pickBrowserArea() : pickRelayBrowserArea());
  else if (command === 'capture-area') await captureScreen('area');
  else if (command === 'capture-display') await captureScreen('display');
  else if (command === 'record-area') await recordClip('area');
  else if (command === 'record-display') await recordClip('display');
  else if (command === 'record-window') await captureWindow(true);
  else await captureWindow();
}

export function wireBoardPanel(): () => void {
  if (wired) return () => {};
  wired = true;
  // shortcuts.ts fills data-command header button tooltips and accessible names with shortcuts. Do not overwrite them here.
  const button = el('board-btn');
  const onClick = () => { if (open) closeBoardPanel(); else openBoardPanel(); };
  button.addEventListener('click', onClick);
  const prompt = el('prompt-input') as HTMLTextAreaElement;
  const pasteClip = (event: ClipboardEvent) => {
    if (event.defaultPrevented || prompt.disabled || prompt.readOnly || app.multiPanes.size > 1 || focusedPane().terminal) return;
    const clipId = event.clipboardData?.getData(CLIP_TYPE);
    if (!clipId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(clipId)) return;
    event.preventDefault();
    void sendToChat({ clipId });
  };
  prompt.addEventListener('paste', pasteClip);
  setBoardCommandRunner(runCommand, () => recordRunning || webRecordingActive());
  // Local desktop only. Generate thumbnails immediately after capture even with the panel closed.
  const thumbsHere = !!window.lair.boardCaptureBrowser && !!window.lair.setBoardThumb;
  // Open the capture board on the right for incoming global capture or recording shortcut cards. Leave existing board or other right panels alone.
  const stopThumbs = window.lair.onBoardsChanged(change => {
    const cardId = change.cardIds?.[0];
    // Leave windows using other right panels such as notes or scheduling untouched. When opening, show the receiving board first.
    if (change.viaShortcut && cardId) openBoardAfterShortcut(change.boardId);
    if (!thumbsHere || !change.needThumb || !cardId) return;
    const { version, pxW, pxH } = change.needThumb;
    if (Math.max(pxW, pxH) <= BOARD_THUMB_SIDE || captureThumbPending.has(cardId)) return;
    captureThumbPending.add(cardId);
    captureThumbQueue.push({ cardId, version, pxW, pxH });
    void pumpCaptureThumbs();
  });
  // Unregister the runner, click handler and thumbnail subscription on every cleanup path.
  return () => {
    setBoardCommandRunner(null);
    button.removeEventListener('click', onClick);
    prompt.removeEventListener('paste', pasteClip);
    stopThumbs?.();
  };
}
