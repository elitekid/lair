// Group gallery images by type within the clicked turn. Open viewed image rows directly from their rendered list.
import type { FileTarget, SessionImageItem, SessionImageKind } from '../shared/contracts.js';
import { t } from '../shared/i18n/image-viewer.js';
import { closeImageViewer, openImageViewer, updateViewerItems, viewerSnapshot, browserCopyImage, canBrowserCopyImage, type OpenViewerOptions, type ViewerItem } from './image-viewer.js';
import { openPreview, targetKey } from './panels.js';
import { isWebClient } from './web-notify.js';
import { fileThumbnailRemembered } from './thumbs.js';
import { basename } from './util.js';

/** Match file panel img previews using desktop data URLs or remote file IDs and web file URLs. Return null for non-images. */
export function imageDisplayUrl(file: { kind: string; dataUrl?: string }): string | null {
  const url = file.dataUrl;
  if (file.kind !== 'image' || !url) return null;
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,/i.test(url)) return url;
  // Stream remote images using the guest-supplied file ID.
  if (window.lair.remote.mode === 'remote' && (/^lair-media:\/\/v\/[0-9a-f-]{36}$/.test(url) || /^\/lair\/web\/file\?t=/.test(url))) return url;
  return null;
}

/** Get the image display URL. Reject unreadable targets and non-images. */
export async function previewImageUrl(target: FileTarget): Promise<string> {
  const file = await window.lair.previewFile(target);
  const url = imageDisplayUrl(file);
  if (!url) throw new Error(t('imageViewer.loadFailed'));
  return url;
}

/**
 * Web copy requires a secure context and ClipboardItem and uses the viewer's original URL. Desktop copy uses the main process bridge.
 * The viewer supplies the URL while displaying the original so items need no separate copy.
 */
export function viewerCopy(target: FileTarget): ((url: string) => Promise<void>) | null {
  if (isWebClient()) return canBrowserCopyImage() ? url => browserCopyImage(url) : null;
  return () => window.lair.copyImage(target).then(ok => { if (!ok) throw new Error(t('imageViewer.copyFailed')); });
}

/**
 * Check saveFileCopy eligibility including paths from replies (replyPath).
 * All file targets can start saving. History alone cannot guarantee success. Sensitive locations or cross-device conversations may still be rejected.
 */
export function canSaveTarget(_target: FileTarget): boolean {
  return true;
}

/**
 * Make this image keyboard accessible with button role, tabindex, Enter and Space. Bind listeners only to this element.
 * Enter and Space invoke the caller's existing click handler.
 */
export function makeImageOpenable(image: HTMLElement, name: string) {
  image.tabIndex = 0;
  image.setAttribute('role', 'button');
  image.setAttribute('aria-label', t('imageViewer.openAria', { name: name || t('imageViewer.title') }));
  image.addEventListener('keydown', event => {
    if (event.target !== image || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    image.click();
  });
}

export function openViewer(options: OpenViewerOptions) {
  openImageViewer(options);
}

interface ItemSource { key: string; label: string; thumb?: string; target: FileTarget; canSave: boolean; opener?: HTMLElement; /** Reuse this fetched original display URL in load when available. */ loaded?: string }

/** File image item. The viewer retains the original URL and supplies it on copy. */
function buildItem(source: ItemSource): ViewerItem {
  const { target } = source;
  const download = source.canSave && canSaveTarget(target) ? () => window.lair.saveFileCopy(target).then(() => undefined) : undefined;
  return {
    key: source.key,
    label: source.label,
    thumb: source.thumb,
    load: () => (source.loaded === undefined ? previewImageUrl(target) : Promise.resolve(source.loaded)),
    ...('attachmentId' in target || 'resultPath' in target ? { loadThumbnail: () => fileThumbnailRemembered(target) } : {}),
    copy: viewerCopy(target),
    ...(download ? { download } : {}),
    // The shared viewer menu provides copy and download. Include only extra actions here.
    menu: () => [[{ label: t('imageViewer.openAsFile'), icon: 'arrow-square-out', run: () => {
      closeImageViewer();
      void openPreview(target, source.opener ?? document.body);
    } }]],
  };
}

/**
 * Read browser evidence via 'browser-capture' without FileTarget or extra menu items.
 * Use saveCapture and copyCapture bridges. Offer web copy only where browser copy works.
 */
export function captureItem(sessionId: string, turnId: string, captureId: string, label: string, thumb?: string): ViewerItem {
  const ref = { sessionId, turnId, captureId };
  const web = isWebClient();
  return {
    key: `b:${sessionId}:${turnId}:${captureId}`,
    label,
    thumb,
    load: () => window.lair.request({ kind: 'browser-capture', sessionId, turnId, captureId }).then(result => result.dataUrl),
    download: () => window.lair.saveCapture(ref, `capture-${captureId.slice(0, 8)}.jpg`).then(() => undefined),
    copy: web
      ? (canBrowserCopyImage() ? url => browserCopyImage(url) : null)
      : () => window.lair.copyCapture(ref).then(ok => { if (!ok) throw new Error(t('imageViewer.copyFailed')); }),
  };
}

/** Convert runtime image descriptors to viewer items or null for unreadable formats. Fetch only the currently viewed original. */
export function itemFromImage(image: SessionImageItem, sessionId: string, opener?: HTMLElement): ViewerItem | null {
  if (image.capture) return captureItem(sessionId, image.capture.turnId, image.capture.captureId, image.label);
  if (image.target) return buildItem({ key: image.key, label: image.label, target: image.target, canSave: image.canSave, opener });
  return null;
}

/** Group request and follow-up instruction attachments together. */
function imageGroup(kind: SessionImageKind): SessionImageKind {
  return kind === 'steer-attachment' ? 'attachment' : kind;
}

/** Viewed image keys differ from reply image keys even for the same file. */
function viewedImageKey(target: Extract<FileTarget, { replyImage: string }>): string {
  return `v:${target.sessionId}:${target.turnId}:${target.replyImage}`;
}

function legacyViewedKey(key: string): string | undefined {
  if (key.startsWith('v:')) return `i:${key.slice(2)}`;
  return undefined;
}

export function findConversationImage(images: SessionImageItem[], key: string): SessionImageItem | undefined {
  const legacy = legacyViewedKey(key);
  let alias: SessionImageItem | undefined;
  let legacyMatch: SessionImageItem | undefined;
  for (const image of images) {
    if (!image.capture && !image.target) continue;
    if (image.key === key) return image;
    if (!alias && image.aliases?.includes(key)) alias = image;
    if (legacy && !legacyMatch && ((image.kind === 'reply-image' && image.key === legacy) || image.aliases?.includes(legacy))) {
      legacyMatch = image;
    }
  }
  return alias ?? legacyMatch;
}

/** Filter older host responses by selected turn and type too. Legacy reply-image combined viewed and reply images. */
export function conversationItems(
  images: SessionImageItem[], sessionId: string, wanted: string, opener: HTMLElement,
  scope?: { turnId: string; group: SessionImageKind; first: ViewerItem },
): { items: ViewerItem[]; index: number } | null {
  const selected = scope
    ? images.find(image => (image.capture || image.target) && image.turnId === scope.turnId && image.key === wanted
      && (imageGroup(image.kind) === scope.group || (image.kind === 'reply-image' && scope.group === 'answer-image')))
    : findConversationImage(images, wanted);
  if (!selected) return null;
  const group = imageGroup(selected.kind);
  const single = group === 'reply-image' || (legacyViewedKey(wanted) !== undefined && group !== 'viewed-image');
  const items: ViewerItem[] = [];
  let index = -1;
  for (const image of images) {
    if (image.turnId !== selected.turnId || imageGroup(image.kind) !== group) continue;
    if (single && image !== selected) continue;
    const built = itemFromImage(image, sessionId, opener);
    if (!built) continue;
    if (image === selected) {
      index = items.length;
      const first = scope?.first;
      items.push(first ? { ...built, ...first, download: built.download ?? first.download } : built);
    } else items.push(built);
  }
  return index < 0 ? null : { items, index };
}

/** Open the clicked image first. Enable navigation when the turn list arrives while continuing the original request. */
export function openConversationItem(sessionId: string, turnId: string | undefined, group: SessionImageKind, first: ViewerItem, opener: HTMLElement) {
  openViewer({ items: [first], index: 0, opener, sessionId });
  if (!turnId) return;
  const mine = viewerSnapshot()?.viewerId;
  window.lair.request({ kind: 'session-images', sessionId, turnId }).then(images => {
    if (viewerSnapshot()?.viewerId !== mine) return;
    const found = conversationItems(images, sessionId, first.key, opener, { turnId, group, first });
    if (found) updateViewerItems(found.items, found.index);
  }).catch(() => { /* Stay in single-image mode. */ });
}

/** Enlarge a conversation file image. */
export function openConversationImage(
  sessionId: string,
  clicked: FileTarget,
  opener: HTMLElement,
  options: { label?: string; thumb?: string; canSave?: boolean; loaded?: string; viewed?: true } = {},
) {
  const key = options.viewed && 'replyImage' in clicked ? viewedImageKey(clicked) : targetKey(clicked);
  const first = buildItem({ key, label: options.label || t('imageViewer.title'), thumb: options.thumb, target: clicked, canSave: options.canSave === true, opener, loaded: options.loaded });
  if (!('turnId' in clicked) || 'replyPath' in clicked) {
    openViewer({ items: [first], index: 0, opener, sessionId });
    return;
  }
  const group = 'attachmentId' in clicked ? 'attachment'
    : 'generatedPath' in clicked ? 'generated'
      : 'resultPath' in clicked ? 'result-file'
        : options.viewed ? 'viewed-image' : 'answer-image';
  openConversationItem(sessionId, clicked.turnId, group, first, opener);
}

/** Open directly in viewed-row order. Bind the cached thumbnail and original loading only to the selected item. */
export function openViewedImages(
  clicked: Extract<FileTarget, { replyImage: string }>, paths: readonly string[], opener: HTMLElement, thumb: string,
) {
  const index = paths.indexOf(clicked.replyImage);
  if (index < 0) return;
  const { sessionId } = clicked;
  const items = paths.map((path, at) => {
    const target = { ...clicked, replyImage: path };
    return buildItem({ key: viewedImageKey(target), label: basename(path), target, canSave: !/^[\\/]{2}/.test(path), opener,
      ...(at === index ? { thumb } : {}) });
  });
  openViewer({ items, index, opener, sessionId });
}

/** Open result cards directly as a group since display order and targets are known. */
export function openResultImages(
  clicked: Extract<FileTarget, { resultPath: string }>, paths: readonly string[], opener: HTMLElement, thumb: string,
) {
  const index = paths.indexOf(clicked.resultPath);
  if (index < 0) return;
  const items = paths.map((path, at) => {
    const target = { ...clicked, resultPath: path };
    return buildItem({ key: targetKey(target), label: basename(path), target, canSave: true, opener,
      ...(at === index ? { thumb } : {}) });
  });
  openViewer({ items, index, opener, sessionId: clicked.sessionId });
}
