// File library panel with cards, rows and action buttons.
import { fileNoteText } from './backend-text.js';
import { wireLocal } from '../shared/i18n/wire.js';
import type { ExternalEditor, FileTarget, FolderEntry, FolderListing, SessionFileCount, SessionFileFilter, SessionFileItem, SessionFileList, UnusedCleanup, UnusedFileTarget, WorkspaceFile } from '../shared/contracts.js';
import type { SessionFileSource } from '../shared/workspace-files-types.js';
import { listSessionFilesShared } from './session-files.js';
import { GUEST_FEATURE_OTHER_FOLDER } from '../remote/shared.js';
import { ensureTurnShown } from './chat.js';
import { attachWorkspacePath } from './composer.js';
import { openContextMenuFor, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { copyText } from './context-menu-open.js';
import { browserItem, openWith, revealFile, where } from './file-open-actions.js';
import { fileMenuGroups, onFileRowKey, type FileMenuSpec } from './file-menu.js';
import { defaultFavoritePlace, favoriteScopesOf, favoritesHidden, removeFavorite, setFavorite } from './file-favorite-cache.js';
import { chatHasFavorites, favoritesElement, favoritesOverview, refreshFavorites, wireFavorites } from './file-favorites.js';
import { panelTreeOps, setLibraryEntry } from './file-tree-bridge.js';
import { createVirtualList, type ListLayout, type VirtualList } from './file-library-list.js';
import { chipRow, crumbRow, folderOfPath, isLibraryTab, joinPrefix, rememberTabFor, rememberedTabOf, splitPath, type ChipRow, type Crumb, type CrumbRow, type LibraryTab } from './file-library-tabs.js';
import { openPopover, type PopoverHandle } from './popover.js';
import { computerName, wireConnectedName } from './first-run.js';
import { hostSupports, onHostFeaturesChange } from './host-features.js';
import { chooseFolder } from './host-folder.js';
import { fileBadgeIcon, fileIcon, fileToneKind, icon } from './icon-render.js';
import { panelNav, panelSeg, type PanelNav, type PanelSeg } from './panel-kit.js';
import type { PreviewContext } from './panels.js';
import { closePreview, openPreview, setPanel, sourceBoth } from './panels.js';
import { active, app, backendEpoch, focusedPane, newPaneNoFolder, noFolderChatAt, onLeaveFilePanel, openSession, paneDest, paneSession, scheduleRender, sessionExists, setRightPanel, type Pane } from './state.js';
import { fileExt, fileKind, matchesFileName } from '../shared/file-types.js';
import { flashMessage, escapeHtml, formatRelativeTime, formatSize, messageOf, node } from './util.js';
import { highlightIn } from './search.js';
import { confirmDialog, toast } from './modals.js';
import { inputBlockReason, inputOpen, onInputOpenChange, remoteGuestWindow } from './view-only.js';
import { panelHeadBack, panelHeadClose } from './right-switch.js';
import { openWorkMaterials, revealInMaterials } from './work-materials.js';
import { createThumbCache, fileThumbKey, showThumb } from './thumbs.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t } from '../shared/i18n/library.js';
import { uiLanguage, type UiLanguage } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as resultText } from '../shared/i18n/result.js';

/** follow tracks the focused chat. all and pinned persist across chat switches. */
type ScopeMode = 'follow' | 'all' | 'pinned';
/** unused lets users review, select and delete copies unused by any chat. */
/** folder browses a chosen folder outside chat and workspace folders. */
type ViewMode = 'favorites' | 'session' | 'workspace' | 'unused' | 'folder';
/** changed includes results with item.change from this chat run, whether engine-reported or detected by comparison. */
type SourceFilter = SessionFileSource;
type KindFilter = '' | 'image' | 'video' | 'audio' | 'doc' | 'code' | 'other';
type LayoutMode = 'grid' | 'list';

/** Virtual list dimensions: row height, grid caption height and row gap. */
const ROW_HEIGHT = 44;
const ROW_GAP = 4;
const GRID_GAP = 8;
const GRID_META_HEIGHT = 64;
/** All-scope cards have four lines for name, chat title, source and time, matching .fl-card-v2.has-session metadata height. */
const GRID_META_HEIGHT_SESSION = 82;

/** Minimum grid cell width slider with the thumbnail size range and default. */
const THUMB_KEY = 'lair-next.fl-thumb';
const THUMB_MIN = 86;
const THUMB_MAX = 220;
const THUMB_DEFAULT = 118;
const clampThumb = (value: number) => Number.isFinite(value) ? Math.min(THUMB_MAX, Math.max(THUMB_MIN, Math.round(value))) : THUMB_DEFAULT;
/** Hide inaccessible files without changing records. */
const HIDE_BROKEN_KEY = 'lair-next.fl-hide-broken';
/** Minimum interval between automatic workspace refreshes. */
const AUTO_GAP_MS = 1000;
/** Chat change batching interval and number of scopes retaining indicators. */
const CHANGED_GATHER_MS = 600;
const MARK_SCOPE_LIMIT = 8;

const state = {
  scope: 'follow' as ScopeMode,
  pinned: null as { sessionId: string; title: string } | null,
  counts: null as SessionFileCount[] | null,
  menuTicket: 0,
  view: 'session' as ViewMode,
  source: '' as SourceFilter,
  kind: '' as KindFilter,
  query: '',
  layout: (localStorage.getItem('lair-next.fl-layout') === 'list' ? 'list' : 'grid') as LayoutMode,
  thumbSize: clampThumb(Number.parseInt(localStorage.getItem(THUMB_KEY) || '', 10)),
  hideBroken: localStorage.getItem(HIDE_BROKEN_KEY) === '1',
  loading: false,
  error: '',
  truncated: false,
  sessionItems: [] as SessionFileItem[],
  /** Filtered total and corresponding filters. Only the latest 1,000 entries are returned. */
  sessionTotal: 0,
  sessionFetched: '',
  /** Inaccessible count for the returned filters and whether those entries were hidden at fetch time. */
  sessionBroken: 0,
  fetchedHidden: false,
  /** Whether deletion of the selected chat caused an empty response. */
  scopeDeleted: false,
  workspaceItems: [] as WorkspaceFile[],
  /** WorkspaceListing.root for search row folder labels, renaming and trash. */
  workspaceRoot: '',
  /** Focused list row whose folder extends the breadcrumbs. */
  focusRow: null as MenuRow | null,
  /** Actual workspace list cutoff reason and limit, separate from scan truncation. */
  workspaceCut: undefined as 'recent' | 'matches' | undefined,
  workspaceLimit: 0,
  /** Whether the backend skipped collecting workspace files for an overly broad folder (WorkspaceListing.skipped). */
  workspaceSkipped: false,
  fetchTicket: 0,
  wired: false,
  scopeMenuOpen: false,
  lastPaneSessionId: undefined as string | undefined,
  stale: false,
  /**
   * Workspace auto-refresh tracks the requested watch scope (initially absent, so send stop once),
   * changes received behind the viewer and reload order.
   */
  watchKey: undefined as string | undefined,
  /** Workspace folder passed when opening project files. Empty follows focus. Clear on pane change or full library close. */
  workspaceFolder: '',
  /** Last workspace seen for the focused chat. Restart watching and reload if it moves. */
  focusPath: undefined as { sessionId: string; path: string } | undefined,
  watchReady: Promise.resolve(),
  watchDirty: false,
  autoTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  autoBusy: false,
  autoAgain: false,
  autoReadyAt: 0,
  /**
   * Chat file refresh tracks the batching timer, active refresh, notifications during refresh and backlog while closed or behind the viewer.
   */
  changeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  changeBusy: false,
  changeAgain: false,
  changeLate: false,
  /** Fingerprint and scope/filter key of the last successful chat file response. Send as since only for identical queries. */
  stamp: null as { key: string; value: string } | null,
  /** Notice dismissal resets on new indicators or failures. Track the view that missed auto-refresh, or an empty string. */
  noticeHidden: false,
  missedView: '' as ViewMode | '',
  /** Track responses left unrendered while the library was behind another view and the previewed item key for restoring focus. */
  renderLate: false,
  openerKey: null as { key?: string; path?: string; button?: string } | null,
  /** Last watch registration result, meaningful only with a workspace scope. */
  watchOk: false,
  liveTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  /** Selected unused copies by chat/attachment ID. Retain only visible ones. */
  selected: new Set<string>(),
  /** Unused copy count and size for the header chip, null until fetched. */
  unused: null as { count: number; size: number } | null,
  unusedTicket: 0,
  removing: false,
  /** Button to refocus when closing the scope menu. */
  scopeFocusReturn: null as HTMLElement | null,
  /** Roving tabindex for the scope menu. */
  scopeFocusIndex: -1,
  /** Scope menu focus key (follow, all or pinned:session). */
  scopeFocusId: '',
  /** Whether a list has ever loaded. Fetch if missing when returning from work materials. */
  loadedOnce: false,
  /** Restore the body scroll position saved just before work materials covered the library. */
  savedScroll: null as { top: number; key?: string; offset: number } | null,
  /** Current library-owned preview. Save its key for reopening on return when switching to work materials. */
  lastOpened: null as { key?: string; path?: string; unused?: boolean } | null,
  previewBack: null as { key?: string; path?: string; unused?: boolean } | null,
  /** Library navigation hint. Hide when empty. */
  revealText: '',
  /** Keep the chosen root, current location and search for other folders in memory only during this app run. */
  folder: null as { root: string; path: string; query: string } | null,
  /** Previous view to restore when returning from another folder to the library list. */
  folderBack: 'session' as ViewMode,
  /** Folder listing, loading state, request failure message and sequence number for discarding late responses. */
  folderListing: null as FolderListing | null,
  folderLoading: false,
  folderError: '',
  folderTicket: 0,
  /** Prevent repeated clicks while the folder picker is open. */
  folderPicking: false,
};

/** Work materials or their preview cover the library. Hide the body without clearing it. */
function hiddenByMaterials(): boolean {
  return app.panel === 'materials' || app.materialsOpen;
}
/** Whether work materials covered the library on the last render. */
let wasBehindMaterials = false;
/** Whether the library was visible last render. Load favorites on becoming visible. */
let favoritesShown = false;

const el = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;

function parentFolder(relative: string): string {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  parts.pop();
  return parts.join('/') || '.';
}

function focusedSessionId(pane: Pane): string | undefined {
  return pane.showingNew ? undefined : pane.sessionId;
}

/** Detect focus changes by chat for chat panes and folder for shell terminals. */
function followKey(pane: Pane): string | undefined {
  const sessionId = focusedSessionId(pane);
  if (sessionId) return sessionId;
  if (newPaneNoFolder(pane)) return 'new:no-folder'; // Reload when switching to a folderless destination to clear the previous list.
  if (pane.terminal?.sessionId) return pane.terminal.sessionId; // Folderless engine terminals have distinct keys so switching from an ordinary new pane's undefined triggers reload.
  return pane.terminal ? `folder:${pane.terminal.cwd}` : undefined;
}

/** Chat to query, or null for all. Following a new chat pane shows all. */
function scopeSessionId(): string | null {
  if (state.scope === 'pinned') return state.pinned?.sessionId ?? null;
  if (state.scope === 'follow') return focusedSessionId(focusedPane()) ?? null;
  return null;
}

/** Chat workspace from the focused pane or, for other chats, the snapshot. Empty if unknown. */
function sessionRoot(sessionId: string): string {
  const focused = paneSession(focusedPane());
  return focused?.id === sessionId ? focused.projectPath : app.snapshot?.sessions.find(item => item.id === sessionId)?.projectPath ?? '';
}

/** For a folderless pane before first send, show the same missing-workspace message as for folderless chats. */
function newNoFolderScope(pane: Pane): boolean {
  return !state.workspaceFolder && !focusedSessionId(pane) && newPaneNoFolder(pane);
}

/** Folder shown in the workspace tab, matching workspace scope. For new chats use the creation folder for attachments. Empty if absent. */
function workspaceFolderPath(pane: Pane, folder = state.workspaceFolder): string {
  const scope = workspaceScope(pane, folder);
  if (!scope) return '';
  return 'projectPath' in scope ? scope.projectPath ?? '' : sessionRoot(scope.sessionId);
}

/** Tab for this view and scope. Unused and other-folder views have no tab and return an empty string. */
function currentTab(): LibraryTab | '' {
  if (state.view === 'workspace' || state.view === 'favorites') return state.view;
  if (state.view !== 'session') return '';
  return state.scope === 'all' ? 'all' : 'session';
}

/** Mount the tree instead of the list for empty workspace searches. */
function workspaceTreeMode(): boolean {
  return state.view === 'workspace' && state.query === '';
}

/** On the current-chat tab without a focused chat, show a single hint and skip fetching. */
function noChatState(): boolean {
  return state.view === 'session' && state.scope === 'follow' && !focusedSessionId(focusedPane());
}

/** Workspace scope. For new chats resolve the creation folder for attachments in composer priority order. */
function workspaceScope(pane: Pane, folder = state.workspaceFolder) {
  // A folder passed by openFileLibraryAt for project files overrides focus.
  if (folder) return { projectPath: folder };
  const sessionId = focusedSessionId(pane);
  if (sessionId) return { sessionId };
  // Shell terminals show their working folder. Engine terminals use the chat folder.
  if (pane.terminal && !pane.terminal.sessionId && pane.terminal.cwd) return { projectPath: pane.terminal.cwd };
  // Engine terminals for folderless chats use the chat's neutral folder. Never fall back to the app workspace root.
  const terminalSessionId = pane.terminal?.sessionId;
  const terminalChat = terminalSessionId ? app.snapshot?.sessions.find(item => item.id === terminalSessionId) : undefined;
  if (terminalChat?.noFolder === true) return { projectPath: terminalChat.projectPath };
  // Folderless panes before first send have no folder to show. Never fall back to the app workspace root.
  if (newPaneNoFolder(pane)) return null;
  // Prefer the new chat pane's destination, which is the project folder for panes opened from a project tab.
  const root = (pane.showingNew ? paneDest(pane)?.path : '') || app.newChat.projectPath || app.snapshot?.workspace.path;
  return root ? { projectPath: root } : null;
}

/** Prefer the backend's stable item key. Derive one from location for older hosts. */
function itemKey(item: SessionFileItem): string {
  return item.key ?? [item.sessionId, item.turnId ?? '', item.kind, item.attachmentId ?? '', item.path].join('\n');
}

/** Inaccessible card text uses the supplied hint, then an inaccessible label for denied reads, otherwise a missing-file label. */
function brokenText(item: SessionFileItem): string {
  if (item.note) return wireLocal(item.noteI18n, fileNoteText(item.note));
  return item.problem === 'denied' ? t('library.materials.denied') : t('library.files.fileMissing');
}

/** Replace the EXT tag with source text. Append the actual result classification (new or modified) using result card wording. */
function originText(item: SessionFileItem, language: UiLanguage = uiLanguage()): string {
  if (item.via === 'generated') return t.in(language, 'library.files.originGenerated');
  if (item.via === 'steer') return t.in(language, 'library.files.originSteer');
  if (item.via === 'queue') return t.in(language, 'library.files.originQueue');
  if (item.via === 'pending') return t.in(language, 'library.files.originPending');
  if (item.kind === 'attachment') return item.mode === 'reference' ? t.in(language, 'library.files.originReference') : t.in(language, 'library.files.originCopy');
  const base = item.resultSource === 'changed' ? t.in(language, 'library.files.originChanged') : t.in(language, 'library.files.originMentioned');
  const change = item.change === 'added' ? resultText.in(language, 'result.kind.added') : item.change === 'modified' ? resultText.in(language, 'result.kind.modified') : '';
  return change ? `${base} · ${change}` : base;
}

/** Match source text on work material cards. */
export function sourceText(item: SessionFileItem): string {
  return originText(item);
}

export function previewContext(item: SessionFileItem, unused = false): PreviewContext {
  // panels.ts passes only turnId and jumpKind from the jump button. Save the follow-up attachment's bubble ID here for jumpToTurn.
  steerJump = !unused && item.via === 'steer' && item.steerId && item.turnId
    ? { sessionId: item.sessionId, turnId: item.turnId, fileName: item.name, msgId: `steer:${item.steerId}` } : null;
  // Unused copies have neither a message to navigate to nor a chat to continue.
  if (unused) return { ...sourceBoth(language => t.in(language, item.loose ? 'library.files.srcLoose' : 'library.files.srcDeleted')), fileName: item.name, sourceMode: 'copy' };
  if (item.kind === 'result') {
    return {
      sessionId: item.sessionId,
      turnId: item.turnId,
      jumpKind: 'result',
      ...sourceBoth(language => originText(item, language)),
      prompt: item.prompt,
      fileName: item.name,
      showFollowUp: true,
    };
  }
  return {
    sessionId: item.sessionId,
    turnId: item.turnId,
    jumpKind: 'attachment',
    ...sourceBoth(language => originText(item, language)),
    sourceMode: item.mode,
    prompt: item.prompt,
    fileName: item.name,
    showFollowUp: item.mode === 'reference',
  };
}

/** Open generated images by image folder path and pending or outgoing attachments without request IDs by attachment ID alone. */
export function fileTarget(item: SessionFileItem): FileTarget {
  if (item.via === 'generated' && item.turnId) return { sessionId: item.sessionId, turnId: item.turnId, generatedPath: item.path };
  if (item.kind === 'result' && item.turnId) return { sessionId: item.sessionId, turnId: item.turnId, resultPath: item.path };
  if (item.loose) return { sessionId: item.sessionId, attachmentId: item.attachmentId!, loose: true };
  if ((item.via === 'queue' || item.via === 'pending') && !item.turnId) return { sessionId: item.sessionId, attachmentId: item.attachmentId! };
  return { sessionId: item.sessionId, turnId: item.turnId, attachmentId: item.attachmentId! };
}

/**
 * Cache the latest 300 grid thumbnails, including null on failure, for immediate reuse on redraw.
 * Clear on manual refresh. Including file size in the key forces reload when size changes.
 */
const thumbs = createThumbCache(300, true);

/** Fetch only existing files named as images, video, audio or PDF. The runtime verifies image content. */
function wantsThumb(item: SessionFileItem): boolean {
  // Untracked copies require content rechecking on each open, so skip thumbnails.
  if (!item.available || item.loose) return false;
  const kind = fileKind(item.name);
  return kind === 'image' || kind === 'video' || kind === 'audio' || fileExt(item.name) === 'pdf';
}

/** Maximum cover art dimension, matching main process SIDE for other thumbnails. */
const ART_SIDE = 512;
/** Draw waveforms in a 300px square with #7c9cff lines on #0d1117. */
const WAVE_SIDE = 300;
const WAVE_COLOR = [0x7c, 0x9c, 0xff];
const WAVE_BACKGROUND = [0x0d, 0x11, 0x17];
/** Limit waveform duration in seconds because decoding loads all audio into memory. */
const WAVE_SECONDS = 300;
/** Decode at 44.1 kHz to avoid resampling common files. */
const WAVE_RATE = 44100;
let waveTail: Promise<unknown> = Promise.resolve();

/**
 * Center-crop and scale encoded cover art from the main process to a square here.
 * Without artwork, generate waveforms one at a time. Return null if both fail to keep the music icon.
 */
async function audioThumb(item: SessionFileItem): Promise<string | null> {
  const target = fileTarget(item);
  const art = await window.lair.fileThumbnail(target).catch(() => null);
  const square = art && /^data:image\/(?:png|jpeg);base64,/.test(art) ? await squareArt(art).catch(() => null) : null;
  if (square) return square;
  const run = waveTail.then(() => waveform(target));
  waveTail = run.catch(() => undefined);
  return run.catch(() => null);
}

async function squareArt(url: string): Promise<string | null> {
  const image = new Image();
  image.src = url;
  await image.decode();
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) return null;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = Math.min(side, ART_SIDE);
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.82);
}

/** Read only duration from the playback URL and detach immediately to stop loading. Return NaN if unknown. */
function audioDuration(url: string): Promise<number> {
  return new Promise(resolve => {
    const audio = new Audio();
    let settled = false;
    const done = (seconds: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      audio.removeAttribute('src');
      audio.load();
      resolve(seconds);
    };
    const timer = window.setTimeout(() => done(Number.NaN), 10_000);
    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', () => done(audio.duration), { once: true });
    audio.addEventListener('error', () => done(Number.NaN), { once: true });
    audio.src = url;
  });
}

/**
 * For audio without artwork lasting at most five minutes, fetch up to 64 MiB from the main process and decode with Web Audio. Match ffmpeg showwavespic defaults.
 * For each column average absolute 16-bit values over total samples / 300, adding the remainder to the last. Draw a centered vertical line of height mean × 300 / 32767.
 * Add overlapping channels at intensity 255 / channel count each and apply the resulting opacity over the background.
 */
async function waveform(target: FileTarget): Promise<string | null> {
  const url = await window.lair.fileMedia(target).catch(() => null);
  if (!url) return null;
  const seconds = await audioDuration(url);
  if (!(seconds > 0 && seconds <= WAVE_SECONDS)) return null;
  const data = await window.lair.fileAudioData(url).catch(() => null);
  if (!data) return null;
  let audio: AudioBuffer;
  try {
    const bytes = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data.buffer as ArrayBuffer : data.slice().buffer;
    audio = await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(bytes);
  } catch { return null; }
  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
  const total = audio.length;
  if (!channels.length || !total) return null;
  const per = Math.max(1, Math.floor(total / WAVE_SIDE));
  const heights = new Uint16Array(WAVE_SIDE * channels.length);
  let slice = performance.now();
  for (let column = 0; column < WAVE_SIDE; column++) {
    const start = column * per;
    if (start >= total) break;
    const end = column === WAVE_SIDE - 1 ? total : Math.min(total, start + per);
    channels.forEach((samples, channel) => {
      let sum = 0;
      for (let index = start; index < end; index++) {
        const value = Math.abs(samples[index]) * 32768;
        // Round normal PCM magnitudes directly to positive integers. Preserve saturation and whole-column handling for outliers and NaN.
        if (Number.isNaN(value)) { sum = NaN; break; }
        sum += (Math.min(value, 32768) + 0.5) | 0;
      }
      heights[column * channels.length + channel] = Math.floor((Math.trunc(sum / (end - start)) * WAVE_SIDE + 16383) / 32767);
    });
    // Yield periodically during long waveform calculations to keep the UI responsive.
    if (performance.now() - slice > 16) { await new Promise(resolve => window.setTimeout(resolve)); slice = performance.now(); }
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = WAVE_SIDE;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const image = context.createImageData(WAVE_SIDE, WAVE_SIDE);
  const weight = Math.floor(255 / channels.length);
  const color = WAVE_COLOR.map(value => Math.floor(value * weight / 255));
  const cover = new Uint8Array(WAVE_SIDE);
  for (let column = 0; column < WAVE_SIDE; column++) {
    cover.fill(0);
    for (let channel = 0; channel < channels.length; channel++) {
      const height = heights[column * channels.length + channel];
      const top = Math.floor((WAVE_SIDE - height) / 2);
      for (let row = top; row < top + height; row++) cover[row] += 1;
    }
    for (let row = 0; row < WAVE_SIDE; row++) {
      const alpha = Math.min(255, cover[row] * weight) / 255;
      const at = (row * WAVE_SIDE + column) * 4;
      for (let part = 0; part < 3; part++) {
        image.data[at + part] = Math.round(Math.min(255, cover[row] * color[part]) * alpha + WAVE_BACKGROUND[part] * (1 - alpha));
      }
      image.data[at + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.9);
}

function loadThumb(card: HTMLElement, item: SessionFileItem) {
  const box = card.querySelector<HTMLElement>('.fl-card-thumb');
  if (!box) return;
  const video = fileKind(item.name) === 'video';
  // Modification time invalidates same-size edits. Keep the work materials key in thumbs.ts unchanged.
  const key = `${fileThumbKey(item)}\n${item.modifiedAt ?? ''}`;
  const known = thumbs.get(key);
  if (known !== undefined) {
    showThumb(box, known, video, known ? () => thumbs.forgetUrl(known) : undefined);
    return;
  }
  // Skip caching stale results after refresh (thumbs.ts). After a redraw, new cards reuse the cache or pending request.
  void thumbs.load(key, () => fileKind(item.name) === 'audio' ? audioThumb(item) : window.lair.fileThumbnail(fileTarget(item))).then(url => {
    if (card.isConnected) showThumb(box, url, video, url ? () => thumbs.forgetUrl(url) : undefined);
  });
}

/*
 * Fetch thumbnails only when virtual cells mount in the DOM, covering the viewport plus one adjacent row.
 * No IntersectionObserver is needed.
 */

/** Run only one video card preview at a time. */
const hoverPlay = { card: null as HTMLElement | null, timer: 0, ticket: 0 };

/** Stop preview and detach the video URL to halt loading. Restore the thumbnail and play badge. */
function stopHoverPlay() {
  hoverPlay.ticket += 1;
  window.clearTimeout(hoverPlay.timer);
  const card = hoverPlay.card;
  hoverPlay.card = null;
  if (!card) return;
  const thumb = card.querySelector('.fl-card-thumb');
  thumb?.classList.remove('previewing');
  thumb?.querySelectorAll('video').forEach(video => {
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
  });
}

/**
 * After 20 ms of hover, silently loop the first min(5 seconds, duration). Stay transparent until the first frame so the thumbnail remains visible,
 * then overlay the video and hide the badge. Try even without thumbnails since WebM and MKV may play despite missing OS previews.
 * Request URLs only for content verified as video by the runtime. Restore the original appearance on playback failure.
 */
function startHoverPlay(card: HTMLElement, item: SessionFileItem) {
  stopHoverPlay();
  hoverPlay.card = card;
  const ticket = hoverPlay.ticket;
  hoverPlay.timer = window.setTimeout(async () => {
    const url = await window.lair.fileMedia(fileTarget(item)).catch(() => null);
    const thumb = card.querySelector<HTMLElement>('.fl-card-thumb');
    if (ticket !== hoverPlay.ticket || !url || !thumb || !card.isConnected) return;
    const video = node('video', 'fl-preview-video');
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('timeupdate', () => { if (video.currentTime > Math.min(5, video.duration || 5)) video.currentTime = 0; });
    video.addEventListener('error', () => { if (ticket === hoverPlay.ticket) stopHoverPlay(); });
    video.addEventListener('loadeddata', () => {
      if (ticket !== hoverPlay.ticket) return;
      video.classList.add('ready');
      thumb.classList.add('previewing');
    }, { once: true });
    video.src = url;
    thumb.append(video);
    void video.play().catch(() => undefined);
  }, 20);
}

/**
 * Enable only on hover-capable devices. Keyboard focus never starts playback.
 * Respect OS reduced motion as the only way to disable playback since the app has no toggle.
 * Delegate mouseover and mouseout to the list in wireListEvents to avoid per-card listeners.
 */
function hoverOver(event: MouseEvent) {
  const card = event.target instanceof Element ? event.target.closest<HTMLElement>('.fl-card-v2') : null;
  if (!card || card === hoverPlay.card) return;
  const row = menuRows.get(card);
  if (!row || row.kind !== 'session' || row.unused || !row.item.available || fileKind(row.item.name) !== 'video') return;
  if (!window.matchMedia('(hover: hover)').matches || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  startHoverPlay(card, row.item);
}

function hoverOut(event: MouseEvent) {
  const card = event.target instanceof Element ? event.target.closest<HTMLElement>('.fl-card-v2') : null;
  if (!card || hoverPlay.card !== card) return;
  if (event.relatedTarget instanceof Node && card.contains(event.relatedTarget)) return;
  stopHoverPlay();
}

function renderShell() {
  const panel = document.getElementById('file-library-panel');
  if (!panel || panel.dataset.shell) return;
  panel.dataset.shell = 'true';
  panel.className = 'file-library-panel right-split-panel hidden';
  panel.setAttribute('aria-label', shellText('shell.fileBtn.title'));
  panel.style.setProperty('--fl-thumb', `${state.thumbSize}px`);
  panel.innerHTML = `
    <div class="resize-handle ux-resize-handle" role="separator" aria-orientation="vertical" aria-label="${escapeHtml(shellText('shell.resizeHandle.title'))}"></div>
    <div class="fl-header rsplit-header">
      <div class="fl-title">
        <span class="fl-title-text">${escapeHtml(t('library.files.title'))}</span>
        <span class="fl-badge fl-head-badge hidden"></span>
      </div>
      <div class="fl-header-actions">
        <button class="icon-btn fl-more" type="button" aria-haspopup="menu" aria-expanded="false" title="${escapeHtml(t('library.more.button'))}" aria-label="${escapeHtml(t('library.more.button'))}">${icon('dots-three')}</button>
        <button class="icon-btn fl-refresh" type="button" title="${escapeHtml(t('library.files.refresh'))}">${icon('arrows-clockwise')}</button>
      </div>
    </div>
    <div class="fl-toolbar">
      <div class="fl-toolbar-row fl-view-row"></div>
      <div class="fl-toolbar-row fl-search-row fl-filter-row"></div>
      <div class="fl-toolbar-row fl-chip-row fl-filter-row">
        <div class="fl-thumb-ctl hidden"><input type="range" class="fl-thumb-range" min="${THUMB_MIN}" max="${THUMB_MAX}" step="2" value="${state.thumbSize}" title="${escapeHtml(t('library.files.thumbTitle'))}" aria-label="${escapeHtml(t('library.files.thumbAria'))}"></div>
      </div>
      <div class="fl-folder-bar">
        <div class="fl-folder-computer"></div>
        <div class="fl-folder-path" role="group" tabindex="-1" aria-label="${escapeHtml(t('library.folder.pathAria'))}"></div>
        <div class="fl-folder-actions">
          <button class="fl-folder-btn fl-folder-up" type="button">${escapeHtml(t('library.folder.up'))}</button>
          <button class="fl-folder-btn fl-folder-change" type="button">${escapeHtml(t('library.folder.change'))}</button>
          <button class="fl-folder-btn fl-folder-back" type="button">${escapeHtml(t('library.folder.back'))}</button>
        </div>
        <div class="fl-search-wrap fl-folder-search-wrap">
          <span class="fl-search-icon">${icon('magnifying-glass')}</span>
          <input class="fl-folder-search" type="text" placeholder="${escapeHtml(t('library.folder.searchPlaceholder'))}" aria-label="${escapeHtml(t('library.folder.searchAria'))}" autocomplete="off" maxlength="200" />
        </div>
      </div>
    </div>
    <div class="fl-crumbs hidden" aria-label="${escapeHtml(t('library.crumb.aria'))}" role="group">
      <div class="fl-scope-picker hidden">
        <button class="fl-scope-trigger" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="fl-scope-menu" title="${escapeHtml(t('library.crumb.pickChat'))}"></button>
        <div class="fl-scope-menu hidden" id="fl-scope-menu" role="listbox" aria-label="${escapeHtml(t('library.files.scopeAria'))}" tabindex="-1"></div>
      </div>
    </div>
    <div class="fl-notice hidden"></div>
    <div class="fl-notice fl-reveal-notice hidden" role="status"></div>
    <div class="fl-live sr-only" role="status" aria-live="polite"></div>
    <div class="fl-body"></div>`;
  // Fit back-to-chat on narrow screens and close on the same header line.
  panel.querySelector('.fl-header')?.prepend(panelHeadBack());
  panel.querySelector('.fl-header-actions')?.append(panelHeadClose());
}

function syncScopeLabel() {
  const trigger = el('.fl-scope-trigger', el('#file-library-panel'));
  if (!trigger) return;
  // Avoid showing the previous scope's count beside the new scope during loading.
  const count = state.loading || noChatState() ? 0 : state.view === 'workspace' ? workspaceVisible().length : sessionCount();
  const pinned = state.scope === 'pinned' && state.pinned;
  // First current-chat breadcrumb shows the pinned or focused chat title. Click to choose another chat in the scope popover.
  const sessionId = focusedSessionId(focusedPane());
  const focusedTitle = sessionId ? app.snapshot?.sessions.find(item => item.id === sessionId)?.title : undefined;
  const name = pinned ? state.pinned!.title || t('library.files.untitled') : scopeSessionId() ? focusedTitle || t('library.files.scopeCurrent') : t('library.files.scopeAll');
  trigger.title = pinned ? t('library.files.pinnedHint') : state.scope === 'follow' ? t('library.files.followHint') : t('library.crumb.pickChat');
  trigger.innerHTML = `<span class="fl-scope-name">${escapeHtml(name)}</span><span class="fl-scope-count">${count ? ` · ${count}` : ''}</span>`
    + icon('caret-down', 13, 'fl-scope-caret');
  syncMarkViews();
}

/**
 * For each scope ('*' for all or a chat ID), track seen keys with modification times and current indicators.
 * Retain the eight most recently used scopes, preserving their indicators across switches.
 */
interface MarkScope {
  seen: Map<string, string | undefined>; marks: Map<string, 'added' | 'modified'>; outside: number;
  /** Map attachment aliases to last seen keys so indicators can migrate when keys change. */
  aliasKeys: Map<string, string>;
  /**
   * Track the previous response's runtime timestamp (lastAt), the timestamp just before first detecting additions outside filters (carryFrom),
   * and the baseline retained when clearing filters (carry). Even at baseline count only unseen entries recorded after the cutoff as additions.
   */
  lastAt?: string; carryFrom?: string; carry?: string;
  /**
   * Store the last scope/filter key used to compute indicators and the unfiltered record count per scope.
   * On return from another chat or view, count intervening additions if filters match. Otherwise use the response only as a baseline.
   */
  query?: string; listed?: number;
  /**
   * For responses capped at 1,000 newest entries, keep the last (oldest) timestamp. Deletions may expose previously unseen older entries
   * at or before that time at the window boundary. Exclude them from additions.
   */
  floor?: string;
}
const markScopes = new Map<string, MarkScope>();

function markScopeKey(): string {
  return scopeSessionId() ?? '*';
}

/** Indicators for current chat files. Unused and workspace views omit them. */
function currentMarks(): MarkScope | undefined {
  return state.view === 'session' ? markScopes.get(markScopeKey()) : undefined;
}

function markOf(item: SessionFileItem): 'added' | 'modified' | undefined {
  return currentMarks()?.marks.get(itemKey(item));
}

/** Visible marked item count and additions outside search or filters. */
function markCounts(): { added: number; modified: number; outside: number } {
  const scope = currentMarks();
  if (!scope) return { added: 0, modified: 0, outside: 0 };
  let added = 0;
  let modified = 0;
  // Count only displayed rows after merging duplicate files.
  for (const item of collapseByFile(filteredSessionItems())) {
    if (!item.available) continue;
    const mark = scope.marks.get(itemKey(item));
    if (mark === 'added') added += 1;
    else if (mark === 'modified') modified += 1;
  }
  return { added, modified, outside: scope.outside };
}

/** Check search, source and type filters, excluding visibility settings. */
function filterActive(filter: SessionFileFilter): boolean {
  return Boolean(filter.query || filter.source || filter.kind);
}

/**
 * Update indicators from chat file responses. Establish only a baseline for new scopes or changed filters since the last count.
 * For identical scope and filters, unseen keys indicate additions and changed modification times on known keys indicate source edits.
 */
function trackMarks(list: SessionFileList, filter: SessionFileFilter, query: string) {
  const scopeKey = markScopeKey();
  const known = markScopes.get(scopeKey);
  const scope: MarkScope = known ?? { seen: new Map(), marks: new Map(), outside: 0, aliasKeys: new Map() };
  markScopes.delete(scopeKey);
  markScopes.set(scopeKey, scope);
  while (markScopes.size > MARK_SCOPE_LIMIT) markScopes.delete(markScopes.keys().next().value!);
  const baseline = !known || scope.query !== query;
  const before = scope.listed;
  // At baseline count only entries recorded after the cutoff carried over when clearing filters.
  const carry = scope.carry;
  scope.carry = undefined;
  const previousAt = scope.lastAt;
  let added = 0;
  let modified = 0;
  for (const item of list.items) {
    const key = itemKey(item);
    // Recognize the same attachment by alias across outgoing, queued and request key changes.
    const alias = item.kind === 'attachment' && item.attachmentId ? `att\u0001${item.sessionId}\u0001${item.attachmentId}` : undefined;
    const keyKnown = scope.seen.has(key);
    const aliasKnown = alias !== undefined && scope.seen.has(alias);
    if (alias !== undefined && aliasKnown) {
      const oldKey = scope.aliasKeys.get(alias);
      const oldMark = oldKey !== undefined && oldKey !== key ? scope.marks.get(oldKey) : undefined;
      if (oldKey !== undefined && oldMark) { scope.marks.delete(oldKey); if (!scope.marks.has(key)) scope.marks.set(key, oldMark); }
    }
    if (!keyKnown && !aliasKnown) {
      // In-flight results use request start time and may look old. Exclude them from window shifts.
      const live = item.turnStatus !== undefined && active(item.turnStatus);
      const shifted = !live && scope.floor !== undefined && item.createdAt <= scope.floor;
      if (!baseline && !shifted) { scope.marks.set(key, 'added'); added += 1; }
      else if (carry !== undefined && item.createdAt > carry) { scope.marks.set(key, 'added'); added += 1; }
    } else if (!baseline) {
      // Changed source timestamps override even an existing addition indicator.
      const seenAt = aliasKnown ? scope.seen.get(alias!) : scope.seen.get(key);
      if (seenAt && item.modifiedAt && seenAt !== item.modifiedAt && scope.marks.get(key) !== 'modified') { scope.marks.set(key, 'modified'); modified += 1; }
    }
    // Preserve previously stored times when the response omits modification time.
    const at = item.modifiedAt ?? (aliasKnown ? scope.seen.get(alias!) : scope.seen.get(key));
    scope.seen.set(key, at);
    if (alias !== undefined) { scope.seen.set(alias, at); scope.aliasKeys.set(alias, key); }
  }
  let outside = 0;
  if (baseline) { scope.outside = 0; scope.carryFrom = undefined; }
  else if (filterActive(filter) && list.listed !== undefined && before !== undefined) {
    outside = Math.max(0, list.listed - before - added);
    // Save the preceding response time only on first detecting additions outside filters so later responses cannot advance the cutoff.
    if (outside > 0 && scope.carryFrom === undefined && previousAt) scope.carryFrom = previousAt;
    scope.outside += outside;
  }
  if (list.at) scope.lastAt = list.at;
  scope.query = query;
  scope.listed = list.listed;
  scope.floor = list.total > list.items.length && list.items.length ? list.items[list.items.length - 1].createdAt : undefined;
  if (added || modified || outside) state.noticeHidden = false;
}

/** Clear only this item's indicator on preview or navigation to its original message. */
function clearMark(item: SessionFileItem) {
  const key = itemKey(item);
  if (!currentMarks()?.marks.delete(key)) return;
  vlist?.elementFor(key)?.querySelector('.fl-badge-mark')?.remove();
  syncMarkViews();
}

/** Synchronize the header addition count badge and notice bar. */
function syncMarkViews() {
  const panel = document.getElementById('file-library-panel');
  if (!panel) return;
  const counts = state.view === 'session' ? markCounts() : { added: 0, modified: 0, outside: 0 };
  const head = panel.querySelector<HTMLElement>('.fl-head-badge');
  if (head) {
    head.classList.toggle('hidden', counts.added < 1);
    head.textContent = counts.added ? t('library.files.headAdded', { n: counts.added }) : '';
    if (counts.added) head.setAttribute('aria-label', t('library.files.noticeAdded', { n: counts.added }));
    else head.removeAttribute('aria-label');
  }
  syncNotice(counts);
}

/** Last rendered notice text. Leave the bar untouched if unchanged. */
let noticeContent = '';

/** Append the notice above the list outside scrolling content only when populated. */
function syncNotice(counts: { added: number; modified: number; outside: number }) {
  const box = document.querySelector<HTMLElement>('#file-library-panel .fl-notice');
  if (!box) return;
  const missed = state.missedView !== '' && state.missedView === state.view;
  const any = missed || counts.added > 0 || counts.modified > 0 || counts.outside > 0;
  const empty = !any || state.noticeHidden;
  // Preserve keyboard focus by retaining buttons while warnings, additions, changes, excluded additions, hidden counts and localized text stay unchanged.
  const content = empty ? 'hidden' : [missed ? 1 : 0, counts.added, counts.modified, counts.outside, t('library.files.missedUpdate'), t('library.files.refresh'),
    t('library.files.noticeShow'), t('library.files.noticeDismiss')].join('\u0001');
  if (content === noticeContent && (empty ? box.classList.contains('hidden') : box.childElementCount > 0)) return;
  noticeContent = content;
  // If focus was inside, restore it to the same button class after rebuilding, falling back to the first button.
  const active = document.activeElement;
  const hadFocus = active instanceof HTMLElement && box.contains(active);
  const focused = hadFocus ? ['fl-notice-refresh', 'fl-notice-show', 'fl-notice-clear', 'fl-notice-dismiss'].find(name => active.classList.contains(name)) : undefined;
  box.replaceChildren();
  box.classList.toggle('hidden', empty);
  if (empty) return;
  const button = (className: string, label: string, run: () => void) => {
    const btn = node('button', `fl-notice-btn ${className}`, label);
    btn.type = 'button';
    btn.addEventListener('click', run);
    return btn;
  };
  if (missed) box.append(node('span', 'fl-notice-text is-warn', t('library.files.missedUpdate')), button('fl-notice-refresh', t('library.files.refresh'), manualRefresh));
  if (counts.added || counts.modified) {
    const label = [
      counts.added ? t('library.files.noticeAdded', { n: counts.added }) : '',
      counts.modified ? t('library.files.noticeModified', { n: counts.modified }) : '',
      t('library.files.noticeShow'),
    ].filter(Boolean).join(' · ');
    box.append(button('fl-notice-show', label, () => showMarked()));
  }
  if (counts.outside) box.append(node('span', 'fl-notice-text', t('library.files.noticeOutside', { n: counts.outside })), button('fl-notice-clear', t('library.files.noticeClearFilters'), () => clearFiltersAndShow()));
  box.append(button('fl-notice-dismiss', t('library.files.noticeDismiss'), () => dismissNotice()));
  if (hadFocus) (focused ? box.querySelector<HTMLElement>(`.${focused}`) : null)?.focus({ preventScroll: true });
  if (hadFocus && !box.contains(document.activeElement)) box.querySelector<HTMLElement>('.fl-notice-btn')?.focus({ preventScroll: true });
}

/** Dismiss the notice. With focus false (AI actions), leave focus off the refresh button. */
function dismissNotice(focus = true) {
  state.noticeHidden = true;
  syncMarkViews();
  if (focus) el<HTMLElement>('.fl-refresh', el('#file-library-panel'))?.focus({ preventScroll: true });
}

/** View jumps to the top and focuses the first marked item, hiding the notice but retaining badges. With focus false (AI actions), scroll the card into view without moving focus. */
function showMarked(focus = true) {
  state.noticeHidden = true;
  syncMarkViews();
  const body = el('.fl-body', el('#file-library-panel'));
  if (body) body.scrollTop = 0;
  const list = vlist;
  const scope = currentMarks();
  if (!list || !scope) return;
  const target = list.items().find(row => row.kind === 'session' && scope.marks.has(itemKey(row.item)));
  if (!target) return;
  const key = rowKey(target);
  if (focus) list.focusKey(key);
  else list.reveal(key, 'nearest');
}

/** Clear search, source and type and reload to show additions outside filters. With focus false (AI actions), skip focusing search. */
function clearFiltersAndShow(focus = true) {
  const search = el<HTMLInputElement>('.fl-search', el('#file-library-panel'));
  clearTimeout(searchTimer);
  filterNav?.setQuery('');
  state.query = '';
  state.source = '';
  state.kind = '';
  const scope = currentMarks();
  if (scope) { scope.outside = 0; scope.carry = scope.carryFrom; scope.carryFrom = undefined; }
  filterChanged();
  if (focus) search?.focus({ preventScroll: true });
}

function syncFilters() {
  const panel = el('#file-library-panel');
  const tab = currentTab();
  tabSeg?.set(tab);
  tabSeg?.el.firstElementChild?.classList.toggle('hidden', favoritesHidden());
  // Favorites shows only the list without filters, badges or notices (app.css .is-favorites).
  panel.classList.toggle('is-favorites', state.view === 'favorites');
  chips?.set(state.source);
  syncKindButton();
  // Other folders hide search and chips and show the folder toolbar (app.css .is-folder).
  panel.classList.toggle('is-folder', state.view === 'folder');
  syncFolderControls();
  const session = state.view === 'session';
  const listBased = session || state.view === 'unused';
  // Source chips appear only on chat tabs since unused copies are uploads only. Show type controls on all lists except the workspace tree.
  chips?.el.classList.toggle('hidden', !session);
  kindButton?.classList.toggle('hidden', workspaceTreeMode());
  el('.fl-chip-row', panel)?.classList.toggle('hidden', workspaceTreeMode());
  layoutSeg?.el.classList.toggle('hidden', !listBased);
  el('.fl-thumb-ctl', panel)?.classList.toggle('hidden', !listBased || state.layout !== 'grid');
  layoutSeg?.set(state.layout);
  syncCrumbs();
}

/** Show the selected type name or the generic type label. Activate only with a selected type. */
function syncKindButton() {
  if (!kindButton) return;
  const label = state.kind ? kindLabel(state.kind) : t('library.kind.button');
  const text = kindButton.querySelector('.fl-kind-text');
  if (text && text.textContent !== label) text.textContent = label;
  kindButton.classList.toggle('active', state.kind !== '');
  kindButton.title = state.kind ? `${t('library.kind.buttonAria')}: ${label}` : t('library.kind.buttonAria');
}

function kindLabel(kind: KindFilter): string {
  switch (kind) {
    case 'image': return t('library.files.kindImage');
    case 'video': return t('library.files.kindVideo');
    case 'audio': return t('library.files.kindAudio');
    case 'doc': return t('library.files.kindDoc');
    case 'code': return t('library.files.kindCode');
    case 'other': return t('library.files.kindOther');
    default: return t('library.files.all');
  }
}

/**
 * Breadcrumbs below tabs show workspace path, prefixed by chat title on chat tabs. Extend to the focused file's folder when present.
 * On chat tabs click a folder to filter by its path in search, or the final file segment to copy the full path.
 */
function syncCrumbs() {
  const panel = document.getElementById('file-library-panel');
  const box = panel?.querySelector<HTMLElement>('.fl-crumbs');
  // During startup wireFileLibrary runs before panes exist, so reading focus would throw. Panel rendering calls this again once panes exist.
  if (!panel || !box || !crumbs || !app.panes.length) return;
  const tab = currentTab();
  const picker = box.querySelector<HTMLElement>('.fl-scope-picker');
  const showPicker = tab === 'session';
  picker?.classList.toggle('hidden', !showPicker);
  const pathAllowed = !remoteGuestWindow() || hostSupports(GUEST_FEATURE_OTHER_FOLDER);
  const list: Crumb[] = [];
  if (tab && pathAllowed) {
    const row = state.focusRow;
    const filterable = tab !== 'workspace';
    const focusSession = row?.kind === 'session' && !row.unused ? row.item : null;
    const focusWorkspace = row?.kind === 'workspace' ? row.item : null;
    let root = '';
    if (tab === 'workspace') root = workspaceFolderPath(focusedPane());
    else if (tab === 'session') root = sessionRoot(scopeSessionId() ?? '');
    else if (focusSession) root = sessionRoot(focusSession.sessionId);
    // Hide the app-internal neutral folder path for folderless chats.
    if (root && noFolderChatAt(root)) root = '';
    const realPath = focusSession ? sessionRealPath(focusSession, false) : focusWorkspace ? focusWorkspace.path : '';
    // For files outside the workspace show their full containing folder instead of the workspace path.
    const outside = focusSession !== null && realPath !== '' && !focusSession.place?.inside;
    const base = outside ? folderOfPath(realPath) : root;
    pushFolderCrumbs(list, base, filterable);
    if (!outside && base && realPath) {
      const extra = focusWorkspace ? parentFolder(focusWorkspace.relative) : focusSession?.place?.inside ? focusSession.place.folder : '';
      if (extra && extra !== '.') {
        const baseInfo = splitPath(base);
        const parts = extra.split(/[\\/]/).filter(Boolean);
        parts.forEach((part, index) => {
          const value = `${base.replace(/[\\/]+$/, '')}${baseInfo.sep}${parts.slice(0, index + 1).join(baseInfo.sep)}`;
          list.push({ label: part, kind: 'folder', value, title: value, action: filterable });
        });
      }
    }
    if (realPath) {
      const name = focusSession?.name ?? focusWorkspace?.name ?? '';
      list.push({ label: name, kind: 'file', value: realPath, title: `${t('library.crumb.copyHint')}\n${realPath}`, action: true });
    }
  }
  crumbs.set(list);
  box.classList.toggle('hidden', !showPicker && list.length === 0);
  // Collapse empty title/path rows to zero height. Hide the entire row in folder and unused views.
  if (state.view === 'folder' || state.view === 'unused' || state.view === 'favorites') box.classList.add('hidden');
}

/** Split paths into segments. For long paths retain the last three and replace the prefix with one noninteractive ellipsis. */
function pushFolderCrumbs(list: Crumb[], path: string, filterable: boolean) {
  if (!path) return;
  const info = splitPath(path);
  const keep = 3;
  const start = Math.max(0, info.parts.length - keep);
  if (start > 0) list.push({ label: '…', kind: 'root', title: path });
  for (let index = start; index < info.parts.length; index += 1) {
    const value = joinPrefix(info, index + 1);
    list.push({ label: info.parts[index], kind: 'folder', value, title: value, action: filterable });
  }
}

/** Current session filters applied by the backend before returning the latest 1,000 entries. */
function sessionFilter(): SessionFileFilter {
  // Unused files hide source tabs and ignore source filters.
  const unused = state.view === 'unused';
  return { query: state.query, source: unused ? '' : state.source, kind: state.kind, hideBroken: state.hideBroken, ...(unused ? { unused } : {}) };
}
/** Filter key excluding visibility so visibility-only changes can reuse counts. */
const filterKey = (filter: SessionFileFilter) => `${filter.unused ? 'unused' : ''}\n${filter.source}\n${filter.kind}\n${filter.query}`;

/**
 * Use the filtered total for matching filters, adjusting by the inaccessible count for visibility-only changes.
 * While fetching changed filters, count locally filtered results first.
 */
function sessionCount(): number {
  // Count each unused copy separately. Elsewhere count merged files as displayed.
  const merged = state.view !== 'unused';
  if (state.sessionFetched !== filterKey(sessionFilter())) return merged ? collapseByFile(filteredSessionItems()).length : filteredSessionItems().length;
  // Use merged counts for complete lists. Beyond the 1,000 cap only the unmerged total is known.
  if (merged && !state.truncated) return collapseByFile(filteredSessionItems()).length;
  if (state.fetchedHidden === state.hideBroken) return state.sessionTotal;
  return state.hideBroken ? state.sessionTotal - state.sessionBroken : state.sessionTotal + state.sessionBroken;
}

/** Inaccessible chip count. During reload count loaded entries or retain the previous count if those entries were hidden. */
function brokenCount(): number {
  // Count merged rows as displayed. Exact only for complete responses with inaccessible entries included.
  if (state.view !== 'unused' && !state.truncated && !state.fetchedHidden) return collapseByFile(filteredSessionItems()).filter(item => !item.available).length;
  if (state.sessionFetched === filterKey(sessionFilter()) || state.fetchedHidden) return state.sessionBroken;
  return filteredSessionItems().filter(item => !item.available).length;
}

/** Keep the latest entry per actual path across requests and store multiplicities in versionCounts. Never merge unused copies. */
const versionCounts = new Map<string, number>();
function versionKey(item: SessionFileItem): string { return item.place?.realPath || item.path || itemKey(item); }
function collapseByFile(items: SessionFileItem[]): SessionFileItem[] {
  versionCounts.clear();
  const latest = new Map<string, SessionFileItem>();
  for (const item of items) {
    const key = versionKey(item);
    versionCounts.set(key, (versionCounts.get(key) ?? 0) + 1);
    const kept = latest.get(key);
    if (!kept || item.createdAt > kept.createdAt) latest.set(key, item);
  }
  return items.filter(item => latest.get(versionKey(item)) === item);
}

/** Show a per-request change count only for files changed at least twice. */
function versionTagHtml(item: SessionFileItem, unused: boolean): string {
  const n = unused ? 0 : versionCounts.get(versionKey(item)) ?? 0;
  return n > 1 ? `<span class="fl-tag-ref">${escapeHtml(t('library.files.versionCount', { n }))}</span>` : '';
}

/** Apply current filters locally until new results arrive. Pass through results for matching filters. */
function filteredSessionItems(): SessionFileItem[] {
  const { source } = sessionFilter();
  return state.sessionItems.filter(item => {
    if (state.hideBroken && !item.available) return false;
    if (source === 'attachment' && item.kind !== 'attachment') return false;
    if (source === 'result' && item.kind !== 'result') return false;
    if (source === 'changed' && item.change === undefined) return false;
    if (state.kind && fileKind(item.name) !== state.kind) return false;
    // Match name or path as the backend does.
    if (!matchesFileName(item.name, state.query) && !matchesFileName(item.path, state.query)) return false;
    return true;
  });
}

/** Visible workspace rows with type filters applied locally. */
function workspaceVisible(): WorkspaceFile[] {
  return state.workspaceItems.filter(item => !state.kind || fileKind(item.name) === state.kind);
}

function emptyHtml(text: string, hint = '', mark = 'folder') {
  return `<div class="fl-empty"><div class="fl-empty-icon">${icon(mark)}</div><div class="fl-empty-text">${escapeHtml(text)}</div>${hint ? `<div class="fl-empty-hint">${escapeHtml(hint)}</div>` : ''}</div>`;
}

/** Badge for untracked copies in unused view. Show source separately in small secondary text. */
function looseTagHtml(item: SessionFileItem): string {
  return item.loose ? `<span class="fl-tag-ref" title="${escapeHtml(t('library.files.looseHint'))}">${escapeHtml(t('library.files.looseTag'))}</span>` : '';
}

/** Addition and source-change badges use secondary text and thin borders without highlighting cards. */
function markBadgeHtml(item: SessionFileItem, unused: boolean): string {
  // Skip indicators such as additions on missing files.
  const mark = unused || !item.available ? undefined : markOf(item);
  if (!mark) return '';
  return `<span class="fl-badge fl-badge-mark" data-mark="${mark}">${escapeHtml(mark === 'added' ? t('library.files.markAdded') : t('library.files.markModified'))}</span>`;
}

function gridCardHtml(item: SessionFileItem, showSession: boolean, unused = false): string {
  const broken = !item.available;
  const kind = fileKind(item.name);
  // Mark unused files with a red dot and checkbox.
  const dot = unused ? 'fl-dot-broken' : item.kind === 'attachment' ? 'fl-dot-user' : 'fl-dot-assist';
  const refTag = looseTagHtml(item) + markBadgeHtml(item, unused) + versionTagHtml(item, unused);
  const origin = unused ? '' : originText(item);
  const brokenTag = broken ? `<span class="fl-tag-broken">${escapeHtml(brokenText(item))}</span>` : '';
  const infoTag = !broken && item.noteI18n?.key === 'wireWork.fileNote.outside'
    ? `<span class="fl-tag-info fl-tag-ref">${escapeHtml(wireLocal(item.noteI18n, fileNoteText(item.note ?? '')))}</span>` : '';
  const ts = formatRelativeTime(item.createdAt);
  // Show size alongside time on unused cards to help selection.
  const when = unused && formatSize(item.size) ? `${formatSize(item.size)} · ${ts}` : ts;
  const selected = unused && state.selected.has(unusedKey(item));
  const check = unused ? `<input type="checkbox" class="fl-card-check" tabindex="-1" data-roving aria-label="${escapeHtml(t('library.files.pickItem', { name: item.name }))}"${selected ? ' checked' : ''}>` : '';
  const groupLabel = escapeHtml(item.name);
  return `<div class="fl-card-v2${broken ? ' broken' : ''}${unused ? ' orphan-card' : ''}${showSession ? ' has-session' : ''}" data-kind="${kind}" role="group" aria-label="${groupLabel}">
    ${check}<div class="fl-card-thumb kind-${broken ? 'broken' : fileToneKind(item.name, kind)}"><span class="fl-card-icon">${broken ? icon('warning') : fileBadgeIcon(item.name, kind, 56)}</span></div>
    <div class="fl-card-meta">
      <div class="fl-card-name" title="${escapeHtml(item.name)}">
        <span class="fl-dot ${dot}"></span>
        <span class="fl-card-name-text">${escapeHtml(item.name)}</span>
        ${refTag}${brokenTag}${infoTag}
      </div>
      ${showSession ? `<div class="fl-card-session" title="${escapeHtml(item.sessionTitle)}">${escapeHtml(item.sessionTitle || t('library.files.untitled'))}</div>` : ''}
      ${origin ? `<div class="fl-origin">${escapeHtml(origin)}</div>` : ''}
      <div class="fl-card-time">${escapeHtml(when)}</div>
    </div>
    <div class="fl-card-actions">
      ${item.turnId ? `<button class="fl-jump" type="button" tabindex="-1" data-roving title="${escapeHtml(t('library.files.jump'))}" aria-label="${escapeHtml(t('library.files.jumpNamed', { name: item.name }))}">${icon('arrow-bend-up-left')}</button>` : ''}
      ${materialsButtonHtml(item, unused)}
      <button class="fl-open" type="button" tabindex="-1" data-roving title="${escapeHtml(t('library.files.preview'))}" aria-label="${escapeHtml(t('library.files.previewNamed', { name: item.name }))}">${icon('eye')}</button>
    </div>
  </div>`;
}

/** Offer request materials only for request-linked chat files. Exclude workspace files, unused copies and outgoing or queued attachments. */
function materialsButtonHtml(item: SessionFileItem, unused: boolean): string {
  if (unused || state.view !== 'session' || !item.turnId || item.loose) return '';
  const label = escapeHtml(t('library.reveal.thisRequest'));
  return `<button class="fl-materials" type="button" tabindex="-1" data-roving title="${label}" aria-label="${label}">${icon('file-text')}</button>`;
}

/** For rows with real paths, show default app, file manager and attach actions on the right on hover or focus. */
function rowActionsHtml(path: string, name: string, attach: boolean, sessionId?: string): string {
  if (!path) return '';
  if (remoteGuestWindow() && !hostSupports(GUEST_FEATURE_OTHER_FOLDER)) return '';
  const button = (cls: string, iconName: string, label: string) =>
    `<button class="${cls}" type="button" tabindex="-1" data-roving title="${escapeHtml(label)}" aria-label="${escapeHtml(`${label}: ${name}`)}">${icon(iconName)}</button>`;
  return `<div class="fl-row-actions">${favoriteButtonHtml(sessionId, path, button)}${button('fl-act-default', 'arrow-square-out', where(t('library.row.openDefault')))}${button('fl-act-reveal', 'folder-open', where(t('library.row.reveal')))}${attach ? button('fl-act-attach', 'paperclip', t('library.row.attach')) : ''}</div>`;
}

/** Fill the star for favorites. Default to the project, then this chat, naming the destination in the tooltip. */
function favoriteButtonHtml(sessionId: string | undefined, path: string, button: (cls: string, iconName: string, label: string) => string): string {
  if (!sessionId || favoritesHidden()) return '';
  const { session, project } = favoriteScopesOf(sessionId, path);
  return session || project ? button('fl-act-fav is-on', 'star-fill', t('library.fav.remove'))
    : button('fl-act-fav', 'star', t('library.fav.addTo', { place: defaultFavoritePlace(sessionId) }));
}

/** Remove existing favorites from both destinations or add to the default. Update just this star without redrawing the list. */
function toggleRowFavorite(sessionId: string, path: string, button: HTMLElement) {
  const { session, project } = favoriteScopesOf(sessionId, path);
  const done = session || project ? removeFavorite(sessionId, { session, project }) : setFavorite(sessionId, path, true);
  void done.then(ok => {
    if (!ok || !button.isConnected) return;
    const on = Boolean(favoriteScopesOf(sessionId, path).session || favoriteScopesOf(sessionId, path).project);
    const label = on ? t('library.fav.remove') : t('library.fav.addTo', { place: defaultFavoritePlace(sessionId) });
    button.classList.toggle('is-on', on);
    button.innerHTML = icon(on ? 'star-fill' : 'star');
    button.title = label;
    button.setAttribute('aria-label', `${label}: ${button.closest('[aria-label]')?.getAttribute('aria-label') ?? ''}`);
  });
}

/** Muted second line shows a relative folder inside the chat workspace (workspace name at root), full parent outside, or source for copies and generated images with hidden paths. */
function pathLineText(item: SessionFileItem, unused: boolean): string {
  if (unused) return formatSize(item.size) || '';
  const real = sessionRealPath(item, false);
  if (!real) return originText(item);
  if (item.place?.inside) return item.place.folder || folderBaseName(sessionRoot(item.sessionId));
  return folderOfPath(real) || real;
}

function badgeHtml(text: string, cls = ''): string {
  return `<span class="fl-badge${cls ? ` ${cls}` : ''}">${escapeHtml(text)}</span>`;
}

/**
 * Fixed-height virtual list rows. First line has type icon, name and attachment/result, addition/edit or inaccessible badges.
 * Second line has muted path, chat title on the all-chats tab and right-aligned time. Show the full path in the tooltip, the name for stored copies, and delegate button events.
 */
function rowHtml(item: SessionFileItem, showSession: boolean, unused = false): string {
  const broken = !item.available;
  const kind = fileKind(item.name);
  const kindBadge = unused ? '' : badgeHtml(t(item.kind === 'attachment' ? 'library.row.badgeAttach' : 'library.row.badgeResult'), 'fl-badge-kind');
  const changeBadge = !unused && item.change ? badgeHtml(resultText(item.change === 'added' ? 'result.kind.added' : 'result.kind.modified'), 'fl-badge-change') : '';
  const refTag = looseTagHtml(item) + kindBadge + changeBadge + markBadgeHtml(item, unused) + versionTagHtml(item, unused);
  const brokenTag = broken ? `<span class="fl-tag-broken">${escapeHtml(brokenText(item))}</span>` : '';
  const infoTag = !broken && item.noteI18n?.key === 'wireWork.fileNote.outside'
    ? `<span class="fl-tag-info fl-tag-ref">${escapeHtml(wireLocal(item.noteI18n, fileNoteText(item.note ?? '')))}</span>` : '';
  const ts = formatRelativeTime(item.createdAt);
  const where2 = pathLineText(item, unused);
  const session = showSession ? `<span class="fl-row2-session" title="${escapeHtml(item.sessionTitle)}">${escapeHtml(item.sessionTitle || t('library.files.untitled'))}</span>` : '';
  const selected = unused && state.selected.has(unusedKey(item));
  const check = unused ? `<input type="checkbox" class="fl-row-check" tabindex="-1" data-roving aria-label="${escapeHtml(t('library.files.pickItem', { name: item.name }))}"${selected ? ' checked' : ''}>` : '';
  const real = sessionRealPath(item, unused);
  const rowTitle = unused || !item.path ? '' : ` title="${escapeHtml(item.mode === 'copy' ? item.name : item.path)}"`;
  const actions = unused ? '' : rowActionsHtml(real, item.name, true, item.sessionId);
  return `<div class="fl-row fl-row2${broken ? ' broken' : ''}" data-kind="${kind}" role="group" aria-label="${escapeHtml(item.name)}"${rowTitle}>
    ${check}<div class="fl-row-icon kind-${broken ? 'broken' : fileToneKind(item.name, kind)}">${broken ? icon('warning') : fileIcon(item.name, kind)}</div>
    <div class="fl-row-meta">
      <div class="fl-row2-line1"><span class="fl-row2-name">${escapeHtml(item.name)}</span>${refTag}${brokenTag}${infoTag}</div>
      <div class="fl-row2-line2"><span class="fl-row2-path">${escapeHtml(where2)}</span>${session}<span class="fl-time">${escapeHtml(ts)}</span></div>
    </div>
    ${actions}
  </div>`;
}

/** Two-line workspace search row with relative folder on line two, using workspace name for root files. */
function workspaceRowHtml(item: WorkspaceFile): string {
  const kind = fileKind(item.name);
  const folder = parentFolder(item.relative);
  const ts = formatRelativeTime(item.modifiedAt);
  const where2 = folder === '.' ? folderBaseName(state.workspaceRoot) : folder;
  return `<div class="fl-row fl-row2 fl-workspace-row" data-kind="${kind}" data-path="${escapeHtml(item.path)}" role="group" aria-label="${escapeHtml(item.name)}" title="${escapeHtml(item.path)}">
    <div class="fl-row-icon kind-${fileToneKind(item.name, kind)}">${fileIcon(item.name, kind)}</div>
    <div class="fl-row-meta">
      <div class="fl-row2-line1"><span class="fl-row2-name">${escapeHtml(item.name)}</span></div>
      <div class="fl-row2-line2"><span class="fl-row2-path">${escapeHtml(where2)}</span><span class="fl-time">${escapeHtml(ts)}</span></div>
    </div>
    ${rowActionsHtml(item.path, item.name, true, focusedSessionId(focusedPane()))}
  </div>`;
}

/** Preview a chat file. Opening or jumping to its message clears its indicator. Restore focus to opener on close. */
function openSessionItem(item: SessionFileItem, unused: boolean, opener: HTMLElement) {
  clearMark(item);
  state.openerKey = { key: itemKey(item) }; // Restore focus by item key.
  state.lastOpened = { key: itemKey(item), ...(unused ? { unused: true } : {}) };
  void openPreview(fileTarget(item), opener, previewContext(item, unused));
}

function openWorkspaceItem(item: WorkspaceFile, opener: HTMLElement) {
  state.openerKey = { path: item.path }; // Restore focus by workspace path.
  state.lastOpened = { path: item.path };
  void openPreview({ workspacePath: item.path }, opener, { ...sourceBoth(language => t.in(language, 'library.files.viewWorkspace')), showFollowUp: true });
}

const DEFAULT_EDITOR = { id: 'default', name: '', line: false } as ExternalEditor;

/** Save favorites to the file's chat for chat files or the focused chat for workspace and folder files. */
function rowSessionId(row: MenuRow): string | undefined {
  return row.kind === 'session' ? row.item.sessionId : focusedSessionId(focusedPane());
}

/** Real path for default app, file manager and attachments. Empty for archived copies, generated images and untracked copies. */
function rowRealPath(row: MenuRow): string {
  if (row.kind === 'session') return sessionRealPath(row.item, row.unused);
  if (row.kind === 'workspace') return row.item.path;
  return '';
}

/** Attach from the row's hover action. Explain blocked input in restricted windows. */
async function attachRow(row: MenuRow) {
  const path = rowRealPath(row);
  if (!path) { toast(t('library.row.attachBlocked'), 3000); return; }
  if (!inputOpen()) { toast(inputBlockReason(), 4000); return; }
  const ok = await attachWorkspacePath(focusedPane(), path);
  if (!ok) return;
  const name = row.kind === 'session' || row.kind === 'workspace' ? row.item.name : '';
  const narrow = window.matchMedia('(max-width: 768px)').matches;
  toast(t(narrow ? 'library.materials.attachedNarrow' : 'library.materials.attached', { name }), 4000);
}

/** Click, Enter or Space toggles unused copy selection and opens previews otherwise. */
function activateRow(row: MenuRow, element: HTMLElement) {
  if (row.kind === 'session' && row.unused) {
    const check = element.querySelector<HTMLInputElement>('.fl-card-check, .fl-row-check');
    if (check) { check.checked = !check.checked; setSelected(row.item, check.checked); }
    return;
  }
  openRow(row, element);
}

/** Preview or enter a folder. Return focus to the row or card itself, or its eye button when present. */
function openRow(row: MenuRow, element: HTMLElement) {
  const opener = element.querySelector<HTMLElement>('.fl-open') ?? element;
  if (row.kind === 'session') openSessionItem(row.item, row.unused, opener);
  else if (row.kind === 'workspace') openWorkspaceItem(row.item, opener);
  else if (row.entry.kind === 'dir') navigateFolder(row.entry.path);
  else openFolderEntry(row.entry, opener);
}

/** Delegate clicks to one list element to avoid row listeners. */
function onListClick(event: MouseEvent) {
  const found = vlist?.rowOf(event.target);
  if (!found || !(event.target instanceof Element)) return;
  const row = menuRows.get(found.el);
  if (!row) return;
  const target = event.target;
  const check = target.closest('input');
  if (check && found.el.contains(check)) {
    if (row.kind === 'session' && row.unused) setSelected(row.item, (check as HTMLInputElement).checked);
    return;
  }
  const button = target.closest('button');
  if (button && found.el.contains(button)) {
    if (button.classList.contains('fl-open')) openRow(row, found.el);
    else if (button.classList.contains('fl-jump') && row.kind === 'session') jumpToSessionItem(row.item);
    else if (button.classList.contains('fl-materials') && row.kind === 'session') revealInMaterials(row.item);
    else if (button.classList.contains('fl-act-default')) { const path = rowRealPath(row); if (path) void openWith('', path, DEFAULT_EDITOR, 'path'); }
    else if (button.classList.contains('fl-act-reveal')) { const path = rowRealPath(row); if (path) revealFile('', path, 'path'); }
    else if (button.classList.contains('fl-act-attach')) void attachRow(row);
    else if (button.classList.contains('fl-act-fav')) { const path = rowRealPath(row), sessionId = rowSessionId(row); if (path && sessionId) toggleRowFavorite(sessionId, path, button); }
    return;
  }
  // Skip opening during text selection.
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && found.el.contains(selection.anchorNode)) return;
  activateRow(row, found.el);
}

/** Delegate to the virtual list element so listeners disappear with it. */
function wireListEvents(list: VirtualList<ListRow>) {
  list.el.addEventListener('click', onListClick);
  list.el.addEventListener('mouseover', hoverOver);
  list.el.addEventListener('mouseout', hoverOut);
}

/** Toggle inaccessible file visibility in the broken-reference cleanup chip's location and style. */
function brokenChip(count: number): HTMLButtonElement {
  // Once hidden, label only the restore action since the notice above the list gives the count.
  const chip = node('button', 'fl-clean-broken', state.hideBroken ? t('library.files.brokenShowAgain') : t('library.files.brokenHide', { n: count }));
  chip.type = 'button';
  chip.setAttribute('aria-pressed', String(state.hideBroken));
  chip.title = state.hideBroken ? t('library.files.brokenShowHint') : t('library.files.brokenHideHint');
  chip.addEventListener('click', () => { setHideBroken(!state.hideBroken); });
  return chip;
}

/** Check actual panel visibility, excluding coverage by previews, work materials or settings.
 * Read the settings element's hidden flag to avoid a circular import through settings-view.ts and other UI modules. */
function libraryPanelShown(): boolean {
  return app.panel === 'library' && document.getElementById('settings-panel')?.classList.contains('hidden') !== false;
}

/**
 * Toggle and persist inaccessible file visibility for chip clicks and AI actions. For AI actions on hidden panels, skip fetching
 * and schedule a reload on next display only if changed. Return whether the value changed.
 */
export function setHideBroken(on: boolean, opts: { fromAi?: boolean } = {}): boolean {
  const changed = state.hideBroken !== on;
  state.hideBroken = on;
  if (on) localStorage.setItem(HIDE_BROKEN_KEY, '1');
  else localStorage.removeItem(HIDE_BROKEN_KEY);
  if (opts.fromAi) {
    if (!libraryPanelShown()) {
      if (changed) state.stale = true;
      return changed;
    }
    if (!changed) return false;
  }
  filterChanged();
  return changed;
}

/** Current notice contents and indicator counts for chat files only. shown is false when hidden. */
function noticeFacts() {
  const counts = state.view === 'session' ? markCounts() : { added: 0, modified: 0, outside: 0 };
  const box = document.querySelector<HTMLElement>('#file-library-panel .fl-notice');
  const shown = libraryPanelShown() && box !== null && !box.classList.contains('hidden');
  return { shown, ...counts, missed: state.missedView !== '' && state.missedView === state.view };
}

/** AI-readable library state excludes entries and selection keys. Other folders supply their own search, count, loading and truncation. */
export function libraryAiState() {
  const folder = state.view === 'folder';
  const favorites = state.view === 'favorites' ? favoritesOverview() : null;
  const received = favorites ? favorites.session.length + (favorites.project?.items.length ?? 0) : folder ? state.folderListing?.entries.length ?? 0 : state.view === 'workspace' ? state.workspaceItems.length : state.sessionItems.length;
  return {
    open: app.panel === 'library' || app.libraryOpen, visible: libraryPanelShown(), view: state.view, tab: currentTab(), scope: state.scope,
    query: folder ? state.folder?.query ?? '' : state.query, source: state.source, kind: state.kind, hideBroken: state.hideBroken, layout: state.layout,
    selected: selectedItems().length, shown: received, truncated: favorites ? false : folder ? Boolean(state.folderListing?.truncated) : state.truncated,
    loading: folder ? state.folderLoading : state.loading, notice: noticeFacts(),
  };
}

/**
 * Identify the chat affected by library filters now or on next open. Shared library filters mean changes from another chat would affect this one.
 * Return null for chat-independent views (all, unused or explicit project folder), or an empty string for chat scope without a focused chat.
 * When closed, anticipate openFileLibrary resetting scope to follow except for all chats.
 */
export function libraryFilterOwner(): string | null {
  const opened = app.panel === 'library' || app.libraryOpen || hiddenByMaterials();
  const scope: ScopeMode = opened || state.scope === 'all' ? state.scope : 'follow';
  if (state.view === 'workspace') return state.workspaceFolder ? null : followKey(focusedPane()) ?? '';
  if (state.view !== 'session' || scope === 'all') return null;
  if (scope === 'pinned') return state.pinned?.sessionId ?? '';
  return focusedSessionId(focusedPane()) ?? '';
}

/**
 * library-filter mirrors search, source chips and type menu without moving focus. Return unsupported for other folders or a source outside chat views.
 * When hidden, validate identically, store filters and sync search text. Defer reads and redrawing until next display as in library-layout.
 */
export function setLibraryFilterForAi(want: { query?: string; source?: string; kind?: string }): 'done' | 'unsupported' {
  if (state.view === 'folder' || state.view === 'favorites' || (want.source !== undefined && state.view !== 'session')) return 'unsupported';
  const shown = libraryPanelShown();
  if (want.source !== undefined) state.source = want.source as SourceFilter;
  if (want.kind !== undefined) state.kind = want.kind as KindFilter;
  if (want.query !== undefined) {
    const query = want.query.trim();
    const wasTree = workspaceTreeMode();
    clearTimeout(searchTimer);
    filterNav?.setQuery(query);
    state.query = query;
    if (shown && state.view === 'workspace') { syncFilters(); void loadData(!(wasTree && query !== '')); return 'done'; }
  }
  if (!shown) { state.stale = true; return 'done'; }
  filterChanged();
  return 'done';
}

/** Persist library-layout like the grid/list toggle. If hidden, only save and schedule a reload on next display. */
export function setLibraryLayoutForAi(layout: 'grid' | 'list'): boolean {
  const changed = state.layout !== layout;
  if (!changed) return false;
  state.layout = layout;
  localStorage.setItem('lair-next.fl-layout', layout);
  if (libraryPanelShown()) { syncFilters(); renderBody(); }
  else state.stale = true;
  return true;
}

export type LibraryNoticeAction = 'show' | 'clear-filters' | 'dismiss';

/**
 * Apply the same conditions and effects as manual use of the three new-file notice buttons without moving keyboard focus.
 * Return hidden for a hidden panel, none for an absent button or done after acting.
 */
export function noticeAction(action: LibraryNoticeAction): 'done' | 'hidden' | 'none' {
  if (!libraryPanelShown()) return 'hidden';
  const facts = noticeFacts();
  if (!facts.shown) return 'none';
  if (action === 'show') {
    if (facts.added + facts.modified < 1) return 'none';
    showMarked(false);
  } else if (action === 'clear-filters') {
    if (facts.outside < 1) return 'none';
    clearFiltersAndShow(false);
  } else dismissNotice(false);
  return 'done';
}

/** Virtualize chat files including unused copies and workspace search results. Other folders use no virtual list. */
type ListRow = Exclude<MenuRow, { kind: 'folder' }>;

const rowKey = (row: ListRow): string => row.kind === 'session' ? itemKey(row.item) : row.item.path;

/** Active virtual list for chat files, unused copies or workspace results and its header. Dispose on close or body replacement. */
let vlist: VirtualList<ListRow> | null = null;
/** Current layout key and last rendered scope/filter key. Restart at the top on scope/filter changes. */
let vlistLayoutKey = '';
let vlistKey = '';
/** Workspace tab tree from mountPanelTree in files-panel.ts and its folder. Dispose on tab exit, panel close or folder change. */
let tree: { refresh(): Promise<void>; dispose(): void } | null = null;
let treeFolder = '';

/** Skip rendering the closed library body. Render only while open or behind the viewer. */
function libraryClosed(): boolean {
  return app.panel !== 'library' && !(app.panel === 'file' && app.libraryOpen) && !hiddenByMaterials();
}

/** Release virtual list scroll listeners, ResizeObserver, rAF and inline video previews. */
function disposeList() {
  stopHoverPlay();
  vlist?.dispose();
  vlist = null;
  vlistLayoutKey = '';
  vlistKey = '';
  state.focusRow = null;
}

/** Dispose of the workspace tree. */
function disposeTree() {
  tree?.dispose();
  tree = null;
  treeFolder = '';
}

/** Remove closed library body nodes to eliminate style calculation costs. Rebuild on open. */
function clearBody() {
  const body = el('.fl-body', el('#file-library-panel'));
  if (!body) return;
  disposeList();
  disposeTree();
  if (!body.firstChild) return;
  body.replaceChildren();
}

/** Virtual rows use minimum cell width and caption height for grids or fixed row height for lists. */
function currentLayout(grid: boolean): ListLayout {
  return grid ? { mode: 'grid', minWidth: state.thumbSize, gap: GRID_GAP, metaHeight: gridMetaHeight() } : { mode: 'list', rowHeight: ROW_HEIGHT, gap: ROW_GAP };
}

/** Allow an extra caption line for all-scope chat titles to prevent clipping below. */
function gridMetaHeight(): number {
  return state.view !== 'unused' && scopeSessionId() === null ? GRID_META_HEIGHT_SESSION : GRID_META_HEIGHT;
}

/** Recompute grid layout on minimum cell width or caption height changes. */
function gridLayoutKey(): string {
  return `grid\n${state.thumbSize}\n${gridMetaHeight()}`;
}

/** Build a listener-free row and record menuRows lookup and unused keys on the row element. */
function buildRow(row: ListRow): HTMLElement {
  const holder = node('div', '');
  const grid = row.kind === 'session' && state.layout === 'grid';
  holder.innerHTML = row.kind === 'workspace' ? workspaceRowHtml(row.item)
    : grid ? gridCardHtml(row.item, row.showSession, row.unused) : rowHtml(row.item, row.showSession, row.unused);
  const element = holder.firstElementChild as HTMLElement;
  menuRows.set(element, row);
  if (row.kind === 'session') {
    element.dataset.itemKey = itemKey(row.item);
    if (row.unused) element.dataset.unusedKey = unusedKey(row.item);
  }
  return element;
}

/** Row signature. Reuse the node while unchanged. */
function rowSig(row: ListRow): string {
  if (row.kind === 'workspace') return [row.item.path, row.item.size, row.item.modifiedAt, state.workspaceRoot].join('\u0001');
  const item = row.item;
  return [state.layout, row.showSession ? 1 : 0, row.unused ? 1 : 0, itemKey(item), item.name, item.size ?? '', item.available ? 1 : 0, item.modifiedAt ?? '', item.change ?? '',
    item.note ?? '', item.createdAt, item.sessionTitle, row.unused ? '' : markOf(item) ?? '', row.unused ? 0 : versionCounts.get(versionKey(item)) ?? 0, row.unused && state.selected.has(unusedKey(item)) ? 1 : 0].join('\u0001');
}

/**
 * Reconcile the virtual body. Rebuild counts, hints, chips and banners each time, reusing the list and rebuilding only rows with changed sig.
 * Start at the top for changed scope/filter keys. Otherwise anchor scroll to the first visible item key.
 */
function showList(body: HTMLElement, head: HTMLElement[], rows: ListRow[], grid: boolean, key: string) {
  // Dispose of any mounted tree first when switching to search results or chat tabs.
  if (tree) { disposeTree(); vlistLayoutKey = ''; }
  const layoutKey = grid ? gridLayoutKey() : 'list';
  const reusable = vlist !== null && vlist.el.parentElement === body && body.firstElementChild?.classList.contains('fl-vhead') === true;
  let headBox: HTMLElement;
  if (reusable) {
    headBox = body.firstElementChild as HTMLElement;
    // Read virtual scroll position before replacing the header to avoid forcing layout afterward.
    vlist!.prime();
    headBox.replaceChildren(...head);
    if (layoutKey !== vlistLayoutKey) { vlistLayoutKey = layoutKey; vlist!.setLayout(currentLayout(grid)); }
  } else {
    disposeList();
    body.replaceChildren();
    headBox = node('div', 'fl-vhead');
    headBox.append(...head);
    const list = createVirtualList<ListRow>({
      body,
      label: t('library.row.listAria'),
      layout: currentLayout(grid),
      key: rowKey,
      sig: rowSig,
      build: buildRow,
      rebind: (element, row) => { menuRows.set(element, row); },
      // Fetch thumbnails only as cells enter the list (viewport plus one row).
      mounted: (element, row) => { if (row.kind === 'session' && state.layout === 'grid' && wantsThumb(row.item)) loadThumb(element, row.item); },
      unmounted: element => { if (hoverPlay.card === element) stopHoverPlay(); },
      onCurrent: row => { state.focusRow = row; syncCrumbs(); },
    });
    wireListEvents(list);
    body.append(headBox, list.el);
    vlist = list;
    vlistLayoutKey = layoutKey;
  }
  const reset = key !== vlistKey;
  vlistKey = key;
  vlist!.setItems(rows, { reset });
}

/** For loading, errors, empty hints or folder view, dispose of list and tree and clear the body before mounting the single view. */
function showOnly(body: HTMLElement, ...content: HTMLElement[]) {
  disposeList();
  disposeTree();
  body.replaceChildren(...content);
  syncCrumbs();
}

/** Keep the workspace tree mounted for the same folder. Dispose and remount on folder changes. */
function renderTree(body: HTMLElement) {
  const pane = focusedPane();
  const folder = workspaceFolderPath(pane);
  if (!folder && !newNoFolderScope(pane)) { showOnly(body, node('div', 'fl-error', t('library.files.noWorkspace'))); return; }
  // Use the same hint for folderless chats and folderless panes before first send.
  if (!folder || noFolderChatAt(folder)) {
    const empty = node('div', 'fl-empty-wrap');
    empty.innerHTML = emptyHtml(commonText('common.noWorkFolderChat'));
    showOnly(body, empty);
    return;
  }
  if (tree && treeFolder === folder && body.firstElementChild?.classList.contains('fl-tree-host')) return;
  disposeList();
  disposeTree();
  body.replaceChildren();
  const host = node('div', 'fl-tree-host');
  host.setAttribute('aria-label', t('library.tree.label'));
  body.append(host);
  tree = panelTreeOps()?.mountPanelTree(host, folder) ?? null;
  treeFolder = folder;
  syncCrumbs();
}

function renderBody() {
  if (libraryClosed()) { clearBody(); return; }
  const body = el('.fl-body', el('#file-library-panel'));
  if (!body) return;
  // Stop preview playback before redrawing so removed cards cannot continue loading video in the background.
  stopHoverPlay();
  if (state.view === 'folder') { showOnly(body); renderFolderBody(body); return; }
  if (state.view === 'favorites') {
    // Reuse mounted elements in place to keep scroll and focus stable.
    const list = favoritesElement();
    if (list && body.firstElementChild !== list) showOnly(body, list);
    return;
  }
  if (workspaceTreeMode()) { renderTree(body); return; }
  if (noChatState()) {
    const empty = node('div', 'fl-empty-wrap');
    empty.innerHTML = emptyHtml(t('library.tabs.noChat'));
    showOnly(body, empty);
    return;
  }
  if (state.loading) { showOnly(body, node('div', 'fl-loading', commonText('common.loading') + '…')); return; }
  if (state.error) { showOnly(body, node('div', 'fl-error', state.error)); return; }
  if (state.view === 'workspace') {
    // Virtualize listWorkspaceFiles results when search text is present.
    const head: HTMLElement[] = [];
    if (state.truncated) head.push(node('p', 'fl-truncated-note', t('library.files.truncatedNote')));
    // Report only limits that actually truncated results, including their values.
    const workspaceCut = state.workspaceCut;
    if (workspaceCut) head.push(node('p', 'fl-limit-note', workspaceCut === 'recent'
      ? t('library.files.cutRecent', { limit: state.workspaceLimit }) : t('library.files.cutMatches', { limit: state.workspaceLimit })));
    const workspaceItems = workspaceVisible();
    if (!workspaceItems.length) {
      const empty = node('div', 'fl-empty-wrap');
      const pane = focusedPane();
      const noFolder = newNoFolderScope(pane) || (state.workspaceSkipped && noFolderChatAt(workspaceFolderPath(pane)));
      empty.innerHTML = emptyHtml(noFolder ? commonText('common.noWorkFolderChat')
        : t(state.workspaceSkipped ? 'library.files.broadSkipped' : 'library.files.noFiles'));
      showOnly(body, ...head, empty);
      return;
    }
    // Truncated lists have unknown totals. Show only the notice above in place of a count.
    if (!state.truncated && !workspaceCut) head.push(node('div', 'fl-count', t('library.files.total', { n: workspaceItems.length })));
    showList(body, head, workspaceItems.map(item => ({ kind: 'workspace' as const, item })), false, `workspace\n${state.query}\n${state.kind}`);
    syncCrumbs();
    return;
  }
  const unused = state.view === 'unused';
  if (!unused && state.scopeDeleted) {
    // Explain deletion of the selected chat and where copies remain instead of showing an unexplained empty list.
    const empty = node('div', 'fl-empty-wrap');
    empty.innerHTML = emptyHtml(t('library.files.deletedChat'), t('library.files.deletedChatHint'));
    showOnly(body, empty);
    return;
  }
  const filtered = filteredSessionItems();
  const items = unused ? filtered : collapseByFile(filtered);
  const showSession = !unused && scopeSessionId() === null;
  const broken = brokenCount();
  const cut = state.truncated && state.sessionFetched === filterKey(sessionFilter()) && state.fetchedHidden === state.hideBroken;
  /** Describe fetch limits and hidden broken files in prose. Omit counts for virtualization. */
  const notes: string[] = [];
  if (cut && !unused) notes.push(t('library.files.cutSession', { total: state.sessionTotal, received: state.sessionItems.length }));
  if (state.hideBroken && broken > 0) notes.push(t('library.files.brokenHiddenNote', { n: broken }));
  const limitNote = notes.length ? node('p', 'fl-limit-note', notes.join(' ')) : null;
  if (!items.length) {
    const empty = node('div', 'fl-empty-wrap');
    // Search persists across scopes, so explain when it causes empty results.
    empty.innerHTML = state.query ? emptyHtml(t('library.files.noFiles'), t('library.files.noFilesQueryHint'))
      : unused && !state.kind ? emptyHtml(t('library.files.noUnused'), t('library.files.noUnusedHint')) : emptyHtml(t('library.files.noFiles'));
    // Offer restoration above the empty hint when all entries are hidden.
    showOnly(body, ...(broken ? [brokenChip(broken)] : []), ...(limitNote ? [limitNote] : []), empty);
    return;
  }
  // Place the filtered total atop scrolling content. For unused files mention any truncation to the latest 1,000 on the same line.
  const cutNote = cut && unused ? ` · ${t('library.files.cutNote', { n: items.length })}` : '';
  const head: HTMLElement[] = [];
  if (unused) {
    // Keep the unused file banner's placement, styling and buttons.
    pruneSelection(items);
    const banner = node('div', 'fl-orphan-banner');
    const size = formatSize(items.reduce((sum, item) => sum + (item.size ?? 0), 0));
    const text = node('div', '');
    text.append(node('div', 'fl-orphan-stat', `${t('library.files.fileCount', { n: sessionCount() })}${size ? ` · ${size}` : ''}`),
      node('div', 'fl-orphan-desc', `${t('library.files.orphanDesc')}${cutNote}`));
    const actions = node('div', 'fl-orphan-actions');
    const all = node('button', 'fl-select-all');
    all.type = 'button';
    all.addEventListener('click', () => {
      const visible = filteredSessionItems();
      const every = visible.length > 0 && visible.every(item => state.selected.has(unusedKey(item)));
      state.selected.clear();
      if (!every) for (const item of visible) state.selected.add(unusedKey(item));
      syncSelection();
    });
    const remove = node('button', 'fl-delete-selected');
    remove.type = 'button';
    remove.addEventListener('click', () => { if (!inputOpen()) return; void removeSelected(); });
    actions.append(all, remove);
    banner.append(text, actions);
    head.push(banner);
  } else head.push(node('div', 'fl-count', t('library.files.total', { n: cut ? sessionCount() : items.length })));
  if (limitNote) head.push(limitNote);
  if (broken) head.push(brokenChip(broken));
  const grid = state.layout === 'grid';
  // Reset scroll on scope/filter changes. Otherwise anchor to the first visible key across updates such as auto-refresh.
  const key = `${state.view}\n${scopeSessionId() ?? ''}\n${filterKey(sessionFilter())}\n${state.hideBroken}`;
  showList(body, head, items.map(item => ({ kind: 'session' as const, item, unused, showSession })), grid, key);
  if (unused) syncSelection();
  syncCrumbs();
}

/** Unused copy key (chat ID/attachment ID) matching runtime storage. */
function unusedKey(item: SessionFileItem): string {
  return `${item.sessionId}/${item.attachmentId ?? ''}`.toLowerCase();
}

/** Selected visible copies only. Never delete copies hidden by filters. */
function selectedItems(): SessionFileItem[] {
  return state.view === 'unused' ? filteredSessionItems().filter(item => state.selected.has(unusedKey(item))) : [];
}

function pruneSelection(items: SessionFileItem[]) {
  const shown = new Set(items.map(unusedKey));
  for (const key of state.selected) if (!shown.has(key)) state.selected.delete(key);
}

function setSelected(item: SessionFileItem, on: boolean) {
  if (on) state.selected.add(unusedKey(item));
  else state.selected.delete(unusedKey(item));
  syncSelection();
}

/** Sync banner button text, disabled state and checkboxes to selection count without redrawing the list. */
function syncSelection() {
  const body = el('.fl-body', el('#file-library-panel'));
  if (!body) return;
  const picked = selectedItems();
  const visible = filteredSessionItems();
  const size = picked.reduce((sum, item) => sum + (item.size ?? 0), 0);
  const all = body.querySelector<HTMLButtonElement>('.fl-select-all');
  if (all) all.textContent = visible.length > 0 && picked.length === visible.length ? t('library.files.deselectAll') : t('library.files.selectAll');
  const remove = body.querySelector<HTMLButtonElement>('.fl-delete-selected');
  if (remove) {
    remove.textContent = `${t('library.files.deleteSelected', { n: picked.length })}${picked.length ? ` (${formatSize(size) || '0 B'})` : ''}`;
    remove.disabled = picked.length === 0 || state.removing || !inputOpen();
    remove.title = inputOpen() ? '' : inputBlockReason();
  }
  body.querySelectorAll<HTMLElement>('[data-unused-key]').forEach(card => {
    const on = state.selected.has(card.dataset.unusedKey!);
    const check = card.querySelector<HTMLInputElement>('.fl-card-check, .fl-row-check');
    if (check) check.checked = on;
  });
}
// Update delete-selection availability on read-only state changes.
onInputOpenChange(() => { syncSelection(); syncFolderControls(); });

/**
 * Confirm before deleting selected unused copies in batches of 500.
 * Reload the list and header chip afterward.
 */
async function removeSelected() {
  const picked = selectedItems();
  if (!picked.length || state.removing) return;
  const size = formatSize(picked.reduce((sum, item) => sum + (item.size ?? 0), 0)) || '0 B';
  const ok = await confirmDialog({ title: t('library.files.deleteTitle'), confirmLabel: commonText('common.delete'), danger: true,
    body: t('library.files.deleteBody', { n: picked.length, size }) });
  if (!ok) return;
  state.removing = true;
  syncSelection();
  const targets: UnusedFileTarget[] = picked.map(item => ({ sessionId: item.sessionId, attachmentId: item.attachmentId!, name: item.name }));
  let removed = 0;
  const failed: UnusedCleanup['failed'] = [];
  try {
    for (let start = 0; start < targets.length; start += 500) {
      const result = await window.lair.removeUnusedFiles(targets.slice(start, start + 500));
      removed += result.removed;
      failed.push(...result.failed);
    }
  } catch (reason) {
    failed.push({ name: '', reason: messageOf(reason) });
  } finally {
    state.removing = false;
    state.selected.clear();
  }
  if (!failed.length) toast(t('library.files.removed', { n: removed }), 3000);
  else if (removed) toast(t('library.files.removedPartial', { removed, failed: failed.length, reason: wireLocal(failed[0].reasonI18n, failed[0].reason) }), 6000);
  else toast(t('library.files.removeFailed', { reason: wireLocal(failed[0].reasonI18n, failed[0].reason) }), 6000);
  // After deletion perform a full manual-style refresh without fingerprints or cached thumbnails so deleted cards immediately show missing files.
  state.stamp = null;
  manualRefresh();
}

/** Fetch unused copy count and size for the cleanup header chip. Hide if none. */
async function refreshUnusedChip() {
  const ticket = ++state.unusedTicket;
  try {
    const list = await listSessionFilesShared(null, { query: '', source: '', kind: '', unused: true });
    if (ticket !== state.unusedTicket) return;
    state.unused = { count: list.total, size: list.size ?? 0 };
  } catch {
    if (ticket !== state.unusedTicket) return;
    state.unused = null;
  }
  syncUnusedChip();
}

/** Cleanup lives in the header overflow menu. Mark its button when copies exist and build menu text on open. */
function syncUnusedChip() {
  const more = el<HTMLButtonElement>('.fl-more', el('#file-library-panel'));
  if (!more) return;
  more.classList.toggle('has-unused', (state.unused?.count ?? 0) > 0);
}

/** Workspace listing comparison key. Skip automatic redraws for identical results. */
function workspaceListingKey(items: WorkspaceFile[], truncated: boolean, cut?: string, limit?: number): string {
  return `${truncated ? 1 : 0}\u0000${cut ?? ''}\u0000${limit ?? 0}\u0001${items.map(item => `${item.path}\u0000${item.size}\u0000${item.modifiedAt}`).join('\u0001')}`;
}

/**
 * Preserve list scroll and row, card or button focus across redraws.
 * In chat files, anchor the first visible item and its height
 * so additions above it leave the visible position stable.
 */
function renderKeepingPlace() {
  const body = el('.fl-body', el('#file-library-panel'));
  if (!body) { renderBody(); return; }
  // Virtualization anchors scroll by first visible key and preserves focus by reusing keyed rows with unchanged sig.
  // Restore by key and within-row element index only if rebuilding the list lost focus.
  const list = vlist !== null && vlist.el.parentElement === body ? vlist : null;
  const found = list && document.activeElement instanceof HTMLElement ? list.rowOf(document.activeElement) : null;
  const key = found ? rowKey(found.item) : undefined;
  const inner = found && document.activeElement instanceof HTMLElement && document.activeElement !== found.el
    ? Array.from(found.el.querySelectorAll<HTMLElement>('[data-roving]')).indexOf(document.activeElement) : -1;
  renderBody();
  if (key !== undefined && !body.contains(document.activeElement)) vlist?.focusKey(key, inner);
}

/** Compare chat file list signatures to skip redraws on unchanged automatic reloads. */
function sessionListSignature(items: SessionFileItem[], total: number, broken: number, deleted: boolean): string {
  return `${total}\u0000${broken}\u0000${deleted ? 1 : 0}\u0001${items.map(item =>
    [itemKey(item), item.name, item.size ?? '', item.available ? 1 : 0, item.modifiedAt ?? '', item.change ?? '', item.note ?? ''].join('\u0000')).join('\u0001')}`;
}

/** Announce manual refresh to screen readers. Clear before filling so repeated messages are read again. */
function announceReloaded() {
  const live = el('.fl-live', el('#file-library-panel'));
  if (!live) return;
  clearTimeout(state.liveTimer);
  live.textContent = '';
  state.liveTimer = setTimeout(() => {
    live.textContent = t('library.files.reloaded');
    state.liveTimer = setTimeout(() => { live.textContent = ''; }, 4000);
  }, 50);
}

/** Manual refresh from header or notice reloads everything without since, including thumbnails, watches and unused chip. */
function manualRefresh() {
  thumbs.clear();
  state.watchKey = undefined;
  // Reload the workspace tree too. loadData below fetches the list.
  void tree?.refresh();
  void loadData(false, false, 'manual');
  void refreshUnusedChip();
}

/**
 * quiet handles filter-only changes. Keep locally filtered results visible during fetch without a loading message.
 * keep handles automatic reloads. Skip identical lists and preserve scroll and row button focus on changes.
 * via identifies the caller. auto sends the previous fingerprint for chat files and retains the list with a notice on failure.
 * manual clears missed-update warnings on success.
 */
async function loadData(quiet = false, keep = false, via: '' | 'auto' | 'manual' = ''): Promise<'ok' | 'failed' | 'stale'> {
  // Other folders use separate requests and sequence numbers from chat files and workspace listings.
  if (state.view === 'folder') return loadFolder(via === 'manual');
  const ticket = ++state.fetchTicket;
  state.watchDirty = false;
  state.changeLate = false;
  // Avoid fetching potentially obsolete lists during tab resolution. followTab fetches afterward.
  if (tabPending()) {
    if (!quiet) { state.loading = true; state.error = ''; scheduleRender(); }
    return 'ok';
  }
  // Favorites load separately. Sequence numbers discard earlier chat file responses.
  if (state.view === 'favorites') {
    state.loading = false;
    state.error = '';
    if (app.panel === 'library') renderBody(); else state.renderLate = true;
    refreshFavorites();
    await syncWatch();
    return 'ok';
  }
  if (!quiet) {
    state.loading = true;
    state.error = '';
    scheduleRender();
  }
  const pane = focusedPane();
  const view = state.view;
  // Capture the starting scope key so late follow-mode responses cannot enter another chat's indicator map after focus changes.
  const scopeKey = (target: Pane) => `${state.scope}\n${state.pinned?.sessionId ?? ''}\n${state.scope === 'follow' || view === 'workspace' ? followKey(target) ?? '' : ''}`;
  const startScope = scopeKey(pane);
  // Discard responses after scope changes and reload on next display.
  const scopeMoved = () => {
    if (scopeKey(focusedPane()) === startScope) return false;
    state.stale = true;
    return true;
  };
  let unchanged = false;
  let result: 'ok' | 'failed' | 'stale' = 'ok';
  try {
    if (view === 'workspace') {
      const scope = workspaceScope(pane);
      if (!scope) {
        state.workspaceItems = [];
        state.workspaceCut = undefined;
        state.workspaceSkipped = false;
        state.truncated = false;
        // Before first send, a folderless pane shows the missing-workspace hint in the body without an error. Release any watch.
        if (newNoFolderScope(pane)) { state.error = ''; await syncWatch(); return 'ok'; }
        state.error = t('library.files.noWorkspace');
        return 'failed';
      }
      // Start watching before fetching to catch changes during the request.
      await syncWatch();
      if (ticket !== state.fetchTicket) return 'stale';
      // Skip listing for empty searches. The tree refreshes itself on watch notifications.
      if (state.query === '') {
        state.workspaceItems = [];
        state.workspaceCut = undefined;
        state.workspaceSkipped = false;
        state.truncated = false;
        state.error = '';
        return 'ok';
      }
      const listing = await window.lair.listWorkspaceFiles(scope, state.query);
      if (ticket !== state.fetchTicket) return 'stale';
      if (scopeMoved()) { unchanged = true; result = 'failed'; return 'stale'; }
      state.workspaceRoot = listing.root;
      unchanged = keep && !state.error && state.workspaceSkipped === (listing.skipped === 'broad')
        && workspaceListingKey(listing.items, listing.truncated, listing.cut, listing.limit)
          === workspaceListingKey(state.workspaceItems, state.truncated, state.workspaceCut, state.workspaceLimit);
      state.workspaceItems = listing.items;
      state.truncated = listing.truncated;
      state.workspaceCut = listing.cut;
      state.workspaceSkipped = listing.skipped === 'broad';
      state.workspaceLimit = listing.limit ?? 0;
      state.error = '';
      // Clear workspace missed-update warnings only after a manual refresh successfully reestablishes watching. Retain warnings on registration failure.
      if (via === 'manual') { if (state.watchOk) state.missedView = ''; announceReloaded(); }
    } else if (noChatState()) {
      // On the current-chat tab without a focused chat, skip listing and show only an empty-state hint.
      state.sessionItems = [];
      state.sessionTotal = 0;
      state.sessionBroken = 0;
      state.sessionFetched = '';
      state.truncated = false;
      state.scopeDeleted = false;
      state.stamp = null;
      state.error = '';
    } else {
      const filter = sessionFilter();
      const scopeId = filter.unused ? null : scopeSessionId();
      const query = `${scopeId ?? '*'}\n${filterKey(filter)}\n${filter.hideBroken === true}`;
      // Only automatic reloads send the previous fingerprint. Unchanged records with the same scope and filters return an empty list and unchanged.
      const since = via === 'auto' && !filter.unused && !state.error && state.stamp?.key === query ? state.stamp.value : undefined;
      const list = await listSessionFilesShared(scopeId, since ? { ...filter, since } : filter);
      if (ticket !== state.fetchTicket) return 'stale';
      if (scopeMoved()) { unchanged = true; result = 'failed'; return 'stale'; }
      if (since && list.unchanged === true) { unchanged = true; return 'ok'; }
      const hidden = filter.hideBroken === true;
      unchanged = via === 'auto' && !state.error && state.sessionFetched === filterKey(filter) && state.fetchedHidden === hidden
        && sessionListSignature(state.sessionItems, state.sessionTotal, state.sessionBroken, state.scopeDeleted)
          === sessionListSignature(list.items, list.total, list.broken, list.deleted === true);
      state.scopeDeleted = list.deleted === true;
      state.sessionItems = list.items;
      state.sessionTotal = list.total;
      state.sessionBroken = list.broken;
      state.sessionFetched = filterKey(filter);
      state.fetchedHidden = hidden;
      state.truncated = list.total > list.items.length;
      state.error = '';
      state.stamp = filter.unused || list.stamp === undefined ? null : { key: query, value: list.stamp };
      if (!filter.unused) trackMarks(list, filter, query);
      // Match the header chip count to an unfiltered unused list.
      if (filter.unused && !filter.query && !filter.kind && !filter.hideBroken) {
        state.unusedTicket++;
        state.unused = { count: list.total, size: list.size ?? 0 };
        syncUnusedChip();
      }
      // A full nonautomatic chat file reload is current, so clear missed-update warnings.
      if (via !== 'auto' && state.missedView === view) state.missedView = '';
      if (via === 'manual') announceReloaded();
    }
  } catch {
    if (ticket !== state.fetchTicket) return 'stale';
    result = 'failed';
    state.stamp = null;
    if (via === 'auto') {
      // Keep the displayed list on automatic reload failure and report it in the notice.
      state.missedView = view;
      state.noticeHidden = false;
      unchanged = true;
    } else state.error = t('library.files.listFailed');
  } finally {
    if (ticket === state.fetchTicket) {
      state.loading = false;
      if (result === 'ok') state.loadedOnce = true;
      syncScopeLabel();
      // Defer redrawing a covered library until return to preserve the card targeted for focus restoration after preview.
      if (!unchanged) { if (app.panel !== 'library') state.renderLate = true; else if (keep) renderKeepingPlace(); else renderBody(); }
      scheduleRender();
    }
  }
  return result;
}

/*
 * Read the selected folder on demand independently of chat history.
 * Skip addition notices and automatic reloads here. Leave other views' indicator maps and watches untouched.
 */
const folderBaseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() || path;
const trimSeparator = (path: string): string => path.replace(/[\\/]+$/, '');
let folderSearchTimer: ReturnType<typeof setTimeout> | undefined;

/** Fallback parent before loading or after failure. Never ascend above the chosen folder. */
function localParent(path: string, root: string): string | null {
  const cut = trimSeparator(path);
  const top = trimSeparator(root);
  if (cut === top) return null;
  const index = Math.max(cut.lastIndexOf('/'), cut.lastIndexOf('\\'));
  if (index < 0) return null;
  const parent = cut.slice(0, index) || cut.slice(0, index + 1);
  return parent.length < top.length ? root : parent;
}

/** Navigate up using parent from a successful listing, null at the chosen root. */
function folderParent(): string | null {
  const folder = state.folder;
  if (!folder) return null;
  const listing = state.folderListing;
  if (listing && !listing.problem) return listing.parent;
  return localParent(folder.path, folder.root);
}

/** Search result folder relative to the current location, empty for the same folder. */
function relativeFolder(path: string, base: string): string {
  const parts = path.split(/[\\/]/);
  parts.pop();
  const parent = parts.join('/');
  const head = trimSeparator(base).replace(/\\/g, '/');
  const norm = parent.replace(/\\/g, '/');
  if (norm === head) return '';
  return norm.startsWith(`${head}/`) ? norm.slice(head.length + 1) : parent;
}

/** Sync view button visibility and availability and trailing attachment actions to connection and input permissions. */
function syncFolderControls() {
  const panel = document.getElementById('file-library-panel');
  if (!panel) return;
  const button = panel.querySelector<HTMLButtonElement>('.fl-view-folder');
  if (button) {
    const remote = remoteGuestWindow();
    const blocked = remote && !inputOpen();
    button.classList.toggle('hidden', remote && !hostSupports(GUEST_FEATURE_OTHER_FOLDER));
    button.disabled = blocked;
    button.title = blocked ? inputBlockReason() : t('library.folder.viewHint');
  }
  panel.querySelectorAll('.fl-folder-attach').forEach(attach => attach.classList.toggle('hidden', !inputOpen()));
  if (state.view === 'folder') syncFolderBar();
}

/** Update toolbar computer, full path and parent button. Leave search untouched here, clearing only on navigation or folder changes. */
function syncFolderBar() {
  const panel = document.getElementById('file-library-panel');
  if (!panel) return;
  const folder = state.folder;
  const computer = panel.querySelector<HTMLElement>('.fl-folder-computer');
  // Fetch the connected computer name in remote views even when bypassing the start board.
  if (remoteGuestWindow()) wireConnectedName();
  if (computer) computer.textContent = remoteGuestWindow() ? t('library.folder.computer', { computer: computerName() }) : t('library.folder.computerLocal');
  const path = panel.querySelector<HTMLElement>('.fl-folder-path');
  if (path) path.textContent = folder?.path ?? '';
  const up = panel.querySelector<HTMLButtonElement>('.fl-folder-up');
  if (up) {
    const parent = folderParent();
    up.disabled = !parent;
    up.title = parent ? '' : t('library.folder.upDisabled');
  }
}

/** Use the native local folder picker or remote browsing dialog. Return null on cancellation or failure. */
async function pickFolder(): Promise<string | null> {
  if (state.folderPicking) return null;
  state.folderPicking = true;
  try {
    return await chooseFolder('browse', t('library.folder.pickTitle'));
  } catch (reason) {
    toast(messageOf(reason), 5000);
    return null;
  } finally {
    state.folderPicking = false;
  }
}

/** Pick another folder first if none is selected, keeping the view on cancellation. Otherwise resume at the last location. */
async function openFolderView() {
  if (state.view === 'folder' || state.folderPicking) return;
  if (remoteGuestWindow() && !inputOpen()) return;
  if (!state.folder) {
    const root = await pickFolder();
    if (!root) return;
    state.folder = { root, path: root, query: '' };
    state.folderListing = null;
    state.folderError = '';
  }
  state.folderBack = state.view;
  changeView('folder');
  void loadFolder();
}

/** Return to the preceding library view and discard pending folder responses. */
function leaveFolderView() {
  state.folderTicket += 1;
  state.folderLoading = false;
  clearTimeout(folderSearchTimer);
  const back = state.folderBack === 'folder' ? 'session' : state.folderBack;
  if (changeView(back)) void loadData();
  // The invoking toolbar disappears, so focus the restored tab or the first tab for a non-tab view such as unused.
  (tabSeg?.el.querySelector<HTMLElement>('.se-opt.active') ?? tabSeg?.el.querySelector<HTMLElement>('.se-opt'))?.focus({ preventScroll: true });
}

/** Navigate, clear search, scroll to the top and focus the path bar. */
function navigateFolder(path: string) {
  const folder = state.folder;
  if (!folder) return;
  clearTimeout(folderSearchTimer);
  folder.path = path;
  folder.query = '';
  const panel = el('#file-library-panel');
  const search = el<HTMLInputElement>('.fl-folder-search', panel);
  if (search) search.value = '';
  el<HTMLElement>('.fl-folder-path', panel)?.focus({ preventScroll: true });
  void loadFolder();
  const body = el('.fl-body', panel);
  if (body) body.scrollTop = 0;
}

/** Pick a replacement folder. Preserve folder and location on cancellation. */
async function changeFolder() {
  const root = await pickFolder();
  if (!root) return;
  clearTimeout(folderSearchTimer);
  state.folder = { root, path: root, query: '' };
  state.folderListing = null;
  state.folderError = '';
  const panel = el('#file-library-panel');
  const search = el<HTMLInputElement>('.fl-folder-search', panel);
  if (search) search.value = '';
  el<HTMLElement>('.fl-folder-path', panel)?.focus({ preventScroll: true });
  void loadFolder();
}

/** Fetch the current location and search. Discard late responses by sequence number after either changes. */
async function loadFolder(manual = false): Promise<'ok' | 'failed' | 'stale'> {
  const folder = state.folder;
  if (!folder) return 'failed';
  const ticket = ++state.folderTicket;
  state.folderLoading = true;
  state.folderError = '';
  syncFolderBar();
  if (app.panel === 'library') renderBody(); else state.renderLate = true;
  let result: 'ok' | 'failed' = 'ok';
  try {
    const listing = await window.lair.listFolder({ root: folder.root, path: folder.path, ...(folder.query ? { query: folder.query } : {}) });
    if (ticket !== state.folderTicket) return 'stale';
    state.folderListing = listing;
    // Display the actual path resolved by the runtime.
    if (listing.path) folder.path = listing.path;
    if (manual) announceReloaded();
  } catch (reason) {
    if (ticket !== state.folderTicket) return 'stale';
    state.folderListing = null;
    state.folderError = messageOf(reason);
    result = 'failed';
  }
  state.folderLoading = false;
  if (result === 'ok') state.loadedOnce = true;
  syncFolderBar();
  if (state.view === 'folder') { if (app.panel === 'library') renderBody(); else state.renderLate = true; }
  scheduleRender();
  return result;
}

/** Attach a file within the selected root to the focused composer. Use the work materials success toast. */
async function attachFolderFile(entry: FolderEntry, root: string) {
  if (!inputOpen()) return;
  const ok = await attachWorkspacePath(focusedPane(), entry.path, root);
  if (!ok) return;
  const narrow = window.matchMedia('(max-width: 768px)').matches;
  toast(t(narrow ? 'library.materials.attachedNarrow' : 'library.materials.attached', { name: entry.name }), 4000);
}

function openFolderEntry(entry: FolderEntry, opener: HTMLElement) {
  const folder = state.folder;
  if (!folder) return;
  state.openerKey = { path: entry.path };
  state.lastOpened = { path: entry.path };
  const root = folder.root;
  void openPreview({ workspacePath: entry.path }, opener, {
    ...sourceBoth(language => t.in(language, 'library.folder.source', { computer: computerName(language), folder: folderBaseName(folder.path) })),
    fileName: entry.name,
    actions: [{ label: t('library.folder.attach'),
      labelI18n: { ko: t.in('ko', 'library.folder.attach'), en: t.in('en', 'library.folder.attach') },
      run: () => { void attachFolderFile(entry, root); }, when: () => inputOpen() }],
  });
}

function folderRow(entry: FolderEntry, base: string): HTMLElement {
  const dir = entry.kind === 'dir';
  const blocked = entry.problem !== undefined;
  const kind = dir ? 'folder' : fileKind(entry.name);
  const sizeStr = dir ? '' : formatSize(entry.size);
  const ts = entry.modifiedAt ? formatRelativeTime(entry.modifiedAt) : '';
  const where = relativeFolder(entry.path, base);
  const reason = entry.problem === 'sensitive' ? t('library.folder.blockedSensitive') : entry.problem === 'denied' ? t('library.folder.blockedDenied') : '';
  const glyph = blocked ? icon('warning') : dir ? icon('folder') : fileIcon(entry.name, kind);
  const name = escapeHtml(entry.name);
  const label = dir ? t('library.folder.openDirNamed', { name: entry.name }) : t('library.files.previewNamed', { name: entry.name });
  // Render inaccessible names as plain text without buttons.
  const nameHtml = blocked
    ? `<span class="fl-row-name-text">${name}</span><span class="fl-tag-broken">${escapeHtml(t('library.folder.blocked'))}</span>`
    : `<button class="fl-folder-name fl-open" type="button" title="${escapeHtml(entry.path)}" aria-label="${escapeHtml(label)}">${name}</button>`;
  const row = node('div', '');
  row.innerHTML = `<div class="fl-row fl-workspace-row fl-folder-row${blocked ? ' broken' : ''}" data-kind="${kind}" data-path="${escapeHtml(entry.path)}" role="group" aria-label="${name}"${blocked ? ' aria-disabled="true"' : ''}>
    <div class="fl-row-icon kind-${blocked ? 'broken' : dir ? kind : fileToneKind(entry.name, kind)}">${glyph}</div>
    <div class="fl-row-meta">
      <div class="fl-row-name" title="${escapeHtml(entry.path)}">${nameHtml}</div>
      <div class="fl-row-sub">
        ${dir ? `<span>${escapeHtml(t('library.folder.dirTag'))}</span>` : ''}
        ${reason ? `<span>${escapeHtml(reason)}</span>` : ''}
        ${where ? `<span class="fl-folder" title="${escapeHtml(entry.path)}">${escapeHtml(where)}</span>` : ''}
        ${sizeStr ? `<span class="fl-size">${sizeStr}</span>` : ''}
        ${ts ? `<span class="fl-time">${escapeHtml(ts)}</span>` : ''}
      </div>
    </div>
    ${!blocked && !dir ? `<div class="fl-row-actions"><button class="fl-folder-attach${inputOpen() ? '' : ' hidden'}" type="button" aria-label="${escapeHtml(t('library.folder.attachNamed', { name: entry.name }))}">${escapeHtml(t('library.folder.attach'))}</button></div>` : ''}
  </div>`;
  const element = row.firstElementChild as HTMLElement;
  if (blocked) return element;
  menuRows.set(element, { kind: 'folder', entry });
  const open = () => {
    if (dir) { navigateFolder(entry.path); return; }
    openFolderEntry(entry, element.querySelector<HTMLElement>('.fl-open') ?? element);
  };
  element.addEventListener('click', event => {
    if ((event.target as HTMLElement).closest('.fl-folder-attach')) return;
    open();
  });
  element.querySelector('.fl-folder-attach')?.addEventListener('click', event => {
    event.stopPropagation();
    const folder = state.folder;
    if (folder) void attachFolderFile(entry, folder.root);
  });
  return element;
}

// Context menus

/** Map rendered rows and cards to entries at render time for direct lookup without scanning. */
type MenuRow = { kind: 'session'; item: SessionFileItem; unused: boolean; showSession: boolean } | { kind: 'workspace'; item: WorkspaceFile } | { kind: 'folder'; entry: FolderEntry };
const menuRows = new WeakMap<Element, MenuRow>();

/** Real path for display, copying or revealing. Return empty for archived copies, generated images and untracked copies, matching outsideMoreShown in panels.ts. */
function sessionRealPath(item: SessionFileItem, unused: boolean): string {
  if (unused || item.loose || item.via === 'generated' || !item.available || !item.path) return '';
  if (item.kind === 'result') return item.path;
  return item.kind === 'attachment' && item.mode === 'reference' ? item.path : '';
}

/** For work material path copying, also return empty in remote windows unless the host advertises other-folder browsing. */
export function copyablePath(item: SessionFileItem): string {
  if (remoteGuestWindow() && !hostSupports(GUEST_FEATURE_OTHER_FOLDER)) return '';
  return sessionRealPath(item, false);
}

/**
 * Build library row and card context menus with the shared builder. Reuse button and row actions without scanning the list.
 * Hide remote path actions unless the host advertises other-folder browsing.
 */
export function libraryMenuGroups(el: Element): MenuGroup[] | null {
  const row = menuRows.get(el);
  if (!row) return null;
  const spec = libraryFileSpec(row, el as HTMLElement);
  const groups = fileMenuGroups(spec);
  // Offer browser opening for HTML. Pass the preview target for web new-tab URLs.
  if (spec.open) groups.push(browserItem({ folder: spec.open.folder, path: spec.open.path, source: spec.open.source, ...(spec.open.target ? { target: spec.open.target } : {}) }));
  // Offer request materials on chat file rows via the menu since list rows lack this button.
  if (row.kind === 'session' && !row.unused && row.item.turnId && !row.item.loose) {
    const item = row.item;
    groups.push([{ label: t('library.reveal.thisRequest'), run: () => { revealInMaterials(item); } }]);
  }
  const kept = groups.filter(group => group.length > 0);
  return kept.length ? kept : null;
}

/** Silently reload workspace search results after rename or trash. */
function reloadWorkspaceList() {
  if (state.view === 'workspace') void loadData(true, true);
}

/**
 * Shared file menu specification for library row and card context menus and keyboard handling.
 * Only workspace search rows invoke tree rename and trash flows (renameProjectPath and trashProjectPath in files-panel.ts).
 */
function libraryFileSpec(row: MenuRow, el: HTMLElement): FileMenuSpec {
  const pathOk = !remoteGuestWindow() || hostSupports(GUEST_FEATURE_OTHER_FOLDER);
  const opener = el.querySelector<HTMLElement>('.fl-open') ?? el;
  const attachReason = inputOpen() ? undefined : (inputBlockReason() || undefined);
  if (row.kind === 'session') {
    const { item, unused } = row;
    // Omit path actions for archived copies, generated images and untracked copies whose real paths are hidden.
    const path = sessionRealPath(item, unused);
    return {
      name: item.name, keys: true,
      preview: { run: () => openRow(row, el) },
      ...(path && pathOk ? { abs: path, open: { folder: '', path, source: 'path' as const, target: fileTarget(item) } } : {}),
      ...(path && !unused ? { attach: { block: attachReason, run: () => { void attachRow(row); } } } : {}),
      ...(item.turnId && !unused ? { jump: () => jumpToSessionItem(item) } : {}),
      ...(path && !unused ? { favorite: { sessionId: item.sessionId, path } } : {}),
    };
  }
  if (row.kind === 'workspace') {
    const { item } = row;
    const root = state.workspaceRoot || workspaceFolderPath(focusedPane());
    return {
      name: item.name, keys: true, rel: item.relative,
      preview: { run: () => openRow(row, el) },
      attach: { block: attachReason, run: () => { void attachRow(row); } },
      ...(pathOk ? { abs: item.path, open: { folder: '', path: item.path, source: 'path' as const, target: { workspacePath: item.path } } } : {}),
      ...(focusedSessionId(focusedPane()) ? { favorite: { sessionId: focusedSessionId(focusedPane())!, path: item.path } } : {}),
      // Match treeFileSpec in files-panel.ts by excluding unadvertised host capabilities and actions on uneditable folders.
      ...(root ? {
        ...(hostSupports('project-edit') ? { rename: { block: attachReason, run: () => { void panelTreeOps()?.renameProjectPath(root, item.relative, opener).then(ok => { if (ok) reloadWorkspaceList(); }); } } } : {}),
        ...(hostSupports('project-trash') ? { trash: { block: attachReason, run: () => { void panelTreeOps()?.trashProjectPath(root, item.relative, opener).then(ok => { if (ok) reloadWorkspaceList(); }); } } } : {}),
      } : {}),
    };
  }
  const { entry } = row;
  const dir = entry.kind === 'dir';
  const root = state.folder?.root;
  return {
    name: entry.name, dir, keys: true,
    preview: { run: () => { if (dir) navigateFolder(entry.path); else openFolderEntry(entry, opener); } },
    // External open and reveal require regular files verified by the runtime. Folders support copying paths and opening terminals.
    ...(pathOk ? { abs: entry.path } : {}),
    ...(pathOk && !dir ? { open: { folder: '', path: entry.path, source: 'path' as const, target: { workspacePath: entry.path } } } : {}),
    ...(!dir && root ? { attach: { block: attachReason, run: () => { void attachFolderFile(entry, root); } } } : {}),
    ...(!dir && focusedSessionId(focusedPane()) ? { favorite: { sessionId: focusedSessionId(focusedPane())!, path: entry.path } } : {}),
  };
}

/** Jump to a chat file's message via the card action, targeting the relevant bubble for follow-up attachments. */
function jumpToSessionItem(item: SessionFileItem) {
  if (!item.turnId) return;
  clearMark(item);
  // Follow-up attachments target the follow-up bubble (data-msg-id steer:<id>).
  if (item.via === 'steer' && item.steerId) jumpToMessage(item.sessionId, item.turnId, `steer:${item.steerId}`, item.name);
  else { steerJump = null; jumpToTurn(item.sessionId, item.turnId, item.kind, item.name); }
}

/** Handle default app, file manager and copy path shortcuts with focus on .fl-open. Bind once to the reused body. */
function libraryRowKey(event: KeyboardEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  // For virtual rows require focus on the row, cell or grid eye button. Enter and Space open rows or toggle unused copies.
  const found = vlist?.rowOf(target);
  if (found) {
    const row = menuRows.get(found.el);
    if (!row || (found.el !== target && !target.matches('.fl-open'))) return;
    onFileRowKey(event, libraryFileSpec(row, found.el), target);
    if (event.defaultPrevented || found.el !== target || event.isComposing || event.keyCode === 229) return;
    if ((event.key === 'Enter' || event.key === ' ') && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      activateRow(row, found.el);
    }
    return;
  }
  // Other-folder rows require focus on the main .fl-open button.
  const main = target.matches('.fl-open') ? target : null;
  let rowEl: Element | null = main;
  while (rowEl && !menuRows.has(rowEl)) rowEl = rowEl.parentElement;
  const row = rowEl ? menuRows.get(rowEl) : undefined;
  if (!main || !rowEl || !row) return;
  onFileRowKey(event, libraryFileSpec(row, rowEl as HTMLElement), main);
}

function folderProblemBox(reason: string): HTMLElement {
  const box = node('div', 'fl-folder-problem');
  box.setAttribute('role', 'status');
  const actions = node('div', 'fl-folder-actions');
  const button = (className: string, label: string, run: () => void) => {
    const btn = node('button', `fl-folder-btn ${className}`, label);
    btn.type = 'button';
    btn.addEventListener('click', run);
    return btn;
  };
  const up = button('fl-folder-problem-up', t('library.folder.up'), () => { const parent = folderParent(); if (parent) navigateFolder(parent); });
  const parent = folderParent();
  up.disabled = !parent;
  up.title = parent ? '' : t('library.folder.upDisabled');
  actions.append(up, button('fl-folder-problem-change', t('library.folder.change'), () => { void changeFolder(); }),
    // Focus the path bar because reload redraws this box.
    button('fl-folder-problem-retry', t('library.folder.recheck'), () => {
      // Leave focus alone for late responses or if the user moved it elsewhere.
      void loadFolder(true).then(result => {
        const active = document.activeElement;
        if (result !== 'stale' && (!active || active === document.body)) el<HTMLElement>('.fl-folder-path', el('#file-library-panel'))?.focus({ preventScroll: true });
      });
    }));
  box.append(node('p', 'fl-folder-problem-title', t('library.folder.problemTitle')), node('p', 'fl-folder-problem-text', reason), actions);
  return box;
}

function folderProblemText(problem: NonNullable<FolderListing['problem']>): string {
  return problem === 'missing' ? t('library.folder.problemMissing')
    : problem === 'denied' ? t('library.folder.problemDenied')
    : problem === 'sensitive' ? t('library.folder.problemSensitive')
    : problem === 'outside' ? t('library.folder.problemOutside')
    : problem === 'broad' ? t('library.folder.problemBroad')
    : t('library.folder.problemNotFolder');
}

/** Other-folder body with count, truncation notice, list or problem panel and a note that browsing does not register files. */
function renderFolderBody(body: HTMLElement) {
  const folder = state.folder;
  const listing = state.folderListing;
  if (!folder || state.folderLoading || (!listing && !state.folderError)) {
    body.append(node('div', 'fl-loading', commonText('common.loading') + '…'));
    return;
  }
  if (!listing || listing.problem) {
    body.append(folderProblemBox(listing?.problem ? folderProblemText(listing.problem) : state.folderError));
    return;
  }
  const entries = listing.entries;
  const query = listing.query ?? folder.query;
  const dirs = entries.filter(entry => entry.kind === 'dir').length;
  body.append(node('div', 'fl-count', query
    ? t('library.folder.searchCount', { q: query, n: entries.length })
    : t('library.folder.count', { dirs, files: entries.length - dirs })));
  // Explain that search skips dependency folders such as node_modules.
  if (query) body.append(node('p', 'fl-limit-note', t('library.folder.searchSkips')));
  if (listing.truncated) {
    const limit = (listing.limit ?? entries.length).toLocaleString();
    const cut = listing.cut ?? (query ? 'matches' : 'entries');
    body.append(node('p', 'fl-limit-note', cut === 'time' ? t('library.folder.cutTime')
      : cut === 'matches' ? t('library.folder.cutMatches', { limit }) : t('library.folder.cutEntries', { limit })));
  }
  if (!entries.length) {
    const empty = node('div', 'fl-empty-wrap');
    empty.innerHTML = emptyHtml(query ? t('library.folder.noMatch', { q: query }) : t('library.folder.empty'));
    body.append(empty);
  } else {
    const list = node('div', 'fl-list');
    for (const entry of entries) list.append(folderRow(entry, listing.path || folder.path));
    body.append(list);
  }
  body.append(node('p', 'fl-folder-note', t('library.folder.note')));
}

/** Count the workspace view as open even behind the viewer. */
function workspaceShown(): boolean {
  return state.view === 'workspace' && (app.panel === 'library' || (app.panel === 'file' && app.libraryOpen));
}

/** Report failed or stopped watches in the refresh tooltip. */
function setWatchFailed(failed: boolean) {
  const button = el('.fl-refresh', el('#file-library-panel'));
  if (button) button.title = failed ? t('library.files.refreshNoWatch') : t('library.files.refresh');
}

/** Batch chat changes for reload only in chat file views and only for the displayed scope. */
function sessionChanged(sessionId?: string, _change?: unknown, scope?: string) {
  if (scope === 'list' || scope === 'pane-sets' || scope === 'schedules') return;
  // For visible favorites batch only focused chat notifications, which also include project changes. Skip reads when hidden.
  if (app.panel === 'library' && (!sessionId || sessionId === focusedSessionId(focusedPane()))) refreshFavorites(true);
  if (state.view !== 'session') return;
  const scoped = scopeSessionId();
  if (scoped !== null && sessionId && sessionId !== scoped) return;
  // Behind work materials, silently reload previously loaded data for switcher badges. Render the body on return.
  if (app.panel !== 'library' && hiddenByMaterials() && state.loadedOnce) { requestSessionReload(); return; }
  // When closed only flag pending changes since opening reloads anyway. Behind the viewer reload quietly on return.
  if (app.panel !== 'library') { state.changeLate = true; return; }
  requestSessionReload();
}

/** Batch for about 0.6 seconds and serialize requests. Run once more afterward for notifications received during a request. */
function requestSessionReload() {
  if (state.changeBusy) { state.changeAgain = true; return; }
  if (state.changeTimer) return;
  state.changeTimer = setTimeout(() => { state.changeTimer = undefined; void runSessionReload(); }, CHANGED_GATHER_MS);
}

async function runSessionReload() {
  if (state.view !== 'session') return;
  if (app.panel !== 'library' && !(hiddenByMaterials() && state.loadedOnce)) { state.changeLate = true; return; }
  state.changeBusy = true;
  try {
    await loadData(true, true, 'auto');
  } finally {
    state.changeBusy = false;
    if (state.changeAgain) { state.changeAgain = false; requestSessionReload(); }
  }
}

/**
 * Watch the focused pane's folder only while the workspace view is open.
 * Skip repeat requests for unchanged scopes.
 */
function syncWatch(): Promise<void> {
  const scope = workspaceShown() ? workspaceScope(focusedPane()) : null;
  const key = scope ? `${backendEpoch()}\0${JSON.stringify(scope)}` : '';
  if (key === state.watchKey) return state.watchReady;
  state.watchKey = key;
  if (!scope) {
    clearTimeout(state.autoTimer);
    state.autoTimer = undefined;
    state.autoAgain = false;
    state.watchDirty = false;
  }
  state.watchReady = window.lair.watchWorkspace(scope).catch(() => false).then(ok => {
    if (state.watchKey === key) { state.watchOk = Boolean(scope) && Boolean(ok); setWatchFailed(Boolean(scope) && !ok); }
  });
  return state.watchReady;
}

/** The runtime reported a watched workspace change or a stopped watch. */
function workspaceChanged(stopped: boolean) {
  if (!stopped && app.panel === 'library') refreshFavorites(true);
  if (stopped) {
    // A stopped watch means missed updates. Show a notice until manual refresh.
    setWatchFailed(true);
    state.missedView = 'workspace';
    state.noticeHidden = false;
    syncMarkViews();
  }
  if (!workspaceShown()) return;
  // Defer loading behind the viewer until visible again.
  if (app.panel !== 'library') { state.watchDirty = true; return; }
  // Apply the same serialized, batched and rate-limited auto-refresh to the tree and search results.
  requestAutoReload();
}

/** Serialize reloads and wait at least one second or twice the elapsed load time, whichever is longer. */
function requestAutoReload() {
  if (state.autoBusy) { state.autoAgain = true; return; }
  if (state.autoTimer) return;
  state.autoTimer = setTimeout(() => { state.autoTimer = undefined; void autoReload(); }, Math.max(0, state.autoReadyAt - Date.now()));
}

async function autoReload() {
  if (!workspaceShown()) return;
  if (app.panel !== 'library') { state.watchDirty = true; return; }
  state.autoBusy = true;
  const started = Date.now();
  try {
    // Reload the visible tree instead of the list, including changes missed behind the viewer. Await completion for interval calculations.
    if (workspaceTreeMode()) await tree?.refresh();
    else await loadData(true, true, 'auto');
  } finally {
    state.autoBusy = false;
    state.autoReadyAt = Date.now() + Math.max(AUTO_GAP_MS, (Date.now() - started) * 2);
    if (state.autoAgain) { state.autoAgain = false; requestAutoReload(); }
  }
}

function scopeOptions(): HTMLElement[] {
  const menu = el('.fl-scope-menu', el('#file-library-panel'));
  return menu ? Array.from(menu.querySelectorAll<HTMLElement>('.fl-scope-item')) : [];
}

/** Scope focus ID: follow, all or pinned:sessionId. */
function scopeFocusId(btn: HTMLElement): string {
  const mode = btn.dataset.scope;
  if (mode === 'pinned' && btn.dataset.sid) return `pinned:${btn.dataset.sid}`;
  return mode || '';
}

function findScopeOptionById(id: string): HTMLElement | null {
  if (!id) return null;
  const menu = el('.fl-scope-menu', el('#file-library-panel'));
  if (!menu) return null;
  if (id.startsWith('pinned:')) {
    return menu.querySelector<HTMLElement>(`[data-sid="${CSS.escape(id.slice(7))}"]`);
  }
  return menu.querySelector<HTMLElement>(`[data-scope="${CSS.escape(id)}"]`);
}

function activeScopeFocusId(): string {
  if (state.scope === 'pinned' && state.pinned) return `pinned:${state.pinned.sessionId}`;
  if (state.scope === 'all') return 'all';
  return 'follow';
}

/** Selected or fallback option ID. If the current session row is missing, use an available option such as all sessions. */
function resolveScopeFocusId(): string {
  const preferred = activeScopeFocusId();
  if (findScopeOptionById(preferred)) return preferred;
  if (findScopeOptionById('all')) return 'all';
  if (findScopeOptionById('follow')) return 'follow';
  const first = scopeOptions()[0];
  return first ? scopeFocusId(first) : '';
}

function scopeMenuKeepsFocus(): boolean {
  const panel = el('#file-library-panel');
  const menu = el('.fl-scope-menu', panel);
  const trigger = el<HTMLElement>('.fl-scope-trigger', panel);
  const active = document.activeElement;
  return active instanceof HTMLElement && (menu.contains(active) || active === trigger);
}

function syncScopeOptionA11y() {
  const options = scopeOptions();
  options.forEach((btn, index) => {
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', btn.classList.contains('active') ? 'true' : 'false');
    btn.tabIndex = index === state.scopeFocusIndex ? 0 : -1;
  });
}

function focusScopeOption(index: number) {
  const options = scopeOptions();
  if (!options.length) return;
  state.scopeFocusIndex = Math.max(0, Math.min(index, options.length - 1));
  syncScopeOptionA11y();
  const option = options[state.scopeFocusIndex];
  if (!option) return;
  state.scopeFocusId = scopeFocusId(option);
  option.focus({ preventScroll: true });
  option.scrollIntoView({ block: 'nearest' });
}

function pickScopeOption(btn: HTMLElement) {
  const mode = btn.dataset.scope as ScopeMode;
  if (mode === 'pinned') {
    const sessionId = btn.dataset.sid;
    if (!sessionId) return;
    if (btn.dataset.missingPinned === '1' || (state.scopeDeleted && state.pinned?.sessionId === sessionId)) {
      // For deleted pins or pins missing from counts, close the menu without changing state.
      if (state.scope === 'pinned' && state.pinned?.sessionId === sessionId) closeScopeMenu('select');
      return;
    }
    const item = state.counts?.find(entry => entry.sessionId === sessionId);
    if (!item) return;
    setScope(mode, { sessionId: item.sessionId, title: item.title });
    return;
  }
  setScope(mode, null);
}

/** Label pinned chats absent from counts as deleted if removed. Use the saved title while loading or if merely empty. */
function missingPinnedLabel(counts: SessionFileCount[] | null, pinnedId: string): string {
  const gone = state.scopeDeleted || (counts !== null && !sessionExists(pinnedId));
  return gone ? t('library.files.goneChat') : (state.pinned?.title || t('library.files.untitled'));
}

/**
 * Below current and all sessions list other chats with files by newest file first, including counts.
 * Omit counts and other chats when counts are unavailable.
 */
function renderScopeMenu(counts: SessionFileCount[] | null) {
  const panel = el('#file-library-panel');
  const menu = el('.fl-scope-menu', panel);
  const trigger = el<HTMLElement>('.fl-scope-trigger', panel);
  const current = focusedSessionId(focusedPane());
  const captureFocusInMenu = scopeMenuKeepsFocus() && menu.contains(document.activeElement);
  const captureFocusFromTrigger = scopeMenuKeepsFocus() && document.activeElement === trigger;
  const captureCurrentId = current;
  const captureAllActive = state.scope === 'all';
  const capturePinnedId = state.scope === 'pinned' ? state.pinned?.sessionId : undefined;
  const captureFocusId = captureFocusInMenu && document.activeElement instanceof HTMLElement
    ? scopeFocusId(document.activeElement as HTMLElement)
    : captureFocusFromTrigger
      ? (state.scope === 'pinned' && capturePinnedId ? `pinned:${capturePinnedId}` : captureAllActive ? 'all' : captureCurrentId ? 'follow' : 'all')
      : '';
  const row = (label: string, count: number | undefined, active: boolean, attrs: string) =>
    `<button class="fl-scope-item${active ? ' active' : ''}" type="button" ${attrs}>
      <span class="fl-scope-item-dot">${active ? '●' : ''}</span>
      <span class="fl-scope-item-name">${escapeHtml(label)}</span>
      <span class="fl-scope-item-count">${count === undefined ? '' : t('library.files.chipCount', { n: count })}</span>
    </button>`;
  const pinnedId = state.scope === 'pinned' ? state.pinned?.sessionId : undefined;
  const pinnedDeleted = Boolean(pinnedId && state.scopeDeleted);
  const pinnedInCounts = pinnedId && !pinnedDeleted
    ? (counts ?? []).find(item => item.sessionId === pinnedId)
    : undefined;
  const missingPinned = Boolean(pinnedId && (pinnedDeleted || !pinnedInCounts));
  let html = '';
  if (current) html += row(t('library.files.scopeCurrent'), counts ? (state.view === 'session' && !state.truncated && state.sessionFetched === filterKey(sessionFilter()) && filterKey(sessionFilter()) === filterKey({ query: '', source: '', kind: '' }) ? collapseByFile(state.sessionItems.filter(item => item.sessionId === current)).length : counts.find(item => item.sessionId === current)?.count ?? 0) : undefined, state.scope === 'follow', 'data-scope="follow"');
  html += row(t('library.files.scopeAll'), counts?.reduce((sum, item) => sum + item.count, 0), scopeSessionId() === null, 'data-scope="all"');
  // Retain a pinned current chat row to show the pin. Keep pins missing from counts as missing-chat rows.
  const others = (counts ?? []).filter(item => {
    if (pinnedDeleted && item.sessionId === pinnedId) return false;
    return item.sessionId !== current || item.sessionId === pinnedId;
  });
  if (others.length || missingPinned) {
    html += `<div class="fl-scope-sep"></div><div class="fl-scope-group">${escapeHtml(t('library.files.scopeOthers'))}</div>`;
    for (const item of others) html += row(item.title || t('library.files.untitled'), item.count, item.sessionId === pinnedId, `data-scope="pinned" data-sid="${escapeHtml(item.sessionId)}"`);
    if (missingPinned && pinnedId) {
      const gone = state.scopeDeleted || (counts !== null && !sessionExists(pinnedId));
      const attrs = `data-scope="pinned" data-sid="${escapeHtml(pinnedId)}" data-missing-pinned="1"${gone ? ' aria-disabled="true"' : ''}`;
      html += row(missingPinnedLabel(counts, pinnedId), undefined, true, attrs);
    }
  }
  menu.innerHTML = html;
  menu.querySelectorAll<HTMLElement>('.fl-scope-item').forEach(btn => {
    btn.addEventListener('click', () => pickScopeOption(btn));
  });
  const options = scopeOptions();
  const activeId = resolveScopeFocusId();
  let focusIndex = options.findIndex(btn => scopeFocusId(btn) === activeId);
  if (focusIndex < 0) focusIndex = 0;
  state.scopeFocusIndex = focusIndex;
  state.scopeFocusId = options[focusIndex] ? scopeFocusId(options[focusIndex]) : activeId;
  syncScopeOptionA11y();
  if (state.scopeMenuOpen && (captureFocusInMenu || captureFocusFromTrigger)) {
    const restoreId = captureFocusInMenu ? (captureFocusId || activeId) : activeId;
    const target = findScopeOptionById(restoreId) ?? options[focusIndex];
    if (target) {
      state.scopeFocusIndex = options.indexOf(target);
      state.scopeFocusId = scopeFocusId(target);
      syncScopeOptionA11y();
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest' });
    }
  }
}

/** Reload per-chat counts on every menu open. Discard late results after closing or clicking again. */
async function openScopeMenu() {
  const panel = el('#file-library-panel');
  const trigger = el<HTMLElement>('.fl-scope-trigger', panel);
  const ticket = ++state.menuTicket;
  state.scopeMenuOpen = true;
  state.scopeFocusReturn = trigger;
  state.scopeFocusId = activeScopeFocusId();
  trigger.setAttribute('aria-expanded', 'true');
  const menu = el('.fl-scope-menu', panel);
  menu.classList.remove('hidden');
  renderScopeMenu(state.counts);
  const handle: PopoverHandle | null = openPopover({
    anchor: trigger, content: menu, inside: [el('.fl-scope-picker', panel)], returnFocus: null,
    onClose: reason => {
      const returnTo = state.scopeFocusReturn ?? trigger;
      if (scopeMenuHandle === handle) scopeMenuHandle = null;
      resetScopeMenu();
      if (reason === 'escape' && returnTo.isConnected) returnTo.focus({ preventScroll: true });
    },
  });
  if (!handle) { resetScopeMenu(); return; }
  scopeMenuHandle = handle;
  let counts = state.counts;
  try {
    const fetched = await window.lair.listFileSessions();
    if (ticket !== state.menuTicket) return;
    state.counts = fetched;
    counts = fetched;
  } catch { /* Fall back to the last known counts. */ }
  if (ticket !== state.menuTicket) return;
  renderScopeMenu(counts);
}

/** Shared scope popover handle. The component handles outside clicks, Esc and other popovers. */
let scopeMenuHandle: PopoverHandle | null = null;

/** On close discard late counts and reset open and focus state. */
function resetScopeMenu() {
  const panel = el('#file-library-panel');
  state.menuTicket += 1;
  state.scopeMenuOpen = false;
  state.scopeFocusIndex = -1;
  state.scopeFocusId = '';
  state.scopeFocusReturn = null;
  el('.fl-scope-menu', panel)?.classList.add('hidden');
  el('.fl-scope-trigger', panel)?.setAttribute('aria-expanded', 'false');
}

function closeScopeMenu(reason: 'dismiss' | 'select' | 'escape' = 'dismiss') {
  const panel = el('#file-library-panel');
  const returnTo = state.scopeFocusReturn ?? el<HTMLElement>('.fl-scope-trigger', panel);
  if (scopeMenuHandle?.open) scopeMenuHandle.close();
  else resetScopeMenu();
  if ((reason === 'select' || reason === 'escape') && returnTo?.isConnected) returnTo.focus({ preventScroll: true });
}

/**
 * Apply the chosen scope and reload the open library in place, preserving type, layout and search.
 * Preserve search to broaden unsuccessful current-chat searches to all or another chat.
 */
function setScope(mode: ScopeMode, pinned: { sessionId: string; title: string } | null) {
  if (mode === 'pinned' && !pinned) return;
  state.scope = mode;
  state.pinned = mode === 'pinned' ? pinned : null;
  state.lastPaneSessionId = followKey(focusedPane());
  closeScopeMenu('select');
  holdTab();
  if (state.view !== 'session') { state.view = 'session'; state.missedView = ''; syncFilters(); }
  void loadData();
}

/** Jump to the source message. Given a filename, scroll to and highlight its attachment chip or result card. */
export function jumpToTurn(sessionId: string, turnId: string, kind: 'attachment' | 'result', fileName?: string, opts?: { keepPanel?: boolean }) {
  // The preview's original-message button in panels.ts calls only this function. Route a just-previewed follow-up attachment to its bubble.
  const steer = steerJump;
  steerJump = null;
  if (kind === 'attachment' && steer && steer.sessionId === sessionId && steer.turnId === turnId && steer.fileName === fileName) {
    jumpToMessage(sessionId, turnId, steer.msgId, fileName, opts);
    return;
  }
  jumpToMessage(sessionId, turnId, kind === 'attachment' ? turnId : `${turnId}:reply`, fileName, opts);
}

/** Latest previewed follow-up attachment destination, set by previewContext and consumed once by jumpToTurn. */
let steerJump: { sessionId: string; turnId: string; fileName?: string; msgId: string } | null = null;

/**
 * Navigate to the request, reply, follow-up or delegation card for this turn.
 * If highlight is provided, mark every occurrence in the destination message.
 */
export function jumpToMessage(sessionId: string, turnId: string, msgId: string, highlight?: string, opts?: { keepPanel?: boolean }) {
  // Report deleted chats without opening them, which would switch to a new chat and fail lookup.
  if (!sessionExists(sessionId)) { toast(t('library.files.chatDeleted')); return; }
  const pane = openSession(sessionId, undefined, 'human');
  // With keepPanel, navigate only the chat and retain work materials on the right.
  if (!opts?.keepPanel) setPanel(null);
  // Wait for unloaded chats to render before navigating so bottom tracking cannot override the jump.
  const deadline = Date.now() + 5000;
  const tryJump = () => {
    // For turns outside a long chat's rendered window, extend rendering through the turn before lookup.
    if (ensureTurnShown(pane, turnId)) scheduleRender();
    const target = pane.host?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(msgId)}"]`);
    if (!target) {
      // Report failed lookup even if the chat opened successfully.
      if (Date.now() < deadline) window.setTimeout(tryJump, 60);
      else toast(t('library.files.messageNotFound'));
      return;
    }
    // Align oversized messages at the top since centering clips both ends. Then scroll to any highlighted match.
    const scroller = target.closest<HTMLElement>('.chat-container');
    target.scrollIntoView({ block: scroller && target.offsetHeight > scroller.clientHeight ? 'start' : 'center' });
    if (highlight) highlightIn(target, highlight);
    flashMessage(target);
  };
  window.setTimeout(tryJump, 0);
}

/** After redrawing on preview return, refocus the opening item's button unless focus is already in the list. */
function restoreOpener(back: { key?: string; path?: string; button?: string }) {
  const body = el('.fl-body', el('#file-library-panel'));
  if (!body || body.contains(document.activeElement)) return;
  const key = back.key ?? back.path;
  if (key !== undefined && vlist && vlist.el.parentElement === body && vlist.indexOfKey(key) >= 0) {
    // Have the virtual list render and focus the row, scrolling there if unmounted.
    vlist.focusKey(key);
    return;
  }
  // Other-folder rows are unvirtualized, so return to .fl-open directly.
  const card = back.path !== undefined ? Array.from(body.querySelectorAll<HTMLElement>('.fl-workspace-row')).find(row => row.dataset.path === back.path) : undefined;
  (card?.querySelector<HTMLElement>(back.button || '.fl-open') ?? card?.querySelector<HTMLElement>('.fl-open'))?.focus({ preventScroll: true });
}

/**
 * Compare projectPath for the same focused chat. If its workspace moved, clear the watch key to watch the new folder
 * and reload any workspace listing. Detect this separately because the chat ID and scope key stay unchanged.
 */
function syncFocusPath() {
  // If fully closed with no watch, defer comparison with the saved path until reopening.
  if (app.panel !== 'library' && !(app.panel === 'file' && app.libraryOpen) && !state.watchKey) return;
  const session = paneSession(focusedPane());
  const before = state.focusPath;
  state.focusPath = session?.projectPath ? { sessionId: session.id, path: session.projectPath } : undefined;
  if (!before || !state.focusPath || before.sessionId !== state.focusPath.sessionId || before.path === state.focusPath.path) return;
  state.watchKey = undefined;
  if (state.view === 'workspace') state.stale = true;
}

export function renderFileLibrary() {
  renderShell();
  const panel = el('#file-library-panel');
  const open = app.panel === 'library';
  // Load favorites once when the library becomes visible again. Skip reads while covered.
  if (open !== favoritesShown) { favoritesShown = open; if (open) refreshFavorites(); }
  // Resolve the tab even when startup restoration bypasses open. Already resolved chats need just one comparison.
  if (open && followTab()) void loadData();
  // Discard follow-up attachment jump targets when the library reappears. They belong only to that preview.
  // The original-message click closes and jumps synchronously, consuming the target before this render.
  if (open) steerJump = null;
  const stashed = app.panel === 'file' && app.libraryOpen;
  // Hide the body without clearing it under work materials or their preview.
  const behind = !open && !stashed && hiddenByMaterials();
  // Stop playback on close or when the viewer covers the library.
  if (!open) stopHoverPlay();
  // Save body scroll just before hiding while its value is still available.
  const body = el('.fl-body', panel);
  if (behind && !wasBehindMaterials && !panel.classList.contains('hidden') && body) {
    // Grid heights change late, making scrollTop alone unreliable. Save the first visible virtual item key and offset within it.
    const anchor = vlist !== null && vlist.el.parentElement === body ? vlist.anchor() : null;
    state.savedScroll = { top: body.scrollTop, key: anchor?.key, offset: anchor?.offset ?? 0 };
  }
  if (open) state.lastOpened = null;
  panel.classList.toggle('hidden', !open && !stashed);
  panel.classList.toggle('fl-stashed', stashed);
  document.getElementById('file-btn')?.classList.toggle('active', open || stashed);
  syncFocusPath();
  void syncWatch();
  if (!open && !stashed) {
    if (!behind) {
      // On full close discard preview restoration, saved scroll and navigation hints.
      state.previewBack = null;
      state.savedScroll = null;
      state.revealText = '';
      state.workspaceFolder = '';
      tabChat = null;
      syncRevealNotice();
      clearBody();
    }
    // Reload the workspace on return since watching stopped while covered.
    wasBehindMaterials = behind;
    return;
  }
  if (open && wasBehindMaterials && state.view === 'workspace') state.stale = true;
  wasBehindMaterials = false;
  // Rebuild the cleared body on open, showing loading during queries.
  const hadBody = Boolean(el('.fl-body', panel).firstChild);
  if (open && !hadBody) renderBody();
  // Render responses received while hidden once on return. Rebuilding the opening card disconnects the viewer's focus target,
  // so use renderKeepingPlace then restore the same item's button by saved key.
  // If focus already returned, renderKeepingPlace restores it by key. Both orderings reach the same item.
  if (open && state.renderLate) {
    state.renderLate = false;
    const back = state.openerKey;
    state.openerKey = null;
    if (hadBody) {
      renderKeepingPlace();
      if (back) restoreOpener(back);
    }
  }
  if (open && state.stale) { state.stale = false; void loadData(); }
  else if (open && state.watchDirty) { state.watchDirty = false; requestAutoReload(); }
  // Silently reload missed chat changes on return from the viewer.
  else if (open && state.changeLate) { state.changeLate = false; requestSessionReload(); }
  syncFilters();
  syncScopeLabel();
  // Restore pre-hide scroll on return from work materials.
  if (open && state.savedScroll !== null) {
    const scroll = state.savedScroll;
    state.savedScroll = null;
    const current = el('.fl-body', panel);
    if (current) {
      // Anchor to the remembered item if available and let the virtual list render that position.
      const place = () => {
        const list = vlist;
        if (scroll.key !== undefined && list && list.el.parentElement === current && list.restoreAnchor({ key: scroll.key, offset: scroll.offset })) return;
        current.scrollTop = scroll.top;
      };
      place();
      requestAnimationFrame(() => { if (current.isConnected && app.panel === 'library') place(); });
    }
  }
}

/** Focused chat with resolved tab. Null before resolution and after library close. */
let tabChat: string | null = null;
let tabTicket = 0;
/** Ticket for resolving the tab from favorites. A mismatch with tabTicket means resolution is inactive. */
let pendingTab = -1;
const tabPending = (): boolean => pendingTab === tabTicket;

/** Explicit tab or view selection supersedes pending automatic selection. */
function holdTab(): void {
  tabTicket += 1;
  tabChat = focusedSessionId(focusedPane()) ?? '';
}

/**
 * On open and focused chat changes, choose once per chat in order: saved manual choice, favorites if present, then current chat.
 * Preserve unused, other-folder and other pinned chat views. Return true for immediate resolution so the caller loads. Load here for deferred resolution.
 */
function followTab(): boolean {
  if (!currentTab() || state.scope === 'pinned' || !app.panes.length) return false;
  const sessionId = focusedSessionId(focusedPane());
  if (!sessionId) {
    // Resolve only once even without a chat, preserving later manual or AI choices.
    if (tabChat === '') return false;
    tabChat = '';
    tabTicket += 1;
    return state.view === 'favorites' && selectTab('session', false);
  }
  if (tabChat === sessionId) return false;
  const remembered = rememberedTabOf(sessionId);
  if (remembered) return selectTab(remembered, false);
  tabChat = sessionId;
  const ticket = ++tabTicket;
  pendingTab = ticket;
  void chatHasFavorites(sessionId).then(has => {
    if (ticket !== tabTicket) return;
    pendingTab = -1;
    if (focusedSessionId(focusedPane()) !== sessionId || !currentTab() || state.scope === 'pinned') return;
    selectTab(has ? 'favorites' : 'session', false);
    if (app.panel === 'library') void loadData();
    else state.stale = true;
  });
  return false;
}

export function onFocusPaneChanged() {
  refreshFavorites();
  if (app.panel !== 'library' && !(app.panel === 'file' && app.libraryOpen) && !hiddenByMaterials()) return;
  // On pane changes release the project folder override and follow focus, even between new chatless panes with identical keys below.
  const pinnedFolder = state.workspaceFolder;
  state.workspaceFolder = '';
  const key = followKey(focusedPane());
  const retabbed = followTab();
  if (key === state.lastPaneSessionId && !retabbed) { if (pinnedFolder && state.view === 'workspace' && app.panel === 'library') void loadData(); return; }
  state.lastPaneSessionId = key;
  // Close the open menu so its current-session row cannot reference the previous chat.
  if (state.scopeMenuOpen) closeScopeMenu('dismiss');
  // Preserve all or pinned scopes across chat switches. Workspaces follow the focused pane's folder. Unused files ignore scope.
  if ((state.scope !== 'follow' && state.view === 'session' && !retabbed) || state.view === 'unused' || state.view === 'folder') return;
  // Defer loading behind the viewer until visible again.
  if (app.panel === 'library') void loadData();
  else state.stale = true;
}

/** A false pick means the caller already specified a tab. */
export function openFileLibrary(pick = true) {
  // Switch from work materials or their preview to the library without resetting scope.
  if (hiddenByMaterials()) { showFileLibrary(); return; }
  // Follow the viewed chat on open. Release other chat pins but retain the remembered all-chats tab.
  if (state.scope !== 'all') { state.scope = 'follow'; state.pinned = null; }
  state.lastPaneSessionId = followKey(focusedPane());
  state.openerKey = null;
  state.previewBack = null;
  state.savedScroll = null;
  state.revealText = '';
  if (pick) { tabChat = null; followTab(); }
  // Prevent menus with stale counts and indicators from reappearing after Esc closes the library.
  closeScopeMenu('dismiss');
  // Clear pending flags from the closed period so rendering cannot duplicate the fresh query below.
  state.stale = false;
  setPanel('library');
  void loadData();
  void refreshUnusedChip();
}

/**
 * Share tab switching across buttons, shortcuts and AI. Map workspace to workspace view, current chat to follow unless pinned elsewhere, and all chats to all.
 * Exit unused or other-folder views. Return whether changed and load immediately on changes if load is true. Callers fetching separately pass false.
 */
function selectTab(tab: LibraryTab, load = true): boolean {
  closeScopeMenu('dismiss');
  // Report a deferred load as a change even for the same tab so the caller fetches.
  const waiting = tabPending();
  holdTab();
  if (tab === 'favorites' && favoritesHidden()) tab = 'session';
  // Discard pending folder responses when leaving other folders, as in leaveFolderView.
  if (state.view === 'folder') { state.folderTicket += 1; state.folderLoading = false; clearTimeout(folderSearchTimer); }
  let changed = waiting;
  if (tab === 'workspace' || tab === 'favorites') changed = changeView(tab) || changed;
  else {
    changed = changeView('session') || changed;
    if (tab === 'all' && state.scope !== 'all') { state.scope = 'all'; state.pinned = null; changed = true; }
    else if (tab === 'session' && state.scope === 'all') { state.scope = 'follow'; state.pinned = null; changed = true; }
    state.lastPaneSessionId = followKey(focusedPane());
  }
  syncFilters();
  if (changed) {
    // Clear prior navigation and preview restoration on tab changes.
    state.openerKey = null;
    state.previewBack = null;
    state.savedScroll = null;
    state.revealText = '';
    syncRevealNotice();
    if (load) void loadData();
  }
  return changed;
}

/** Remember manual tab selection for the focused chat. */
function rememberTab(tab: LibraryTab): void {
  const sessionId = focusedSessionId(focusedPane());
  if (sessionId) rememberTabFor(sessionId, tab);
}

/**
 * Open the library if needed and select the tab. Return focus on close to opener, such as the project files toolbar button.
 * Called by openFiles in files-panel.ts, shortcuts and AI.
 */
// Project files (openFiles in files-panel.ts) and tab/filter commands in command-handlers.ts open this panel.
setLibraryEntry(openFileLibraryAt, () => focusFileLibrarySearch(), () => workspaceFolderPath(focusedPane(), ''));

export function openFileLibraryAt(tab: LibraryTab, opener?: HTMLElement, folder?: string, byUser = false): void {
  if (byUser) rememberTab(tab);
  // Focus the opener before opening so setPanel remembers where to return focus.
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  const wasOpen = app.panel === 'library';
  const behind = hiddenByMaterials();
  // Use the folder supplied by project files for the workspace tab, following focus when omitted.
  let retarget = false;
  if (tab === 'workspace') {
    const next = folder ?? '';
    retarget = next !== state.workspaceFolder;
    state.workspaceFolder = next;
    if (next) state.lastPaneSessionId = followKey(focusedPane());
  }
  const changed = selectTab(tab, false) || (retarget && state.view === 'workspace');
  if (behind) { showFileLibrary(); if (changed) void loadData(); return; }
  if (!wasOpen) { openFileLibrary(false); return; }
  if (changed) void loadData();
}

/** Open the library if needed and focus name search, using the other-folder search field in that view. */
export function focusFileLibrarySearch(): void {
  if (hiddenByMaterials()) showFileLibrary();
  else if (app.panel !== 'library') openFileLibrary();
  // Favorites lacks search. Temporarily switch to current chat without saving and prevent late automatic selection from hiding search.
  if (state.view === 'favorites') { if (selectTab('session', false)) void loadData(); }
  else {
    const waiting = tabPending();
    holdTab();
    if (waiting) void loadData();
  }
  // Opening defers rendering to a microtask, so focus once after the panel appears.
  window.setTimeout(() => {
    const panel = document.getElementById('file-library-panel');
    const input = panel?.querySelector<HTMLInputElement>(state.view === 'folder' ? '.fl-folder-search' : '.fl-search');
    if (!input || !input.offsetParent) return;
    input.focus({ preventScroll: true });
    input.select();
  }, 0);
}

/**
 * AI tab selection uses openFileLibraryAt like manual clicks. Return whether the tab differs from before opening.
 */
export function selectLibraryTabForAi(tab: LibraryTab): { tab: LibraryTab; changed: boolean } {
  const before = currentTab();
  openFileLibraryAt(tab);
  const now = currentTab() || tab;
  return { tab: now, changed: before !== now };
}

/**
 * Return from work materials via the switcher or library action. Preserve scope, pin, search, filters, view and selection. Fetch only if never loaded.
 * Reopen the same preview if switching to work materials interrupted a library preview.
 */
export function showFileLibrary() {
  const back = state.previewBack;
  state.previewBack = null;
  setPanel('library');
  if (!state.loadedOnce && !state.loading) { void loadData(); void refreshUnusedChip(); }
  if (!back) return;
  const item = back.key !== undefined ? state.sessionItems.find(entry => itemKey(entry) === back.key) : undefined;
  const row = back.path !== undefined && state.view !== 'folder' ? state.workspaceItems.find(entry => entry.path === back.path) : undefined;
  const folderEntryBack = back.path !== undefined && state.view === 'folder'
    ? state.folderListing?.entries.find(entry => entry.path === back.path && entry.kind === 'file' && !entry.problem) : undefined;
  const card = Array.from(document.querySelectorAll<HTMLElement>('#file-library-panel .fl-body [data-item-key], #file-library-panel .fl-body .fl-workspace-row'))
    .find(candidate => (back.key !== undefined && candidate.dataset.itemKey === back.key) || (back.path !== undefined && candidate.dataset.path === back.path));
  const opener = card?.querySelector<HTMLElement>('.fl-open') ?? card ?? el<HTMLElement>('.fl-refresh', el('#file-library-panel'));
  if (item) {
    state.openerKey = { key: itemKey(item) };
    state.lastOpened = { key: itemKey(item), ...(back.unused ? { unused: true } : {}) };
    void openPreview(fileTarget(item), opener, previewContext(item, back.unused === true));
  } else if (folderEntryBack) {
    // Reopen other-folder previews with the same source and attachment actions.
    openFolderEntry(folderEntryBack, opener);
  } else if (row) {
    state.openerKey = { path: row.path };
    state.lastOpened = { path: row.path };
    void openPreview({ workspacePath: row.path }, opener, { ...sourceBoth(language => t.in(language, 'library.files.viewWorkspace')), showFollowUp: true });
  }
}

// Remember the previewed item on switching to work materials. Closing via button or Esc bypasses this hook and saves nothing.
onLeaveFilePanel(next => {
  if (next === 'materials' && app.libraryOpen && state.lastOpened) state.previewBack = state.lastOpened;
});

/** Join only navigation changes with ' · ' and offer dismissal on a separate line alongside .fl-notice without overlap. */
function syncRevealNotice() {
  const panel = document.getElementById('file-library-panel');
  const box = panel?.querySelector<HTMLElement>('.fl-reveal-notice');
  if (!panel || !box) return;
  if (!state.revealText) {
    if (!box.classList.contains('hidden') || box.firstChild) { box.replaceChildren(); box.classList.add('hidden'); }
    return;
  }
  box.replaceChildren();
  box.classList.remove('hidden');
  const dismiss = node('button', 'fl-notice-btn fl-reveal-dismiss', t('library.files.noticeDismiss'));
  dismiss.type = 'button';
  dismiss.addEventListener('click', () => {
    state.revealText = '';
    syncRevealNotice();
    el<HTMLElement>('.fl-refresh', panel)?.focus({ preventScroll: true });
  });
  box.append(node('span', 'fl-notice-text', state.revealText), dismiss);
}

/** Sequence revealInLibrary and showLibraryView so newer navigation cancels all earlier follow-up work. */
let revealSeq = 0;

/**
 * Change views like the view button and return whether changed. The caller loads.
 * Clear selections on leaving unused files and keep missed-update warnings local to each view. Retain chat file indicator baselines
 * to count intervening additions on return with matching scope and filters.
 */
function changeView(view: ViewMode): boolean {
  if (state.view === view) return false;
  state.view = view;
  if (view !== 'unused') state.selected.clear();
  // Preserve each MarkScope.query so returning to the same chat scope and filters counts additions made while away,
  // including attachments from other folders. For changed scope or filters trackMarks establishes a new baseline.
  state.missedView = '';
  syncFilters();
  return true;
}

/**
 * When opening a specific library view from work materials, discard preview restoration and navigation hints, set all scope if requested
 * and bring the library forward. Invalidate pending navigation follow-up by sequence number.
 */
export function showLibraryView(view: 'session' | 'workspace' | 'unused', opts?: { all?: boolean }): void {
  revealSeq++;
  state.previewBack = null;
  state.openerKey = null;
  state.savedScroll = null;
  state.revealText = '';
  syncRevealNotice();
  closeScopeMenu('dismiss');
  // Handle loads deferred during tab resolution here as in selectTab.
  let changed = tabPending();
  holdTab();
  if (view === 'session' && opts?.all === true && (state.scope !== 'all' || state.pinned)) {
    state.scope = 'all';
    state.pinned = null;
    state.lastPaneSessionId = followKey(focusedPane());
    changed = true;
  }
  if (changeView(view)) changed = true;
  setPanel('library');
  if (changed) void loadData();
  else if (!state.loadedOnce && !state.loading) void loadData();
  void refreshUnusedChip();
}

/**
 * Reveal a work material in chat files. Follow the focused chat if it owns the item, otherwise pin the item's chat.
 * Clear only filters or searches hiding the item. After loading scroll to the card, focus its eye button and briefly show a ring. Report only changes.
 */
export function revealInLibrary(item: SessionFileItem): void {
  const seq = ++revealSeq;
  holdTab();
  const pane = focusedPane();
  const changes: string[] = [];
  let reloadAll = false;
  const follow = focusedSessionId(pane) === item.sessionId;
  // Preserve scope only if scopeSessionId actually queries this chat. Report changes from all, a different pin or follow without a target.
  const scoped = scopeSessionId() === item.sessionId
    && (follow ? state.scope === 'follow' : state.scope === 'pinned' && state.pinned?.sessionId === item.sessionId);
  if (!scoped) {
    if (follow) {
      state.scope = 'follow';
      state.pinned = null;
      changes.push(t('library.reveal.scopeFollow'));
    } else {
      state.scope = 'pinned';
      state.pinned = { sessionId: item.sessionId, title: item.sessionTitle };
      changes.push(t('library.reveal.scopeSession', { title: item.sessionTitle || t('library.files.untitled') }));
    }
    state.lastPaneSessionId = followKey(pane);
    reloadAll = true;
  }
  if (state.view !== 'session') {
    state.view = 'session';
    state.missedView = '';
    changes.push(t('library.reveal.view', { view: t('library.files.viewAll') }));
    reloadAll = true;
  }
  // Clear only search and filters hiding this item. Temporarily show inaccessible files without changing saved preferences.
  let cleared = false;
  if (state.query && !matchesFileName(item.name, state.query) && !matchesFileName(item.path, state.query)) {
    clearTimeout(searchTimer);
    state.query = '';
    filterNav?.setQuery('');
    cleared = true;
  }
  if ((state.source === 'attachment' && item.kind !== 'attachment') || (state.source === 'result' && item.kind !== 'result')
    || (state.source === 'changed' && item.change === undefined)) { state.source = ''; cleared = true; }
  if (state.kind && fileKind(item.name) !== state.kind) { state.kind = ''; cleared = true; }
  if (state.hideBroken && !item.available) { state.hideBroken = false; cleared = true; }
  if (cleared) { changes.push(t('library.reveal.cleared')); reloadAll = true; }
  state.previewBack = null;
  state.savedScroll = null;
  state.stale = false;
  state.revealText = changes.join(' · ');
  closeScopeMenu('dismiss');
  syncFilters();
  setPanel('library');
  syncRevealNotice();
  // Capture view and scope keys at start. Skip follow-up after newer navigation, scope or view changes or library closure during loading.
  const viewKey = () => `${state.view}\n${state.scope}\n${state.pinned?.sessionId ?? ''}\n${state.scope === 'follow' ? followKey(focusedPane()) ?? '' : ''}`;
  const startKey = viewKey();
  void (async () => {
    // Fully reload after changes. Otherwise silently refresh by fingerprint to include newly created items.
    if (reloadAll) await loadData();
    else await loadData(true, true, 'auto');
    if (seq !== revealSeq || viewKey() !== startKey) return;
    if (app.panel !== 'library') return;
    // Render once if the list is absent or shows unused copies. Lookup requires the chat file list.
    const unusedShown = vlist?.items().some(row => row.kind === 'session' && row.unused) ?? false;
    if (!vlist || unusedShown) renderBody();
    const rows = vlist?.items() ?? [];
    const wanted = itemKey(item);
    let found = rows.find(row => row.kind === 'session' && itemKey(row.item) === wanted);
    if (!found) found = rows.find(row => row.kind === 'session' && row.item.sessionId === item.sessionId && row.item.path === item.path && row.item.turnId === item.turnId);
    if (!vlist || !found) {
      state.revealText = [...changes, t('library.reveal.missing')].join(' · ');
      syncRevealNotice();
      return;
    }
    // Have the virtual list center and render even an unmounted item. Focus the row itself.
    const card = vlist.focusKey(rowKey(found));
    if (!card) return;
    vlist.reveal(rowKey(found), 'center');
    // Briefly show only a thin outline in the existing focus color without heavy borders or bands.
    card.style.outline = '2px solid var(--focus-ring)';
    card.style.outlineOffset = '-2px';
    window.setTimeout(() => { card.style.outline = ''; card.style.outlineOffset = ''; }, 1600);
  })();
}

export function toggleFileLibrary() {
  // Switch from work materials or their preview to the library without closing the panel.
  if (hiddenByMaterials()) { showFileLibrary(); return; }
  if (app.panel === 'library' || app.libraryOpen) {
    if (app.panel === 'file') closePreview(false, 'close');
    setRightPanel({ library: false });
    setPanel(null);
  } else openFileLibrary();
}

let searchTimer: ReturnType<typeof setTimeout> | undefined;
let filterNav: PanelNav | null = null;
/** Current chat, folder and all tabs, source chips, type and layout controls and breadcrumbs. */
let tabSeg: PanelSeg | null = null;
let chips: ChipRow | null = null;
let kindButton: HTMLButtonElement | null = null;
let layoutSeg: PanelSeg | null = null;
let crumbs: CrumbRow | null = null;
/** Cleanup functions for shared overflow and type context menus registered here. */
const menuOffs: Array<() => void> = [];

/** Overflow menu opens unused copy cleanup and other folders through existing actions. Keep cleanup separate from trash. */
function moreMenuGroups(): MenuGroup[] {
  const items: MenuItem[] = [];
  const count = state.unused?.count;
  // Show before loading (undefined) and hide on confirmed zero copies, matching the former header chip.
  if (count === undefined || count > 0) {
    items.push({ label: count ? t('library.more.cleanUnusedCount', { n: count }) : t('library.more.cleanUnused'), run: () => { enterView('unused'); } });
  }
  const remote = remoteGuestWindow();
  if (!(remote && !hostSupports(GUEST_FEATURE_OTHER_FOLDER))) {
    const blocked = remote && !inputOpen();
    items.push({ label: t('library.folder.view'), hint: t('library.folder.viewHint'), disabled: blocked ? inputBlockReason() || t('library.folder.viewHint') : undefined, run: () => { void openFolderView(); } });
  }
  // Open work materials like the header switcher button.
  items.push({ label: t('library.more.openMaterials'), run: () => { openWorkMaterials(); } });
  return items.length ? [items] : [];
}

/** Type filter menu with a mark on the selected type. */
function kindMenuGroups(): MenuGroup[] {
  const kinds: KindFilter[] = ['', 'image', 'video', 'audio', 'doc', 'code', 'other'];
  return [kinds.map(kind => ({
    label: kindLabel(kind), checked: state.kind === kind,
    run: () => { if (state.kind === kind) return; state.kind = kind; filterChanged(); },
  }))];
}

/** Enter a non-tab view such as unused or other folders. Discard pending responses when leaving other folders. */
function enterView(view: ViewMode) {
  // Cancel pending resolution to avoid deferring the load below.
  holdTab();
  if (state.view === 'folder' && view !== 'folder') { state.folderTicket += 1; state.folderLoading = false; clearTimeout(folderSearchTimer); }
  if (changeView(view)) void loadData();
}

/** Filter loaded entries immediately. Refetch session views to include matches beyond the latest 1,000. */
function filterChanged() {
  syncFilters();
  renderBody();
  syncScopeLabel();
  if (state.view !== 'workspace') void loadData(true);
}

/** Reload the open library after chat deletion to remove inaccessible entries from that chat. */
export function onSessionDeleted() {
  refreshFavorites();
  if (app.panel === 'library') { void loadData(); void refreshUnusedChip(); }
  else if (app.panel === 'file' && app.libraryOpen) state.stale = true;
}
export function wireFileLibrary() {
  if (state.wired) return;
  state.wired = true;
  renderShell();
  const panel = el('#file-library-panel');
  menuOffs.push(wireFavorites({
    sessionId: () => focusedSessionId(focusedPane()),
    project: sessionId => {
      const projectId = app.snapshot?.sessions.find(item => item.id === sessionId)?.projectId;
      const project = projectId ? app.snapshot?.projects.find(item => item.id === projectId) : undefined;
      return project && { id: project.id, name: project.name, path: project.path };
    },
    root: sessionRoot,
    visible: () => app.panel === 'library',
    open: (path, opener) => { void openPreview({ workspacePath: path }, opener, { ...sourceBoth(language => t.in(language, 'library.files.viewWorkspace')), showFollowUp: true }); },
    emptyHtml: () => emptyHtml(t('library.fav.empty'), t('library.fav.emptyHint'), 'star'),
  }));
  // Refresh restarts stopped watches. The runtime retains an existing watch on the same folder.
  el('.fl-refresh', panel).addEventListener('click', manualRefresh);
  window.lair.onWorkspaceChanged(workspaceChanged);
  // Delegate default app, file manager and copy path shortcuts once to the document's persistent list body.
  el('.fl-body', panel).addEventListener('keydown', libraryRowKey);
  // Subscribe to chat changes separately from the main app. Desktop preload and web bridge support multiple subscribers.
  window.lair.onChanged(sessionChanged);
  // Stop previews as scrolling moves cards under the pointer. Capture scroll because it does not bubble.
  panel.addEventListener('scroll', () => stopHoverPlay(), { capture: true, passive: true });
  const range = el<HTMLInputElement>('.fl-thumb-range', panel);
  // Apply slider input once per frame to avoid forced layout from immediate reads after every write.
  let thumbFrame = 0;
  const applyThumb = () => {
    thumbFrame = 0;
    panel.style.setProperty('--fl-thumb', `${state.thumbSize}px`);
    // Recalculate virtual columns after minimum grid width changes.
    if (vlist && vlistLayoutKey.startsWith('grid')) { vlistLayoutKey = gridLayoutKey(); vlist.setLayout(currentLayout(true)); }
  };
  range.addEventListener('input', () => {
    state.thumbSize = clampThumb(Number(range.value));
    if (!thumbFrame) thumbFrame = requestAnimationFrame(applyThumb);
  });
  range.addEventListener('change', () => {
    if (thumbFrame) { cancelAnimationFrame(thumbFrame); applyThumb(); }
    localStorage.setItem(THUMB_KEY, String(state.thumbSize));
  });
  el('.fl-scope-trigger', panel).addEventListener('click', event => {
    event.stopPropagation();
    if (state.scopeMenuOpen) closeScopeMenu('escape');
    else void openScopeMenu();
  });
  el('.fl-scope-menu', panel).addEventListener('keydown', event => {
    if (!state.scopeMenuOpen) return;
    if (event.isComposing || event.keyCode === 229) return;
    const options = scopeOptions();
    if (!options.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusScopeOption(state.scopeFocusIndex < 0 ? 0 : Math.min(state.scopeFocusIndex + 1, options.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusScopeOption(state.scopeFocusIndex < 0 ? options.length - 1 : Math.max(state.scopeFocusIndex - 1, 0));
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusScopeOption(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusScopeOption(options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const picked = options[state.scopeFocusIndex] ?? options.find(item => item.classList.contains('active')) ?? options[0];
      if (picked) pickScopeOption(picked);
    }
  });
  // Tabs in order: favorites, current chat, folder, all. Unused and other-folder views show none selected and exit on tab clicks.
  tabSeg = panelSeg({
    label: t('library.tabs.group'),
    value: currentTab(),
    options: [
      { value: 'favorites', label: t('library.fav.title') },
      { value: 'session', label: t('library.tabs.session') },
      { value: 'workspace', label: t('library.tabs.workspace') },
      { value: 'all', label: t('library.tabs.all') },
    ],
    onChange: value => { if (isLibraryTab(value)) { rememberTab(value); selectTab(value); } },
  });
  tabSeg.el.classList.add('fl-tab-seg');
  // Chat source chips: all, attachments, results, AI changes. The last tooltip describes files changed during this chat run.
  chips = chipRow({
    label: t('library.chip.group'),
    value: state.source,
    options: [
      { value: '', label: t('library.files.all') },
      { value: 'attachment', label: t('library.chip.attached') },
      { value: 'result', label: t('library.chip.results') },
      { value: 'changed', label: t('library.chip.changed'), title: t('library.chip.changedHint') },
    ],
    onChange: value => {
      state.source = value as SourceFilter;
      filterChanged();
    },
  });
  // A small trailing chip-row button opens the shared type context menu and displays any selected type name.
  const kindBtn = node('button', 'fl-chip fl-kind-btn');
  kindBtn.type = 'button';
  kindBtn.setAttribute('aria-haspopup', 'menu');
  kindBtn.setAttribute('aria-expanded', 'false');
  kindBtn.innerHTML = `<span class="fl-kind-text"></span>${icon('caret-down', 12)}`;
  kindBtn.addEventListener('click', () => { openContextMenuFor(kindBtn, kindBtn); });
  kindButton = kindBtn;
  const moreBtn = el<HTMLButtonElement>('.fl-more', panel);
  moreBtn.addEventListener('click', () => { openContextMenuFor(moreBtn, moreBtn); });
  menuOffs.push(
    registerContextMenu({ selector: '#file-library-panel .fl-more', build: () => moreMenuGroups(), anchored: true }),
    registerContextMenu({ selector: '#file-library-panel .fl-kind-btn', build: () => kindMenuGroups(), anchored: true }),
  );
  // Grid/list toggle in the chat tab header to the right of the tabs.
  layoutSeg = panelSeg({
    label: t('library.files.layoutGroup'),
    value: state.layout,
    options: [
      { value: 'grid', label: t('library.files.layoutGrid'), icon: 'squares-four' },
      { value: 'list', label: t('library.files.layoutList'), icon: 'list-bullets' },
    ],
    onChange: value => {
      state.layout = value as LayoutMode;
      localStorage.setItem('lair-next.fl-layout', state.layout);
      syncFilters();
      renderBody();
    },
  });
  layoutSeg.el.classList.add('fl-layout-seg');
  el('.fl-view-row', panel).append(tabSeg.el, layoutSeg.el);
  const chipRowEl = el('.fl-chip-row', panel);
  chipRowEl.prepend(chips.el, kindBtn);
  // The first current-chat breadcrumb (.fl-scope-picker) opens scope selection. Folder segments filter search by path and file segments copy the full path.
  crumbs = crumbRow({
    label: t('library.crumb.aria'),
    onFolder: path => {
      clearTimeout(searchTimer);
      filterNav?.setQuery(path);
      state.query = path.trim();
      filterChanged();
    },
    onFile: path => copyText(path),
  });
  el('.fl-crumbs', panel).append(crumbs.el);
  // Other-folder controls, toolbar and name search at the current location 0.3 seconds after input.
  el('.fl-folder-up', panel).addEventListener('click', () => { const parent = folderParent(); if (parent) navigateFolder(parent); });
  el('.fl-folder-change', panel).addEventListener('click', () => { void changeFolder(); });
  el('.fl-folder-back', panel).addEventListener('click', leaveFolderView);
  const folderSearch = el<HTMLInputElement>('.fl-folder-search', panel);
  folderSearch.addEventListener('input', () => {
    clearTimeout(folderSearchTimer);
    folderSearchTimer = setTimeout(() => {
      const folder = state.folder;
      const query = folderSearch.value.trim();
      if (!folder || state.view !== 'folder' || query === folder.query) return;
      folder.query = query;
      void loadFolder();
      const body = el('.fl-body', panel);
      if (body) body.scrollTop = 0;
    }, 300);
  });
  onHostFeaturesChange(syncFolderControls);
  filterNav = panelNav({
    search: {
      placeholder: t('library.files.searchPlaceholder'),
      label: t('library.materials.searchAria'),
      value: state.query,
      maxLength: 200,
      onInput: query => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          // Show the workspace tree for empty searches and a list otherwise. Show loading only from tree to list and fetch quietly elsewhere.
          const wasTree = workspaceTreeMode();
          state.query = query.trim();
          if (state.view === 'workspace') { syncFilters(); void loadData(!(wasTree && state.query !== '')); }
          else filterChanged();
        }, 250);
      },
    },
  });
  // Hide .fl-filter-row in folder view. The navigation component uses just the search field.
  el('.fl-search-row', panel).append(filterNav.el);
  // Initialize tab selection, type button and breadcrumbs from current state.
  syncFilters();
}

/** Release document-lifetime panel registrations, virtual list, tree and timers on app window teardown. */
export function unwireFileLibrary(): void {
  for (const off of menuOffs.splice(0)) off();
  favoritesShown = false;
  clearTimeout(searchTimer);
  clearTimeout(folderSearchTimer);
  clearTimeout(state.autoTimer);
  clearTimeout(state.changeTimer);
  clearTimeout(state.liveTimer);
  disposeList();
  disposeTree();
}
