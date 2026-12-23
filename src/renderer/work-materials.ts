// The work materials panel groups one conversation's attachments and results by request.
// Keep scope, pinning, search, filters, view, scroll and unread state separate from the file library.
import { fileNoteText } from './backend-text.js';
import { wireLocal } from '../shared/i18n/wire.js';
import type { Session, SessionFileFilter, SessionFileItem, SessionFileList, TurnStatus } from '../shared/contracts.js';
import { listSessionFilesShared } from './session-files.js';
import { openChanges } from './changes.js';
import { attachBlocked, attachWorkspacePath, createSessionFor } from './composer.js';
import { fileBadgeIcon, fileIcon, fileToneKind, icon } from './icon-render.js';
import { panelNav, panelSeg, type PanelNav, type PanelSeg } from './panel-kit.js';
import { closeContextMenu, openContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { fileMenuGroups } from './file-menu.js';
import { favoriteSpec } from './file-favorite-cache.js';
import { copyablePath, showFileLibrary, fileTarget, jumpToMessage, previewContext, revealInLibrary, showLibraryView, sourceText } from './file-library.js';
import { toast } from './modals.js';
import { closePreview, openPreview, setPanel, type PreviewContext } from './panels.js';
import { panelHeadBack, panelHeadClose } from './right-switch.js';
import {
  active, allPanes, app, executionBlock, focusedPane, focusPane, paneSession, refreshPane, scheduleRender, sessionBlock, sessionExists, setRightPanel, type Pane,
} from './state.js';
import { fileExt, fileKind, matchesFileName } from '../shared/file-types.js';
import { escapeHtml, formatRelativeTime, formatSize, messageOf } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t } from '../shared/i18n/library.js';
import { uiLanguage, type UiLanguage } from '../shared/i18n/core.js';
import { createThumbCache, fileThumbKey, showThumb } from './thumbs.js';

type KindFilter = '' | 'attachment' | 'result' | 'image';
type LayoutMode = 'list' | 'grid';
type Problem = '' | 'preparing' | 'denied' | 'missing' | 'unsupported';

/** Conversation notification batching delay matching the library, cards per render and conversation cache size. */
const GATHER_MS = 600;
const CARD_CHUNK = 80;
const SESSION_LIMIT = 8;
/** Wait briefly after rendering before querying historical versions, at most two concurrently. */
const VERSION_DELAY_MS = 400;
const VERSION_CONCURRENCY = 2;
const VERSION_LOOKUP_LIMIT = 30;
/** Delay retries for failed version keys this long to prevent repeated rendering on persistent failure. */
const VERSION_RETRY_MS = 60_000;
let versionMore = false;
const versionFailedAt = new Map<string, number>();
/** Image preview size limit matching IMAGE_LIMIT in src/backend/files.ts. */
const IMAGE_LIMIT = 20 * 1024 * 1024;
const LAYOUT_KEY = 'lair-next.wm-layout';
const GROUP_KEY = 'lair-next.wm-group';
const NARROW_QUERY = '(max-width: 768px)';
/** Card button type for focus restoration after rendering. */
const CARD_BUTTONS = ['wm-open', 'wm-reattach', 'wm-goto-req', 'wm-reveal', 'wm-version'];

interface SessionData {
  items: SessionFileItem[];
  total: number;
  lastTurn?: SessionFileList['lastTurn'];
  stamp?: string;
  /** Conversations hidden during notifications and skipped. Fetch once when visible again. */
  stale?: boolean;
  /** First response only establishes a baseline. Count new keys as additions afterward. */
  baselined: boolean;
  seen: Set<string>;
  aliasKeys: Map<string, string>;
  marks: Set<string>;
  loaded: boolean;
  failed: boolean;
  queued: boolean;
  full: boolean;
  /** Conversation query sequence prevents late responses from overwriting newer ones for the same conversation. */
  ticket: number;
  /** Highest query number whose response or failure has been applied. */
  settled: number;
  signature: string;
  /** The default list includes only the latest 1000 items. Store separate query results when searching and more exist. */
  found?: { key: string; items: SessionFileItem[] };
  /** Pending search key to prevent duplicate concurrent searches. */
  finding?: string;
  findSeq?: number;
}

interface Group {
  id: string;
  kind: 'pending' | 'queue' | 'turn' | 'file';
  turnId?: string;
  index?: number;
  status?: TurnStatus;
  at?: string;
  prompt?: string;
  items: SessionFileItem[];
}

let materialsNav: PanelNav | null = null;
let layoutSeg: PanelSeg | null = null;

const state = {
  wired: false,
  scope: 'follow' as 'follow' | 'pinned',
  pinned: null as { sessionId: string; title: string } | null,
  query: '',
  kind: '' as KindFilter,
  /** file shows one row per file with earlier versions collapsed. request groups by request. */
  group: (localStorage.getItem(GROUP_KEY) === 'request' ? 'request' : 'file') as 'file' | 'request',
  /** File keys (paths) with expanded version history. */
  openFiles: new Set<string>(),
  layout: (localStorage.getItem(LAYOUT_KEY) === 'grid' ? 'grid' : 'list') as LayoutMode,
  data: new Map<string, SessionData>(),
  /** Increment on every visible state change. Rerender when different from the rendered revision. */
  rev: 0,
  drawnSig: '',
  shown: CARD_CHUNK,
  scrolls: new Map<string, SavedScroll>(),
  /** Preview item key for returning focus to its card button on close. */
  openerKey: null as string | null,
  /** Item previewed when switching to the library. Reopen that preview on return. */
  restoreKey: null as string | null,
  mode: 'off' as 'off' | 'open' | 'stashed',
  /** Conversation shown while work materials are visible. Clear its unread state on conversation change or close. */
  shownSession: undefined as string | undefined,
  followKey: '',
  gatherTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  gather: new Set<string>(),
  queue: [] as string[],
  pumping: false,
  menu: '' as '' | 'scope' | 'more',
  /** Whether to restore saved scroll after rendering the list on conversation change or redisplay. */
  scrollPending: false,
  /** Keep only the latest scheduled scroll restoration (requestAnimationFrame). */
  restoreFrame: undefined as number | undefined,
  /** Increment for each user-requested item jump. Skip normal restoration if incremented after scheduling. */
  moveSeq: 0,
  /** From the library's request materials action, scroll to that section and briefly highlight items. */
  reveal: null as { sessionId: string; turnId?: string; key: string; data: SessionData; need: number } | null,
  versions: new Map<string, 'present' | 'none'>(),
  versionPending: new Set<string>(),
  versionWaiting: [] as Array<() => Promise<void>>,
  versionRunning: 0,
  versionTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  searchTimer: undefined as ReturnType<typeof setTimeout> | undefined,
};

/** Map rendered card keys to items for card button lookups. */
let drawn = new Map<string, SessionFileItem>();
let drawnOrder: string[] = [];
let moreObserver: IntersectionObserver | null = null;
let thumbObserver: IntersectionObserver | null = null;
const thumbCards = new WeakMap<Element, SessionFileItem>();
/** Cache the latest 200 thumbnails including null failures. Evict in insertion order. */
const thumbs = createThumbCache(200, false);

/** Save scroll offset, first visible card and its body-relative position. Grid height changes on rerender can invalidate numeric offsets alone. */
interface SavedScroll { top: number; key?: string; offset: number }

function saveScroll(sessionId: string, body: HTMLElement) {
  const edge = body.getBoundingClientRect().top;
  let key: string | undefined;
  let offset = 0;
  for (const card of Array.from(body.querySelectorAll<HTMLElement>('.wm-card'))) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom > edge) { key = card.dataset.key; offset = rect.top - edge; break; }
  }
  state.scrolls.set(sessionId, { top: body.scrollTop, key, offset });
}

function cancelRestore() {
  if (state.restoreFrame === undefined) return;
  cancelAnimationFrame(state.restoreFrame);
  state.restoreFrame = undefined;
}

/** Restore next frame by reading all coordinates first and writing scrollTop once. Keep only the latest request. */
function scheduleRestore(panel: HTMLElement, body: HTMLElement, target: string | undefined, saved: SavedScroll | undefined) {
  cancelRestore();
  const seq = state.moveSeq;
  state.restoreFrame = requestAnimationFrame(() => {
    state.restoreFrame = undefined;
    if (!body.isConnected || state.mode !== 'open' || state.shownSession !== target) return;
    // Skip regular restoration for pending or just completed user-requested jumps.
    const moved = state.reveal !== null || state.moveSeq !== seq;
    const current = body.scrollTop;
    let next: number | null = null;
    if (!moved) {
      next = saved?.top ?? 0;
      if (saved?.key) {
        const card = Array.from(body.querySelectorAll<HTMLElement>('.wm-card')).find(item => item.dataset.key === saved.key);
        if (card) next = current + card.getBoundingClientRect().top - body.getBoundingClientRect().top - saved.offset;
      }
    }
    const max = Math.max(0, body.scrollHeight - body.clientHeight);
    const shift = next === null ? 0 : Math.min(Math.max(next, 0), max) - current;
    const visible = noticeVisible(panel, shift);
    state.scrollPending = false;
    if (next !== null) body.scrollTop = next;
    syncNotice(panel, visible);
  });
}

const el = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const panelEl = () => document.getElementById('work-materials-panel');
const narrow = () => window.matchMedia(NARROW_QUERY).matches;

/** Prefer stable backend item keys. Derive from position for older hosts as in file-library. */
function itemKey(item: SessionFileItem): string {
  return item.key ?? [item.sessionId, item.turnId ?? '', item.kind, item.attachmentId ?? '', item.path].join('\n');
}

/** Identify attachments by ID across changes to outgoing, queued and request keys. */
function aliasOf(item: SessionFileItem): string | undefined {
  return item.kind === 'attachment' && item.attachmentId ? `att\u0001${item.sessionId}\u0001${item.attachmentId}` : undefined;
}

// Scope and data

// focusedPane() can be empty before panes exist at startup. There is then no conversation to follow.
function followSessionId(pane: Pane | undefined = focusedPane()): string | undefined {
  if (!pane) return undefined;
  return pane.showingNew ? undefined : pane.sessionId;
}

/** Detect focus changes by conversation for chat panes, folder for shell terminals and empty value for new conversations. */
function followKeyOf(pane: Pane | undefined): string {
  const sessionId = followSessionId(pane);
  if (sessionId) return sessionId;
  if (!pane) return '';
  return pane.terminal && !pane.terminal.sessionId ? `folder:${pane.terminal.cwd}` : '';
}

/** Conversation to display. Resume following if the pinned conversation was deleted. */
function targetSession(): string | undefined {
  if (state.scope === 'pinned' && state.pinned) {
    if (sessionExists(state.pinned.sessionId)) return state.pinned.sessionId;
    state.scope = 'follow';
    state.pinned = null;
  }
  return followSessionId();
}

function sessionTitle(sessionId: string): string {
  const listed = app.snapshot?.sessions.find(item => item.id === sessionId)?.title;
  const paned = allPanes().find(pane => pane.session?.id === sessionId)?.session?.title;
  return listed || paned || t('library.files.untitled');
}

function sessionRoot(sessionId: string): string {
  return app.snapshot?.sessions.find(item => item.id === sessionId)?.projectPath
    || allPanes().find(pane => pane.session?.id === sessionId)?.session?.projectPath || '';
}

function protectedIds(): Set<string> {
  const ids = new Set<string>();
  for (const pane of allPanes()) {
    const id = followSessionId(pane);
    if (id) ids.add(id);
  }
  const target = state.mode === 'off' ? undefined : targetSession();
  if (target) ids.add(target);
  return ids;
}

function dataFor(sessionId: string): SessionData {
  let found = state.data.get(sessionId);
  if (found) {
    // Move recently used entries to the end.
    state.data.delete(sessionId);
    state.data.set(sessionId, found);
    return found;
  }
  found = {
    items: [], total: 0, baselined: false, seen: new Set(), aliasKeys: new Map(), marks: new Set(),
    loaded: false, failed: false, queued: false, full: true, ticket: 0, settled: 0, signature: '',
  };
  state.data.set(sessionId, found);
  if (state.data.size > SESSION_LIMIT) {
    const keep = protectedIds();
    for (const id of Array.from(state.data.keys())) {
      if (state.data.size <= SESSION_LIMIT) break;
      if (!keep.has(id) && id !== sessionId) state.data.delete(id);
    }
  }
  return found;
}

/** Fetch baselines for unknown conversation IDs once per visible conversation and again on redisplay after hidden notifications. */
function ensureTracked(sessionId: string | undefined) {
  if (!sessionId) return;
  const known = state.data.get(sessionId);
  if (known) {
    if (known.stale) { known.stale = false; enqueue(sessionId, true); }
    return;
  }
  dataFor(sessionId);
  enqueue(sessionId, false);
}

function enqueue(sessionId: string, auto: boolean) {
  const data = dataFor(sessionId);
  if (data.queued) { if (!auto) data.full = true; return; }
  data.queued = true;
  data.full = !auto;
  state.queue.push(sessionId);
  void pump();
}

/** Fetch sequentially one at a time to avoid simultaneous startup requests from every pane. */
async function pump() {
  if (state.pumping) return;
  state.pumping = true;
  try {
    while (state.queue.length) {
      const sessionId = state.queue.shift()!;
      await runFetch(sessionId);
    }
  } finally { state.pumping = false; }
}

const baseFilter = (): SessionFileFilter => ({ query: '', source: '', kind: '', hideBroken: false });

async function runFetch(sessionId: string) {
  const data = state.data.get(sessionId);
  if (!data) return;
  const auto = !data.full;
  data.queued = false;
  const ticket = ++data.ticket;
  const since = auto && data.stamp && !data.failed ? data.stamp : undefined;
  try {
    const list = await listSessionFilesShared(sessionId, since ? { ...baseFilter(), since } : baseFilter());
    // Discard if this conversation record was removed or a newer lookup started while waiting.
    if (state.data.get(sessionId) !== data || ticket !== data.ticket) return;
    const wasFailed = data.failed;
    data.failed = false;
    data.settled = ticket;
    // If a request materials jump awaits this query, schedule rendering even for unchanged lists so applyReveal runs.
    if (state.reveal?.data === data) touch();
    if (since && list.unchanged === true) { if (wasFailed) touch(); return; }
    applyList(data, list);
    // Refresh active search results when the base list changes.
    if (state.query.trim() && sessionId === targetSession()) void searchOlder(sessionId, true);
    // Rerender even unchanged lists to clear failure notices.
    if (wasFailed) touch();
  } catch {
    if (state.data.get(sessionId) !== data || ticket !== data.ticket) return;
    // Keep existing lists after automatic refresh failures. Show errors on initial load failure.
    data.settled = ticket;
    data.failed = true;
    data.stamp = undefined;
    touch();
  }
}

function applyList(data: SessionData, list: SessionFileList) {
  const baseline = !data.baselined;
  for (const item of list.items) {
    const key = itemKey(item);
    const alias = aliasOf(item);
    const keyKnown = data.seen.has(key);
    const aliasKnown = alias !== undefined && data.seen.has(alias);
    if (aliasKnown && !keyKnown && alias !== undefined) {
      const oldKey = data.aliasKeys.get(alias);
      if (oldKey !== undefined && oldKey !== key && data.marks.delete(oldKey)) data.marks.add(key);
    }
    if (!baseline && !keyKnown && !aliasKnown) data.marks.add(key);
    data.seen.add(key);
    if (alias !== undefined) { data.seen.add(alias); data.aliasKeys.set(alias, key); }
  }
  data.baselined = true;
  const present = new Set(list.items.map(itemKey));
  for (const key of Array.from(data.marks)) if (!present.has(key)) data.marks.delete(key);
  data.items = list.items;
  data.total = list.total;
  data.lastTurn = list.lastTurn;
  data.stamp = list.stamp;
  data.loaded = true;
  const signature = [list.total, list.lastTurn?.id ?? '', list.lastTurn?.status ?? '', data.marks.size,
    ...list.items.map(item => `${itemKey(item)}|${item.available ? 1 : 0}|${item.problem ?? ''}|${item.turnStatus ?? ''}|${item.modifiedAt ?? ''}|${item.size ?? ''}`)].join('\n');
  if (signature === data.signature) return;
  data.signature = signature;
  touch();
}

/** UI state changed. Schedule list and pane header button rendering. */
function touch() {
  state.rev += 1;
  scheduleRender();
}

/** Batch conversation change notifications and silently refresh only conversations visible in panes or currently displayed. */
function sessionChanged(sessionId?: string, _change?: unknown, scope?: string) {
  if (scope === 'list' || scope === 'pane-sets' || scope === 'schedules') return;
  const ids = sessionId ? [sessionId] : Array.from(state.data.keys());
  for (const id of ids) if (state.data.has(id)) state.gather.add(id);
  if (!state.gather.size || state.gatherTimer) return;
  state.gatherTimer = setTimeout(() => {
    state.gatherTimer = undefined;
    const ids = Array.from(state.gather);
    state.gather.clear();
    // Fetch only pane conversations and the one shown in materials. Refresh others on redisplay. Previously each event fetched six to eight tracked conversations even with panels closed.
    const keep = protectedIds();
    // Also fetch the pinned target even with materials closed since the switcher reads its addition count.
    const target = targetSession();
    if (target) keep.add(target);
    for (const id of ids) {
      if (keep.has(id)) { enqueue(id, true); continue; }
      const data = state.data.get(id);
      if (data) data.stale = true;
    }
  }, GATHER_MS);
}

// Unread items

function clearMarks(sessionId: string | undefined) {
  const data = sessionId ? state.data.get(sessionId) : undefined;
  if (!data || !data.marks.size) return;
  data.marks.clear();
  data.signature = '';
  touch();
}

function clearMark(item: SessionFileItem) {
  const data = state.data.get(item.sessionId);
  if (!data?.marks.delete(itemKey(item))) return;
  data.signature = '';
  touch();
}

/** Whether materials currently shows this conversation, including while covered by a preview. */
function showingSession(sessionId: string | undefined): boolean {
  const on = app.panel === 'materials' || (app.panel === 'file' && app.materialsOpen);
  return on && targetSession() === sessionId;
}

// Sections and visible items

function kindMatches(item: SessionFileItem): boolean {
  if (state.kind === 'attachment') return item.kind === 'attachment';
  if (state.kind === 'result') return item.kind === 'result';
  if (state.kind === 'image') return fileKind(item.name) === 'image';
  return true;
}

function filtering(): boolean {
  return Boolean(state.query.trim() || state.kind);
}

function visibleItems(data: SessionData): SessionFileItem[] {
  if (!filtering()) return data.items;
  // Use server search results already filtered by name and path if available. Otherwise filter the base list.
  if (data.found && data.found.key === searchKey()) return data.found.items.filter(kindMatches);
  return data.items.filter(item => kindMatches(item) && matchesFileName(item.name, state.query));
}

/**
 * When a query exists and total exceeds the received count, search again with that query to include older files.
 * The server filters before truncating to the latest 1000 so query can find older items. Skip without a query or truncation.
 */
/** Type filters available before server truncation use origin for attachments and results and file kind for images. */
function searchFilter(query: string): SessionFileFilter {
  const kind = state.kind === 'image' ? 'image' : '';
  const source: SessionFileFilter['source'] = state.kind === 'attachment' || state.kind === 'result' ? state.kind : '';
  return { ...baseFilter(), query, kind, source };
}

const searchKey = () => `${state.query.trim()}\n${state.kind}`;

async function searchOlder(sessionId: string, again = false) {
  const data = state.data.get(sessionId);
  if (!data) return;
  const query = state.query.trim();
  const key = searchKey();
  if (!query || data.total <= data.items.length) {
    if (data.found) { data.found = undefined; touch(); }
    return;
  }
  if (!again && (data.found?.key === key || data.finding === key)) return;
  data.finding = key;
  const seq = data.findSeq = (data.findSeq ?? 0) + 1;
  try {
    const list = await listSessionFilesShared(sessionId, searchFilter(query));
    if (state.data.get(sessionId) !== data || searchKey() !== key || data.findSeq !== seq) return;
    data.found = { key, items: list.items };
    touch();
  } catch { /* On failure retain matches from the cached base list. */ }
  finally { if (data.findSeq === seq) data.finding = undefined; }
}

/** Group outgoing attachments, queued requests and individual requests with newest requests first. */
function buildGroups(data: SessionData, items: SessionFileItem[]): Group[] {
  const pending: SessionFileItem[] = [];
  const queued: SessionFileItem[] = [];
  const turns = new Map<string, Group>();
  const files = new Map<string, Group>();
  for (const item of items) {
    if (item.via === 'pending') { pending.push(item); continue; }
    if (item.via === 'queue') { queued.push(item); continue; }
    if (state.group === 'file') {
      const path = item.path || itemKey(item);
      let file = files.get(path);
      if (!file) { file = { id: `file:${path}`, kind: 'file', items: [] }; files.set(path, file); }
      file.items.push(item);
      continue;
    }
    const id = item.turnId ?? '';
    let group = turns.get(id);
    if (!group) {
      group = { id: `turn:${id}`, kind: 'turn', turnId: id || undefined, items: [] };
      turns.set(id, group);
    }
    if (group.index === undefined && item.turnIndex !== undefined) group.index = item.turnIndex;
    group.status ??= item.turnStatus;
    group.at ??= item.turnAt ?? item.createdAt;
    group.prompt ??= item.prompt;
    group.items.push(item);
  }
  if (state.group === 'file') {
    const newest = (a: SessionFileItem, b: SessionFileItem) => (b.turnIndex ?? -1) - (a.turnIndex ?? -1) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''));
    const list = Array.from(files.values());
    for (const file of list) file.items.sort(newest);
    list.sort((a, b) => newest(a.items[0]!, b.items[0]!));
    const out: Group[] = [];
    if (pending.length) out.push({ id: 'pending', kind: 'pending', items: pending });
    if (queued.length) out.push({ id: 'queue', kind: 'queue', items: queued });
    return out.concat(list);
  }
  const last = data.lastTurn;
  if (last && !filtering()) {
    let group = turns.get(last.id);
    // Keep an empty latest request section only while running.
    if (!group && active(last.status)) {
      group = { id: `turn:${last.id}`, kind: 'turn', turnId: last.id, items: [] };
      turns.set(last.id, group);
    }
    if (group) {
      group.index = last.index;
      group.status = last.status;
      group.at = last.createdAt;
      group.prompt = last.prompt;
    }
  }
  const ordered = Array.from(turns.values()).sort((a, b) => {
    if (a.index !== undefined && b.index !== undefined) return b.index - a.index;
    return String(b.at ?? '').localeCompare(String(a.at ?? ''));
  });
  const out: Group[] = [];
  if (pending.length) out.push({ id: 'pending', kind: 'pending', items: pending });
  if (queued.length) out.push({ id: 'queue', kind: 'queue', items: queued });
  // Hide older request sections without files.
  ordered.forEach((group, index) => { if (index === 0 || group.items.length) out.push(group); });
  return out;
}

function problemOf(item: SessionFileItem): Problem {
  if (item.problem === 'denied') return 'denied';
  // Classify unavailable items with warnings such as sensitive locations as unreadable before considering pending or missing.
  // Preserve backend missing classifications such as deleted files marked outside the working directory.
  if (!item.available && item.note && item.problem !== 'missing') return 'denied';
  if (!item.available || item.problem === 'missing') {
    // A missing result for an active request may be created shortly.
    if (item.kind === 'result' && item.turnStatus !== undefined && active(item.turnStatus)) return 'preparing';
    return 'missing';
  }
  // Warn only for images known to exceed the preview size limit.
  if (fileKind(item.name) === 'image' && fileExt(item.name) !== 'svg' && item.size !== null && item.size > IMAGE_LIMIT) return 'unsupported';
  return '';
}

function problemLabel(problem: Problem): string {
  if (problem === 'preparing') return t('library.materials.preparing');
  if (problem === 'denied') return t('library.materials.denied');
  if (problem === 'missing') return t('library.files.fileMissing');
  if (problem === 'unsupported') return t('library.materials.unsupported');
  return '';
}

function problemNote(item: SessionFileItem, problem: Problem): string {
  if (problem === 'preparing') return t('library.materials.preparingNote');
  if (problem === 'denied') return item.note ? wireLocal(item.noteI18n, fileNoteText(item.note)) : t('library.materials.deniedNote');
  if (problem === 'missing') return item.note ? wireLocal(item.noteI18n, fileNoteText(item.note)) : t('library.materials.missingNote');
  return '';
}

// Historical versions

/** Empty outside the working directory. Join relative paths with '/'. */
function relativeIn(root: string, path: string): string {
  const base = root.replace(/[\\/]+$/, '');
  if (!base) return '';
  return path.startsWith(`${base}/`) || path.startsWith(`${base}\\`) ? path.slice(base.length + 1).split(/[\\/]/).join('/') : '';
}

function versionInfo(item: SessionFileItem): { folder: string; rel: string; key: string } | undefined {
  if (item.kind !== 'result' || item.via === 'generated' || !item.turnId || !item.available) return undefined;
  if (item.change !== 'added' && item.change !== 'modified') return undefined;
  const folder = sessionRoot(item.sessionId);
  const rel = relativeIn(folder, item.path);
  if (!rel) return undefined;
  return { folder, rel, key: [folder, rel, item.turnId].join('\n') };
}

/** Offer a request-time version only when a corresponding version row has state present. */
function hasVersion(item: SessionFileItem): boolean {
  const info = versionInfo(item);
  return Boolean(info && state.versions.get(info.key) === 'present');
}

function scheduleVersions(groups: Group[]) {
  // Query only results in rendered request sections, up to VERSION_LOOKUP_LIMIT at once.
  const wanted: SessionFileItem[] = [];
  for (const group of groups) {
    if (group.kind !== 'turn' && group.kind !== 'file') continue;
    for (const item of group.items) if (drawn.has(itemKey(item))) wanted.push(item);
  }
  let asked = 0;
  const now = Date.now();
  for (const item of wanted) {
    const info = versionInfo(item);
    if (!info || state.versions.has(info.key) || state.versionPending.has(info.key)) continue;
    if ((versionFailedAt.get(info.key) ?? 0) > now - VERSION_RETRY_MS) continue;
    // Limit each batch to VERSION_LOOKUP_LIMIT and render again after completion to query the remainder.
    if (asked >= VERSION_LOOKUP_LIMIT) { versionMore = true; break; }
    asked += 1;
    state.versionPending.add(info.key);
    state.versionWaiting.push(async () => {
      try {
        const { versions: list } = await window.lair.changes({ kind: 'list-file-versions', folder: info.folder, path: info.rel });
        // Rows collapsed for identical bytes keep only the latest origin in turnId and the rest in sources.
        const found = Boolean(list?.versions.some(line => line.state === 'present'
          && (line.turnId === item.turnId || line.sources?.some(source => source.turnId === item.turnId))));
        state.versions.set(info.key, found ? 'present' : 'none');
        if (found) touch();
      } catch { versionFailedAt.set(info.key, Date.now()); /* Retry failures on a later render after a delay. Never permanently classify them as missing history. */ }
      finally { state.versionPending.delete(info.key); }
    });
  }
  if (!state.versionWaiting.length || state.versionTimer) return;
  state.versionTimer = setTimeout(() => { state.versionTimer = undefined; runVersions(); }, VERSION_DELAY_MS);
}

function runVersions() {
  while (state.versionRunning < VERSION_CONCURRENCY && state.versionWaiting.length) {
    const job = state.versionWaiting.shift()!;
    state.versionRunning += 1;
    void job().finally(() => {
      state.versionRunning -= 1;
      runVersions();
      if (!state.versionRunning && !state.versionWaiting.length && versionMore) { versionMore = false; touch(); }
    });
  }
}

// Thumbnails

function wantsThumb(item: SessionFileItem): boolean {
  if (!item.available || item.problem) return false;
  const kind = fileKind(item.name);
  return kind === 'image' || kind === 'video' || fileExt(item.name) === 'pdf';
}

function loadThumb(card: HTMLElement, item: SessionFileItem) {
  const box = card.querySelector<HTMLElement>('.fl-card-thumb');
  if (!box) return;
  const video = fileKind(item.name) === 'video';
  // Include modification time in the key to avoid stale thumbnails when contents change without changing size.
  const key = `${fileThumbKey(item)}\n${item.modifiedAt ?? ''}`;
  const known = thumbs.get(key);
  if (known !== undefined) {
    showThumb(box, known, video, known ? () => thumbs.forgetUrl(known) : undefined);
    return;
  }
  void thumbs.load(key, () => window.lair.fileThumbnail(fileTarget(item))).then(url => {
    if (card.isConnected) showThumb(box, url, video, url ? () => thumbs.forgetUrl(url) : undefined);
  });
}

function observeThumbs(body: HTMLElement) {
  thumbObserver?.disconnect();
  thumbObserver = null;
  if (state.layout !== 'grid') return;
  const cards = Array.from(body.querySelectorAll<HTMLElement>('.wm-card')).filter(card => {
    const item = drawn.get(card.dataset.key ?? '');
    return item && wantsThumb(item);
  });
  if (!cards.length) return;
  thumbObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver?.unobserve(entry.target);
      const item = thumbCards.get(entry.target);
      if (item) loadThumb(entry.target as HTMLElement, item);
    }
  }, { root: body, rootMargin: '200px 0px', threshold: 0.01 });
  for (const card of cards) {
    const item = drawn.get(card.dataset.key ?? '')!;
    thumbCards.set(card, item);
    thumbObserver.observe(card);
  }
}

// Rendering

function renderShell() {
  const panel = panelEl();
  if (!panel || panel.dataset.shell) return;
  panel.dataset.shell = 'true';
  panel.className = 'work-materials-panel right-split-panel hidden';
  panel.setAttribute('aria-label', t('library.materials.title'));
  panel.innerHTML = `
    <div class="resize-handle ux-resize-handle" role="separator" aria-orientation="vertical" aria-label="${escapeHtml(shellText('shell.resizeHandle.title'))}"></div>
    <div class="fl-header rsplit-header wm-header">
      <div class="fl-title">
        <span class="fl-title-text">${escapeHtml(t('library.materials.title'))}</span>
        <div class="fl-scope-picker wm-scope">
          <button class="fl-scope-trigger wm-scope-trigger" type="button" aria-haspopup="menu" aria-expanded="false"></button>
        </div>
      </div>
      <div class="fl-header-actions">
        <button class="icon-btn wm-refresh" type="button" title="${escapeHtml(t('library.files.refresh'))}" aria-label="${escapeHtml(t('library.files.refresh'))}">${icon('arrows-clockwise')}</button>
        <button class="wm-pin" type="button" aria-pressed="false"></button>
        <div class="wm-more-wrap">
          <button class="icon-btn wm-more" type="button" aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(t('library.materials.more'))}" aria-label="${escapeHtml(t('library.materials.more'))}">${icon('dots-three')}</button>
        </div>
      </div>
    </div>
    <div class="fl-toolbar wm-toolbar">
      <div class="fl-toolbar-row wm-nav-row"></div>
    </div>
    <div class="fl-notice wm-notice hidden" role="status" aria-live="polite"></div>
    <div class="fl-body wm-body"></div>`;
  panel.querySelector('.wm-header')?.prepend(panelHeadBack());
  panel.querySelector('.wm-header .fl-header-actions')?.append(panelHeadClose());
}

function syncHeader(panel: HTMLElement, target: string | undefined) {
  const trigger = el<HTMLButtonElement>('.wm-scope-trigger', panel);
  const pinned = state.scope === 'pinned' && state.pinned;
  const label = !target ? t('library.materials.scopeNew')
    : pinned ? t('library.materials.scopePinned', { title: sessionTitle(target) })
      : t('library.materials.scopeFollow', { title: sessionTitle(target) });
  const html = `<span class="fl-scope-name">${escapeHtml(label)}</span>`
    + icon('caret-down', 13, 'fl-scope-caret');
  if (trigger.dataset.sig !== html) { trigger.dataset.sig = html; trigger.innerHTML = html; trigger.title = label; }
  const pin = el<HTMLButtonElement>('.wm-pin', panel);
  const pinText = pinned ? t('library.materials.pinned') : t('library.materials.pin');
  if (pin.textContent !== pinText) pin.textContent = pinText;
  pin.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  pin.title = pinned ? t('library.materials.unpinTitle') : t('library.materials.pinTitle');
  pin.disabled = !pinned && !followSessionId();
  el<HTMLButtonElement>('.wm-refresh', panel).disabled = !target;
  materialsNav?.setSeg(state.kind);
  layoutSeg?.set(state.layout);
}

function groupTitle(group: Group): string {
  if (group.kind === 'pending') return t('library.materials.pending');
  if (group.kind === 'queue') return t('library.materials.queue');
  const running = group.status !== undefined && active(group.status);
  const tail = running ? t('library.materials.running') : group.at ? formatRelativeTime(group.at) : '';
  const head = group.index !== undefined ? t('library.materials.request', { n: group.index }) : '';
  return [head, tail].filter(Boolean).join(' · ');
}

function firstLine(text: string | undefined, max: number): string {
  const line = (text ?? '').split('\n').map(part => part.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : line;
}

function canReattach(item: SessionFileItem): boolean {
  if (!inputOpen() || item.via === 'pending') return false;
  if (problemOf(item) && problemOf(item) !== 'unsupported') return false;
  if (item.via === 'generated') return Boolean(item.turnId);
  if (item.kind === 'attachment' && item.mode !== 'reference') return Boolean(item.attachmentId);
  return true;
}

function actionsHtml(item: SessionFileItem): string {
  const name = item.name;
  const buttons: string[] = [];
  if (canReattach(item)) {
    buttons.push(`<button class="wm-act wm-reattach" type="button" aria-label="${escapeHtml(t('library.materials.reattachNamed', { name }))}">${escapeHtml(t('library.materials.reattach'))}</button>`);
  }
  if (item.turnId) {
    buttons.push(`<button class="wm-act wm-goto-req" type="button" aria-label="${escapeHtml(t('library.materials.gotoRequestNamed', { name }))}">${escapeHtml(t('library.materials.gotoRequest'))}</button>`);
  }
  buttons.push(`<button class="wm-act wm-reveal" type="button" aria-label="${escapeHtml(t('library.materials.revealNamed', { name }))}">${escapeHtml(t('library.materials.reveal'))}</button>`);
  if (item.turnIndex !== undefined && hasVersion(item)) {
    buttons.push(`<button class="wm-act wm-version" type="button">${escapeHtml(t('library.materials.atTime', { n: item.turnIndex }))}</button>`);
  }
  return `<div class="wm-actions">${buttons.join('')}</div>`;
}

function cardHtml(item: SessionFileItem, marked: boolean): string {
  const key = itemKey(item);
  const kind = fileKind(item.name);
  const problem = problemOf(item);
  const broken = problem === 'denied' || problem === 'missing';
  const dot = item.kind === 'attachment' ? 'fl-dot-user' : 'fl-dot-assist';
  const mark = marked ? `<span class="fl-badge fl-badge-mark" data-mark="added">${escapeHtml(t('library.files.markAdded'))}</span>` : '';
  const badge = problem ? `<span class="fl-badge wm-problem" data-problem="${problem}">${escapeHtml(problemLabel(problem))}</span>` : '';
  const note = problem && problem !== 'unsupported' ? `<div class="fl-origin wm-note">${escapeHtml(problemNote(item, problem))}</div>` : '';
  const origin = sourceText(item);
  const size = formatSize(item.size);
  const time = formatRelativeTime(item.createdAt);
  const when = [size, time].filter(Boolean).join(' · ');
  const nameButton = `<button class="wm-open" type="button" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</button>`;
  const iconHtml = broken ? icon('warning') : fileIcon(item.name, kind);
  if (state.layout === 'grid') {
    return `<div class="fl-card-v2 wm-card${broken ? ' broken' : ''}" data-key="${escapeHtml(key)}" data-kind="${kind}" role="group" aria-label="${escapeHtml(item.name)}">
      <div class="fl-card-thumb kind-${broken ? 'broken' : fileToneKind(item.name, kind)}"><span class="fl-card-icon">${broken ? icon('warning') : fileBadgeIcon(item.name, kind, 56)}</span></div>
      <div class="fl-card-meta">
        <div class="fl-card-name"><span class="fl-dot ${dot}"></span><span class="fl-card-name-text">${nameButton}</span>${mark}${badge}</div>
        ${origin ? `<div class="fl-origin">${escapeHtml(origin)}</div>` : ''}
        ${note}
        <div class="fl-card-time">${escapeHtml(when)}</div>
        ${actionsHtml(item)}
      </div>
    </div>`;
  }
  return `<div class="fl-row wm-card wm-row${broken ? ' broken' : ''}" data-key="${escapeHtml(key)}" data-kind="${kind}" role="group" aria-label="${escapeHtml(item.name)}">
    <div class="fl-row-icon kind-${broken ? 'broken' : fileToneKind(item.name, kind)}">${iconHtml}</div>
    <div class="fl-row-meta">
      <div class="fl-row-name"><span class="fl-dot ${dot}"></span><span class="fl-row-name-text">${nameButton}</span>${mark}${badge}</div>
      <div class="fl-row-sub">
        ${origin ? `<span class="fl-origin">${escapeHtml(origin)}</span>` : ''}
        ${size ? `<span class="fl-size">${escapeHtml(size)}</span>` : ''}
        ${time ? `<span class="fl-time">${escapeHtml(time)}</span>` : ''}
      </div>
      ${note}
    </div>
    ${actionsHtml(item)}
  </div>`;
}

function emptyHtml(text: string, hint = '', action = ''): string {
  return `<div class="fl-empty wm-empty"><div class="fl-empty-icon">${icon('file-text')}</div><div class="fl-empty-text">${escapeHtml(text)}</div>${hint ? `<div class="fl-empty-hint">${escapeHtml(hint)}</div>` : ''}${action}</div>`;
}

/** Summary above the list. Also indicate when fewer items arrived than the total. */
function summaryHtml(data: SessionData, shown: number): string {
  const turnCount = new Set(data.items.filter(item => item.turnId).map(item => item.turnId)).size + (data.lastTurn && !data.items.some(item => item.turnId === data.lastTurn!.id) ? 1 : 0);
  const lines: string[] = [];
  if (filtering()) lines.push(t('library.materials.filtered', { n: shown, m: data.total }));
  else if (state.group === 'file') lines.push(t('library.materials.totalFiles', { n: new Set(data.items.map(item => item.path || itemKey(item))).size }));
  else lines.push(t('library.materials.total', { n: data.total, m: turnCount }));
  if (data.total > data.items.length) lines.push(t('library.materials.fetched', { n: data.items.length, m: data.total }));
  return `<div class="fl-limit-note wm-summary">${lines.map(line => `<span>${escapeHtml(line)}</span>`).join(' ')}</div>`;
}

function drawBody(panel: HTMLElement, target: string | undefined) {
  const body = el('.wm-body', panel);
  const data = target ? state.data.get(target) : undefined;
  // Anchor to the first visible item to preserve position when items are added above.
  const bodyTop = body.getBoundingClientRect().top;
  let anchor: { key: string; top: number } | null = null;
  // Skip anchoring while pending saved scroll restoration controls the position.
  if (!state.scrollPending && body.firstElementChild && body.scrollTop > 0) {
    for (const card of Array.from(body.querySelectorAll<HTMLElement>('.wm-card'))) {
      const rect = card.getBoundingClientRect();
      if (rect.bottom > bodyTop) { anchor = { key: card.dataset.key ?? '', top: rect.top - bodyTop }; break; }
    }
  }
  const hadContent = Boolean(body.firstElementChild);
  moreObserver?.disconnect();
  moreObserver = null;
  drawn = new Map();
  drawnOrder = [];
  let html = '';
  let groups: Group[] = [];
  if (!target) {
    html = emptyHtml(t('library.materials.noPending'), t('library.materials.noPendingHint'));
  } else if (!data || (!data.loaded && !data.failed)) {
    html = `<div class="fl-loading">${escapeHtml(t('library.materials.loading'))}</div>`;
  } else if (!data.loaded && data.failed) {
    html = `<div class="fl-error">${escapeHtml(t('library.files.listFailed'))}<div><button class="wm-act wm-retry" type="button">${escapeHtml(t('library.files.refresh'))}</button></div></div>`;
  } else {
    const items = visibleItems(data);
    groups = buildGroups(data, items);
    const marked = data.marks;
    if (!items.length && !(data.lastTurn && !filtering() && data.lastTurn.status !== undefined && active(data.lastTurn.status))) {
      if (filtering()) {
        const clear = `<div><button class="wm-act wm-clear" type="button">${escapeHtml(t('library.materials.clearSearch'))}</button></div>`;
        html = emptyHtml(state.query.trim() ? t('library.materials.noMatch', { q: state.query.trim() }) : t('library.materials.noKind'), t('library.materials.noMatchHint'), clear);
      } else html = emptyHtml(t('library.materials.noResults'), t('library.materials.noResultsHint'));
    } else {
      html += summaryHtml(data, items.length);
      let budget = state.shown;
      let earlierTitleDone = false;
      const latestIndex = groups.findIndex(group => group.kind === 'turn');
      groups.forEach((group, index) => {
        if (budget <= 0) return;
        if (group.kind === 'file') {
          const open = state.openFiles.has(group.id);
          const older = group.items.slice(1);
          const shownFile = open ? group.items : group.items.slice(0, 1);
          budget -= shownFile.length;
          const cardsFor = (list: SessionFileItem[], labeled: boolean) => list.map(item => {
            const key = itemKey(item);
            drawn.set(key, item);
            drawnOrder.push(key);
            const label = labeled ? `<div class="wm-older-label">${escapeHtml([item.turnIndex !== undefined ? t('library.materials.request', { n: item.turnIndex }) : '', formatRelativeTime(item.turnAt ?? item.createdAt)].filter(Boolean).join(' · '))}</div>` : '';
            return label + cardHtml(item, marked.has(key));
          }).join('');
          const layoutClass = state.layout === 'grid' ? 'fl-grid' : 'fl-list';
          const toggle = older.length
            ? `<button class="wm-act wm-older-toggle" type="button" data-file="${escapeHtml(group.id)}" aria-expanded="${open}">${escapeHtml(open ? t('library.materials.hideOlder') : t('library.materials.showOlder', { n: older.length }))}</button>` : '';
          html += `<section class="wm-group wm-file" data-group="${escapeHtml(group.id)}"><div class="wm-items ${layoutClass}">${cardsFor(shownFile.slice(0, 1), false)}</div>${toggle}`
            + (open && older.length ? `<div class="wm-older ${layoutClass}">${cardsFor(older, true)}</div>` : '') + '</section>';
          return;
        }
        const latest = index === latestIndex;
        if (group.kind === 'turn' && !latest && !earlierTitleDone) {
          earlierTitleDone = true;
          html += `<div class="fl-section-title wm-earlier">${escapeHtml(t('library.materials.earlier'))}</div>`;
        }
        const shownItems = group.items.slice(0, budget);
        budget -= shownItems.length;
        const addedCount = group.items.filter(item => marked.has(itemKey(item))).length;
        const count = addedCount ? t('library.materials.countAdded', { n: group.items.length, m: addedCount }) : t('library.materials.count', { n: group.items.length });
        const title = groupTitle(group);
        let head: string;
        if (group.kind === 'turn' && group.turnId) {
          head = `<button class="wm-goto" type="button" title="${escapeHtml(group.prompt ?? '')}" aria-label="${escapeHtml(`${title} · ${t('library.materials.gotoTitle')}`)}">
            <span class="wm-group-title">${escapeHtml(title)}</span><span class="wm-group-count">${escapeHtml(count)}</span></button>`;
        } else {
          head = `<div class="wm-goto wm-goto-static"><span class="wm-group-title">${escapeHtml(title)}</span><span class="wm-group-count">${escapeHtml(count)}</span></div>`;
        }
        const quote = latest && group.prompt ? `<div class="wm-quote">“${escapeHtml(firstLine(group.prompt, 160))}”</div>` : '';
        const desc = group.kind === 'pending' ? `<div class="wm-quote">${escapeHtml(t('library.materials.pendingDesc'))}</div>` : '';
        const running = group.status !== undefined && active(group.status);
        const empty = !group.items.length && running ? `<div class="wm-quote wm-running-empty">${escapeHtml(t('library.materials.runningEmpty'))}</div>` : '';
        const cards = shownItems.map(item => {
          const key = itemKey(item);
          drawn.set(key, item);
          drawnOrder.push(key);
          return cardHtml(item, marked.has(key));
        }).join('');
        html += `<section class="wm-group" data-group="${escapeHtml(group.id)}"><div class="wm-group-head">${head}${quote}${desc}${empty}</div>`
          + (cards ? `<div class="wm-items ${state.layout === 'grid' ? 'fl-grid' : 'fl-list'}">${cards}</div>` : '') + '</section>';
      });
      const total = groups.reduce((sum, group) => sum + group.items.length, 0);
      if (total > state.shown) html += '<div class="wm-more" aria-hidden="true"></div>';
    }
  }
  // If a body card button had focus, restore focus to the same button type on the same card after rendering.
  let focusedAt: { key: string; button: string } | null = null;
  const activeEl = document.activeElement;
  if (activeEl instanceof HTMLElement && body.contains(activeEl)) {
    const cardEl = activeEl.closest<HTMLElement>('.wm-card');
    const button = CARD_BUTTONS.find(name => activeEl.classList.contains(name));
    if (cardEl && button) focusedAt = { key: cardEl.dataset.key ?? '', button };
  }
  body.innerHTML = html;
  if (anchor && hadContent) {
    const card = Array.from(body.querySelectorAll<HTMLElement>('.wm-card')).find(item => item.dataset.key === anchor!.key);
    if (card) body.scrollTop += card.getBoundingClientRect().top - bodyTop - anchor.top;
  }
  if (focusedAt) {
    const wanted = focusedAt;
    const card = Array.from(body.querySelectorAll<HTMLElement>('.wm-card')).find(item => item.dataset.key === wanted.key);
    card?.querySelector<HTMLElement>(`.${wanted.button}`)?.focus({ preventScroll: true });
  }
  const sentinel = body.querySelector<HTMLElement>('.wm-more');
  if (sentinel) {
    moreObserver = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      state.shown += CARD_CHUNK;
      state.drawnSig = '';
      renderWorkMaterials();
    }, { root: body, rootMargin: '200px 0px' });
    moreObserver.observe(sentinel);
  }
  observeThumbs(body);
  scheduleVersions(groups);
  // While waiting for restoration, synchronize during that frame's read phase.
  if (!state.scrollPending) syncNotice(panel);
}

/** Whether the first unread item is visible inside the body. Account for the upcoming scrollTop change (shift) by adjusting coordinates in advance. */
function noticeVisible(panel: HTMLElement, shift = 0): boolean {
  const target = targetSession();
  const data = target ? state.data.get(target) : undefined;
  if (!data?.marks.size) return false;
  const body = el('.wm-body', panel);
  const first = drawnOrder.map(key => body.querySelector<HTMLElement>(`.wm-card[data-key="${CSS.escape(key)}"]`))
    .find(card => card && data.marks.has(card.dataset.key ?? ''));
  if (!first) return false;
  const rect = first.getBoundingClientRect();
  const view = body.getBoundingClientRect();
  return rect.bottom - shift > view.top && rect.top - shift < view.bottom;
}

/** Show a notice above the list only for unread additions. Offer View if the first is offscreen. known supplies previously measured visibility. */
function syncNotice(panel: HTMLElement, known?: boolean) {
  const box = el('.wm-notice', panel);
  const target = targetSession();
  const data = target ? state.data.get(target) : undefined;
  const count = data?.marks.size ?? 0;
  // For automatic fetch failures with an existing list, show the library's notice and refresh button. Initial failures appear in the body.
  const failed = Boolean(data?.loaded && data.failed);
  if ((!count && !failed) || !data) { box.classList.add('hidden'); box.replaceChildren(); delete box.dataset.sig; return; }
  const visible = known ?? noticeVisible(panel);
  box.classList.remove('hidden');
  const signature = `${count}|${visible ? 'shown' : 'show'}|${failed ? 'failed' : 'ok'}`;
  if (box.dataset.sig === signature) return;
  box.dataset.sig = signature;
  const hadFocus = box.contains(document.activeElement);
  box.replaceChildren();
  if (failed) {
    const warn = document.createElement('span');
    warn.className = 'fl-notice-text is-warn';
    warn.textContent = t('library.files.missedUpdate');
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'fl-notice-btn wm-notice-refresh';
    refresh.textContent = t('library.files.refresh');
    box.append(warn, refresh);
    if (hadFocus) refresh.focus({ preventScroll: true });
  }
  if (!count) return;
  if (visible) {
    const text = document.createElement('span');
    text.className = 'fl-notice-text';
    text.textContent = t('library.materials.noticeShown', { n: count });
    box.append(text);
  } else {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fl-notice-btn wm-notice-btn';
    button.textContent = t('library.materials.noticeAdded', { n: count });
    box.append(button);
  }
}

/** Jump to the first unread item, clearing filters and increasing limits if needed to reveal it. */
function showFirstMarked() {
  const panel = panelEl();
  const target = targetSession();
  const data = target ? state.data.get(target) : undefined;
  if (!panel || !data?.marks.size) return;
  const ordered = buildGroups(data, data.items).flatMap(group => group.items.map(itemKey));
  const key = ordered.find(candidate => data.marks.has(candidate));
  if (!key) return;
  if (!drawn.has(key) && filtering()) {
    state.query = '';
    state.kind = '';
    clearTimeout(state.searchTimer);
    materialsNav?.setQuery('');
  }
  state.shown = Math.max(state.shown, ordered.indexOf(key) + 1);
  state.drawnSig = '';
  renderWorkMaterials();
  focusCard(key, true);
}

function focusCard(key: string, scroll: boolean) {
  const panel = panelEl();
  if (!panel) return;
  const card = Array.from(panel.querySelectorAll<HTMLElement>('.wm-card')).find(item => item.dataset.key === key);
  if (!card) return;
  if (scroll) { state.moveSeq++; card.scrollIntoView({ block: 'center' }); }
  card.querySelector<HTMLElement>('.wm-open')?.focus({ preventScroll: true });
}

// Pane tracking

/**
 * Continue tracking conversation material changes when rendering each pane. Removing the pane header materials button
 * also removed the tracking hook, so conversations whose panel had never opened stopped accumulating additions in the switcher.
 */
export function trackPaneMaterials(pane: Pane): void {
  if (!pane.terminal) ensureTracked(followSessionId(pane));
}

// Pane header button

export function syncMaterialsButton(button: HTMLButtonElement, pane: Pane): void {
  const terminal = Boolean(pane.terminal);
  button.hidden = terminal;
  button.classList.toggle('hidden', terminal);
  if (terminal) return;
  const sessionId = followSessionId(pane);
  ensureTracked(sessionId);
  const showing = showingSession(sessionId) && (state.scope === 'pinned' || pane.id === focusedPane()?.id);
  const label = t('library.switch.materials');
  button.classList.add('wm-pane-btn');
  if (button.dataset.wmSig !== label) {
    button.dataset.wmSig = label;
    button.innerHTML = `${icon('file-text')}<span class="wm-pane-btn-text">${escapeHtml(label)}</span>`;
  }
  const title = showing ? t('library.materials.close') : t('library.materials.open');
  button.title = title;
  button.setAttribute('aria-label', title);
  button.setAttribute('aria-pressed', showing ? 'true' : 'false');
  button.classList.toggle('active', showing);
}

/** Focus the pane and open materials or close if already showing that conversation. */
export function toggleWorkMaterials(pane: Pane): void {
  if (pane.terminal) return;
  const sessionId = followSessionId(pane);
  const showing = showingSession(sessionId) && (state.scope === 'pinned' || pane.id === focusedPane()?.id);
  if (showing) {
    if (app.panel === 'file') closePreview(false, 'close');
    setRightPanel({ materials: false });
    setPanel(null);
    return;
  }
  if (pane.id !== focusedPane()?.id) focusPane(pane);
  // If another pane's button is clicked while pinned elsewhere, follow that pane's conversation.
  if (state.scope === 'pinned' && state.pinned?.sessionId !== sessionId) { state.scope = 'follow'; state.pinned = null; }
  openWorkMaterials();
}

/** Switch from the switcher or library to materials while preserving state. */
export function openWorkMaterials(): void {
  setPanel('materials');
  const target = targetSession();
  if (target) { dataFor(target); enqueue(target, true); }
  touch();
}

/** From the library's request materials action, select that conversation, scroll to the request section and briefly highlight its items. */
export function revealInMaterials(item: SessionFileItem): void {
  if (item.sessionId !== followSessionId()) {
    state.scope = 'pinned';
    state.pinned = { sessionId: item.sessionId, title: sessionTitle(item.sessionId) };
    toast(t('library.materials.revealPinned', { title: state.pinned.title }), 3500);
  } else {
    state.scope = 'follow';
    state.pinned = null;
  }
  state.query = '';
  state.kind = '';
  clearTimeout(state.searchTimer);
  materialsNav?.setQuery('');
  // Skip restoring the previous preview since this library jump targets the section.
  state.restoreKey = null;
  state.openerKey = null;
  const data = dataFor(item.sessionId);
  // Consume the jump only after the lookup it starts (next sequence number) completes.
  state.reveal = { sessionId: item.sessionId, turnId: item.turnId, key: itemKey(item), data, need: data.ticket + 1 };
  data.signature = '';
  enqueue(item.sessionId, false);
  state.drawnSig = '';
  openWorkMaterials();
}

function applyReveal(panel: HTMLElement) {
  const reveal = state.reveal;
  if (!reveal) return;
  const target = targetSession();
  if (target !== reveal.sessionId) { state.reveal = null; return; }
  const data = state.data.get(reveal.sessionId);
  if (!data || data !== reveal.data) { state.reveal = null; return; }
  // Never jump using the old list before this jump's lookup returns or fails.
  if (data.settled < reveal.need) return;
  // On failure discard the pending jump and navigate only if the target exists in the previous list.
  if (!data.loaded) { state.reveal = null; return; }
  state.reveal = null;
  const index = buildGroups(data, data.items).flatMap(group => group.items.map(itemKey)).indexOf(reveal.key);
  if (data.failed && index < 0) return;
  if (index >= state.shown) {
    state.shown = index + 1;
    state.drawnSig = '';
    state.reveal = reveal;
    renderWorkMaterials();
    return;
  }
  const body = el('.wm-body', panel);
  const card = Array.from(body.querySelectorAll<HTMLElement>('.wm-card')).find(item => item.dataset.key === reveal.key);
  const section = reveal.turnId ? Array.from(body.querySelectorAll<HTMLElement>('.wm-group')).find(item => item.dataset.group === `turn:${reveal.turnId}`) : undefined;
  state.moveSeq++;
  (section ?? card)?.scrollIntoView({ block: 'start' });
  if (card) {
    card.classList.add('wm-flash');
    window.setTimeout(() => card.classList.remove('wm-flash'), 1600);
    card.querySelector<HTMLElement>('.wm-open')?.focus({ preventScroll: true });
  }
}

// Actions

function openItem(item: SessionFileItem, opener: HTMLElement) {
  clearMark(item);
  state.openerKey = itemKey(item);
  const base = previewContext(item);
  const info = versionInfo(item);
  const actions: NonNullable<PreviewContext['actions']> = [];
  // Store both localized labels so tabs restored from JSON use the current language.
  actions.push({ label: t('library.materials.reattach'),
    labelI18n: { ko: t.in('ko', 'library.materials.reattach'), en: t.in('en', 'library.materials.reattach') },
    run: () => { void reattach(item); }, when: () => canReattach(item) });
  actions.push({ label: t('library.materials.reveal'),
    labelI18n: { ko: t.in('ko', 'library.materials.reveal'), en: t.in('en', 'library.materials.reveal') },
    run: () => revealInLibrary(item) });
  const versioned = Boolean(info && state.versions.get(info.key) === 'present' && item.turnIndex !== undefined);
  if (info && versioned) {
    actions.push({ label: t('library.materials.atTime', { n: item.turnIndex! }),
      labelI18n: { ko: t.in('ko', 'library.materials.atTime', { n: item.turnIndex! }), en: t.in('en', 'library.materials.atTime', { n: item.turnIndex! }) },
      run: () => { void openChanges(info.folder, opener, undefined, { versions: { file: info.rel, turnId: item.turnId } }); } });
  }
  // Append source details for versions missing from app history and for archived copies.
  // Keep additions in both languages like base.sourceI18n so guidance survives language changes and reopening.
  const noteKey = item.kind === 'attachment' && item.mode !== 'reference' ? 'library.materials.copyNote'
    : info && !versioned && state.versions.get(info.key) === 'none' ? 'library.materials.currentOnly' : undefined;
  const withNote = (language: UiLanguage, label: string) => noteKey ? `${label} · ${t.in(language, noteKey)}` : label;
  const sourceLabel = withNote(uiLanguage(), base.sourceLabel);
  const sourceI18n = base.sourceI18n ? { ko: withNote('ko', base.sourceI18n.ko), en: withNote('en', base.sourceI18n.en) } : undefined;
  void openPreview(fileTarget(item), opener,{ ...base, sourceLabel, ...(sourceI18n ? { sourceI18n } : {}), origin: 'materials', actions });
}

function jump(item: SessionFileItem) {
  if (!item.turnId) return;
  clearMark(item);
  const msgId = item.via === 'steer' && item.steerId ? `steer:${item.steerId}` : item.kind === 'attachment' ? item.turnId : `${item.turnId}:reply`;
  const keepPanel = !narrow();
  jumpToMessage(item.sessionId, item.turnId, msgId, item.name, { keepPanel });
  if (keepPanel && item.turnIndex !== undefined) toast(t('library.materials.jumped', { n: item.turnIndex }), 2500);
}

function jumpToGroup(group: HTMLElement) {
  const turnId = (group.dataset.group ?? '').replace(/^turn:/, '');
  const target = targetSession();
  if (!turnId || !target) return;
  const keepPanel = !narrow();
  jumpToMessage(target, turnId, turnId, undefined, { keepPanel });
  const index = state.data.get(target)?.items.find(item => item.turnId === turnId)?.turnIndex;
  if (keepPanel && index !== undefined) toast(t('library.materials.jumped', { n: index }), 2500);
}

/** Block duplicate staged paths only for working directory path attachments. Reattach archived copies and generated images even with matching names and sizes. */
function alreadyAttached(session: Session, item: SessionFileItem, workspace: boolean): boolean {
  return workspace && Boolean(session.pendingAttachments?.some(attachment => attachment.path === item.path));
}

/** Reattach to the focused pane's composer. Add only staged attachments and preserve draft text. */
async function reattach(item: SessionFileItem) {
  if (!canReattach(item)) return;
  const pane = focusedPane();
  if (!pane) return;
  if (pane.terminal || attachBlocked(pane)) {
    toast((inputOpen() ? executionBlock() || sessionBlock(pane) : inputBlockReason()) || composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }), 4000);
    return;
  }
  const workspace = item.via !== 'generated' && !(item.kind === 'attachment' && item.mode !== 'reference');
  let session = paneSession(pane);
  if (session && alreadyAttached(session, item, workspace)) { toast(t('library.materials.already', { name: item.name }), 3000); return; }
  try {
    if (workspace) {
      if (!await attachWorkspacePath(pane, item.path)) return;
    } else {
      if (!session && pane.showingNew) session = await createSessionFor(pane);
      if (!session) return;
      const action = item.via === 'generated'
        ? { kind: 'generated-attach' as const, sessionId: item.sessionId, turnId: item.turnId!, path: item.path, targetSessionId: session.id }
        : { kind: 'attachment-attach' as const, sessionId: item.sessionId, attachmentId: item.attachmentId!, targetSessionId: session.id };
      const { attached } = await window.lair.changes(action);
      if (!attached) throw new Error(composerText('composer.attach.blocked', { max: ATTACHMENTS_PER_REQUEST }));
      await refreshPane(pane);
    }
    clearMark(item);
    toast(t(narrow() ? 'library.materials.attachedNarrow' : 'library.materials.attached', { name: item.name }), 4000);
  } catch (reason) {
    toast(t('library.materials.attachFailed', { reason: messageOf(reason) }), 5000);
  }
}

/**
 * Build work material card context actions using the same functions and conditions as card buttons and name clicks. Omit actions for absent buttons.
 * Look up one key in drawn without scanning the list.
 */
export function materialMenuGroups(card: Element): MenuGroup[] | null {
  const item = drawn.get((card as HTMLElement).dataset.key ?? '');
  if (!item) return null;
  const opener = card.querySelector<HTMLElement>('.wm-open') ?? (card as HTMLElement);
  // Shared file-menu.ts actions reuse open, reattach and jump-to-message handlers. Omit path actions for archived copies and generated images hiding real paths (copyablePath).
  const path = copyablePath(item);
  const groups: MenuGroup[] = fileMenuGroups({
    name: item.name,
    preview: { run: () => openItem(item, opener) },
    ...(canReattach(item) ? { attach: { run: () => { void reattach(item); } } } : {}),
    ...(item.turnId ? { jump: () => jump(item) } : {}),
    ...(path ? { abs: path, open: { folder: '', path, source: 'path' as const, target: fileTarget(item) } } : {}),
    ...(path ? favoriteSpec(item.sessionId, path) : {}),
  });
  // Surface-specific actions show in library and view historical version.
  const around: MenuGroup = [{ label: t('library.materials.reveal'), run: () => { clearMark(item); revealInLibrary(item); } }];
  const info = item.turnIndex !== undefined && hasVersion(item) ? versionInfo(item) : undefined;
  if (info) around.push({ label: t('library.materials.atTime', { n: item.turnIndex! }), run: () => { void openChanges(info.folder, opener, undefined, { versions: { file: info.rel, turnId: item.turnId } }); } });
  groups.push(around);
  return groups;
}

function pinCurrent() {
  const sessionId = followSessionId();
  if (!sessionId) return;
  state.scope = 'pinned';
  state.pinned = { sessionId, title: sessionTitle(sessionId) };
  toast(t('library.materials.pinnedToast', { title: state.pinned.title }), 3000);
  touch();
}

function unpin() {
  state.scope = 'follow';
  state.pinned = null;
  toast(t('library.materials.unpinnedToast'), 3000);
  touch();
}

// Limited exports for AI screen commands

/** Whether materials is open, including behind a preview. */
export function materialsPanelOpen(): boolean {
  return app.panel === 'materials' || (app.panel === 'file' && app.materialsOpen);
}

/** Whether materials shows this pane's conversation in front, excluding when behind a preview. */
export function materialsShownFor(pane: Pane): boolean {
  return app.panel === 'materials' && showingSession(followSessionId(pane)) && (state.scope === 'pinned' || pane.id === focusedPane()?.id);
}

/** Read panel visibility, displayed conversation selected by scope, scope and pinned conversation. */
export function materialsState(): { open: boolean; sessionId?: string; scope: 'follow' | 'pinned'; pinnedSessionId?: string } {
  const sessionId = targetSession();
  return { open: materialsPanelOpen(), ...(sessionId ? { sessionId } : {}), scope: state.scope, ...(state.pinned ? { pinnedSessionId: state.pinned.sessionId } : {}) };
}

/** Set the requested open state explicitly without toggling. Focus that pane on open and close only if open. */
export function setWorkMaterialsOpen(pane: Pane, on: boolean): void {
  if (pane.terminal) return;
  if (!on) {
    if (!materialsPanelOpen()) return;
    if (app.panel === 'file') closePreview(false, 'close');
    setRightPanel({ materials: false });
    setPanel(null);
    return;
  }
  if (materialsShownFor(pane)) return;
  if (pane.id !== focusedPane()?.id) focusPane(pane);
  if (state.scope === 'pinned' && state.pinned?.sessionId !== followSessionId(pane)) { state.scope = 'follow'; state.pinned = null; }
  openWorkMaterials();
}

/** follow unpins and pinned pins the specified conversation. Return false for absent conversations. */
export function setMaterialsScope(mode: 'follow' | 'pinned', sessionId: string): boolean {
  if (mode === 'follow') { state.scope = 'follow'; state.pinned = null; touch(); return true; }
  if (!sessionExists(sessionId)) return false;
  state.scope = 'pinned';
  state.pinned = { sessionId, title: sessionTitle(sessionId) };
  touch();
  return true;
}

/** All fetched materials in current scope. loaded is false before receipt. */
export function materialItemRows(): { loaded: boolean; items: { key: string; name: string; kind: string }[] } {
  const target = targetSession();
  const data = target ? state.data.get(target) : undefined;
  if (!data) return { loaded: false, items: [] };
  return { loaded: data.loaded, items: data.items.map(item => ({ key: itemKey(item), name: item.name, kind: item.kind })) };
}

/** Resolve by key. Return missing outside current scope or no-request for outgoing or queued attachments without a request yet. */
export function materialJumpCheck(key: string): 'ready' | 'missing' | 'no-request' {
  const target = targetSession();
  const item = target ? state.data.get(target)?.items.find(other => itemKey(other) === key) : undefined;
  if (!item) return 'missing';
  return item.turnId ? 'ready' : 'no-request';
}

/** Whether the screen is narrow enough for item jumps to close the panel. */
export function materialJumpClosesPanel(): boolean { return narrow(); }

/** Jump to the request or response for a key marked ready by materialJumpCheck via the card menu's request jump. */
export function jumpToMaterial(key: string): void {
  const target = targetSession();
  const item = target ? state.data.get(target)?.items.find(other => itemKey(other) === key) : undefined;
  if (item) jump(item);
}


// Menu

function setMenu(which: 'scope' | 'more') {
  const panel = panelEl();
  if (!panel) return;
  // The header button matches before the body's load-more element (.wm-more) in document order.
  const trigger = el<HTMLElement>(which === 'scope' ? '.wm-scope-trigger' : '.wm-more', panel);
  const pinned = state.scope === 'pinned';
  const group: MenuItem[] = which === 'scope'
    ? [
      { label: t('library.materials.follow'), checked: !pinned, run: () => menuAction('follow') },
      { label: t('library.materials.pinTitle'), checked: pinned, run: () => menuAction('pin') },
      { label: t('library.materials.toAll'), run: () => menuAction('to-main') },
    ]
    : [
      { label: t('library.materials.openFiles'), run: () => showFileLibrary() },
      { label: t('library.materials.byRequest'), checked: state.group === 'request', run: () => menuAction('group') },
      { label: t('library.materials.toWorkspace'), run: () => menuAction('to-workspace') },
      { label: t('library.materials.toUnused'), run: () => menuAction('to-unused') },
    ];
  const opened = openContextMenu([group], trigger, {
    label: t(which === 'scope' ? 'library.materials.scopeAria' : 'library.materials.more'),
    onClose: () => {
      if (state.menu === which) state.menu = '';
      trigger.setAttribute('aria-expanded', 'false');
    },
  });
  if (!opened) return;
  state.menu = which;
  trigger.setAttribute('aria-expanded', 'true');
}

function closeMenu() {
  if (state.menu) closeContextMenu();
}

function menuAction(action: string) {
  if (action === 'follow') { state.scope = 'follow'; state.pinned = null; touch(); }
  else if (action === 'pin') pinCurrent();
  else if (action === 'group') {
    state.group = state.group === 'file' ? 'request' : 'file';
    try { localStorage.setItem(GROUP_KEY, state.group); } catch { /* Apply to this view even if persistence fails. */ }
    state.shown = CARD_CHUNK;
    touch();
  }
  else if (action === 'to-main') showLibraryView('session', { all: true });
  else if (action === 'to-workspace') showLibraryView('workspace');
  else if (action === 'to-unused') showLibraryView('unused');
}

// View updates

/** Called on every renderPanels pass. Rerender the list only after state changes. */
export function renderWorkMaterials(): void {
  renderShell();
  const panel = panelEl();
  if (!panel) return;
  const open = app.panel === 'materials';
  const stashed = app.panel === 'file' && app.materialsOpen;
  const mode: 'off' | 'open' | 'stashed' = open ? 'open' : stashed ? 'stashed' : 'off';
  const body = el('.wm-body', panel);
  const previous = state.mode;
  if (mode !== previous) {
    // Save scroll when leaving the visible view and clear unread state on closing or moving to another area.
    // Skip saving before restoration (scrollPending) because the position has yet to be restored.
    if (previous === 'open' && state.shownSession !== undefined && !state.scrollPending) saveScroll(state.shownSession, body);
    if (previous === 'open') closeMenu();
    if (mode !== 'open') cancelRestore();
    if (previous !== 'off' && mode === 'off') {
      // Preserve unread state on switching to the library for the switcher badge. Clear on close.
      const toLibrary = app.panel === 'library';
      if (!toLibrary) clearMarks(state.shownSession);
      // Reopen the same preview on return after switching to the library with it open. Forget it on explicit close or Esc.
      state.restoreKey = previous === 'stashed' && toLibrary ? state.openerKey : null;
      state.shownSession = undefined;
      state.drawnSig = '';
    }
    state.mode = mode;
  }
  panel.classList.toggle('hidden', mode === 'off');
  panel.classList.toggle('wm-stashed', mode === 'stashed');
  if (mode === 'off') {
    if (body.firstChild) body.replaceChildren();
    moreObserver?.disconnect();
    moreObserver = null;
    return;
  }
  const target = targetSession();
  ensureTracked(target);
  if (mode === 'open') {
    const key = followKeyOf(focusedPane());
    const shownChanged = state.shownSession !== target || previous !== 'open';
    if (previous === 'open' && state.shownSession !== target) {
      // Clear the previous conversation's unread state when switching conversations while visible.
      if (state.shownSession !== undefined) {
        if (!state.scrollPending) saveScroll(state.shownSession, body);
        clearMarks(state.shownSession);
      }
      cancelRestore();
      state.shown = CARD_CHUNK;
    }
    state.followKey = key;
    state.shownSession = target;
    // Restore scroll only after rendering that conversation's list to avoid clamping against a short loading list.
    if (shownChanged) state.scrollPending = true;
    if (shownChanged && previous === 'off' && target) enqueue(target, true);
    // When switching conversations during search, fetch matches for the new conversation.
    if (shownChanged && target && state.query.trim()) void searchOlder(target);
    syncHeader(panel, target);
    const signature = [state.rev, target ?? '', state.query, state.kind, state.layout, state.shown, inputOpen() ? 1 : 0].join('|');
    if (signature !== state.drawnSig || !body.firstChild) {
      state.drawnSig = signature;
      drawBody(panel, target);
    }
    if (state.scrollPending) {
      const data = target ? state.data.get(target) : undefined;
      if (!target || data?.loaded || data?.failed) {
        // Clear scrollPending when scheduled restoration runs to prevent earlier scroll events from saving stale positions.
        const saved = target !== undefined ? state.scrolls.get(target) : undefined;
        // If the saved card belongs to an unrendered batch, render through that card.
        if (saved?.key && data && !drawn.has(saved.key)) {
          const index = buildGroups(data, visibleItems(data)).flatMap(group => group.items.map(itemKey)).indexOf(saved.key);
          if (index >= state.shown) { state.shown = index + 1; state.drawnSig = ''; drawBody(panel, target); }
        }
        scheduleRestore(panel, body, target, saved);
      }
    }
    // If the list has yet to arrive and restoration is unscheduled, sync only the notice now.
    if (state.scrollPending && state.restoreFrame === undefined) syncNotice(panel);
    applyReveal(panel);
    if (previous === 'stashed' && state.openerKey && !body.contains(document.activeElement)) {
      const key = state.openerKey;
      state.openerKey = null;
      focusCard(key, false);
    }
    if (previous === 'off' && state.restoreKey) {
      const restore = state.restoreKey;
      state.restoreKey = null;
      const item = drawn.get(restore) ?? (target ? state.data.get(target)?.items.find(candidate => itemKey(candidate) === restore) : undefined);
      const opener = body.querySelector<HTMLElement>('.wm-open') ?? body;
      if (item) window.setTimeout(() => openItem(item, opener), 0);
    }
  }
}

export function wireWorkMaterials(): void {
  if (state.wired) return;
  state.wired = true;
  renderShell();
  const panel = panelEl();
  if (!panel) return;
  window.lair.onChanged(sessionChanged);
  onInputOpenChange(() => touch());
  const body = el('.wm-body', panel);
  body.addEventListener('scroll', () => {
    if (state.mode !== 'open') return;
    // Skip saving scroll or syncing notices before restoration. The restoration frame handles synchronization.
    if (state.scrollPending) return;
    if (state.shownSession !== undefined && body.firstChild) saveScroll(state.shownSession, body);
    syncNotice(panel);
  }, { passive: true });
  panel.addEventListener('click', event => {
    const origin = event.target as HTMLElement;
    const noticeButton = origin.closest('.wm-notice-btn');
    if (noticeButton) { showFirstMarked(); return; }
    if (origin.closest('.wm-retry')) {
      const target = targetSession();
      if (target) { dataFor(target).failed = false; enqueue(target, false); touch(); }
      return;
    }
    // Refresh the full conversation without since. A successful response clears the failure notice.
    if (origin.closest('.wm-refresh, .wm-notice-refresh')) {
      const target = targetSession();
      if (target) enqueue(target, false);
      return;
    }
    if (origin.closest('.wm-clear')) {
      state.query = '';
      state.kind = '';
      clearTimeout(state.searchTimer);
      materialsNav?.setQuery('');
      state.shown = CARD_CHUNK;
      touch();
      renderWorkMaterials();
      return;
    }
    const olderToggle = origin.closest<HTMLElement>('.wm-older-toggle');
    if (olderToggle) {
      const id = olderToggle.dataset.file ?? '';
      if (state.openFiles.has(id)) state.openFiles.delete(id); else state.openFiles.add(id);
      touch();
      return;
    }
    const groupButton = origin.closest<HTMLElement>('.wm-goto');
    if (groupButton && !groupButton.classList.contains('wm-goto-static')) {
      const group = groupButton.closest<HTMLElement>('.wm-group');
      if (group) jumpToGroup(group);
      return;
    }
    const card = origin.closest<HTMLElement>('.wm-card');
    const item = card ? drawn.get(card.dataset.key ?? '') : undefined;
    if (!card || !item) return;
    const opener = card.querySelector<HTMLElement>('.wm-open') ?? card;
    if (origin.closest('.wm-reattach')) { void reattach(item); return; }
    if (origin.closest('.wm-goto-req')) { jump(item); return; }
    if (origin.closest('.wm-reveal')) { clearMark(item); revealInLibrary(item); return; }
    if (origin.closest('.wm-version')) {
      const info = versionInfo(item);
      if (info) void openChanges(info.folder, origin.closest<HTMLElement>('.wm-version') ?? opener, undefined, { versions: { file: info.rel, turnId: item.turnId } });
      return;
    }
    openItem(item, opener);
  });
  const navRow = el('.wm-nav-row', panel);
  layoutSeg = panelSeg({
    label: t('library.files.layoutGroup'),
    value: state.layout,
    options: [
      { value: 'list', label: t('library.materials.list'), icon: 'list-bullets' },
      { value: 'grid', label: t('library.materials.grid'), icon: 'squares-four' },
    ],
    onChange: value => {
      state.layout = value === 'grid' ? 'grid' : 'list';
      try { localStorage.setItem(LAYOUT_KEY, state.layout); } catch { /* Apply to this view even if persistence fails. */ }
      state.rev += 1;
      renderWorkMaterials();
    },
  });
  materialsNav = panelNav({
    trailing: layoutSeg.el,
    search: {
      placeholder: t('library.materials.search'),
      label: t('library.materials.searchAria'),
      value: state.query,
      maxLength: 200,
      onInput: value => {
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => {
          state.query = value;
          state.shown = CARD_CHUNK;
          state.rev += 1;
          renderWorkMaterials();
          const target = targetSession();
          if (target) void searchOlder(target);
        }, 120);
      },
    },
    seg: {
      label: t('library.materials.kindGroup'),
      value: state.kind,
      options: [
        { value: '', label: t('library.materials.kindAll') },
        { value: 'attachment', label: t('library.materials.kindAttach') },
        { value: 'result', label: t('library.materials.kindResult') },
        { value: 'image', label: t('library.materials.kindImage') },
      ],
      onChange: value => {
        state.kind = value as KindFilter;
        state.shown = CARD_CHUNK;
        state.rev += 1;
        renderWorkMaterials();
        const target = targetSession();
        if (target && state.query.trim()) void searchOlder(target);
      },
    },
  });
  materialsNav.el.classList.add('fl-toolbar-row');
  navRow.replaceWith(materialsNav.el);
  el('.wm-pin', panel).addEventListener('click', () => { if (state.scope === 'pinned') unpin(); else pinCurrent(); });
  el('.wm-scope-trigger', panel).addEventListener('click', event => {
    event.stopPropagation();
    if (state.menu === 'scope') closeContextMenu(); else setMenu('scope');
  });
  el('.wm-more', panel).addEventListener('click', event => {
    event.stopPropagation();
    if (state.menu === 'more') closeContextMenu(); else setMenu('more');
  });
}
