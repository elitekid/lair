// Image viewer using the existing .lightbox* window structure with navigation, position,
// download, copy, focus trapping and restoration, and dialog semantics. Use only item callbacks without calling window.lair.
// No listeners, timers or observers while closed. Create DOM and document listeners on open and release everything on close except DOM during fade-out.
import { t } from '../shared/i18n/image-viewer.js';
import { attachZoom, type ZoomController } from './image-zoom.js';
import { closeContextMenu, contextMenuTarget, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { toast } from './modals.js';
import { icon } from './icon-render.js';
import { messageOf } from './util.js';
import { dataUrlBlob } from './data-url.js';
import { coverWindowButtons } from './window-cover.js';

export interface ViewerItem {
  /** Image identity within the list for original caching and position retention */
  key: string;
  /** Alt text also used as the dialog aria-label. */
  label: string;
  /** Small image URL to show when the original cannot open. */
  thumb?: string;
  /** Known original dimensions before displaying the small image. */
  originalSize?: { width: number; height: number };
  /** Read the original display URL. */
  load(): Promise<string>;
  /** Read a thumbnail URL if no small image exists and original display fails. */
  loadThumbnail?(): Promise<string | null>;
  /** Download action. Hide the button when absent. */
  download?(): Promise<void>;
  /**
   * Hide Copy when missing or null. Disable until the original is ready. The viewer passes the displayed original URL so items need not store it.
   * Called directly in the click handler. Start the clipboard write immediately.
   */
  copy?: ((url: string) => Promise<void>) | null;
  /** Optional extra menu items such as opening as a file after Copy image and Download. Read only memory. */
  menu?(): MenuGroup[] | null;
}

export interface OpenViewerOptions {
  items: ViewerItem[];
  index: number;
  /** When opened from chat, only pane changes involving that conversation close this view. */
  sessionId?: string;
  /** Restore focus here on close. Mount in this element's document body. */
  opener: HTMLElement;
}

const FADE_MS = 120;
const CACHE_MAX = 3;
const BACKDROP_SLOP = 6;
/** Use icon() on every render to support icon packs. */
const GLYPH = {
  fit: (): string => icon('corners-in', 18),
  download: (): string => icon('download-simple', 18),
  copy: (): string => icon('copy', 18),
  prev: (): string => icon('caret-left', 18),
  next: (): string => icon('caret-right', 18),
};

interface Viewer {
  /** Increment on each open to identify the viewer for AI screen commands */
  id: number;
  doc: Document;
  view: Window;
  root: HTMLElement;
  stage: HTMLElement;
  loadingNotice: HTMLElement;
  failed: HTMLElement;
  count: HTMLElement;
  zoomLabel: HTMLElement;
  buttons: { out: HTMLButtonElement; in: HTMLButtonElement; fit: HTMLButtonElement; actual: HTMLButtonElement; download: HTMLButtonElement; copy: HTMLButtonElement; close: HTMLButtonElement; prev: HTMLButtonElement; next: HTMLButtonElement };
  items: ViewerItem[];
  index: number;
  opener: HTMLElement;
  zoom: ZoomController;
  abort: AbortController;
  selection: AbortController | null;
  /** Recent original URLs by key in oldest-first insertion order. Discard on close. */
  cache: Map<string, string>;
  shown: 'none' | 'thumb' | 'original';
  /** Whether an original URL request is pending. Request only one at a time. */
  loading: boolean;
  /** Selection changed during loading. Read the then-current item on completion. */
  again: boolean;
  copying: boolean;
  closed: boolean;
  /** Restore OS window controls when closing begins. */
  uncover: () => void;
}

let active: Viewer | null = null;
let lastViewerId = 0;
let fading: { root: HTMLElement; timer: number; view: Window } | null = null;

const current = (v: Viewer): ViewerItem => v.items[v.index];

function make<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(doc: Document, className: string, label: string, glyph?: string, text?: string): HTMLButtonElement {
  const element = make(doc, 'button', className);
  element.type = 'button';
  element.title = label;
  element.setAttribute('aria-label', label);
  if (glyph) element.innerHTML = glyph;
  else if (text !== undefined) element.textContent = text;
  return element;
}

function clearFading() {
  if (!fading) return;
  const old = fading;
  fading = null;
  try { old.view.clearTimeout(old.timer); } catch { /* Window closed */ }
  old.root.remove();
}

async function decodeImage(doc: Document, url: string, signal: AbortSignal): Promise<HTMLImageElement> {
  signal.throwIfAborted();
  const image = make(doc, 'img');
  const cancel = () => image.removeAttribute('src');
  signal.addEventListener('abort', cancel, { once: true });
  try {
    image.src = url;
    await image.decode();
    signal.throwIfAborted();
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('Image has no dimensions');
    return image;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function setImage(v: Viewer, image: HTMLImageElement, kind: 'thumb' | 'original') {
  v.shown = kind;
  v.loadingNotice.hidden = true;
  v.failed.hidden = true;
  image.draggable = false;
  image.alt = current(v).label;
  const size = kind === 'thumb' ? current(v).originalSize : undefined;
  v.zoom.show(image, size ?? { width: image.naturalWidth, height: image.naturalHeight });
  v.stage.replaceChildren(image);
  v.stage.setAttribute('aria-busy', 'false');
  sync(v);
}

function showFailure(v: Viewer) {
  v.loadingNotice.hidden = true;
  v.failed.hidden = false;
  v.stage.setAttribute('aria-busy', 'false');
  sync(v);
}

/** Sync buttons, position and name to current item and state without reading layout. */
function sync(v: Viewer) {
  const item = current(v);
  const total = v.items.length;
  v.root.setAttribute('aria-label', item.label);
  const multi = total > 1;
  v.count.hidden = !multi;
  v.buttons.prev.hidden = !multi;
  v.buttons.next.hidden = !multi;
  if (multi) {
    v.count.textContent = t('imageViewer.position', { n: v.index + 1, total });
    v.buttons.prev.disabled = v.index <= 0;
    v.buttons.next.disabled = v.index >= total - 1;
  }
  v.buttons.download.hidden = !item.download;
  v.buttons.copy.hidden = !item.copy;
  v.buttons.copy.disabled = v.shown !== 'original' || v.copying;
  const failedDownload = v.failed.querySelector('button');
  if (failedDownload) failedDownload.hidden = !item.download;
  const loaded = v.shown !== 'none';
  for (const key of ['out', 'in', 'fit', 'actual'] as const) v.buttons[key].disabled = !loaded;
  // If disabling an end button loses focus, move to Close to keep Tab inside.
  const focused = v.doc.activeElement;
  if (focused && focused.tagName === 'BUTTON' && v.root.contains(focused) && (focused as HTMLButtonElement).disabled) v.buttons.close.focus({ preventScroll: true });
}

function remember(v: Viewer, key: string, url: string) {
  v.cache.delete(key);
  v.cache.set(key, url);
  while (v.cache.size > CACHE_MAX) {
    const oldest = v.cache.keys().next().value as string;
    v.cache.delete(oldest);
  }
}

/** Read missing original URLs serially. After a selection during loading read the last selection on completion. */
async function startLoad(v: Viewer) {
  if (v.closed) return;
  const item = current(v);
  let signal: AbortSignal | undefined;
  try {
    let url = v.cache.get(item.key);
    if (url === undefined) {
      if (v.loading) { v.again = true; return; }
      v.loading = true;
      try {
        url = await item.load();
        if (!v.closed && current(v).key === item.key) remember(v, item.key, url);
      } finally {
        v.loading = false;
        const wanted = v.again;
        v.again = false;
        if (!v.closed && wanted && current(v).key !== item.key && !v.cache.has(current(v).key)) void startLoad(v);
      }
    } else remember(v, item.key, url);
    if (v.closed || current(v).key !== item.key) return;
    signal = v.selection?.signal;
    if (!signal) return;
    const image = await decodeImage(v.doc, url, signal);
    if (!signal.aborted) setImage(v, image, 'original');
  } catch {
    if (signal?.aborted || v.closed || current(v).key !== item.key || v.shown === 'original') return;
    v.cache.delete(item.key);
    // Use thumbnails directly for SVG attachments and results without original views.
    const selection = v.selection;
    if (!selection || selection.signal.aborted) return;
    try {
      const thumb = item.thumb || await item.loadThumbnail?.();
      if (thumb) {
        const image = await decodeImage(v.doc, thumb, selection.signal);
        if (!selection.signal.aborted) setImage(v, image, 'thumb');
        return;
      }
    } catch { /* Show the error below if both reads fail. */ }
    if (!selection.signal.aborted) showFailure(v);
  }
}

/** Show only the loading notice while reading the original. */
function showCurrent(v: Viewer) {
  v.selection?.abort();
  v.selection = new AbortController();
  v.zoom.reset();
  v.zoomLabel.textContent = '';
  v.stage.replaceChildren();
  v.stage.setAttribute('aria-busy', 'true');
  v.shown = 'none';
  v.loadingNotice.hidden = false;
  v.failed.hidden = true;
  sync(v);
  void startLoad(v);
}

function go(v: Viewer, delta: number) {
  const next = Math.min(Math.max(v.index + delta, 0), v.items.length - 1);
  if (next === v.index) return;
  v.index = next;
  showCurrent(v);
}

function copyCurrent(v: Viewer) {
  if (v.closed) return;
  const item = current(v);
  if (!item.copy || v.shown !== 'original' || v.copying) return;
  const url = v.cache.get(item.key);
  if (url === undefined) return;
  v.copying = true;
  sync(v);
  let pending: Promise<void>;
  // Start immediately within the user gesture for Safari clipboard access. Never await first.
  try { pending = item.copy(url); } catch (error) { pending = Promise.reject(error); }
  pending.then(
    () => toast(t('imageViewer.copied'), undefined, undefined, undefined, undefined, v.doc),
    () => toast(t('imageViewer.copyFailed'), undefined, undefined, undefined, undefined, v.doc),
  ).finally(() => {
    if (v.closed) return;
    v.copying = false;
    sync(v);
  });
}

function downloadCurrent(v: Viewer) {
  if (v.closed) return;
  const item = current(v);
  if (!item.download) return;
  item.download().catch(error => toast(messageOf(error), undefined, undefined, undefined, undefined, v.doc));
}

function trapTab(v: Viewer, event: KeyboardEvent) {
  const focusable = Array.from(v.root.querySelectorAll<HTMLButtonElement>('button')).filter(element => !element.disabled && !element.hidden && !element.closest('[hidden]'));
  if (!focusable.length) { event.preventDefault(); return; }
  const at = focusable.indexOf(v.doc.activeElement as HTMLButtonElement);
  if (event.shiftKey) {
    if (at <= 0) { event.preventDefault(); focusable[focusable.length - 1].focus({ preventScroll: true }); }
  } else if (at < 0 || at === focusable.length - 1) {
    event.preventDefault();
    focusable[0].focus({ preventScroll: true });
  }
}

function onKeyDown(v: Viewer, event: KeyboardEvent) {
  // Defer to an open shared menu. Allow Shift+F10 and ContextMenu to open it.
  if (contextMenuTarget()) return;
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) return;
  if (event.isComposing || event.keyCode === 229) return;
  // Stop other handlers in this document from triggering background shortcuts. Preserve default key behavior.
  event.stopPropagation();
  if (event.key === 'Escape') { event.preventDefault(); closeImageViewer(); return; }
  if (event.key === 'Tab') { trapTab(v, event); return; }
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const target = event.target as Element | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
    event.preventDefault();
    go(v, event.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (v.zoom.handleKey(event)) event.preventDefault();
}

/** Close any open viewer and restore focus to its opener. Ignore when closed. */
export function closeImageViewer() {
  const v = active;
  if (!v) return;
  active = null;
  v.closed = true;
  // Restore window controls at close start without waiting for fade-out.
  v.uncover();
  // Close any shared menu opened inside so it cannot invoke actions on closed viewer items.
  if (contextMenuTarget()?.closest('.image-viewer') === v.root) closeContextMenu();
  v.abort.abort();
  v.selection?.abort();
  v.zoom.detach();
  v.cache.clear();
  v.items = [];
  v.root.classList.add('is-closing');
  if (v.opener.isConnected) { try { v.opener.focus({ preventScroll: true }); } catch { /* Document closed */ } }
  let reduce = false;
  try { reduce = v.view.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* Document closed */ }
  if (reduce) { v.root.remove(); return; }
  const timer = v.view.setTimeout(() => { if (fading?.root === v.root) fading = null; v.root.remove(); }, FADE_MS);
  fading = { root: v.root, timer, view: v.view };
}

/** Open the viewer, closing any existing viewer without restoring focus first. */
export function openImageViewer(options: OpenViewerOptions) {
  if (!options.items.length) return;
  // When the new opener is inside the previous root, inherit its opener to restore the original focus on close.
  const opener = active && active.root.contains(options.opener) ? active.opener : options.opener;
  // Acquire before closing the previous overlay to keep the hide count above zero during replacement.
  const uncover = coverWindowButtons();
  if (active) closeImageViewer();
  clearFading();
  const doc = opener.ownerDocument;
  const view = doc.defaultView ?? window;
  const index = Math.min(Math.max(Math.trunc(options.index) || 0, 0), options.items.length - 1);

  const root = make(doc, 'div', 'lightbox image-viewer');
  root.setAttribute('data-lair-overlay-free', '');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', options.items[index].label);

  const stage = make(doc, 'div', 'lightbox-content');
  const loadingNotice = make(doc, 'div', 'image-viewer-loading', t('imageViewer.loading'));
  loadingNotice.setAttribute('role', 'status');

  const toolbar = make(doc, 'div', 'lightbox-toolbar image-viewer-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  const out = button(doc, 'iv-out', t('imageViewer.zoomOut'), undefined, '−');
  const zoomLabel = make(doc, 'span', 'lightbox-zoom-label');
  const zoomIn = button(doc, 'iv-in', t('imageViewer.zoomIn'), undefined, '+');
  const fit = button(doc, 'iv-fit', t('imageViewer.fit'), GLYPH.fit());
  const actual = button(doc, 'iv-actual', t('imageViewer.actual'), undefined, '1:1');
  const download = button(doc, 'iv-download', t('imageViewer.download'), GLYPH.download());
  const copy = button(doc, 'iv-copy', t('imageViewer.copy'), GLYPH.copy());
  toolbar.append(out, zoomLabel, zoomIn, fit, actual, download, copy);

  const close = button(doc, 'lightbox-close', t('imageViewer.close'), icon('x', 18));
  const prev = button(doc, 'image-viewer-nav is-prev', t('imageViewer.prev'), GLYPH.prev());
  const next = button(doc, 'image-viewer-nav is-next', t('imageViewer.next'), GLYPH.next());
  const count = make(doc, 'div', 'image-viewer-count');
  count.setAttribute('aria-live', 'polite');

  const failed = make(doc, 'div', 'image-viewer-failed');
  failed.hidden = true;
  failed.setAttribute('role', 'alert');
  failed.append(make(doc, 'span', '', t('imageViewer.loadFailed')));
  const failedDownload = button(doc, 'image-viewer-failed-download', t('imageViewer.download'), undefined, t('imageViewer.download'));
  failed.append(failedDownload);

  root.append(stage, loadingNotice, failed, toolbar, close, prev, next, count);

  const abort = new AbortController();
  const { signal } = abort;
  const zoom = attachZoom(stage, { keys: false });
  const v: Viewer = {
    id: ++lastViewerId, doc, view, root, stage, loadingNotice, failed, count, zoomLabel,
    buttons: { out, in: zoomIn, fit, actual, download, copy, close, prev, next },
    items: options.items.slice(), index, opener, zoom, abort, selection: null,
    cache: new Map(), shown: 'none',
    loading: false, again: false, copying: false, closed: false, uncover,
  };
  active = v;

  zoom.onChange(scale => {
    const label = `${Math.round(scale * 100)}%`;
    if (zoomLabel.textContent !== label) zoomLabel.textContent = label;
  });
  out.addEventListener('click', () => zoom.zoomOut(), { signal });
  zoomIn.addEventListener('click', () => zoom.zoomIn(), { signal });
  fit.addEventListener('click', () => zoom.fit(), { signal });
  actual.addEventListener('click', () => zoom.actual(), { signal });
  download.addEventListener('click', () => downloadCurrent(v), { signal });
  failedDownload.addEventListener('click', () => downloadCurrent(v), { signal });
  copy.addEventListener('click', () => copyCurrent(v), { signal });
  close.addEventListener('click', () => closeImageViewer(), { signal });
  prev.addEventListener('click', () => go(v, -1), { signal });
  next.addEventListener('click', () => go(v, 1), { signal });

  // Close only for presses and releases both on the backdrop, away from images and buttons, with at most 6px movement. Ignore drag and pinch endings.
  let down: { x: number; y: number } | null = null;
  root.addEventListener('pointerdown', event => {
    const target = event.target;
    const onBackground = (target === root || target === stage) && event.isPrimary && (event.pointerType !== 'mouse' || event.button === 0);
    down = onBackground ? { x: event.clientX, y: event.clientY } : null;
  }, { signal });
  root.addEventListener('pointerup', event => {
    const start = down;
    down = null;
    if (!start || !event.isPrimary) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > BACKDROP_SLOP) return;
    // Pointer capture always targets the stage. Inspect the element under the release point once on release.
    const at = doc.elementFromPoint(event.clientX, event.clientY);
    if (at === root || at === stage) closeImageViewer();
  }, { signal });
  root.addEventListener('pointercancel', () => { down = null; }, { signal });
  doc.addEventListener('keydown', event => onKeyDown(v, event), { capture: true, signal });
  const paneChanged = (event: Event) => {
    const target = (event as CustomEvent<{ sessionId: string | null } | null>).detail;
    if (!target || (target.sessionId && target.sessionId === options.sessionId)) closeImageViewer();
  };
  doc.addEventListener('lair:pane-change', paneChanged, { signal });
  if (doc !== document) document.addEventListener('lair:pane-change', paneChanged, { signal });

  // Mount in the same top layer inside native modals so clicks and focus reach the image.
  const front = doc.activeElement?.closest<HTMLDialogElement>('dialog:modal') ?? doc.querySelector<HTMLDialogElement>('dialog:modal');
  (front ?? doc.body).append(root);
  front?.addEventListener('close', () => {
    if (front.open) return;
    doc.body.append(root);
    close.focus({ preventScroll: true });
  }, { signal });
  close.focus({ preventScroll: true });
  showCurrent(v);
}

/**
 * Replace an open viewer list to enable position and navigation when conversation data arrives later. Ignore when closed.
 * index locates the current item in the new list. Preserve original loading and zoom for unchanged items.
 */
export function updateViewerItems(items: ViewerItem[], index: number) {
  const v = active;
  if (!v || !items.length) return;
  const before = current(v).key;
  v.items = items.slice();
  v.index = Math.min(Math.max(Math.trunc(index) || 0, 0), items.length - 1);
  if (current(v).key === before) {
    // Use new callbacks for copy, menus and other actions even for the same image. Continue loading if the original is missing.
    const size = current(v).originalSize;
    if (v.shown === 'thumb' && size) v.zoom.setOriginalSize(size);
    sync(v);
    return;
  }
  showCurrent(v);
}

/** Whether the viewer is open, for read-only checks elsewhere */
export function imageViewerOpen(): boolean {
  return active !== null;
}

/** Current viewer state for image-viewer-state. Read memory only. Return null when closed. */
export function viewerSnapshot() {
  const v = active;
  if (!v || v.closed) return null;
  const item = current(v);
  return {
    viewerId: v.id, index: v.index, total: v.items.length, key: item.key, label: item.label, shown: v.shown, failed: !v.failed.hidden,
    ready: viewerReady(v), zoom: Math.round(v.zoom.scale() * 100),
  };
}

/** Whether the current image was decoded and displayed. */
function viewerReady(v: Viewer): boolean {
  return v.shown !== 'none';
}

export type ViewerControlAction = 'previous' | 'next' | 'zoom-in' | 'zoom-out' | 'fit' | 'actual' | 'close';
export type ViewerControlOutcome =
  | { kind: 'none' } | { kind: 'other' } | { kind: 'edge' } | { kind: 'not-loaded' } | { kind: 'closed' }
  | { kind: 'done'; index: number; total: number; zoom: number; changed: boolean };

/** Run button actions for image-viewer-control only when id matches the current viewer. Avoid reading viewer state after close because items is empty. */
export function viewerControl(id: number, action: ViewerControlAction): ViewerControlOutcome {
  const v = active;
  if (!v || v.closed) return { kind: 'none' };
  if (v.id !== id) return { kind: 'other' };
  if (action === 'close') { closeImageViewer(); return { kind: 'closed' }; }
  let changed = true;
  if (action === 'previous' || action === 'next') {
    const delta = action === 'previous' ? -1 : 1;
    if (v.index + delta < 0 || v.index + delta > v.items.length - 1) return { kind: 'edge' };
    go(v, delta);
  } else {
    if (!viewerReady(v)) return { kind: 'not-loaded' };
    const before = v.zoom.scale();
    if (action === 'zoom-in') v.zoom.zoomIn();
    else if (action === 'zoom-out') v.zoom.zoomOut();
    else if (action === 'fit') v.zoom.fit();
    else v.zoom.actual();
    changed = Math.abs(v.zoom.scale() - before) > 1e-6;
  }
  return { kind: 'done', index: v.index, total: v.items.length, zoom: Math.round(v.zoom.scale() * 100), changed };
}

// Inside the viewer (image, backdrop, buttons or focused button via Shift+F10), offer Copy image for visible originals with copy and Download
// when download exists. Append current menu() extras. Read memory only without IPC.
// browser-panel.ts already installs wireContextMenu per detached document. Skip duplicate registration.
registerContextMenu({
  selector: '.image-viewer',
  longPress: true,
  build: () => {
    const v = active;
    if (!v || v.closed) return null;
    const item = current(v);
    const groups: MenuGroup[] = [];
    const own: MenuItem[] = [];
    if (item.copy && v.shown === 'original' && v.cache.has(item.key)) own.push({ label: t('imageViewer.copy'), icon: 'copy', run: () => copyCurrent(v) });
    if (item.download) own.push({ label: t('imageViewer.download'), icon: 'arrow-down', run: () => downloadCurrent(v) });
    if (own.length) groups.push(own);
    const extra = item.menu?.();
    if (extra) groups.push(...extra);
    return groups.length ? groups : null;
  },
});

/** Web image copying requires ClipboardItem and a secure connection. */
export function canBrowserCopyImage(): boolean {
  return typeof ClipboardItem !== 'undefined' && window.isSecureContext && typeof navigator.clipboard?.write === 'function';
}

async function toPngBlob(url: string): Promise<Blob> {
  let blob = url.startsWith('data:') ? dataUrlBlob(url) : null;
  if (!blob) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`image fetch ${response.status}`);
    blob = await response.blob();
  }
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas unavailable');
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => (result ? resolve(result) : reject(new Error('png encode failed'))), 'image/png'));
  } finally {
    bitmap.close();
  }
}

/**
 * Call web image copy directly in the button handler. Start the clipboard write immediately and supply PNG creation as a Promise
 * because Safari requires write to start within a user gesture.
 */
export function browserCopyImage(url: string): Promise<void> {
  const png = toPngBlob(url);
  png.catch(() => { /* write receives this rejection. Avoid an unhandled rejection if writing could not start. */ });
  try {
    return navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  } catch (error) {
    return Promise.reject(error);
  }
}
