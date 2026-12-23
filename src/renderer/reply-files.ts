// Preview and download cards for files produced by this reply.
// Handle only output folder files and changed files. Result cards already show generated Codex images (turn.generated).
// chat.ts passes narrow callbacks for opening files, menus and enlargement to avoid circular imports via panels and image-gallery.
import { syncChatFold } from './chat-folds.js';
import type { FileTarget, Turn } from '../shared/contracts.js';
import { fileKind } from '../shared/file-types.js';
import { RESULT_PRIORITY_KINDS } from '../shared/session-run.js';
import { registerContextMenu, type MenuItem } from './context-menu.js';
import { fileBadgeIcon } from './icon-render.js';
import { toast } from './modals.js';
import { expandMemory } from './reply-extras-menu.js';
import { app } from './state.js';
import { fillMeta, hasThumbnail, paintImage, whenThumb } from './attach-preview.js';
import { basename, messageOf, node } from './util.js';
import { t as chatText } from '../shared/i18n/chat.js';
import { t as replyText } from '../shared/i18n/reply-files.js';

/** Initial visible file count. Show more reveals the rest. */
const SHOWN = 3;
/** Maximum files per reply card. Report the excess as a count. */
const LIMIT = 30;

/** Callbacks from chat.ts keep panels and image-gallery imports out of this module. */
export interface ReplyFilesDeps {
  /** Preview an output file with a localized source label in the header. */
  openPreview: (target: Extract<FileTarget, { resultPath: string }>, opener: HTMLElement, info: { prompt?: string; source: (language: Parameters<typeof replyText.in>[0]) => string }) => void;
  /** File row context menu group for opening, copying and related actions. */
  menuGroup: (target: FileTarget, path: string, open: () => void) => MenuItem[];
  /** Enlarge output images in card order. */
  openImages: (target: Extract<FileTarget, { resultPath: string }>, paths: readonly string[], opener: HTMLElement, thumb: string) => void;
}

/** Remember Show more across reply renders by session and turn key. */
const expanded = expandMemory(200);
/** Shared row menu data including the caller's menuGroup for opening and copying. Menu providers read only this in-memory value. */
const rowMenus = new WeakMap<HTMLElement, { target: FileTarget; path: string; open: () => void; menuGroup: ReplyFilesDeps['menuGroup'] }>();

registerContextMenu({
  selector: '.reply-file',
  longPress: true,
  build: el => {
    const item = rowMenus.get(el as HTMLElement);
    return item ? [item.menuGroup(item.target, item.path, item.open)] : null;
  },
});

/**
 * Include only turn outputs the backend can open, namely resultFiles excluding 'mentioned' entries, and checkpoint files.
 * Omit paths found only in turn.changes because the backend cannot open them. Exclude deletions and generated images shown in result cards. Deduplicate paths.
 */
export function producedPaths(turn: Turn): string[] {
  const generated = new Set((turn.generated ?? []).map(image => image.path));
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (path: string) => { if (path && !seen.has(path) && !generated.has(path)) { seen.add(path); out.push(path); } };
  for (const file of turn.resultFiles ?? []) if (file.source === 'changed') add(file.path);
  for (const file of turn.checkpoint?.files ?? []) if (file.kind !== 'deleted') add(file.path);
  return out;
}

/** Attachment chips and output cards share this download button with different className values. Use only the preview panel's saveFileCopy contract. */
export function saveCopyButton(target: FileTarget, name: string, className: string): HTMLButtonElement {
  const button = node('button', className, chatText('chat.attachment.download'));
  button.type = 'button';
  button.title = chatText('chat.attachment.downloadAria', { name });
  button.setAttribute('aria-label', button.title);
  button.disabled = app.backendUnavailable || app.restarting;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const saved = await window.lair.saveFileCopy(target);
      if (saved) toast(chatText('chat.attachment.saved', { path: saved.path }), 4000);
    } catch (reason) {
      toast(chatText('chat.attachment.saveFailed', { reason: messageOf(reason) }), 6000);
    } finally { button.disabled = app.backendUnavailable || app.restarting; }
  });
  return button;
}

function fileRow(sessionId: string, turnId: string, prompt: string | undefined, path: string, deps: ReplyFilesDeps, images: () => readonly string[], compact: boolean): HTMLElement {
  const name = basename(path);
  const target: FileTarget = { sessionId, turnId, resultPath: path };
  const row = node('li', 'reply-file');
  row.title = path;
  // Show the image thumbnail slot immediately and keep the type icon if loading fails.
  const lead = node('button', 'reply-file-lead');
  lead.type = 'button';
  lead.innerHTML = fileBadgeIcon(name, undefined, 28);
  lead.setAttribute('aria-label', replyText('replyFiles.previewAria', { name }));
  const preview = node('button', 'reply-file-btn is-primary', replyText('replyFiles.preview'));
  preview.type = 'button';
  preview.title = replyText('replyFiles.previewAria', { name });
  preview.setAttribute('aria-label', preview.title);
  preview.disabled = app.backendUnavailable || app.restarting;
  const open = () => deps.openPreview(target, preview, { prompt, source: language => replyText.in(language, 'replyFiles.source') });
  preview.addEventListener('click', open);
  lead.addEventListener('click', open);
  rowMenus.set(row, { target, path, open, menuGroup: deps.menuGroup });
  // Clicks on the name, size or empty space invoke the first button (icon or card image). Buttons handle their own clicks.
  row.addEventListener('click', event => { if (!(event.target as Element).closest('button')) row.querySelector('button')?.click(); });
  // Show muted metadata such as "PNG · 412KB" below the name. Fetch and cache size once when visible. Keep only the type on failure.
  const text = node('div', 'reply-file-text');
  const meta = node('span', 'reply-file-meta');
  fillMeta(meta, name, target);
  text.append(node('span', 'reply-file-name', name), meta);
  const save = saveCopyButton(target, name, 'reply-file-btn');
  row.append(lead, text, preview, save);
  // Load thumbnails for visible images including SVG, PDF, DOCX, XLSX and PPTX. Use cached results immediately via whenThumb. Keep the icon row on failure.
  if (hasThumbnail(name)) {
    const isImage = fileKind(name) === 'image';
    whenThumb(target, row, url => {
      if (!isImage || compact) {
        // For documents and images already linked inline (compact), preview on thumbnail click and avoid a second large image card.
        lead.classList.add('is-thumb');
        paintImage(lead, url, () => lead.classList.remove('is-thumb'));
        return;
      }
      if (row.classList.contains('is-figure')) return;
      // Replace image rows with a 400px image and enlarge and download controls. Keep them in the same li for the .reply-file context menu.
      row.classList.add('is-figure');
      const zoom = () => deps.openImages(target, images(), figure, url);
      const figure = node('button', 'reply-file-figure');
      figure.type = 'button';
      figure.setAttribute('aria-label', replyText('replyFiles.thumbAria', { name }));
      const pic = node('span', 'reply-file-figure-pic');
      // Fall back to the icon row for broken images.
      paintImage(pic, url, () => { row.classList.remove('is-figure'); row.replaceChildren(lead, text, preview, save); });
      figure.append(pic);
      figure.addEventListener('click', zoom);
      const enlarge = node('button', 'reply-file-btn is-primary', replyText('replyFiles.enlarge'));
      enlarge.type = 'button';
      enlarge.title = replyText('replyFiles.thumbAria', { name });
      enlarge.setAttribute('aria-label', enlarge.title);
      enlarge.addEventListener('click', zoom);
      const bar = node('div', 'reply-file-bar');
      bar.append(text, enlarge, save);
      row.replaceChildren(figure, bar);
    });
  }
  return row;
}

/** Original targets of rendered [data-local-image] elements. The input already excludes code, images beyond the render limit, schemes and network paths. */
function decoded(target: string): string {
  try { return decodeURIComponent(target); } catch { return target; }
}
/** Normalize slashes and collapse . and .. segments. Resolve relative paths against base (working directory). */
function resolvedPath(base: string, target: string): string {
  const clean = target.replace(/^(?:\.\/+)+/, '');
  const joined = /^(?:\/|[A-Za-z]:[\\/])/.test(clean) ? clean : `${base}/${clean}`;
  const parts: string[] = [];
  // Treat backslashes as separators only in drive-prefixed Windows paths. Elsewhere they are filename characters.
  for (const part of (/^[A-Za-z]:/.test(joined) ? joined.replace(/\\/g, '/') : joined).split('/')) {
    if (part === '..') { if (parts.length > 1) parts.pop(); } else if (part !== '.' && (part || !parts.length)) parts.push(part);
  }
  return parts.join('/');
}

/** Output card below completed noFolder replies, or null without files. Defer hidden rows and their thumbnail requests until Show more. */
export function replyFiles(input: { sessionId: string; turnId: string; prompt?: string; paths: string[]; drawn?: string[]; base?: string }, deps: ReplyFilesDeps): HTMLElement | null {
  const { sessionId, turnId, prompt } = input;
  // Above the limit, prioritize user-facing outputs such as images and documents while preserving their relative order.
  const viewable = (path: string): boolean => RESULT_PRIORITY_KINDS.includes(fileKind(basename(path)));
  const paths = (input.paths.length > LIMIT ? [...input.paths.filter(viewable), ...input.paths.filter(path => !viewable(path))] : input.paths).slice(0, LIMIT);
  if (!paths.length) return null;
  const omitted = input.paths.length - paths.length;
  const memoryKey = `${sessionId}:${turnId}`;
  const wrap = node('div', 'reply-files');
  wrap.dataset.role = 'reply-files';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', replyText('replyFiles.label'));
  const list = node('ul', 'reply-files-list');
  // Use compact thumbnail rows for images actually rendered inline via ![](target) to avoid showing large duplicates.
  // Match the percent-decoded target to the output path by file identity. Keep same-named files in other directories expanded.
  // Match backend lookup order, trying the literal path before decoding only if absent. If the literal path identifies another output, that file was rendered.
  const base = input.base ?? '';
  const resolvedPaths = new Set(input.paths.map(path => resolvedPath(base, path)));
  const drawn = new Set<string>();
  for (const target of input.drawn ?? []) {
    const exact = resolvedPath(base, target);
    drawn.add(exact);
    const plain = decoded(target);
    if (!resolvedPaths.has(exact) && !/^[\\/]{2}/.test(plain)) drawn.add(resolvedPath(base, plain));
  }
  const linked = (path: string): boolean => fileKind(basename(path)) === 'image' && drawn.has(resolvedPath(base, path));
  const images = () => paths.filter(path => fileKind(basename(path)) === 'image' && !linked(path));
  const make = (path: string) => fileRow(sessionId, turnId, prompt, path, deps, images, linked(path));
  const rows: HTMLElement[] = paths.slice(0, SHOWN).map(make);
  list.append(...rows);
  wrap.append(list);
  if (paths.length > SHOWN) {
    const hiddenCount = paths.length - SHOWN;
    const toggle = node('button', 'reply-files-more', replyText('replyFiles.more', { n: hiddenCount }));
    toggle.type = 'button';
    const extra = omitted > 0 ? node('span', 'reply-files-capped', replyText('replyFiles.capped', { n: omitted })) : null;
    if (extra) extra.hidden = true;
    const apply = (expand: boolean) => {
      if (expand && rows.length === SHOWN) {
        const more = paths.slice(SHOWN).map(make);
        rows.push(...more);
        list.append(...more);
      }
      rows.forEach((row, index) => { if (index >= SHOWN) row.hidden = !expand; });
      if (extra) extra.hidden = !expand;
      syncChatFold(toggle, expand, undefined, wrap);
      toggle.textContent = expand ? replyText('replyFiles.fold') : replyText('replyFiles.more', { n: hiddenCount });
    };
    toggle.addEventListener('click', () => {
      const expand = toggle.getAttribute('aria-expanded') !== 'true';
      expanded.set(memoryKey, expand);
      apply(expand);
    });
    wrap.append(toggle);
    if (extra) wrap.append(extra);
    apply(expanded.get(memoryKey));
  }
  return wrap;
}
