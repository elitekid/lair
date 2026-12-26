// Large attachment and output previews for folderless chats include composer tiles, bubble images and document cards, format badges, metadata and cached sizes.
// Chats with and without folders share the layout.
// chat.ts passes narrow BubbleMediaHost callbacks for previews, enlargement and downloads to avoid cycles through panels, image-gallery and reply-files.
// Request thumbnails and sizes only for visible cells via one shared IntersectionObserver. Bounded caches avoid duplicate fetches.
// Update only the receiving image. No timers or subscriptions. Stop observing each cell immediately on first visibility.
import type { Attachment, DocStateView, FileTarget } from '../shared/contracts.js';
import { OFFICE_THUMBNAIL_EXTENSIONS, fileExt, fileKind } from '../shared/file-types.js';
import { fileBadgeIcon, fileIcon } from './icon-render.js';
import { app } from './state.js';
import { createThumbCache, fileThumbnailRemembered } from './thumbs.js';
import { attachmentTitle, formatSize, node } from './util.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as composerText } from '../shared/i18n/composer.js';

/** Show this many document cards per bubble and collapse the rest behind a remaining count. */
const DOC_FOLD_AT = 4;

// Classification and labels

/** Document extensions supporting first-page thumbnails. fileKind handles images separately. Share Office definitions with the backend. */
const PAGED_DOCS = new Set(['pdf', ...OFFICE_THUMBNAIL_EXTENSIONS]);

/** Request thumbnails for images including SVG, PDF, DOCX, XLSX and PPTX. */
export function hasThumbnail(name: string): boolean {
  const kind = fileKind(name);
  return kind === 'image' || (kind === 'doc' && PAGED_DOCS.has(fileExt(name)));
}

/** Uppercase extension or empty text if missing. */
export function typeLabel(name: string): string {
  return name.includes('.') ? fileExt(name).toUpperCase() : '';
}

/** Plain text such as PNG · 412KB. Show only format for null or undefined size, nothing if both unknown and 0B for a fetched zero. */
export function metaText(name: string, size?: number | null): string {
  return [typeLabel(name), size === 0 ? '0B' : typeof size === 'number' && size > 0 ? formatSize(size) : ''].filter(Boolean).join(' · ');
}

/** Lower-left format badge such as PDF, or null if unknown. */
export function formatBadge(name: string): HTMLElement | null {
  const label = typeLabel(name);
  if (!label) return null;
  const badge = node('span', 'lair-att-badge', label);
  badge.setAttribute('aria-hidden', 'true');
  return badge;
}

// Request only on visibility

const waiting = new Map<Element, () => void>();
let observer: IntersectionObserver | null = null;
/**
 * At this threshold stop observing cells detached before visibility (redrawn lists or offscreen attachments) to release references.
 * Clean up inside observer callbacks after registration tasks finish so new cells awaiting insertion remain observed.
 */
const SWEEP_AT = 64;

/** Call run once near the viewport or immediately if observation is unavailable. */
function whenVisible(el: Element, run: () => void) {
  if (typeof IntersectionObserver === 'undefined') { run(); return; }
  observer ??= new IntersectionObserver(entries => {
    if (waiting.size >= SWEEP_AT) for (const old of waiting.keys()) if (!old.isConnected) { observer?.unobserve(old); waiting.delete(old); }
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer?.unobserve(entry.target);
      const job = waiting.get(entry.target);
      waiting.delete(entry.target);
      job?.();
    }
  }, { rootMargin: '200px' });
  waiting.set(el, run);
  observer.observe(el);
}

/** Immediately unobserve removed list cells (root and descendants) so redraws leave no detached cells under observation. */
export function forgetVisibleWithin(root: Element) {
  if (!observer || !waiting.size) return;
  for (const el of waiting.keys()) if (root === el || root.contains(el)) { observer.unobserve(el); waiting.delete(el); }
}

// Thumbnails

/** Bounded URL cache for successes only. fileThumbnailRemembered caches failures for five minutes. */
const THUMB_LIMIT = 120;
const thumbs = createThumbCache(THUMB_LIMIT, true, false);
/** Refetch output thumbnails after this interval, like SIZE_FRESH_MS for sizes. */
const THUMB_FRESH_MS = 60_000;
/** Map target keys to fetch times. Evict oldest above 120 and treat missing timestamps as expired. */
const thumbStamps = new Map<string, number>();

/** Overlay the image and remove broken images to reveal the type icon. CSS reserves height to prevent layout shifts. */
export function paintImage(pic: HTMLElement, url: string, onFail?: () => void) {
  if (pic.classList.contains('has-thumb')) return;
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.loading = 'lazy';
  img.addEventListener('error', () => {
    img.remove();
    pic.classList.remove('has-thumb');
    pic.classList.add('thumb-failed');
    thumbs.forgetUrl(url);
    onFail?.();
  }, { once: true });
  img.src = url;
  pic.append(img);
  pic.classList.add('has-thumb');
}

/** Pass cached thumbnails to apply immediately or fetch when visible. Leave the icon alone on failure. */
export function whenThumb(target: FileTarget, el: HTMLElement, apply: (url: string) => void, live = false) {
  const key = JSON.stringify(target);
  // Expire overwritable output files after one minute for refetching. Keep sent attachments since they are stored copies.
  if ((live || !('attachmentId' in target)) && thumbs.has(key) && Date.now() - (thumbStamps.get(key) ?? 0) >= THUMB_FRESH_MS) thumbs.delete(key);
  const known = thumbs.get(key);
  if (known !== undefined) {
    // Match URL cache recency order so timestamps for live URLs are not evicted early.
    const stamp = thumbStamps.get(key);
    if (stamp !== undefined) { thumbStamps.delete(key); thumbStamps.set(key, stamp); }
    if (known) apply(known);
    return;
  }
  whenVisible(el, () => {
    void thumbs.load(key, () => fileThumbnailRemembered(target, live)).then(url => {
      if (url) {
        thumbStamps.delete(key);
        thumbStamps.set(key, Date.now());
        if (thumbStamps.size > THUMB_LIMIT) thumbStamps.delete(thumbStamps.keys().next().value!);
        if (el.isConnected) apply(url);
      }
    });
  });
}

/** Fill a picture cell such as .lair-att-pic by changing only its image. */
export function lazyThumb(pic: HTMLElement, target: FileTarget, live = false) {
  whenThumb(target, pic, url => paintImage(pic, url), live);
}

// Size cache

const SIZE_LIMIT = 300;
const SIZE_FAILED_MS = 5 * 60_000;
/** Expire sizes after one minute to avoid stale values for overwritten outputs. Recheck visible cells only. */
const SIZE_FRESH_MS = 60_000;
/** Map targets to size or null plus timestamp. Evict oldest first. Retry failures after five minutes and successes after one. */
const sizes = new Map<string, { size: number | null; at: number }>();
const sizeLoads = new Map<string, Promise<number | null>>();

/** Cached size, undefined for a miss or null for a cached failure. */
export function sizeOf(target: FileTarget): number | null | undefined {
  const key = JSON.stringify(target);
  const entry = sizes.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at >= (entry.size === null ? SIZE_FAILED_MS : SIZE_FRESH_MS)) { sizes.delete(key); return undefined; }
  return entry.size;
}

/** Fetch size via window.lair.fileInfo once per target, sharing pending calls. Return null on failure. */
export function loadSize(target: FileTarget): Promise<number | null> {
  const key = JSON.stringify(target);
  const known = sizeOf(target);
  if (known !== undefined) return Promise.resolve(known);
  let pending = sizeLoads.get(key);
  if (!pending) {
    pending = Promise.resolve()
      .then(() => window.lair.fileInfo(target))
      .then(info => (info && Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : null))
      .catch(() => null)
      .then(size => {
        sizeLoads.delete(key);
        sizes.delete(key);
        sizes.set(key, { size, at: Date.now() });
        if (sizes.size > SIZE_LIMIT) sizes.delete(sizes.keys().next().value!);
        return size;
      });
    sizeLoads.set(key, pending);
  }
  return pending;
}

/**
 * Fill the plain metadata span immediately for known size. Otherwise show format first and update once when visible.
 * Skip fetching for null targets such as source chips.
 */
export function fillMeta(el: HTMLElement, name: string, target: FileTarget | null, size?: number | null) {
  // An attachment size of zero means unknown, so fetch it. Display fetched zero as is.
  const known = size && size > 0 ? size : target ? sizeOf(target) : null;
  el.textContent = metaText(name, known);
  if (known === undefined && target) {
    whenVisible(el, () => { void loadSize(target).then(value => { if (value !== null && el.isConnected) el.textContent = metaText(name, value); }); });
  }
}

// Picture cells

function picBox(className: string, iconHtml: string): HTMLElement {
  const pic = node('span', className);
  pic.setAttribute('aria-hidden', 'true');
  const icon = node('span', 'lair-att-icon');
  icon.innerHTML = iconHtml;
  pic.append(icon);
  return pic;
}

/** Export for reuse in the leading picture cell of output rows in reply-files.ts. */
export function iconPic(name: string, className: string, size: number): HTMLElement {
  return picBox(className, fileIcon(name, undefined, size));
}

// Composer tiles

export interface TileOptions {
  /** Attachment target ({sessionId, attachmentId}) */
  target: FileTarget;
  name: string;
  /** Attachment size or zero if unknown. */
  size: number;
  /** Fallback icon when thumbnails fail (usually 28px fileIcon, globe for sources). */
  iconHtml: string;
  /** Source-marked chips such as tab copies skip thumbnails, format badges and size requests. */
  source: boolean;
  /** Cache thumbnails for original references only one minute since originals may change. */
  live?: boolean;
  /** Reuse the composer.ts name button (.lair-file-preview-open) as the name row for menu opening and accessible naming. */
  nameButton: HTMLElement;
  /** True for tiles without an open target (shared attachments). Use a non-button picture without click or hover styling. nameButton may also be a non-button. */
  inert?: boolean;
  /** Remove button (.remove-file) from composer.ts. */
  remove: HTMLButtonElement;
  /** Document read status dot or null. */
  state: HTMLElement | null;
  /** Changed or closed source indicator or null. */
  mark: HTMLElement | null;
}

/**
 * Fill the pending composer chip (.file-preview-item, caller supplies data-attachment-id) with an 84px tile.
 * Reuse composer.ts name and remove buttons unchanged to retain composer-chip-menu.ts context actions, removal and preview.
 * Clicking the picture opens the same preview as clicking the name.
 */
export function composerTile(item: HTMLElement, options: TileOptions) {
  const { target, name, nameButton } = options;
  item.classList.add('lair-att-tile');
  const box = options.inert ? node('span', 'lair-att-tile-box is-static') : node('button', 'lair-att-tile-box');
  if (box instanceof HTMLButtonElement) {
    box.type = 'button';
    box.tabIndex = -1;
    box.addEventListener('click', () => nameButton.click());
  }
  box.setAttribute('aria-hidden', 'true');
  const pic = picBox('lair-att-pic', options.iconHtml);
  box.append(pic);
  if (!options.source) {
    if (fileKind(name) !== 'image') { const badge = formatBadge(name); if (badge) box.append(badge); }
    if (hasThumbnail(name)) lazyThumb(pic, target, options.live);
  }
  const meta = node('div', 'lair-att-tile-meta');
  const text = node('span', 'lair-att-meta-text');
  fillMeta(text, name, options.source ? null : target, options.size);
  meta.append(text);
  if (options.state) meta.append(options.state);
  if (options.mark) meta.append(options.mark);
  item.append(box, nameButton, meta, options.remove);
}

// Large bubble images and document cards

/** Narrow chat.ts callbacks avoid importing panels, image-gallery and reply-files here. */
export interface BubbleMediaHost {
  /** Document read status or undefined. */
  state(attachmentId: string): DocStateView | undefined;
  badge(state: DocStateView | undefined): HTMLElement | null;
  /** File preview in the right panel. */
  open(attachment: Attachment, target: FileTarget, opener: HTMLElement): void;
  /** Enlarged conversation image. */
  openImage(sessionId: string, target: FileTarget, opener: HTMLElement, options: { label: string; thumb?: string }): void;
  /** Download button (reply-files.ts saveCopyButton). */
  save(target: FileTarget, name: string, className: string): HTMLButtonElement;
}

/** Share bubble attachment context hooks. context-menu-surfaces.ts reads only dataset and title on '.message .lair-file-chip'. */
function chipHooks(el: HTMLButtonElement, attachment: Attachment, sessionId: string, turnId: string | undefined) {
  el.dataset.kind = 'attachment';
  el.dataset.filePreview = 'true';
  el.dataset.sessionId = sessionId;
  el.dataset.attachmentId = attachment.id;
  if (turnId) el.dataset.turnId = turnId;
  el.dataset.attachMode = attachment.mode;
  el.title = attachmentTitle(attachment);
  el.disabled = app.backendUnavailable || app.restarting;
}

function bigPhoto(sessionId: string, turnId: string | undefined, attachment: Attachment, host: BubbleMediaHost): HTMLElement {
  const target: FileTarget = { sessionId, turnId, attachmentId: attachment.id };
  const big = node('button', 'lair-file-chip lair-att-big');
  big.type = 'button';
  chipHooks(big, attachment, sessionId, turnId);
  big.setAttribute('aria-label', chatText('chat.attachment.bigAria', { name: attachment.name }));
  const pic = picBox('lair-att-big-pic', fileIcon(attachment.name, undefined, 28));
  let thumb: string | undefined;
  big.append(pic, node('span', 'lair-att-big-zoom', chatText('chat.attachment.enlarge')));
  big.addEventListener('click', () => host.openImage(sessionId, target, big, { label: attachment.name, ...(thumb ? { thumb } : {}) }));
  whenThumb(target, big, url => { thumb = url; paintImage(pic, url, () => { thumb = undefined; }); }, attachment.mode === 'reference');
  // context-menu-surfaces.ts clicks sibling .lair-att-preview and .lair-file-chip-download controls for preview and download.
  // Keep photo row buttons hidden. The display: contents wrapper leaves layout unchanged.
  const wrap = node('span', 'lair-att-photo');
  const preview = node('button', 'lair-att-preview');
  preview.type = 'button';
  preview.hidden = true;
  preview.tabIndex = -1;
  preview.addEventListener('click', () => host.open(attachment, target, big));
  const save = host.save(target, attachment.name, 'lair-file-chip-download');
  save.hidden = true;
  save.tabIndex = -1;
  wrap.append(big, preview, save);
  return wrap;
}

function docCard(sessionId: string, turnId: string | undefined, attachment: Attachment, host: BubbleMediaHost): HTMLElement {
  const target: FileTarget = { sessionId, turnId, attachmentId: attachment.id };
  const name = attachment.name;
  const card = node('div', 'lair-att-card');
  const main = node('button', 'lair-file-chip lair-att-card-main');
  main.type = 'button';
  chipHooks(main, attachment, sessionId, turnId);
  main.setAttribute('aria-label', chatText('chat.attachment.previewAria', { name }));
  const pic = picBox('lair-att-card-pic', fileBadgeIcon(name, undefined, 32));
  const badge = formatBadge(name);
  if (badge) pic.append(badge);
  if (hasThumbnail(name)) lazyThumb(pic, target, attachment.mode === 'reference');
  const text = node('span', 'lair-att-card-text');
  const meta = node('span', 'lair-att-card-meta');
  const metaSpan = node('span', 'lair-att-meta-text');
  fillMeta(metaSpan, name, target, attachment.size);
  meta.append(metaSpan);
  const state = host.badge(host.state(attachment.id));
  if (state) { meta.append(state); main.title = [main.title, state.title].filter(Boolean).join('\n'); }
  text.append(node('span', 'lair-file-chip-name', name), meta);
  main.append(pic, text);
  main.addEventListener('click', () => host.open(attachment, target, main));
  // Download looks for a sibling .lair-file-chip-download so never assign that class to preview.
  const preview = node('button', 'lair-att-card-btn lair-att-preview', chatText('chat.attachment.previewBtn'));
  preview.type = 'button';
  preview.title = chatText('chat.attachment.previewAria', { name });
  preview.setAttribute('aria-label', preview.title);
  preview.disabled = app.backendUnavailable || app.restarting;
  preview.addEventListener('click', () => host.open(attachment, target, preview));
  card.append(main, preview, host.save(target, name, 'lair-file-chip-download lair-att-card-btn'));
  return card;
}

/**
 * Show photos in a large row above the bubble and other files as cards. Return scene attachments unchanged in rest for existing grouped chips.
 * Insert media before the bubble, or null if absent. Load images and request sizes only for visible cells.
 */
export function bubbleMedia(sessionId: string, turnId: string | undefined, attachments: readonly Attachment[], host: BubbleMediaHost): { media: HTMLElement | null; rest: Attachment[] } {
  const rest = attachments.filter(attachment => attachment.scene);
  const lifted = attachments.filter(attachment => !attachment.scene);
  if (!lifted.length) return { media: null, rest };
  const media = node('div', 'lair-att-media');
  const photos = lifted.filter(attachment => fileKind(attachment.name) === 'image');
  if (photos.length) {
    const row = node('div', 'lair-att-photos');
    for (const attachment of photos) row.append(bigPhoto(sessionId, turnId, attachment, host));
    media.append(row);
  }
  // Create up to DOC_FOLD_AT cards initially. Show the remaining count and create more on expansion. Allow collapsing again.
  const docs = lifted.filter(attachment => fileKind(attachment.name) !== 'image');
  const cards = docs.slice(0, DOC_FOLD_AT).map(attachment => docCard(sessionId, turnId, attachment, host));
  media.append(...cards);
  if (docs.length > DOC_FOLD_AT) {
    const extra: HTMLElement[] = [];
    const more = node('button', 'att-fold-toggle att-doc-more', '');
    more.type = 'button';
    const paint = () => {
      const open = extra.length > 0;
      more.textContent = open ? composerText('composer.attach.fold.less') : composerText('composer.attach.fold.more', { n: String(docs.length - DOC_FOLD_AT) });
      more.setAttribute('aria-expanded', String(open));
    };
    more.addEventListener('click', () => {
      if (extra.length) { extra.splice(0).forEach(card => card.remove()); } else {
        for (const attachment of docs.slice(DOC_FOLD_AT)) extra.push(docCard(sessionId, turnId, attachment, host));
        more.before(...extra);
      }
      paint();
    });
    paint();
    media.append(more);
  }
  return { media, rest };
}
