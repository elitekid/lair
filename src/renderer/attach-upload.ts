/**
 * Attachment upload progress and deferred sending after upload.
 * Web uploads report bytes per chunk via bridge-files.ts. Desktop copies have no progress data and skip reporting here.
 * Show an indeterminate bar there. Each chunk updates only its tile's bar and text without rebuilding the list.
 */
import { formatSize, node } from './util.js';
import { fileBadgeIcon } from './icon-render.js';
import { t as composerText } from '../shared/i18n/composer.js';

export interface UploadItem { file: File; sent: number; done: boolean }

type UploadListener = (sessionId: string, kind: 'begin' | 'done') => void;
/**
 * The web bridge (app.js) and UI (work.js) bundles each load this module.
 * Share one state per page via a global symbol. Desktop loads it only once.
 */
interface UploadHub { uploads: Map<string, UploadItem[]>; changed: UploadListener | null }
const HUB = Symbol.for('lair.attachUpload');
const hub: UploadHub = ((globalThis as Record<symbol, UploadHub | undefined>)[HUB] ??= { uploads: new Map(), changed: null });
const uploads = hub.uploads;

/** Notify the UI when uploads start or a file finishes. composer.ts registers once and gets an unsubscribe function. */
export function onUploadChange(listener: UploadListener): () => void {
  hub.changed = listener;
  return () => { if (hub.changed === listener) hub.changed = null; };
}

/** Web files queued for this chat. Immediately render placeholder tiles using these names. */
export function uploadBegin(sessionId: string, files: readonly File[]) {
  uploads.set(sessionId, files.map(file => ({ file, sent: 0, done: false })));
  hub.changed?.(sessionId, 'begin');
}

/** Web file at index has uploaded sent bytes. Update only its bar and text. */
export function uploadProgress(sessionId: string, index: number, sent: number) {
  const item = uploads.get(sessionId)?.[index];
  if (!item) return;
  item.sent = sent;
  paint(sessionId, index, item);
}

/** Web file at index is now attached. */
export function uploadDone(sessionId: string, index: number) {
  const item = uploads.get(sessionId)?.[index];
  if (!item) return;
  item.done = true;
  item.sent = item.file.size;
  paint(sessionId, index, item);
  hub.changed?.(sessionId, 'done');
}

export function uploadItems(sessionId: string): readonly UploadItem[] | undefined { return uploads.get(sessionId); }

/** The caller clears this after upload on either success or failure. */
export function uploadEnd(sessionId: string) { uploads.delete(sessionId); }

/** Bar fraction (0 to 1) and text such as '42% · 18MB'. */
export function uploadRatio(item: UploadItem): number { return item.file.size > 0 ? Math.min(1, item.sent / item.file.size) : item.done ? 1 : 0; }
export function uploadMeta(item: UploadItem): string { return `${Math.round(uploadRatio(item) * 100)}% · ${formatSize(item.file.size)}`; }

function paint(sessionId: string, index: number, item: UploadItem) {
  const tile = document.querySelector<HTMLElement>(`#file-preview [data-up-index="${index}"]`);
  if (!tile || tile.dataset.upSession !== sessionId) return;
  tile.style.setProperty('--p', String(uploadRatio(item)));
  const meta = tile.querySelector('.lair-up-meta');
  const text = uploadMeta(item);
  if (meta && meta.textContent !== text) meta.textContent = text;
}

/**
 * Uploading and failed placeholders share the 48px horizontal attachment layout with a bar below the image.
 * Show byte progress on web or animate back and forth for desktop copies and unnamed selections. Failures get a red border and button.
 */
export function uploadTile(sessionId: string, index: number, name: string, item: UploadItem | undefined, failed: boolean, buttons: HTMLElement[]): HTMLElement {
  const tile = node('div', `file-preview-item lair-att-tile lair-up ${failed ? 'is-failed' : 'is-preparing'}${!failed && !item ? ' is-indeterminate' : ''}`);
  tile.dataset.upSession = sessionId;
  tile.dataset.upIndex = String(index);
  const label = name || composerText(failed ? 'composer.attach.failedUnnamed' : 'composer.attach.preparingUnnamed');
  tile.title = label;
  const box = node('span', 'lair-att-tile-box');
  box.setAttribute('aria-hidden', 'true');
  const pic = node('span', 'lair-att-pic');
  const icon = node('span', 'lair-att-icon');
  icon.innerHTML = fileBadgeIcon(name || 'file', undefined, 40);
  pic.append(icon);
  const bar = node('span', 'lair-up-bar');
  bar.append(node('i'));
  box.append(pic, bar);
  const meta = node('div', 'lair-att-tile-meta');
  const text = failed ? composerText('composer.attach.failed') : item ? uploadMeta(item) : composerText('composer.attach.uploading');
  meta.append(node('span', `lair-att-meta-text lair-up-meta${failed ? ' status-error' : ''}`, text));
  if (item) tile.style.setProperty('--p', String(uploadRatio(item)));
  // Only failed tiles get status regions to avoid announcing every chunk.
  if (failed) tile.setAttribute('role', 'status');
  tile.setAttribute('aria-label', `${label} · ${text}`);
  tile.append(box, node('span', 'file-preview-name', label), meta);
  if (buttons.length) { const row = node('div', 'lair-up-actions'); row.append(...buttons); tile.append(row); }
  return tile;
}

// Send after upload as in Gmail for iOS. Any failure cancels the pending send without sending.

const queued = new Set<string>();

/** Press Send again to cancel. True if scheduled. */
export function toggleSendQueue(sessionId: string): boolean {
  if (queued.delete(sessionId)) return false;
  queued.add(sessionId);
  return true;
}
export function sendQueued(sessionId: string): boolean { return queued.has(sessionId); }
/** Retrieve and clear the pending send. */
export function takeSendQueue(sessionId: string): boolean { return queued.delete(sessionId); }
