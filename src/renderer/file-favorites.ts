// File drawer favorites tab with stacked current conversation and named project sections.
// Read only while visible, coalescing conversation events without watchers or polling. Reuse reads for stars on other tabs.
// Avoid circular imports of UI state and drawer modules. The drawer supplies values via wireFavorites.
import type { FileFavoriteItem, FileFavorites } from '../shared/requests/file-favorites.js';
import { fileKind } from '../shared/file-types.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { cachedFavorites, favoriteFold, favoritesHidden, forgetFavorites, rememberFavorites, setFavorite, setFavoriteLookups } from './file-favorite-cache.js';
import { fileMenuGroups, type FileMenuSpec } from './file-menu.js';
import { openWith, revealFile, where } from './file-open-actions.js';
import { fileIcon, fileToneKind, icon } from './icon-render.js';
import { escapeHtml, formatRelativeTime } from './util.js';
import { t } from '../shared/i18n/library.js';
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import type { ExternalEditor } from '../shared/contracts.js';

export interface FavoriteDeps {
  /** Focused conversation, undefined for a new conversation pane */
  sessionId(): string | undefined;
  /** Conversation project or undefined if unassigned */
  project(sessionId: string): { id: string; name: string; path: string } | undefined;
  /** Conversation working folder */
  root(sessionId: string): string;
  /** Whether the file drawer is visible */
  visible(): boolean;
  /** Open in the viewer using workspacePath even outside the working folder */
  open(path: string, opener: HTMLElement): void;
  /** Empty state text when no favorites exist */
  emptyHtml(): string;
}

const ROWS = 5;
const DIFF_ROWS = 4;
const GATHER_MS = 600;
const DEFAULT_EDITOR = { id: 'default', name: '', line: false } as ExternalEditor;

let deps: FavoriteDeps | null = null;
let box: HTMLElement | null = null;
let shownSession: string | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
/** Sections expanded via Show more and row IDs showing changes or all changes. Clear on conversation changes. */
const moreOpen = new Set<string>();
const diffOpen = new Set<string>();
const diffAll = new Set<string>();
/** Map rendered row elements to entries for menu and button lookup */
let rowItems = new WeakMap<Element, { sessionId: string; item: FileFavoriteItem }>();
/** Last rendered section text. Skip redraw if unchanged. */
let drawn = '';

/** Muted second line shows the relative folder inside the base (base name for direct children), an outside-project label beyond the project or the full folder otherwise. */
function folderText(item: FileFavoriteItem, base: string, hasProject: boolean): string {
  const root = base.replace(/[\\/]+$/, '');
  if (root && favoriteFold(item.folder) === favoriteFold(root)) return root.split(/[\\/]/).pop() || root;
  if (root && favoriteFold(item.folder).startsWith(`${favoriteFold(root)}/`)) return item.folder.slice(root.length + 1);
  if (hasProject && item.outsideProject) return t('library.fav.outside');
  return item.folder;
}

function statHtml(item: FileFavoriteItem): string {
  if (item.state !== 'changed') return '';
  if (item.added === undefined && item.removed === undefined) {
    const when = item.mtime ? ` · ${formatRelativeTime(item.mtime)}` : '';
    return `<span class="fl-time">${escapeHtml(t('library.fav.changed') + when)}</span>`;
  }
  const label = escapeHtml(t('library.fav.statTitle'));
  return `<button class="fl-fav-stat versions-stat" type="button" aria-expanded="${diffOpen.has(item.id)}" title="${label}" aria-label="${label}: ${escapeHtml(item.name)}"><span class="rc-add">+${item.added ?? 0}</span><span class="rc-del">−${item.removed ?? 0}</span></button>`;
}

function diffHtml(item: FileFavoriteItem): string {
  if (!diffOpen.has(item.id) || item.state !== 'changed') return '';
  const lines = [...(item.addedLines ?? []).map(text => ({ kind: 'add', text })), ...(item.removedLines ?? []).map(text => ({ kind: 'del', text }))];
  const all = diffAll.has(item.id);
  const shown = all ? lines : lines.slice(0, DIFF_ROWS);
  const hidden = lines.length - shown.length + (item.moreLines ?? 0);
  const body = shown.map(line => `<div class="md-chg" data-kind="${line.kind}"><span class="md-chg-sign">${line.kind === 'add' ? '+' : '−'}</span><span>${escapeHtml(line.text)}</span></div>`).join('');
  const more = hidden <= 0 ? '' : !all && lines.length > shown.length
    ? `<button class="md-chg-expand fl-fav-diff-more" type="button">${escapeHtml(t('library.fav.moreLines', { n: hidden }))}</button>`
    : `<div class="fl-fav-diff-note">${escapeHtml(t('library.fav.moreLines', { n: hidden }))}</div>`;
  const since = item.seenAt ? `<span class="fl-fav-diff-note">${escapeHtml(t('library.fav.since', { time: formatRelativeTime(item.seenAt) }))}</span>` : '';
  return `<div class="fl-fav-diff" data-fav-diff="${escapeHtml(item.id)}">${body}${more}<div class="fl-fav-diff-foot"><button class="fl-folder-btn fl-fav-open" type="button">${escapeHtml(t('library.fav.openFile'))}</button>${since}</div></div>`;
}

function rowHtml(item: FileFavoriteItem, base: string, hasProject: boolean): string {
  const missing = item.state === 'missing';
  const kind = fileKind(item.name);
  const button = (cls: string, iconName: string, label: string) =>
    `<button class="${cls}" type="button" tabindex="-1" title="${escapeHtml(label)}" aria-label="${escapeHtml(`${label}: ${item.name}`)}">${icon(iconName)}</button>`;
  const actions = button('fl-act-fav is-on', 'star-fill', t('library.fav.remove'))
    + (missing ? '' : button('fl-act-default', 'arrow-square-out', where(t('library.row.openDefault'))) + button('fl-act-reveal', 'folder-open', where(t('library.row.reveal'))));
  const broken = missing ? `<span class="fl-tag-broken">${escapeHtml(t('library.fav.missing'))}</span>` : '';
  return `<div class="fl-row fl-row2${missing ? ' broken' : ''}" data-fav="${escapeHtml(item.id)}" role="group" tabindex="0" aria-label="${escapeHtml(item.name)}" title="${escapeHtml(item.path)}">
    <div class="fl-row-icon kind-${missing ? 'broken' : fileToneKind(item.name, kind)}">${missing ? icon('warning') : fileIcon(item.name, kind)}</div>
    <div class="fl-row-meta">
      <div class="fl-row2-line1"><span class="fl-row2-name">${escapeHtml(item.name)}</span>${broken}</div>
      <div class="fl-row2-line2"><span class="fl-row2-path">${escapeHtml(folderText(item, base, hasProject))}</span>${statHtml(item)}</div>
    </div>
    <div class="fl-row-actions">${actions}</div>
  </div>${diffHtml(item)}`;
}

function sectionHtml(key: string, title: string, items: FileFavoriteItem[], base: string, hasProject: boolean): string {
  if (!items.length) return '';
  const open = moreOpen.has(key);
  const shown = open ? items : items.slice(0, ROWS);
  const more = items.length - shown.length;
  return `<div class="fl-section-title fl-fav-sec">${escapeHtml(title)}</div>${shown.map(item => rowHtml(item, base, hasProject)).join('')}`
    + (more > 0 ? `<button class="fl-fav-more" type="button" data-fav-more="${key}">${escapeHtml(sidebarText('sidebar.active.showMore', { n: more }))}</button>` : '');
}

function allItems(list: FileFavorites): FileFavoriteItem[] { return [...list.session, ...(list.project?.items ?? [])]; }

/**
 * When text matches the previous render even after repeated streaming notifications, retain DOM and update only row targets from the new list.
 * This preserves menus opened here and row focus. Close those menus when text changes because targets change. Leave empty before data arrives.
 */
function draw(): void {
  if (!box || !deps) return;
  const sessionId = deps.sessionId();
  const list = sessionId ? cachedFavorites(sessionId) : undefined;
  const items = list && !favoritesHidden() ? allItems(list) : [];
  let html = '';
  if (list && items.length) {
    const project = deps.project(sessionId!);
    html = sectionHtml('session', t('library.fav.thisChat'), list.session, deps.root(sessionId!), Boolean(list.project))
      + (list.project ? sectionHtml('project', t('library.fav.project', { name: list.project.name }), list.project.items, project?.path ?? '', true) : '');
  } else if (!sessionId || list) html = `<div class="fl-empty-wrap">${deps.emptyHtml()}</div>`;
  else if (failed.has(sessionId)) html = `<div class="fl-error">${escapeHtml(t('library.fav.loadFailed'))}</div>`;
  if (html !== drawn) {
    closeContextMenuIn(box);
    box.innerHTML = drawn = html;
  }
  rowItems = new WeakMap();
  for (const row of box.querySelectorAll('.fl-row[data-fav]')) {
    const id = (row as HTMLElement).dataset.fav;
    const item = items.find(entry => entry.id === id);
    if (item) rowItems.set(row, { sessionId: sessionId!, item });
  }
}

/** Reuse the same favorites body element without reattaching. */
export function favoritesElement(): HTMLElement | null {
  draw();
  return box;
}

/** Conversation whose read failed. Report instead of leaving the body empty. */
const failed = new Set<string>();
/** One pending read per conversation shared by tab selection and body rendering. */
const reading = new Map<string, Promise<FileFavorites | undefined>>();

function readFavorites(sessionId: string): Promise<FileFavorites | undefined> {
  let read = reading.get(sessionId);
  if (!read) {
    read = window.lair.request({ kind: 'file-favorites', sessionId }).then(result => {
      const list = result as unknown as FileFavorites;
      failed.delete(sessionId);
      rememberFavorites(sessionId, list);
      return list;
    }, () => {
      // Clear cached data after conversation deletion or during backend restart.
      failed.add(sessionId);
      forgetFavorites(sessionId);
      return undefined;
    // Reuse this result through the immediate body read after tab selection. Fetch anew from the next task onward.
    }).finally(() => { setTimeout(() => { if (reading.get(sessionId) === read) reading.delete(sessionId); }); });
    reading.set(sessionId, read);
  }
  return read;
}

/** Read and render focused favorites only when visible. fresh signals a change requiring a reread after pending work. */
async function load(fresh: boolean): Promise<void> {
  if (!deps || !box) return;
  const sessionId = deps.sessionId();
  if (sessionId !== shownSession) { moreOpen.clear(); diffOpen.clear(); diffAll.clear(); shownSession = sessionId; }
  if (!sessionId || favoritesHidden() || !deps.visible()) { draw(); return; }
  if (fresh && reading.has(sessionId)) { await reading.get(sessionId); reading.delete(sessionId); }
  await readFavorites(sessionId);
  draw();
}

/** Called by the drawer on focus, screen and conversation changes. Briefly batch conversation changes. */
export function refreshFavorites(gather = false): void {
  // When flushing batched changes, avoid reads started before the notification.
  if (!gather) { const fresh = Boolean(timer); if (timer) { clearTimeout(timer); timer = undefined; } void load(fresh); return; }
  if (timer) return;
  timer = setTimeout(() => { timer = undefined; void load(true); }, GATHER_MS);
}

function rowOf(target: Element): { row: HTMLElement; sessionId: string; item: FileFavoriteItem } | undefined {
  const row = target.closest<HTMLElement>('.fl-row[data-fav]');
  const found = row ? rowItems.get(row) : undefined;
  if (row && found) return { row, ...found };
  const diff = target.closest<HTMLElement>('[data-fav-diff]');
  const prev = diff?.previousElementSibling as HTMLElement | null;
  const hit = prev ? rowItems.get(prev) : undefined;
  return prev && hit ? { row: prev, ...hit } : undefined;
}

function onClick(event: MouseEvent): void {
  if (!(event.target instanceof Element) || !deps) return;
  const target = event.target;
  const more = target.closest<HTMLElement>('[data-fav-more]');
  if (more) { moreOpen.add(more.dataset.favMore!); draw(); return; }
  const hit = rowOf(target);
  if (!hit) return;
  const { row, sessionId, item } = hit;
  const button = target.closest('button');
  if (button?.classList.contains('fl-act-fav')) { void setFavorite(sessionId, item.path, false, item.scope); return; }
  if (button?.classList.contains('fl-act-default')) { void openWith('', item.path, DEFAULT_EDITOR, 'path'); return; }
  if (button?.classList.contains('fl-act-reveal')) { revealFile('', item.path, 'path'); return; }
  if (button?.classList.contains('fl-fav-stat')) { if (!diffOpen.delete(item.id)) diffOpen.add(item.id); draw(); return; }
  if (button?.classList.contains('fl-fav-diff-more')) { diffAll.add(item.id); draw(); return; }
  if (button?.classList.contains('fl-fav-open') || (!button && row.contains(target))) {
    if (item.state !== 'missing') deps.open(item.path, row);
  }
}

function onKey(event: KeyboardEvent): void {
  if (!(event.target instanceof HTMLElement)) return;
  if (event.key === 'Enter' && event.target.matches('.fl-row[data-fav]')) {
    const hit = rowOf(event.target);
    if (hit && hit.item.state !== 'missing' && deps) { event.preventDefault(); deps.open(hit.item.path, hit.row); }
  }
}

/** Shared file menu for favorite rows via right click, Shift+F10 or long press. Read only cached rendered rows. */
export function favoriteRowMenuGroups(el: Element): MenuGroup[] | null {
  const hit = rowOf(el);
  if (!hit || !deps) return null;
  const { row, sessionId, item } = hit;
  const missing = item.state === 'missing';
  const open = deps.open;
  const spec: FileMenuSpec = {
    name: item.name, abs: item.path,
    ...(missing ? {} : { open: { folder: '', path: item.path, source: 'path' as const }, preview: { run: () => open(item.path, row) } }),
    favorite: { sessionId, path: item.path },
  };
  return fileMenuGroups(spec);
}

/** For tab selection, check for any favorites in the focused conversation or its project. */
export async function chatHasFavorites(sessionId: string): Promise<boolean> {
  if (favoritesHidden()) return false;
  const list = await readFavorites(sessionId);
  return list !== undefined && allItems(list).length > 0;
}

/** AI summary of favorites visibility and names and status per section. Read only cached results. */
export function favoritesOverview(): { shown: boolean; session: { name: string; path: string; state: string }[]; project: { name: string; items: { name: string; path: string; state: string }[] } | null } {
  const sessionId = deps?.sessionId();
  const list = sessionId ? cachedFavorites(sessionId) : undefined;
  const brief = (item: FileFavoriteItem) => ({ name: item.name, path: item.path, state: item.state });
  return { shown: Boolean(box?.offsetParent),
    session: list?.session.map(brief) ?? [], project: list?.project ? { name: list.project.name, items: list.project.items.map(brief) } : null };
}

/** Favorites for direct opening from the command palette using the focused conversation cache. */
export function favoritePaletteEntries(): { id: string; name: string; path: string; open: (opener: HTMLElement) => void }[] {
  const sessionId = deps?.sessionId();
  const list = sessionId ? cachedFavorites(sessionId) : undefined;
  if (!list || !deps || favoritesHidden()) return [];
  const open = deps.open;
  return allItems(list).filter(item => item.state !== 'missing').map(item => ({ id: item.id, name: item.name, path: item.path, open: (opener: HTMLElement) => open(item.path, opener) }));
}

/** Create the favorites body for the drawer to mount when selected. Return cleanup for listeners, timers and lookup functions. */
export function wireFavorites(next: FavoriteDeps): () => void {
  deps = next;
  box = document.createElement('div');
  box.className = 'fl-favtab-body';
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', t('library.fav.title'));
  box.addEventListener('click', onClick);
  box.addEventListener('keydown', onKey);
  setFavoriteLookups({
    project: sessionId => { const project = next.project(sessionId); return project && { id: project.id, name: project.name }; },
    root: sessionId => next.root(sessionId),
    updated: sessionId => { if (sessionId === next.sessionId()) draw(); },
  });
  const mine = box;
  return () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    reading.clear();
    mine.removeEventListener('click', onClick);
    mine.removeEventListener('keydown', onKey);
    mine.remove();
    if (box === mine) { box = null; deps = null; drawn = ''; }
    setFavoriteLookups({ project: () => undefined, root: () => '', updated: () => undefined });
  };
}
