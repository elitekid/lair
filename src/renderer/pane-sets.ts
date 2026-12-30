// Switch between up to nine named sets of split panes.
// pane-sets-sync.ts synchronizes with the authoritative pane_sets table on the chat host. Initially render from the localStorage cache
// lair-next.paneSets.v1 (host suffix per storage-scope.ts). Keep current and previous set IDs with the window restore layout.
// On switching, detach outgoing objects by set via state.ts detachPanes. Keep chat panes only for the immediately previous set.
// Use discardPane for older chat panes and rebuild from saved layouts on return. Keep terminals running across all sets.
// Modify app only through state.ts detachPanes, attachPanes and discardPane. Unsubscribe via the cleanup returned by initPaneSets.
import type { SessionSummary } from '../shared/contracts.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { layoutSessions, otherSetSessions, pruneLayout } from '../logic/pane-set-prune.js';
import { cleanSetName as cleanName, legacyAuto, setIdentity } from '../logic/pane-set-identity.js';
import { toast } from './modals.js';
import { dividerPx, linkPreviousSet, parseLayout, saveLayout, type SavedLayout } from './pane-tree.js';
import { autoGrid, autoPaneTree, canon, createLeaf, growTree, leaves, leavesFitBox, MAX_LEAVES, removeLeaf, renameLeaf, siblingFirstLeaf, type TreeNode } from '../logic/pane-layout-tree.js';
import type { EmptyPaneOpen } from '../shared/requests/view-options.js';
import { homeProject } from './project-paths.js';
import { PANE_SET_LAST_CHOSEN_KEY, PANE_SETS_IMPORT_MAX, PANE_SETS_MAX, PANE_SETS_STORAGE_KEY, PANE_SET_NAME_MAX } from '../shared/pane-sets-policy.js';
import type { PaneSetRecord } from '../shared/requests/pane-sets.js';
import { createPaneSetsSync, PaneSetsAck, type PaneSetsImportSource, type PaneSetsSync } from './pane-sets-sync.js';
import { adoptTerminal, app, attachPanes, budgetChoiceKey, carryNewText, confirmCloseTerminals, currentLayout, detachPanes, discardPane, flushLayoutSave, flushPendingLayoutSave, focusedPane, isTemporarySession, lightRefreshMarked, linkPaneSets, listedSessions, newChatText, newPaneId, onStateAccepted, paneShowing, peekPane, seenAsTemporary, refreshPane, savedTerminalId, setPaneDest, showNewChat, unseatTerminal, type Pane, type PaneScrollMemory, type SetSwitchSource } from './state.js';
import { hostScoped } from './storage-scope.js';
import { invalidateNav, renameNavSet } from './session-history.js';

const STORAGE_KEY = PANE_SETS_STORAGE_KEY;
// Share limits from src/shared/pane-sets-policy.ts with AI UI commands. Preserve existing exports for other renderer modules.
export { PANE_SETS_MAX, PANE_SET_NAME_MAX };
/** Recent chats included when creating a set from a project. */
export const PROJECT_SET_PANES = 6;

/** auto holds the default number. Positive values localize at display time (name preserves creation text for older clients). Zero marks custom names without repeating inference. Missing means legacy. */
/**
 * copy describes a duplicate. Apply the localized copy marker to base depth times at display time. Keep creation text in name for older clients.
 * Numeric base is the original auto number. String base preserves a custom name verbatim. Depth counts copies starting at one.
 * Duplicating a copy increments only depth. Manual renaming clears copy.
 */
export interface PaneSet { id: string; name: string; layout: SavedLayout; manual?: boolean; auto?: number; copy?: { base: number | string; depth: number } }
interface Store { v: 1; sets: PaneSet[]; activeId: string; lastId: string | null }
/** name indicates rename only, list indicates additions, removals or reordering, active indicates a switch. */
export type SetsChange = 'name' | 'list' | 'active';
export interface SetBrief { id: string; /** One-based */ number: number; name: string; current: boolean }
/** app.ts supplies UI callbacks to avoid importing panes.ts cyclically. holdPaneViews records positions before detaching and forgetPaneView clears them on discard. */
export interface PaneSetsOps {
  focusCurrentPane(): void;
  holdPaneViews(list: readonly Pane[]): void;
  forgetPaneView(pane: Pane): PaneScrollMemory | undefined;
  restorePaneView(pane: Pane, saved: PaneScrollMemory): void;
}

let store: Store | null = null;
let lastCache: string | null = null;
let ack = new PaneSetsAck();
interface Startup {
  initial: readonly PaneSet[];
  drawn: { setId: string; base?: string } | null;
  legacy: Pick<Store, 'activeId' | 'lastId'>[];
  candidate: string | null;
  previous: string | null;
  shape: string | null;
  switched: boolean;
  chosen: string | null;
}
let startup: Startup | null = null;
/** Keep only the latest sidebar selection before the initial list arrives. */
export let openingPick: { selected?: { pane: Pane; before: Pane['sessionId']; run: () => void } } | null = null;
let ops: PaneSetsOps | null = null;
/** initPaneSets installs backend sync and returns cleanup. A failed backend read leaves sync disabled after start, using only cache. */
let sync: PaneSetsSync | null = null;
/** paneSetsSynced resolves true when initial sync applies authoritative data, false on failure or without sync. */
let synced: Promise<boolean> = Promise.resolve(false);
/** Save confirmations awaiting initial sync (synced). Invoke and clear all on completion. */
const syncWaiters = new Set<() => void>();
const listeners = new Set<(change: SetsChange) => void>();
/** Detached panes by set. Only sets in chatOrder retain chat panes. Others retain terminals alone. */
const stashes = new Map<string, Pane[]>();
/** Preserve reading positions by set and pane even after capacity eviction. */
const evictedScrolls = new Map<string, Map<string, PaneScrollMemory>>();
type DragSource = { setId: string; paneId: string };
interface Placement { mode: EmptyPaneOpen; paneId?: string; movedFrom?: DragSource }
/**
 * Unacknowledged placeInSet additions to hidden sets, keyed by set ID then chat ID with placement mode as value.
 * If the backend layout wins, applyMerged restores each dropped pane every time, even after switching to that set.
 * Clear on writeAck, user or AI closure (removePaneOfSet when hidden, absent onscreen or from outgoing layout when active), set removal, chat deletion or disposal.
 */
const placed = new Map<string, Map<string, Placement>>();
/** Sets retaining chat panes in departure order, newest last. */
const chatOrder: string[] = [];
/** In-memory departure order, newest last. After restart treat store.lastId as most recent if empty. */
const visits: string[] = [];
/**
 * Record canonical currentLayout immediately after startup, switching or reattachment. A match means this window made no layout edits.
 * Avoid overwriting a saved layout, possibly from the backend, with stale live state. Treat null as changed for compatibility.
 */
let liveBase: string | null = null;
/** Canonical baseline excluding focus to detect focus-only changes and keep them local. */
let liveShape: string | null = null;
/** If pending startup panes prevent a baseline, unsubscribe after recording it on first application and clear this handle. initPaneSets cleanup also unsubscribes. */
let stopBaseWait: (() => void) | null = null;
/** Total retained chat pane limit, about one and a half 16-pane sets, accounting for DOM and history memory. */
const STASHED_CHAT_PANES_MAX = 24;

function emit(change: SetsChange) {
  for (const listener of [...listeners]) listener(change);
}

/** Subscribe to set list changes and return an unsubscribe function. */
export function onSetsChange(listener: (change: SetsChange) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Names and numbers

/**
 * For copies, apply the localized copy marker depth times to base, translating default numbers in the current locale.
 * Localize default names (auto) at display time and preserve custom names as stored.
 */
function visibleName(set: Pick<PaneSet, 'name' | 'auto' | 'copy'>): string {
  if (set.copy) {
    let text = typeof set.copy.base === 'number' ? panesText('panes.sets.defaultName', { n: set.copy.base }) : set.copy.base;
    for (let i = 0; i < set.copy.depth; i += 1) text = panesText('panes.sets.copyName', { name: text });
    return cleanName(text);
  }
  return set.auto ? panesText('panes.sets.defaultName', { n: set.auto }) : set.name;
}

/** Limit copy depth equally on creation and read. PANE_SET_NAME_MAX truncation makes deeper names identical. */
const COPY_DEPTH_MAX = 20;

/** Accept saved copy only with a positive safe integer or nonempty name as base and integer depth from 1 through COPY_DEPTH_MAX. Otherwise return undefined. */
function readCopy(value: unknown): PaneSet['copy'] {
  if (!value || typeof value !== 'object') return undefined;
  const entry = value as { base?: unknown; depth?: unknown };
  const depth = entry.depth;
  if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 1 || depth > COPY_DEPTH_MAX) return undefined;
  if (typeof entry.base === 'number') return Number.isSafeInteger(entry.base) && entry.base >= 1 ? { base: entry.base, depth } : undefined;
  const base = cleanName(entry.base);
  return base ? { base, depth } : undefined;
}

/** Next unused default number by displayed name and its current localized text. */
function defaultName(sets: readonly PaneSet[]): { auto: number; name: string } {
  const used = new Set(sets.map(visibleName));
  let n = sets.length + 1;
  while (used.has(panesText('panes.sets.defaultName', { n }))) n += 1;
  return { auto: n, name: panesText('panes.sets.defaultName', { n }) };
}

function newSetId(): string {
  return `set-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

const findSet = (id: string): PaneSet | undefined => store?.sets.find(set => set.id === id);
const indexOfSet = (id: string): number => store?.sets.findIndex(set => set.id === id) ?? -1;

// Reading and writing

/** Parse up to limit sets from cache, legacy data or backend records using UI rules. Skip malformed entries and duplicate IDs. */
function readSets(items: readonly unknown[], limit = PANE_SETS_MAX, pruned?: Set<string>): PaneSet[] {
  const sets: PaneSet[] = [];
  const held = new Set<string>();
  for (const item of items.slice(0, limit)) {
    const entry = item as { id?: unknown; name?: unknown; layout?: unknown; manual?: unknown; auto?: unknown; copy?: unknown } | null;
    if (!entry || typeof entry.id !== 'string' || !entry.id || sets.some(set => set.id === entry.id)) continue;
    let layout = parseLayout(JSON.stringify(entry.layout ?? null));
    if (!layout) continue;
    if (sets.length) {
      const unique = pruneLayout(layout, id => held.has(id), true) as SavedLayout | null;
      if (unique) {
        pruned?.add(entry.id);
        layout = unique;
      }
    }
    for (const key of layoutSessions(layout)) held.add(key);
    const stored = cleanName(entry.name);
    if (!stored) { const made = defaultName(sets); sets.push({ id: entry.id, name: made.name, auto: made.auto, layout }); continue; }
    const saved = typeof entry.auto === 'number' && Number.isSafeInteger(entry.auto) && entry.auto >= 0 ? entry.auto : undefined;
    const set: PaneSet = { id: entry.id, name: stored, auto: saved ?? legacyAuto(stored) ?? 0, layout };
    // Keep only validated copy metadata and preserve stored auto. Never infer copy for older data.
    if (entry.manual === true) set.manual = true;
    const copy = readCopy(entry.copy);
    if (copy) set.copy = copy;
    sets.push(set);
  }
  return sets;
}

/** Parse raw storage into a list or return null on failure. */
function parseStore(raw: string | null, limit = PANE_SETS_MAX, paired?: PaneSetsAck): Store | null {
  try {
    const value = JSON.parse(raw ?? 'null') as { v?: unknown; sets?: unknown; ack?: unknown; activeId?: unknown; lastId?: unknown } | null;
    if (!value || typeof value !== 'object' || value.v !== 1 || !Array.isArray(value.sets)) return null;
    const sets = readSets(value.sets, limit);
    if (!sets.length) return null;
    const activeId = typeof value.activeId === 'string' && sets.some(set => set.id === value.activeId) ? value.activeId : '';
    const lastId = typeof value.lastId === 'string' && value.lastId !== activeId && sets.some(set => set.id === value.lastId) ? value.lastId : null;
    if (paired && sets.length === value.sets.length) readAck(value.ack, paired, sets);
    return { v: 1, sets, activeId, lastId };
  } catch { return null; }
}

/** Preserve raw data under '<base key>.<name>' with host suffix rules. Never overwrite or delete preserved keys. */
function keepRaw(name: 'unreadable', raw: string): void {
  const key = hostScoped(`${STORAGE_KEY}.${name}`);
  try { if (localStorage.getItem(key) === null) localStorage.setItem(key, raw); } catch { /* Preservation requires writable storage. */ }
}

function readStore(): { cached: Store | null; chosen: string | null } {
  ack = new PaneSetsAck();
  let raw: string | null = null;
  try { raw = localStorage.getItem(hostScoped(STORAGE_KEY)); } catch { return { cached: null, chosen: null }; }
  lastCache = raw;
  const read = parseStore(raw, PANE_SETS_MAX + 1, ack);
  // Back up unreadable raw data separately before a new list or default set can overwrite it.
  if (!read && raw !== null) keepRaw('unreadable', raw);
  const key = hostScoped(PANE_SET_LAST_CHOSEN_KEY);
  let chosen: string | null = null;
  try {
    chosen = localStorage.getItem(key);
    if (chosen === null && read?.activeId) {
      chosen = read.activeId;
      localStorage.setItem(key, chosen);
    }
  } catch { /* Use the previously read list if storage is unavailable. */ }
  return { cached: read, chosen };
}

/** Preserve sets exceeding nine entries or size limits in host-scoped lair-next.paneSets.v1.overflow. Replace matching IDs or append, skip writes and notices if unchanged and use a separate timestamp key if existing data is unreadable. */
function keepOverflow(sets: readonly PaneSetRecord[], reason: 'overflow' | 'duplicate' = 'overflow'): void {
  const key = hostScoped(`${STORAGE_KEY}.overflow`);
  try {
    let kept: unknown[] = [];
    let target = key;
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      try { const value: unknown = JSON.parse(raw); if (Array.isArray(value)) kept = value; else target = `${key}.${Date.now()}`; } catch { target = `${key}.${Date.now()}`; }
    }
    const next = [...kept];
    let changed = 0;
    for (const set of sets) {
      const index = next.findIndex(item => (item as { id?: unknown } | null)?.id === set.id);
      if (index < 0) { next.push(set); changed += 1; continue; }
      if (JSON.stringify(next[index]) !== JSON.stringify(set)) { next[index] = set; changed += 1; }
    }
    if (!changed) return;
    localStorage.setItem(target, JSON.stringify(next));
    toast(reason === 'duplicate' ? panesText('panes.sets.duplicateKept', { n: changed }) : panesText('panes.sets.overflowKept', { max: PANE_SETS_MAX, n: changed }), 6000);
  } catch { /* Preservation requires writable storage. */ }
}

/** Read acknowledgments only from the list's own raw data. Standalone .ack keys lack writer identity. */
function readAck(raw: unknown, paired: PaneSetsAck, local: readonly PaneSet[]): void {
  const value = raw as { order?: unknown; sets?: unknown; removed?: unknown; renamed?: unknown; deleted?: unknown } | null;
  if (!value || !Array.isArray(value.order) || !value.order.every(id => typeof id === 'string')
    || !Array.isArray(value.sets) || !Array.isArray(value.removed)) return;
  const records = readSets(value.sets, PANE_SETS_IMPORT_MAX);
  const rawSets = value.sets;
  if (records.length !== rawSets.length || records.some((record, i) => canon(record) !== canon(rawSets[i]))) return;
  if (Array.isArray(value.renamed)) for (const id of value.renamed) if (local.some(set => set.id === id)) paired.renamed.add(id);
  if (Array.isArray(value.deleted)) for (const pair of value.deleted) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' && !local.some(set => set.id === pair[0])) paired.deleted.set(pair[0], pair[1]);
  }
  paired.order = value.order;
  for (const record of records) paired.confirm(record);
  for (const id of value.removed) {
    if (typeof id === 'string' && paired.sets.has(id) && !local.some(set => set.id === id)) paired.removed.add(id);
  }
}

function writeAck(): void {
  // Stop protecting a chat pane once present in ack, the canonical backend record.
  for (const [setId, ids] of placed) {
    const key = ack.sets.get(setId)?.key;
    if (key !== undefined) for (const sessionId of ids.keys()) if (key.includes(`"sessionId":${JSON.stringify(sessionId)}`)) ids.delete(sessionId);
    if (!ids.size) placed.delete(setId);
  }
  writeCache();
}

/** Write only to localStorage. Ignore failures silently since only set persistence is affected. */
function writeCache() {
  if (!store) return;
  // Recompute back/forward availability when another layout changes through pane closure, set deletion or sync. Initial queries are independent of this cache.
  if (heldMemo && !heldFresh(heldMemo)) { heldMemo = null; invalidateNav(); }
  try {
    const raw = JSON.stringify({ v: 1, sets: store.sets, ack });
    if (raw === lastCache) return;
    localStorage.setItem(hostScoped(STORAGE_KEY), raw);
    lastCache = raw;
  } catch { /* Without writable storage the next launch starts with only the current set. */ }
}

/** Cache and signal backend changes. Send only changed sets after a short delay. */
function writeStore() {
  writeCache();
  peekPane?.peek.updateAction();
  sync?.touch();
}

/** An automatic empty default has a default name, no copy marker and one empty pane without chat or terminal. Skip uploading during legacy merge and discard if authoritative data exists. */
function isBlankAuto(set: PaneSetRecord): boolean {
  const layout = set.layout as SavedLayout;
  const ids = leaves(layout.tree);
  const entry: SavedLayout['panes'][string] | undefined = ids.length === 1 ? layout.panes[ids[0]] : undefined;
  return Boolean(set.auto && set.auto >= 1) && !set.copy && entry !== undefined && !entry.sessionId && !entry.terminal;
}

/**
 * Redirect last set, stashed panes, retention order and visit history from one ID to another without changing activeId or the list.
 * Keep existing destination stash or list positions and remove only source entries, leaving source stashed panes intact.
 * Move stashed panes only with moveStash to avoid attaching potentially different content to the destination.
 */
function moveSetRefs(from: string, to: string, moveStash: boolean): void {
  const current = store;
  if (!current) return;
  if (current.lastId === from) current.lastId = to;
  for (const pair of startup?.legacy ?? []) {
    if (pair.activeId === from) pair.activeId = to;
    if (pair.lastId === from) pair.lastId = to;
  }
  if (startup?.previous === from) startup.previous = to;
  if (startup?.candidate === from) startup.candidate = to;
  if (startup?.chosen === from) startup.chosen = to;
  if (ack.renamed.delete(from)) ack.renamed.add(to);
  const key = hostScoped(PANE_SET_LAST_CHOSEN_KEY);
  try {
    if (localStorage.getItem(key) === from) localStorage.setItem(key, to);
  } catch { /* Redirect window-local references. */ }
  const held = moveStash ? stashes.get(from) : undefined;
  if (held && !stashes.has(to)) { stashes.delete(from); stashes.set(to, held); }
  const scrolled = moveStash ? evictedScrolls.get(from) : undefined;
  if (scrolled && !evictedScrolls.has(to)) { evictedScrolls.delete(from); evictedScrolls.set(to, scrolled); }
  for (const list of [chatOrder, visits]) {
    const at = list.indexOf(from);
    if (at < 0) continue;
    if (list.includes(to)) list.splice(at, 1); else list[at] = to;
  }
}

/** Redirect a noncurrent duplicate about to leave the list to its backend ID. Leave stashed panes behind and rebuild from saved layout on reopening. */
function redirectSetRefs(from: string, to: string): void {
  const previous = store?.lastId;
  moveSetRefs(from, to, false);
  if (store?.lastId !== previous) saveWindowMark();
}

/**
 * When the backend identifies the current set, rekey it along with active and last IDs, stashed panes and visit history.
 * Replace any old local copy of the backend ID in place with the current set. The caller first preserves differing content.
 */
function adoptSetId(localId: string, backendId: string): void {
  const current = store;
  const set = current?.sets.find(item => item.id === localId);
  if (!current || !set) return;
  current.sets = current.sets.filter(item => item.id !== backendId);
  set.id = backendId;
  if (current.activeId === localId) current.activeId = backendId;
  moveSetRefs(localId, backendId, true);
  // Keep navigation history when only the ID changes. Skip it for duplicates removed via redirectSetRefs because layouts differ.
  if (current.lastId === current.activeId) current.lastId = null;
  renameNavSet(localId, backendId);
  saveWindowMark();
}

function blankLayout(): SavedLayout {
  const id = newPaneId();
  return { v: 1, tree: createLeaf(id), focusedPaneId: id, panes: { [id]: { sessionId: null } } };
}

/** Build a layout from chat IDs or one new chat pane if empty. */
function layoutFor(sessions: readonly string[] = []): SavedLayout {
  const unique = [...new Set(sessions)].filter(id => !paneShowing(id) && !heldInOtherSet(id)).slice(0, PROJECT_SET_PANES);
  if (!unique.length) return blankLayout();
  const ids = unique.map(() => newPaneId());
  const panes: SavedLayout['panes'] = {};
  ids.forEach((id, index) => { panes[id] = { sessionId: unique[index] }; });
  return { v: 1, tree: autoPaneTree(ids), focusedPaneId: ids[0], panes };
}

/** Carry the list and window restore data read during pane rendering through initial sync. */
let startRead: { legacy: Pick<Store, 'activeId' | 'lastId'> | null; cached: Store | null; chosen: string | null; restore: SavedLayout | null; foreign: boolean; stale: boolean } | null = null;

/** Reuse layout hashes by object identity to avoid rebuilding canonical text on every save. */
let hashed: { layout: SavedLayout; value: string } | null = null;

/** Hexadecimal 32-bit FNV-1a hash of canonical text for detecting stale v2 data. */
function layoutHash(layout: SavedLayout): string {
  if (hashed?.layout === layout) return hashed.value;
  const text = canon(layout);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  const value = (h >>> 0).toString(16);
  hashed = { layout, value };
  return value;
}

/** Current set ID and hash of its saved layout as known to this window. Store both in v2 during deferred saves only. */
function activeSetMark(): { setId: string; base?: string } | null {
  if (!store) return null;
  if (startup && !startup.switched && !sync?.isOnline()) {
    const shown = currentLayout();
    if (!shown || (startup.shape !== null && canon({ ...shown, focusedPaneId: '' }) === startup.shape)) return null;
    startup.shape = null;
    if (startup.drawn) return startup.drawn;
  }
  const setId = store.activeId;
  const confirmed = ack.sets.get(setId)?.record;
  return confirmed ? { setId, base: layoutHash(confirmed.layout as SavedLayout) } : { setId };
}

/** An ID remap alone must not record the visible layout as a set edit. */
function saveWindowMark(): void {
  const layout = currentLayout();
  const mark = activeSetMark();
  if (layout && mark && !awaitingFirstState()) saveLayout(layout.tree, layout.focusedPaneId, layout.panes, mark.setId, mark.base);
}

/**
 * Before restorePanes creates panes, choose a layout from v2 live data. Use live on first launch without a list. A listed live.setId owns startup.
 * Keep live if live.base matches the saved hash or layouts match, indicating no subsequent set change. Otherwise another edit made live stale. Mark stale and return the saved layout.
 * For legacy or unknown sets (foreign), build panes directly from the current saved layout too. initPaneSets reuses the list.
 */
export function startLayout(live: SavedLayout | null): SavedLayout | null {
  const { cached: read, chosen } = readStore();
  const ownerSet = read && live?.setId ? read.sets.find(set => set.id === live?.setId) : undefined;
  const foreign = Boolean(read) && !ownerSet;
  let stale = false;
  if (read && ownerSet && live) {
    const held = otherSetSessions(read.sets, ownerSet.id);
    live = (pruneLayout(live, id => held.has(id), true) as SavedLayout | null) ?? live;
    const { setId: _setId, lastId: _lastId, base: _base, ...bare } = live;
    const base = ack.sets.get(ownerSet.id)?.record.layout as SavedLayout | undefined;
    const edited = base && live.base === layoutHash(base) && !sameBesidesFocus(base, bare);
    const same = live.base === undefined ? sameBesidesFocus(ownerSet.layout, bare) : canon(bare) === canon(ownerSet.layout);
    stale = !same && !(base ? edited : live.base === layoutHash(ownerSet.layout));
  }
  const legacy = read?.lastId ? { activeId: read.activeId, lastId: read.lastId } : null;
  if (read) {
    read.activeId = ownerSet?.id ?? read.sets.find(set => set.id === chosen)?.id ?? read.sets[0].id;
    const previous = live?.lastId === undefined && read.activeId === legacy?.activeId ? legacy.lastId : live?.lastId;
    read.lastId = previous && previous !== read.activeId && read.sets.some(set => set.id === previous) ? previous : null;
  }
  startRead = { cached: read, chosen, legacy, restore: structuredClone(live), foreign, stale };
  if (!read && !live && chosen) return blankLayout();
  if (!read || (!foreign && !stale)) return live;
  const resting = (ownerSet && stale ? ownerSet : read.sets.find(set => set.id === read.activeId)) ?? read.sets[0];
  // Clone the layout because pane creation reuses the tree and must avoid sharing it with the list.
  return structuredClone(resting.layout);
}

/**
 * Run once after restorePanes at launch. If no list exists, create the first set from the current layout. Register a handler to record it on window shutdown.
 * Return cleanup to unregister it.
 */
export function initPaneSets(next: PaneSetsOps): () => void {
  ops = next;
  // Reuse the list and startup set read by startLayout before pane creation to avoid reading v2 and the list twice. Otherwise read only the list and leave startup ownership unknown.
  const start = startRead;
  startRead = null;
  const { cached: read, chosen } = start ?? readStore();
  const first = defaultName([]);
  const initialLayout = currentLayout();
  const usedCache = Boolean(start?.foreign || start?.stale);
  const cachedOwner = read?.sets.find(set => set.id === read.activeId);
  startup = {
    initial: read?.sets.map(set => ({ ...set })) ?? [],
    legacy: start?.legacy ? [start.legacy] : [],
    drawn: cachedOwner && (usedCache || (start?.restore?.setId === cachedOwner.id && start.restore.base === undefined))
      ? { setId: cachedOwner.id, base: layoutHash(cachedOwner.layout) }
      : start?.restore?.setId ? { setId: start.restore.setId, base: start.restore.base } : null,
    candidate: start?.restore?.setId ?? null,
    previous: start?.restore?.lastId === undefined ? read?.lastId ?? null : start.restore.lastId,
    shape: initialLayout && canon({ ...initialLayout, focusedPaneId: '' }),
    switched: false,
    chosen,
  };
  if (!start && read) read.activeId = read.sets.find(set => set.id === chosen)?.id ?? read.sets[0].id;
  store = read ?? { v: 1, sets: [{ id: newSetId(), name: first.name, auto: first.auto, layout: initialLayout ?? blankLayout() }], activeId: '', lastId: start?.restore?.lastId ?? null };
  if (!read) {
    store.activeId = store.sets[0].id;
    if (store.lastId === store.activeId) store.lastId = null;
    if (!startup.candidate && !chosen) writeStore();
  }
  // First record a separately restored visible layout if it differs from the saved current set, as on shutdown. Panes awaiting initial state leave the baseline unknown.
  // Foreign or stale v2 already displays the saved layout, leaving nothing to write.
  const shown = usedCache ? null : liveChanged();
  const resting = findSet(store.activeId);
  if (usedCache && !awaitingFirstState()) markLiveBase();
  if (shown && resting && canon(shown) !== canon(resting.layout)) resting.layout = shown;
  if (shown) markLiveBase();
  else if (currentLayout() && awaitingFirstState()) {
    // If startup panes await state, record the missing baseline once on first automatic assignment and unsubscribe. Automatic assignment is no user edit.
    stopBaseWait = onStateAccepted(() => {
      if (awaitingFirstState()) return;
      stopBaseWait?.();
      stopBaseWait = null;
      markLiveBase();
      if (startup && startup.shape !== null && initialLayout && canon(initialLayout.tree) === canon(app.tree)) startup.shape = liveShape;
    });
  }
  window.addEventListener('pagehide', flushPaneSets);
  linkPreviousSet(() => store?.lastId ?? null);
  measured = undefined;
  linkPaneSets({ resizeAuto, markManual, isManualSet, reservedIds, claimTerminal: claimEngineTerminal, revealInOtherSet, heldInOtherSet, currentSetId, activeSetMark, layoutSaved: saveLiveLayout, closeChild: id => sync?.closeChild(currentSetId(), id) });
  if (!startup.candidate && !chosen && !start?.restore) flushLayoutSave();
  emit('list');
  startSync(read ? startup.initial : null, start?.restore ?? null, usedCache);
  return () => {
    window.removeEventListener('pagehide', flushPaneSets);
    linkPaneSets(null);
    linkPreviousSet(null);
    ops = null;
    stopBaseWait?.();
    stopBaseWait = null;
    sync?.dispose();
    openingPick = null;
    sync = null;
    startup = null;
    placed.clear();
  };
}

/**
 * Start backend sync with cache-only fallback on missing bridge or failed request. Merge initial cached sets once as legacy data from this window.
 * Skip uploading automatically created empty defaults during merge.
 */
function startSync(initial: readonly PaneSet[] | null, restore: SavedLayout | null, usedCache: boolean): void {
  const bridge = window.lair;
  // Without backend access there is no authoritative confirmation. Clear pending startup to avoid blocking shutdown and layout saves forever.
  if (!bridge?.request || !bridge.onChanged || !startup) { startup = null; return; }
  const initialId = store?.activeId;
  const provisional = initial === null;
  const opening = startup;
  openingPick = {};
  const drawn = opening.drawn;
  const changedSinceStart = (layout: SavedLayout): boolean => canon({ ...layout, focusedPaneId: '' }) !== opening.shape;
  const candidateIn = (records: readonly PaneSetRecord[]): string | null => {
    const shown = currentLayout();
    if (opening.switched || (initialId && ack.renamed.has(initialId)) || !shown || changedSinceStart(shown)) return null;
    return records.find(set => set.id === opening.candidate)?.id ?? records.find(set => set.id === opening.chosen)?.id ?? records[0]?.id ?? null;
  };
  let provisionalOwner: string | null = null;
  const created = createPaneSetsSync({
    request: request => {
      if (request.kind !== 'pane-sets-save' || !request.upsert) return bridge.request(request);
      // Send only pane IDs to skip during backfill for this save. Omit temporary chat IDs and drafts.
      const upsert = request.upsert.map(record => {
        const held = record.id === store?.activeId ? app.panes : stashes.get(record.id);
        const occupied = held?.filter(reservedPane).map(pane => pane.id);
        const grid = (record.id === store?.activeId || 'resetAuto' in record.layout) && currentGrid();
        // For known panes send an empty list even without drafts so the backend clears empty-pane concessions.
        if (!grid && !occupied) return record;
        return { ...record, layout: { ...record.layout, ...(grid && { grid }), ...(occupied && { occupied }) } };
      });
      return bridge.request({ ...request, upsert });
    },
    local: () => store?.sets ?? [],
    activeId: () => store?.activeId ?? '',
    normalize: record => readSets([record])[0] ?? null,
    disposable: isBlankAuto,
    identity: setIdentity,
    adopt: adoptSetId,
    newId: newSetId,
    redirect: redirectSetRefs,
    holdsTerminals: id => (stashes.get(id) ?? []).some(pane => pane.terminal),
    apply: applyMerged,
    notifyList: () => emit('list'),
    finishMerge,
    liveLayout: liveShapeChanged,
    ack,
    prepareStart(records) {
      if (!initialId || opening.switched || store?.activeId !== initialId) return null;
      const temporary = findSet(initialId);
      if (!temporary) return null;
      const candidate = records.find(record => record.id === opening.candidate);
      const shown = currentLayout();
      const untouched = shown && !changedSinceStart(shown) && !ack.renamed.has(initialId);
      const orphan = !candidate && restore?.setId ? readSets([{ ...(findSet(restore.setId) ?? defaultName([])), id: restore.setId, layout: restore }])[0] : null;
      const keep = orphan && !isBlankAuto(orphan) ? orphan : null;
      if (!provisional) return keep;
      if (!opening.candidate && !opening.chosen && !isBlankAuto(temporary)) return keep;
      if (!untouched && (!candidate || candidate.id !== restore?.setId)) return keep;
      const owner = candidate ?? records.find(record => record.id === candidateIn(records));
      if (!owner || !readSets([owner]).length) return keep;
      // Keep deleted restore IDs' contents outside the list and never upload provisional sets as new sets.
      provisionalOwner = owner.id;
      adoptSetId(initialId, owner.id);
      return keep;
    },
    startingSet(records) {
      // Initial merging may itself change temporary panes. Immediately beforehand discard selections for panes users closed or changed.
      const pick = openingPick?.selected;
      if (openingPick && pick && (pick.pane !== focusedPane() || pick.pane.sessionId !== pick.before)) openingPick.selected = undefined;
      const id = candidateIn(records);
      const legacy = opening.legacy.find(pair => pair.activeId === id);
      if (restore?.lastId === undefined) opening.previous = legacy?.lastId ?? null;
      return id;
    },
    switchedSinceStart: () => opening.switched,
    unconfirmedLayout(record, mine, hasBase) {
      if (record.id === provisionalOwner && record.id !== restore?.setId) return { layout: record.layout, matches: false };
      if (drawn?.setId === record.id && store?.activeId === record.id) {
        const local = !awaitingFirstState() && currentLayout();
        if (local && changedSinceStart(local)) return { layout: local, matches: drawn.base === layoutHash(record.layout as SavedLayout) };
      }
      if (!restore || restore.setId !== record.id || (hasBase && !usedCache)) return null;
      const { setId, lastId, base, ...restored } = restore;
      const matches = base !== undefined && base === layoutHash(record.layout as SavedLayout);
      if (hasBase && !(matches && !sameBesidesFocus(restored, record.layout as SavedLayout))) return null;
      return { layout: usedCache ? restored : mine.layout, matches };
    },
    reloadActive,
    keep: keepOverflow,
    max: PANE_SETS_MAX,
    saveAck: writeAck,
    pruned: forgetPruned,
    // Panes omitted for capacity during successful saves were not lost to conflicts. Never resend them.
    accepted: (id, sent, saved) => {
      const ids = placed.get(id);
      if (!ids) return;
      const kept = new Set(layoutSessions(saved?.layout));
      for (const key of layoutSessions(JSON.parse(sent).layout)) {
        if (kept.has(key) || !ids.get(key)?.movedFrom) ids.delete(key);
      }
      if (!ids.size) placed.delete(id);
    },
    // Only set saves emit the pane-sets scope (src/shared/change-stamp.ts). Ignore other notifications. Older hosts omit this scope and rely on cache.
    // Remote windows and web clients miss notifications during disconnects. Reread once on transition to connected to avoid stale layouts and obsolete rev values in AI set reads.
    onChanged: listener => {
      // Use unscoped recovery notifications ([null] after reconnect, backend readiness or canceled shutdown) only while waiting after failed initial sync. Ignore when online.
      const stopChanged = bridge.onChanged((sessionId, _change, scope) => { if (sessionId !== undefined) return; if (scope === 'pane-sets') listener(); else if (scope === undefined) listener(true); });
      let phase: string | null = null;
      const stopConnection = bridge.remote.onConnection(state => {
        const back = phase !== null && phase !== 'connected' && state.phase === 'connected';
        phase = state.phase;
        // Before protocol 32 only this window holds the list. Keep waiting through transient read failures.
        if (openingPick && state.phase === 'connected' && state.hostProtocol !== undefined && state.hostProtocol < 32) {
          const pick = openingPick.selected;
          openingPick = null;
          if (pick && pick.pane === focusedPane() && pick.pane.sessionId === pick.before) pick.run();
        }
        if (back) listener();
      });
      return () => { stopChanged(); stopConnection(); };
    },
  });
  sync = created;
  // Only discard a startup set created without a cache during initial merge. Keep cached empty sets users left.
  synced = created.start(importSources(initial ?? []), initial === null ? store?.activeId ?? null : null).then(() => {
    if (!created.isOnline()) return false;
    if (sync === created) {
      startup = null;
      if (store && currentGrid()) created.resizeAuto(store.activeId);
    }
    opening.initial = [];
    opening.shape = null;
    return true;
  }, () => false).finally(() => {
    restore = null;
    for (const waiter of syncWaiters) waiter();
    syncWaiters.clear();
    if (sync === created && openingPick) {
      const pick = openingPick.selected;
      openingPick = null;
      if (created.isOnline()) pick?.run();
    }
  });
}

/**
 * Merge each legacy source once with markers in this window's storage. Read the local startup list and, in connected desktop windows, the default session's
 * raw lair-next.paneSets.v1@<host ID> via the main process, left behind by the session migration in 0.21.0. Never delete old keys.
 */
function importSources(initial: readonly PaneSet[]): PaneSetsImportSource[] {
  const markKey = (name: string): string => hostScoped(`${STORAGE_KEY}.${name}`);
  // An unreadable marker proves no merge. Skip merging anyway to prevent repeated merges when storage cannot record markers.
  const marked = (name: string): boolean => { try { return localStorage.getItem(markKey(name)) !== null; } catch { return true; } };
  const mark = (name: string): void => { try { localStorage.setItem(markKey(name), '1'); } catch { /* If marking fails, another merge attempt still skips matching IDs. */ } };
  const sources: PaneSetsImportSource[] = [];
  // Update startup sets from the current list, including edits and excluding deletions made during delayed initial sync.
  // Use the visible layout for the active set because onscreen changes bypass the list before sync.
  if (!marked('imported')) {
    sources.push({
      load: async () => {
        const now = new Map((store?.sets ?? []).map(set => [set.id, set]));
        const live = liveShapeChanged();
        return initial.flatMap(set => {
          const listed = now.get(set.id);
          if (!listed || ack.sets.has(set.id)) return [];
          const current = live && set.id === store?.activeId ? { ...listed, layout: live } : listed;
          return isBlankAuto(current) ? [] : [current];
        });
      },
      done: () => mark('imported'),
    });
  }
  const legacy = window.lair?.paneSetsLegacy;
  if (legacy && !marked('importedLegacy')) {
    sources.push({
      async load() {
        const got = await legacy().catch(() => null);
        if (!got?.ok) return null;
        if (got.raw === null) return [];
        const parsed = parseStore(got.raw, PANE_SETS_IMPORT_MAX);
        if (!parsed) { keepRaw('unreadable', got.raw); return []; }
        // Avoid duplicate records on reread after a failed merge request.
        const seen = startup?.legacy.some(item => item.lastId === parsed.lastId && item.activeId === parsed.activeId);
        if (startup && parsed.lastId && !seen) startup.legacy.push({ activeId: parsed.activeId, lastId: parsed.lastId });
        const key = hostScoped(PANE_SET_LAST_CHOSEN_KEY);
        try {
          if (parsed.activeId && localStorage.getItem(key) === null) {
            localStorage.setItem(key, parsed.activeId);
            if (startup && !startup.switched) startup.chosen ??= parsed.activeId;
          }
        } catch { /* Continue importing. */ }
        return parsed.sets.filter(set => !isBlankAuto(set));
      },
      done: () => mark('importedLegacy'),
    });
  }
  return sources;
}

/**
 * Apply the synchronized list with the merged active layout. Keep local edits or backend changes as resolved. For backend changes sync then calls reloadActive to update visible panes.
 * Keep stashed panes even for changed inactive layouts. On switching, fitPanes restores only matching chats or terminals.
 * Drop stashed chats for vanished sets but keep terminals. Preserve activeId since the active set must remain listed. Clear lastId if gone.
 * dispose identifies an empty default superseded by authoritative data or the remotely deleted active set. Switch to a neighbor before removal.
 * removedRemotely flags the latter. Prompt for terminals running programs and tell sync to restore the set on cancellation. Skip prompts for empty defaults.
 * Report via sync.settle. Suspend uploads while confirmation is pending. On cancellation upload again as protected, otherwise just clear pending.
 */
function applyMerged(records: PaneSetRecord[]): void {
  const current = store;
  if (!current) return;
  // Sync limits merged sets with one possible extra for a local-only or departing active set. If still missing, append the active set instead of merely changing activeId.
  const pruned = new Set<string>();
  const sets = readSets(records, PANE_SETS_MAX + 1, pruned);
  const active = current.sets.find(set => set.id === current.activeId);
  if (active && !sets.some(set => set.id === active.id)) sets.push(active);
  if (!sets.length) return;
  const present = new Set(sets.map(set => set.id));
  for (const id of evictedScrolls.keys()) if (!present.has(id)) evictedScrolls.delete(id);
  for (const [id, panes] of stashes) {
    if (present.has(id)) continue;
    for (const pane of panes) if (!pane.terminal) drop(pane);
    const terminals = panes.filter(pane => pane.terminal);
    if (terminals.length) stashes.set(id, terminals); else stashes.delete(id);
    forgetChatHolder(id);
  }
  current.sets = sets;
  // If the merge adopts the visible layout, update the live baseline so reverting any subsequent edit after navigation or sync still triggers saving.
  const adopted = sets.find(set => set.id === current.activeId);
  const shownNow = currentLayout();
  if (adopted && shownNow && !awaitingFirstState() && sameBesidesFocus(adopted.layout, shownNow)) markLiveBase();
  if (current.lastId && (current.lastId === current.activeId || !present.has(current.lastId))) current.lastId = null;
  let replaced = keepPlaced();
  // Even when adopting local layout, omit panes duplicated across sets on read. Unassigned chats have no navigation history.
  if (adopted && pruned.has(adopted.id)) reloadActive(adopted.layout);
  for (const set of sets) {
    const held = stashes.get(set.id);
    if (!held || set.id === current.activeId) continue;
    for (const pane of held) {
      const entry = set.layout.panes[pane.id];
      if (entry?.sessionId && !entry.terminal && reservedPane(pane)) {
        set.layout = { ...set.layout, panes: { ...set.layout.panes, [pane.id]: { sessionId: null } } };
        replaced = true;
      }
    }
  }
  if (replaced) sync?.touch();
}

function finishMerge(dispose: string | null, removedRemotely: boolean, startingSet: string | null): void {
  const current = store;
  if (!current) return;
  if (startingSet && (startingSet === current.activeId || switchTo(startingSet, 'automatic'))) {
    const previous = startup?.previous;
    current.lastId = previous && previous !== startingSet && findSet(previous) ? previous : null;
    saveWindowMark();
  }
  if (dispose) {
    // Sync suspends uploads pending confirmation. Call settle to reupload a protected set on cancellation or simply clear pending otherwise.
    const id = dispose;
    void removeSet(id, removedRemotely ? { endTerminals: false } : { confirmed: true, notifyList: false }).then(result => sync?.settle(id, result === 'cancelled')).catch(() => sync?.settle(id, false));
  }
}

/**
 * Restore each missing placeInSet pane once per merge when concurrent edits favor the backend layout. Return true if anything was restored.
 * Modify only in-memory layouts. The caller applyMerged schedules saving and sending once at the end.
 * Protect until acknowledged even after switching to the set. Drop active panes also absent onscreen as locally closed.
 * If visible but missing from the winning backend layout, restore the pane to the set record for the subsequent reloadActive.
 * Stop protecting vanished sets or deleted chats. Repeat restoration after further losses until acknowledged. forgetPruned removes backend-filtered deletions before merging.
 */
function keepPlaced(): boolean {
  if (!placed.size || !store) return false;
  const live = new Set((app.snapshot?.sessions ?? []).map(item => item.id));
  const shown = currentLayout();
  let changed = false;
  let reload = false;
  for (const [setId, ids] of [...placed]) {
    const set = findSet(setId);
    const active = setId === store.activeId;
    const elsewhere = otherSetSessions(store.sets, setId);
    for (const [sessionId, entry] of [...ids]) {
      if (!live.has(sessionId) || elsewhere.has(sessionId)) {
        ids.delete(sessionId);
        continue;
      }
      if (set && Object.values(set.layout.panes).some(pane => !pane.terminal && pane.sessionId === sessionId)) continue;
      const closedHere = active && !Object.values(shown?.panes ?? {}).some(pane => !pane.terminal && pane.sessionId === sessionId);
      if (closedHere) { ids.delete(sessionId); continue; }
      // Restore targeted placements only to their original vacant pane. Never substitute another or new pane.
      if (set && entry.paneId !== undefined && namedPaneFree(set, entry.paneId)) {
        fillPane(set, entry.paneId, sessionId);
        changed = true;
        continue;
      }
      // Placements via new-set are never recorded here. Never create sets during restoration.
      if (set && entry.paneId === undefined && putInLayout(set, sessionId, entry.mode === 'new-set' ? 'grow' : entry.mode) === 'opened') {
        changed = true;
        continue;
      }
      ids.delete(sessionId);
      // If another window fills or removes the target before saving, restore only if the original drag source remains empty.
      if (entry.movedFrom && restoreDroppedSession(entry.movedFrom, sessionId)) {
        changed = true;
        if (active || entry.movedFrom.setId === store.activeId) reload = true;
      }
    }
    if (!ids.size) placed.delete(setId);
  }
  const current = reload && findSet(store.activeId);
  if (current) reloadActive(current.layout);
  return changed;
}

/** Never restore chats filtered as deleted by backend saves in any set. */
function forgetPruned(sessionIds: readonly string[]): void {
  for (const [setId, ids] of [...placed]) {
    for (const id of sessionIds) ids.delete(id);
    if (!ids.size) placed.delete(setId);
  }
}

/** Protect placeInSet additions to inactive sets until backend acknowledgment via keepPlaced. */
function rememberPlaced(setId: string, sessionId: string, mode: EmptyPaneOpen, paneId?: string, movedFrom?: DragSource): void {
  const ids = placed.get(setId) ?? new Map<string, Placement>();
  ids.set(sessionId, { mode, paneId, movedFrom });
  placed.set(setId, ids);
}

/** Avoid IDs from all saved layouts and stashes to prevent collisions after counter resets on restart. state.ts checks live panes separately. */
function reservedIds(): string[] {
  const ids: string[] = [];
  for (const set of store?.sets ?? []) ids.push(...leaves(set.layout.tree));
  for (const panes of stashes.values()) for (const pane of panes) ids.push(pane.id);
  return ids;
}

/** Terminal identity fields shared by pane state and saved layout entries. */
interface TerminalKey { id?: string; sessionId?: string | null; engine?: unknown }

/**
 * Allow only one pane per terminal. Remove and return a stashed terminal matching same from any set.
 * Clear its saved slot only if that pane ID still references the same terminal. Preserve remote reassignments.
 * Two states sharing a shell ID overwrite output handlers and removing either shuts down the shared shell.
 */
function claimStashedTerminal(same: (terminal: TerminalKey) => boolean): Pane | null {
  for (const [setId, panes] of stashes) {
    const found = panes.find(pane => pane.terminal !== undefined && same(pane.terminal));
    if (!found) continue;
    const rest = panes.filter(pane => pane !== found);
    if (rest.length) stashes.set(setId, rest); else stashes.delete(setId);
    const origin = findSet(setId);
    const entry = origin?.layout.panes[found.id]?.terminal;
    if (origin && entry && same(entry)) { origin.layout = { ...origin.layout, panes: { ...origin.layout.panes, [found.id]: { sessionId: null } } }; writeStore(); }
    return found;
  }
  return null;
}

/** Allow an engine terminal chat in only one set at a time. Remove and return its stashed pane. */
function claimEngineTerminal(sessionId: string): Pane | null {
  return claimStashedTerminal(terminal => Boolean(terminal.engine) && terminal.sessionId === sessionId);
}

/** Extract any stashed regular terminal with the same PTY ID to prevent duplicate shell attachments even after pane renumbering. */
function claimTerminalById(terminalId: string): Pane | null {
  return claimStashedTerminal(terminal => !terminal.engine && terminal.id === terminalId);
}

/** The other set whose saved layout holds this shell, or null. */
export function setHoldingShell(terminalId: string): { setId: string; paneId: string } | null {
  for (const set of store?.sets ?? []) {
    if (set.id === store!.activeId) continue;
    const paneId = leaves(set.layout.tree).find(id => {
      const entry = set.layout.panes[id]?.terminal;
      return entry && !entry.engine && entry.id === terminalId;
    });
    if (paneId) return { setId: set.id, paneId };
  }
  return null;
}

/** A missing shell was reopened under a new ID. Move the sets not on screen to it, or returning to one opens yet another shell. */
export function renameHeldShell(from: string, to: string): void {
  for (let found = setHoldingShell(from); found; found = setHoldingShell(from)) {
    const set = findSet(found.setId)!;
    const entry = set.layout.panes[found.paneId]!;
    set.layout = { ...set.layout, panes: { ...set.layout.panes, [found.paneId]: { ...entry, terminal: { ...entry.terminal!, id: to } } } };
    writeStore();
  }
}

/** Shells that sets not on screen still hold in memory, including ones their layout no longer shows. */
export function stashedShells() {
  return [...stashes.values()].flatMap(panes => panes.flatMap(pane => pane.terminal && !pane.terminal.engine ? [pane.terminal] : []));
}

/** Whether a pane that is off screen is still kept by another set, so it is not closed. */
export function paneStashed(pane: Pane): boolean { return [...stashes.values()].some(panes => panes.includes(pane)); }

/** Take a shell out of the sets not on screen without stopping it: leave their stashes and close its saved pane. A sole pane stays, empty. */
export function releaseShell(terminalId: string): void {
  let found = setHoldingShell(terminalId);
  const held = claimTerminalById(terminalId);
  if (held) { unseatTerminal(held); drop(held); }
  for (; found; found = setHoldingShell(terminalId)) {
    const set = findSet(found.setId)!;
    if (removePaneOfSet(set, found.paneId) === 'ok') continue;
    set.layout = { ...set.layout, panes: { ...set.layout.panes, [found.paneId]: { sessionId: null } } };
    writeStore();
  }
}

/** Discard a stashed pane by clearing its reading position in panes.ts and releasing it in state.ts. */
function drop(pane: Pane, endTerminal = false) {
  const saved = ops?.forgetPaneView(pane);
  discardPane(pane, endTerminal);
  return saved;
}

/** Compare layouts excluding focus. Sync adoption and reattachment both ignore other windows' focus. */
function sameBesidesFocus(saved: SavedLayout, live: SavedLayout): boolean {
  return canon({ ...saved, focusedPaneId: live.focusedPaneId }) === canon(live);
}

/** Record the current live baseline immediately after attaching the active set. */
function markLiveBase(): void {
  const layout = currentLayout();
  liveBase = layout ? canon(layout) : null;
  liveShape = layout ? canon({ ...layout, focusedPaneId: '' }) : null;
}

/**
 * Return this window's changed layout or null if unchanged from baseline or unreliable while awaiting initial pane state, matching flushPaneSets.
 * Sync uses this local layout for the active set, falling back to the saved layout on null.
 */
function liveChanged(): SavedLayout | null {
  const layout = currentLayout();
  if (!layout || (liveBase !== null && canon(layout) === liveBase)) return null;
  return awaitingFirstState() ? null : layout;
}

/**
 * Use liveChanged semantics for sync but ignore focus-only changes.
 * Counting focus as an edit caused redundant saves after remote renames and resurrected remotely deleted sets. Persist focus on switch or shutdown via flushPaneSets.
 */
function liveShapeChanged(): SavedLayout | null {
  const layout = liveChanged();
  return layout && liveShape !== null && canon({ ...layout, focusedPaneId: '' }) === liveShape ? null : layout;
}

/** A nonterminal pane without a chat ID that is not a new chat awaits initial state and makes the layout unreliable. */
function awaitingFirstState(): boolean {
  return app.panes.some(pane => !pane.terminal && !pane.showingNew && !pane.sessionId);
}

/**
 * During debounced state.ts flushLayoutSave, record local edits to the active set in the list and send them to the backend.
 * Saving only on switch or shutdown left local changes like AI-added child panes unsynced. Concurrent remote saves then appeared as conflicting edits,
 * letting backend layouts silently displace local panes. Skip before going online because initial merge uses the current layout.
 */
function saveLiveLayout(): void {
  if (!store || !sync?.isOnline() || awaitingFirstState()) return;
  const active = findSet(store.activeId);
  const layout = active ? currentLayout() : null;
  if (!active || !layout) return;
  const key = canon(layout);
  if (key === liveBase) return;
  // Skip focus-only uploads to avoid remote rereads per click and spreading renumbered pane IDs and focus. The caller saves focus in window-specific v2.
  // Leave the baseline intact until the next real change includes focus. flushPaneSets also records focus on switch or shutdown.
  const shape = canon({ ...layout, focusedPaneId: '' });
  if (shape === liveShape) return;
  active.layout = layout;
  liveBase = key;
  liveShape = shape;
  writeStore();
}

/**
 * Protect AI child chats placed in the active set by pane-place.ts openQuietHere until acknowledged. If another window's save wins before upload,
 * keepPlaced restores them during merge just like inactive placeInSet additions. Local closure ends protection.
 */
export function keepPlacedHere(sessionId: string, paneId?: string): void {
  if (store) rememberPlaced(store.activeId, sessionId, 'grow', paneId);
}

/**
 * Save the active layout on switch or shutdown. If unchanged locally, never overwrite newer backend data with stale live state.
 * Keep layouts untouched pending initial pane state (liveChanged returns null). Advance the baseline after writing so subsequent reversions count as changes.
 */
export function flushPaneSets(): void {
  if (!store || (startup && activeSetMark()?.setId !== store.activeId)) return;
  const active = findSet(store.activeId);
  const layout = liveChanged();
  if (active && layout) { active.layout = layout; markLiveBase(); }
  writeCache();
  sync?.flush();
}

/**
 * Reuse a matching pane ID only for the same chat (equivalent null and undefined sessionId, new and temporary chats saved as null) or matching terminal
 * (same ID if stored, same chat ID for engine terminals). Reject stale pane objects when another device changed the chat under that ID.
 */
function sitsIn(pane: Pane, entry: SavedLayout['panes'][string] | undefined): boolean {
  if (!entry) return false;
  const have = pane.terminal;
  const want = entry.terminal;
  if (have || want) {
    if (!have || !want) return false;
    if (want.id && want.id !== have.id) return false;
    // Regular terminals without IDs must match folder and shell.
    if (!want.id && (want.cwd !== have.cwd || want.shellId !== have.shellId)) return false;
    return (want.sessionId ?? null) === (have.sessionId ?? null);
  }
  const shown = pane.showingNew || isTemporarySession(pane.sessionId) ? null : pane.sessionId ?? null;
  if ((entry.sessionId ?? null) !== shown) return false;
  // Temporary chats fit empty slots regardless of destination. emptyPaneOf also excludes them from vacant candidates.
  if (shown !== null || (!pane.showingNew && isTemporarySession(pane.sessionId))) return true;
  // Two empty chat panes must also match new chat destinations, stored only for new chats.
  // Ignore folderless destinations since layoutPanes omits them. Comparing them would discard drafts during remote sync.
  return canon(entry.dest ?? null) === canon(pane.showingNew && pane.dest && !pane.dest.noFolder ? pane.dest : null);
}

/** Detect typed text or a selected budget in a new chat pane to preserve even when another window opens a chat there. */
function holdsDraft(pane: Pane): boolean {
  return pane.showingNew && !pane.terminal && (newChatText(pane).trim() !== '' || app.budgetChoice.has(budgetChoiceKey(pane)));
}

function reservedPane(pane: Pane): boolean {
  return holdsDraft(pane) || (!pane.showingNew && !pane.terminal && isTemporarySession(pane.sessionId));
}

/** Measure the pane area for additions. Fall back to window dimensions if missing or zero because the workspace is hidden or unrendered. */
function gridBox(): { width: number; height: number } {
  const grid = document.querySelector<HTMLElement>('.pane-grid');
  return grid !== null && grid.clientWidth > 0 && grid.clientHeight > 0 ? { width: grid.clientWidth, height: grid.clientHeight } : { width: window.innerWidth, height: window.innerHeight };
}

/**
 * Protect new chat drafts among unmatched panes (rest). If another window or its AI opened a chat or terminal at that ID,
 * move incoming content to a new pane and keep the draft in place. If closed elsewhere or unable to split, discard the pane but pass text to the next new chat.
 * Return the adjusted layout and protected panes in state.ts layoutPanes new chat format. On changed, the caller saves and notifies other windows.
 */
function keepDrafts(layout: SavedLayout, rest: readonly Pane[], manual: boolean): { layout: SavedLayout; kept: Pane[]; changed: boolean } {
  let next = layout;
  const kept: Pane[] = [];
  for (const pane of rest) {
    if (!reservedPane(pane)) continue;
    const order = leaves(next.tree);
    // If the incoming pane is also empty, adopt its changed destination in place. Splitting would cause windows to keep adding panes to each other.
    const incoming = next.panes[pane.id];
    if (order.includes(pane.id) && incoming && !incoming.sessionId && !incoming.terminal) {
      if (incoming.dest) setPaneDest(pane, incoming.dest);
      kept.push(pane);
      continue;
    }
    // On collision with automatic assignment just before saving, preserve this pane and let the backend find another slot.
    if (order.includes(pane.id) && incoming?.sessionId && !incoming.terminal) {
      next = { ...next, panes: { ...next.panes, [pane.id]: { sessionId: null, ...(pane.showingNew && pane.dest && !pane.dest.noFolder ? { dest: pane.dest } : {}) } } };
      kept.push(pane);
      continue;
    }
    const id = !manual && order.includes(pane.id) && order.length < MAX_LEAVES ? newPaneId() : null;
    const tree = id ? growTree(next.tree, id, gridBox(), dividerPx()) : null;
    if (!id || !tree) { carryNewText(pane); continue; }
    const own = { sessionId: null, ...(pane.dest && !pane.dest.noFolder ? { dest: pane.dest } : {}) };
    next = { ...next, tree, panes: { ...next.panes, [id]: next.panes[pane.id] ?? { sessionId: null }, [pane.id]: own }, focusedPaneId: next.focusedPaneId === pane.id ? id : next.focusedPaneId };
    kept.push(pane);
  }
  return { layout: next, kept, changed: next !== layout };
}

/** Partition panes against saved layout. keep contains matching IDs with identical chats or terminals. The caller discards or stashes rest. */
function fitPanes(panes: readonly Pane[], layout: SavedLayout): { keep: Pane[]; rest: Pane[] } {
  const wanted = new Set(leaves(layout.tree));
  const keep = panes.filter(pane => wanted.has(pane.id) && sitsIn(pane, layout.panes[pane.id]));
  return { keep, rest: panes.filter(pane => !keep.includes(pane)) };
}

/**
 * Attach saved layouts on switching or reattachment. Renumber around other sets' stashes and reattach keep. For new terminals, match engine chats by chat ID
 * and regular terminals by terminal ID. Move matches from any stash, clearing the source slot only if still matching. Return newly created panes.
 */
function attachLayout(layout: SavedLayout, keep: Pane[], keepView = false, saved?: ReadonlyMap<string, PaneScrollMemory>): Pane[] {
  const taken = new Set<string>();
  for (const panes of stashes.values()) for (const pane of panes) taken.add(pane.id);
  const unique = withUniqueIds(layout, taken);
  const fresh = attachPanes(unique, keep, keepView, saved?.size ? panes => {
    const ids = leaves(layout.tree);
    const originalIds = new Map(leaves(unique.tree).map((id, i) => [id, ids[i]]));
    const unmatched: Pane[] = [];
    const used = new Set(keep.map(pane => originalIds.get(pane.id)));
    for (const pane of panes) {
      if (pane.terminal || !pane.sessionId) continue;
      const id = originalIds.get(pane.id);
      const scroll = id ? saved.get(id) : undefined;
      if (scroll?.sessionId === pane.sessionId) {
        used.add(id);
        ops?.restorePaneView(pane, scroll);
      } else unmatched.push(pane);
    }
    // After remote renumbering, match by chat ID only for unique matches within the same set.
    for (const pane of unmatched) {
      if (unmatched.some(other => other !== pane && other.sessionId === pane.sessionId)) continue;
      const matches = [...saved].filter(([id, scroll]) => !used.has(id) && scroll.sessionId === pane.sessionId);
      if (matches.length === 1) ops?.restorePaneView(pane, matches[0][1]);
    }
  } : undefined);
  for (const pane of fresh) {
    const terminal = pane.terminal;
    if (!terminal) continue;
    const held = terminal.engine
      ? terminal.sessionId ? claimEngineTerminal(terminal.sessionId) : null
      : terminal.id ? claimTerminalById(terminal.id) : null;
    if (held) adoptTerminal(pane, held);
  }
  return fresh;
}

/**
 * Sync reattaches visible panes after receiving external active layout changes in store. Skip identical layouts.
 * Keep only matching pane IDs with identical chats or terminals. Discard unmatched chats and stash unmatched terminals in the active set without stopping shells.
 * Leave the received layout unchanged in the list to avoid outgoing edits and reset the live baseline.
 */
function reloadActive(_layout: object): void {
  const active = store && findSet(store.activeId);
  const live = currentLayout();
  if (!store || !active || !live || !ops) return;
  const layout = active.layout;
  // Skip reattachment for focus differences alone. Remote focus must never redirect local input.
  if (sameBesidesFocus(layout, live)) return;
  const focusedBefore = app.focusedId;
  const was = app.panes.find(pane => pane.id === focusedBefore);
  // After remote renumbering, keep focus on the same chat or terminal.
  // Match terminals by ID when both have one, otherwise by engine chat ID since remote saves omit idle engine terminal IDs.
  const sameAs = was?.terminal ? (entry: SavedLayout['panes'][string]) => Boolean(entry.terminal && (was.terminal?.id && entry.terminal.id ? entry.terminal.id === was.terminal.id : Boolean(was.terminal?.sessionId) && entry.terminal.sessionId === was.terminal?.sessionId))
    : was && !was.showingNew && was.sessionId ? (entry: SavedLayout['panes'][string]) => !entry.terminal && entry.sessionId === was.sessionId : null;
  document.dispatchEvent(new CustomEvent('lair:pane-change'));
  // Within this set preserve multi-send selection and single-pane view for surviving panes.
  const fitted = fitPanes(app.panes, layout);
  ops.holdPaneViews(canon(live.tree) === canon(layout.tree) ? fitted.rest : app.panes);
  // Keep ongoing queries and input state for unchanged chats in place.
  detachPanes(fitted.keep);
  // Keep new chat drafts and move incoming content to a new pane. Save the adjusted layout below to notify other windows.
  const drafts = keepDrafts(layout, fitted.rest, !!active.manual);
  if (drafts.changed) active.layout = drafts.layout;
  const keep = [...fitted.keep, ...drafts.kept];
  const rest = fitted.rest.filter(pane => !drafts.kept.includes(pane));
  const terminals = rest.filter(pane => pane.terminal);
  const remembered = dropChatPanes(rest);
  if (terminals.length) stashes.set(active.id, [...(stashes.get(active.id) ?? []), ...terminals]);
  // Retain local focus if its pane survives. Only adopt incoming focus when that pane disappears.
  const match = keep.some(pane => pane.id === focusedBefore) ? focusedBefore
    : sameAs ? leaves(drafts.layout.tree).find(id => { const entry: SavedLayout['panes'][string] | undefined = drafts.layout.panes[id]; return entry !== undefined && sameAs(entry); }) : undefined;
  // If focus disappears or moves and at least two multi-send selections survive, focus one of them. Focusing outside clears all selections.
  const picked = keep.filter(pane => app.multiPanes.has(pane.id));
  // Even if the focused chat moves to a new ID outside the selection, prefer a selected pane when at least two remain.
  const focus = picked.length >= 2 && !(match && app.multiPanes.has(match)) ? picked[0].id : match;
  const fresh = attachLayout(focus ? { ...drafts.layout, focusedPaneId: focus } : drafts.layout, keep, true, remembered);
  markLiveBase();
  if (drafts.changed) sync?.touch();
  loadPanes(fresh, true);
}

// Read operations

export function isManualSet(id: string): boolean { return findSet(id)?.manual === true; }

// Refresh scheduled saves only when existing area observation crosses row or column thresholds. Sync batches successive changes.
let measured: ReturnType<typeof autoGrid> | undefined;
export function canGrowSet(id: string, count: number): boolean {
  return isManualSet(id) || !measured || count < measured.columns * measured.rows;
}
export function measuredAutoTree(ids: readonly string[]) { return autoPaneTree(ids, measured); }
/** Measure directly until size observation arrives, which startup settings may prevent. Without capacity data the backend caps at the current count to avoid refilling closed panes. */
function currentGrid(): ReturnType<typeof autoGrid> | undefined {
  if (measured) return measured;
  const view = document.getElementById('view-container');
  const box = view?.getBoundingClientRect();
  if (box && box.width >= 0.5 && box.height >= 0.5) {
    const width = view?.closest('#workspace')?.getBoundingClientRect().width ?? box.width;
    if (width >= 0.5) measured = autoGrid(width, box.height, dividerPx());
  }
  return measured;
}
function resizeAuto(width: number, height: number): void {
  const grid = autoGrid(width, height, dividerPx());
  if (grid.columns === measured?.columns && grid.rows === measured.rows) return;
  measured = grid;
  const set = store && findSet(store.activeId);
  if (set) sync?.resizeAuto(set.id);
}

function markManual(): void {
  const set = store && findSet(store.activeId);
  if (!set || set.manual) return;
  set.manual = true;
  emit('list');
}

/** Disabling automatic arrangement in the set menu preserves the current layout as manual. */
export function keepManualLayout(id: string): void {
  const set = findSet(id);
  if (!set || set.manual) return;
  set.manual = true;
  writeStore();
  emit('list');
}

/** Rearrange only the chosen set. Preserve drafts, terminals and other chats. */
export function resetAutoLayout(id: string): boolean {
  const set = findSet(id);
  const layout = layoutOfSet(id);
  if (!set || !layout) return false;
  const ids = leaves(layout.tree);
  const sessions = sessionMap();
  const session = (key: string) => sessions.get(layout.panes[key]?.sessionId ?? '');
  const parents = new Set(ids.map(key => session(key)?.parentId).filter(Boolean));
  const main = ids.find(key => parents.has(session(key)?.id) && !parents.has(session(key)?.parentId));
  if (main) { ids.splice(ids.indexOf(main), 1); ids.unshift(main); }
  delete set.manual;
  set.layout = { ...layout, tree: measuredAutoTree(ids) };
  sync?.resetAuto(id);
  if (id === store?.activeId) reloadActive(set.layout);
  writeStore();
  emit('list');
  return true;
}

export function setCount(): number { return store?.sets.length ?? 1; }
export function currentSetId(): string { return store?.activeId ?? ''; }
export function currentSetName(): string { const set = store && findSet(store.activeId); return set ? visibleName(set) : ''; }
export function hasLastSet(): boolean { return Boolean(store?.lastId && findSet(store.lastId)); }
/**
 * Rank the current set zero, then recent departures first, then list order. Without visit history prefer store.lastId as most recent.
 * Rank missing sets last.
 */
export function setRank(id: string): number {
  if (!store) return Number.MAX_SAFE_INTEGER;
  if (id === store.activeId) return 0;
  const recent = [...visits].reverse();
  if (store.lastId && !recent.includes(store.lastId)) recent.unshift(store.lastId);
  const seen = recent.filter(setId => setId !== store!.activeId && findSet(setId)).indexOf(id);
  if (seen >= 0) return 1 + seen;
  const at = indexOfSet(id);
  return at < 0 ? Number.MAX_SAFE_INTEGER : PANE_SETS_MAX + 1 + at;
}

/**
 * Switch to the first other saved set containing this chat by setRank. Return true on switch.
 * Call only when opening chats since this scans set layouts.
 */
export function revealInOtherSet(sessionId: string, source: SetSwitchSource): boolean {
  if (!store) return false;
  const others = store.sets.filter(set => set.id !== store!.activeId).map(set => ({ set, rank: setRank(set.id) })).sort((a, b) => a.rank - b.rank);
  for (const { set } of others) {
    const layout = layoutOfSet(set.id);
    if (!layout) continue;
    if (seenAsTemporary(sessionId)) {
      const held = stashes.get(set.id)?.find(pane => !pane.showingNew && pane.sessionId === sessionId);
      if (held) return switchTo(set.id, source, held.id);
      continue;
    }
    const paneId = leaves(layout.tree).find(id => {
      const entry: SavedLayout['panes'][string] | undefined = layout.panes[id];
      return (entry?.terminal ? entry.terminal.sessionId : entry?.sessionId) === sessionId;
    });
    if (paneId) return switchTo(set.id, source, paneId);
  }
  return false;
}

/** Cache heldInOtherSet chat IDs while the active ID and all layout references match. */
let heldMemo: { activeId: string; layouts: SavedLayout[]; ids: Set<string> } | null = null;

/**
 * True if another saved set contains the chat. Back and forward navigation skip such chats.
 * Cache for per-history-entry calls. Compare only references because changes create new layout objects.
 */
export function heldInOtherSet(sessionId: string): boolean {
  if (!store) return false;
  if (seenAsTemporary(sessionId)) {
    return store.sets.some(set => set.id !== store!.activeId && stashes.get(set.id)?.some(pane => !pane.showingNew && pane.sessionId === sessionId));
  }
  if (!heldMemo || !heldFresh(heldMemo)) {
    const activeId = store.activeId;
    const layouts = store.sets.filter(set => set.id !== activeId).map(set => set.layout);
    heldMemo = { activeId, layouts, ids: otherSetSessions(store.sets, activeId) };
  }
  return heldMemo.ids.has(sessionId);
}

/** Check the cached current ID and ordered layout references for other sets, ignoring the current layout. */
function heldFresh(memo: NonNullable<typeof heldMemo>): boolean {
  if (!store || memo.activeId !== store.activeId) return false;
  let index = 0;
  for (const set of store.sets) {
    if (set.id === memo.activeId) continue;
    if (memo.layouts[index++] !== set.layout) return false;
  }
  return index === memo.layouts.length;
}

export function setNumber(id: string): number { return indexOfSet(id) + 1; }

/** First successful sync establishes authority so theme-targets.ts pruneGoneTargets never deletes based solely on cache. */
export function paneSetsSynced(): Promise<boolean> { return synced; }

/** Latest host-confirmed set IDs, independent of this window's merged listSets. Return null without online sync to skip pruning. */
export function hostConfirmedSetIds(): readonly string[] | null { return sync?.confirmedIds() ?? null; }

/**
 * Send changes immediately and await confirmation within limitMs. Return offline without sync or on hosts too old to support it.
 * Wait within the deadline for pending initial sync. Return late if initial or subsequent connection loss prevents confirmation with a set-capable host.
 * If initial sync remapped the active ID, check and return its backend ID.
 */
export async function setsSettled(limitMs: number, setId: string, hurry?: Promise<void>): Promise<{ state: 'ok' | 'late' | 'offline'; setId: string }> {
  if (!sync) return { state: 'offline', setId };
  const started = Date.now();
  const wasActive = store?.activeId === setId;
  if (!sync.isOnline()) {
    // Collect completion callbacks and remove them after answering to avoid accumulating handlers on a potentially unresolved synced promise.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiter: (() => void) | undefined;
    const ended = await new Promise<boolean>(resolve => {
      waiter = () => resolve(true);
      syncWaiters.add(waiter);
      hurry?.then(() => resolve(false));
      timer = setTimeout(() => resolve(false), Math.max(0, limitMs));
    });
    clearTimeout(timer);
    if (waiter) syncWaiters.delete(waiter);
    // Disposal of sync while waiting leaves the save unconfirmed.
    if (!sync) return { state: 'late', setId };
    if (!sync.isOnline()) return { state: ended && !sync.reachedHost() ? 'offline' : 'late', setId };
  }
  const id = wasActive && store && !findSet(setId) ? store.activeId : setId;
  const settled = await sync.settled(Math.max(0, limitMs - (Date.now() - started)), id, hurry);
  return { state: settled === 'offline' ? 'late' : settled, setId: id };
}

export function listSets(): SetBrief[] {
  if (!store) return [];
  const active = store.activeId;
  return store.sets.map((set, index) => ({ id: set.id, number: index + 1, name: visibleName(set), current: set.id === active }));
}

/** Use visible layout including unsaved edits for the active set and outgoing saved layouts for others. */
export function layoutOfSet(id: string): SavedLayout | null {
  const set = findSet(id);
  if (!set) return null;
  return id === store?.activeId ? currentLayout() ?? set.layout : set.layout;
}

/** Read the listed layout even for the active set, matching the record checked by setsSettled. */
export function savedLayoutOfSet(id: string): SavedLayout | null {
  return findSet(id)?.layout ?? null;
}

export interface PaneBrief { sessionId: string | null; title: string }

/** Map chat IDs to summaries for overview and AI titles using only app.snapshot without history queries. */
export function sessionMap(): Map<string, SessionSummary> {
  return new Map((app.snapshot?.sessions ?? []).map(item => [item.id, item]));
}

/** Display a saved pane title from chat summaries alone, falling back to untitled for missing chats. */
export function briefOfPane(entry: SavedLayout['panes'][string] | undefined, sessions: ReadonlyMap<string, SessionSummary>): PaneBrief {
  const terminal = entry?.terminal;
  const sessionId = terminal?.sessionId ?? entry?.sessionId ?? null;
  if (terminal && !terminal.sessionId) return { sessionId: null, title: panesText('panes.sets.terminal') };
  if (!sessionId) return { sessionId: null, title: panesText('panes.sets.newChat') };
  const summary = sessions.get(sessionId);
  return { sessionId, title: summary?.title || panesText('panes.sets.untitled') };
}

/** Pane titles for one set in leftmost and topmost first order. */
export function briefsOfSet(id: string): PaneBrief[] {
  const layout = layoutOfSet(id);
  if (!layout) return [];
  const sessions = sessionMap();
  return leaves(layout.tree).map(paneId => briefOfPane(layout.panes[paneId], sessions));
}

/**
 * Ordered pane ID and content keys let AI numbered closure verify that panes still match the earlier listing.
 * Read live panes for the active set because temporary and new chats both save as empty. For hidden sets use saved layouts
 * with stashed temporary chat IDs when available to prevent empty keys closing temporary chats. Skip title lookup.
 */
export function paneKeysOfSet(id: string): string[] {
  if (!store) return [];
  // Use identical terminal keys in live and saved sets so switching leaves rev unchanged.
  const terminalMark = (terminal: { sessionId?: string | null; id?: string | null; shellId?: string }) => `terminal:${terminal.sessionId ?? terminal.id ?? terminal.shellId ?? ''}`;
  if (id === store.activeId) {
    return leaves(app.tree).map(paneId => {
      const pane = app.panes.find(candidate => candidate.id === paneId);
      const terminal = pane?.terminal;
      const mark = !pane ? 'gone' : terminal ? terminalMark({ sessionId: terminal.sessionId, id: savedTerminalId(terminal), shellId: terminal.shellId }) : pane.showingNew ? 'empty' : pane.sessionId ?? 'empty';
      return `${paneId}:${mark}`;
    });
  }
  const set = findSet(id);
  if (!set) return [];
  const held = stashes.get(id) ?? [];
  return leaves(set.layout.tree).map(paneId => {
    const entry = set.layout.panes[paneId];
    const temporary = entry && !entry.terminal && !entry.sessionId ? held.find(pane => pane.id === paneId && !pane.terminal && !pane.showingNew && isTemporarySession(pane.sessionId)) : undefined;
    const mark = entry?.terminal ? terminalMark(entry.terminal) : temporary?.sessionId ?? entry?.sessionId ?? 'empty';
    return `${paneId}:${mark}`;
  });
}

/** Up to PROJECT_SET_PANES recent project chats excluding terminal chats. */
export function recentSessionsOf(projectId: string): string[] {
  const snapshot = app.snapshot;
  if (!snapshot) return [];
  return listedSessions().filter(item => !item.terminal && homeProject(item, snapshot.projects, snapshot.worktrees)?.id === projectId)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, PROJECT_SET_PANES).map(item => item.id);
}

// Creation, naming, duplication, ordering and deletion

function full(): boolean {
  if (!store || store.sets.length < PANE_SETS_MAX) return false;
  toast(panesText('panes.sets.max', { max: PANE_SETS_MAX }), 3000);
  return true;
}

/** Create an inactive set with one empty new chat pane or the supplied sessions. Return null at capacity. */
export function createSet(name?: string, sessions?: readonly string[]): SetBrief | null {
  if (!store || full()) return null;
  const given = cleanName(name);
  const made = given ? null : defaultName(store.sets);
  const set: PaneSet = made ? { id: newSetId(), name: made.name, auto: made.auto, layout: layoutFor(sessions) } : { id: newSetId(), name: given, auto: 0, layout: layoutFor(sessions) };
  store.sets.push(set);
  writeStore();
  emit('list');
  return { id: set.id, number: store.sets.length, name: visibleName(set), current: false };
}

/**
 * Place an AI-created chat into an inactive set's saved layout without changing the visible set, input focus or display or issuing notifications.
 * Use the first empty nonterminal chat pane without sessionId in saved leaves order. Otherwise follow mode from emptyPaneOpen.
 * grow adds a leaf (full at capacity, kept if unable to add), sidebar returns kept and new-set creates without switching (full at capacity).
 * Return kept for store.activeId or missing sets. The caller handles active placement.
 * Null sessionId can indicate a temporary chat. When stashes contains a matching object require an empty new chat there, otherwise trust saved data.
 * Remove any stashed empty new chat object with the assigned ID. Otherwise switchTo would reattach it and hide the new chat.
 * Return the actual destination setId, newly created for new-set. Only createSet signals changes since other placements preserve names, count and order.
 */
export function placeInSet(setId: string, sessionId: string, mode: EmptyPaneOpen): { result: 'opened' | 'kept' | 'full'; setId: string } {
  const target = findSet(setId);
  if (!store || !target || setId === store.activeId || isTemporarySession(sessionId) || paneShowing(sessionId) || heldInOtherSet(sessionId)) return { result: 'kept', setId };
  if (mode === 'new-set' && !emptyPaneOf(target)) {
    const created = createSet(undefined, [sessionId]);
    return created ? { result: 'opened', setId: created.id } : { result: 'full', setId };
  }
  const result = putInLayout(target, sessionId, mode);
  if (result === 'opened') { rememberPlaced(setId, sessionId, mode); writeStore(); }
  return { result, setId };
}

/**
 * First vacant saved chat pane ID in layout map order under placeInSet rules, otherwise undefined.
 * Distinguish temporary chats saved as null via stashed objects or visible panes during active keepPlaced restoration.
 * Also exclude active temporary chats alongside terminals stashed by reloadActive. Other live panes follow saved empty slots on reloadActive.
 */
function emptyPaneOf(target: PaneSet): string | undefined {
  return leaves(target.layout.tree).find(id => paneIsFree(target, id));
}

/** Test a single saved pane for chat availability as in emptyPaneOf. */
function paneIsFree(target: PaneSet, id: string): boolean {
  const entry: SavedLayout['panes'][string] | undefined = target.layout.panes[id];
  if (entry?.terminal || entry?.sessionId) return false;
  const kept = (stashes.get(target.id) ?? []).find(pane => pane.id === id);
  if (kept && !(kept.showingNew && !kept.sessionId && !kept.terminal)) return false;
  // Preserve stashed new chats with typed drafts or selected request budgets. Both AI assignments and set-name drops add panes instead.
  if (kept && (newChatText(kept).trim() !== '' || app.budgetChoice.has(budgetChoiceKey(kept)))) return false;
  // Also protect active focus and typed new chat inputs as in quiet firstEmptyChatPane in pane-place.ts.
  return target.id !== store?.activeId || !app.panes.some(pane => pane.id === id && !pane.terminal && (pane.showingNew ? pane.id === app.focusedId || newChatText(pane).trim() !== '' : isTemporarySession(pane.sessionId)));
}

/** Explicit placement requires an existing vacant target. paneIsFree protects stashed drafts. */
function namedPaneFree(target: PaneSet, paneId: string): boolean {
  return leaves(target.layout.tree).includes(paneId) && paneIsFree(target, paneId);
}

/** Assign a chat to a saved slot in memory and discard its matching stashed empty new chat pane. */
function fillPane(target: PaneSet, paneId: string, sessionId: string): void {
  target.layout = { ...target.layout, panes: { ...target.layout.panes, [paneId]: { sessionId } } };
  const held = stashes.get(target.id) ?? [];
  const stale = held.find(pane => pane.id === paneId);
  if (!stale) return;
  const rest = held.filter(pane => pane !== stale);
  if (rest.length) stashes.set(target.id, rest); else stashes.delete(target.id);
  drop(stale);
}

/**
 * Place into a specified inactive empty pane for AI pane-open-session. Return false without changes if missing or occupied.
 * Never substitute another pane or new set. Restore only to this target if lost before backend acknowledgment.
 */
export function placeInPaneOfSet(setId: string, paneId: string, sessionId: string): boolean {
  const target = findSet(setId);
  if (!store || !target || setId === store.activeId || isTemporarySession(sessionId) || paneShowing(sessionId) || heldInOtherSet(sessionId) || !namedPaneFree(target, paneId)) return false;
  fillPane(target, paneId, sessionId);
  rememberPlaced(setId, sessionId, 'grow', paneId);
  writeStore();
  return true;
}

/**
 * Update saved layout in memory only. Caller saves and records protection. Prefer vacancies, otherwise only grow adds panes and sidebar or new-set return kept.
 * Separate from placeInSet so keepPlaced can save once after multiple restorations.
 */
function putInLayout(target: PaneSet, sessionId: string, mode: EmptyPaneOpen): 'opened' | 'kept' | 'full' {
  const layout = target.layout;
  const order = leaves(layout.tree);
  const emptyId = emptyPaneOf(target);
  if (emptyId) {
    fillPane(target, emptyId, sessionId);
    return 'opened';
  }
  if (mode === 'sidebar' || mode === 'new-set') return 'kept';
  if (order.length >= MAX_LEAVES) return 'full';
  // Measure the current pane area or use window dimensions if absent or zero because the workspace is hidden or unrendered.
  // The target set is hidden and will resize to actual dimensions on the next visit.
  if (!canGrowSet(target.id, order.length)) return 'kept';
  const id = newPaneId();
  const tree = target.manual ? growTree(layout.tree, id, gridBox(), dividerPx()) : measuredAutoTree([...order, id]);
  if (!tree || (!target.manual && !leavesFitBox(tree, gridBox(), dividerPx()))) return 'kept';
  target.layout = { ...layout, tree, panes: { ...layout.panes, [id]: { sessionId } } };
  return 'opened';
}

/** focused means already present, opened means newly opened, kept means unopened and full indicates pane or set capacity. */
export type PlaceResult = 'focused' | 'opened' | 'kept' | 'full';

/** Check saved source panes only on drag start and drop. Use live panes for the active set because saving may be pending. */
export function storedDragSource(sessionId: string): DragSource | undefined {
  if (!store) return;
  for (const set of store.sets) {
    if (set.id === store.activeId) continue;
    const paneId = leaves(set.layout.tree).find(id => set.layout.panes[id]?.sessionId === sessionId && !set.layout.panes[id].terminal);
    if (paneId) return { setId: set.id, paneId };
  }
}

/** Clear only the assignment, retaining even the last pane. Rejected drops can restore the original object. */
function vacateStoredPane(set: PaneSet, paneId: string): void {
  const layout = set.layout;
  set.layout = { ...layout, panes: { ...layout.panes, [paneId]: { sessionId: null } } };
}

function restoreDroppedSession(source: DragSource, sessionId: string): boolean {
  const set = findSet(source.setId);
  const id = source.paneId;
  const entry = set?.layout.panes[id];
  if (!set || !entry || entry.sessionId || entry.terminal) return false;
  if (set.id === currentSetId()) {
    const pane = app.panes.find(item => item.id === id);
    if (!pane?.showingNew || pane.terminal || holdsDraft(pane)) return false;
    set.layout = { ...set.layout, panes: { ...set.layout.panes, [id]: { sessionId } } };
  } else {
    if (!namedPaneFree(set, id)) return false;
    fillPane(set, id, sessionId);
  }
  return true;
}

function finishSessionDrop(sessionId: string, source: DragSource, setId: string, paneId?: string): void {
  const previous = placed.get(source.setId);
  if (previous?.delete(sessionId) && !previous.size) placed.delete(source.setId);
  const held = stashes.get(source.setId);
  const old = held?.find(pane => pane.id === source.paneId && !pane.terminal && !pane.showingNew && pane.sessionId === sessionId);
  if (held && old) {
    const rest = held.filter(pane => pane !== old);
    if (rest.length) stashes.set(source.setId, rest); else stashes.delete(source.setId);
    drop(old);
  }
  rememberPlaced(setId, sessionId, 'grow', paneId, source);
  // Include both sets in one revision even when set saving precedes the 300ms display save.
  const active = findSet(currentSetId());
  if (active && (active.id === source.setId || active.id === setId)) {
    const layout = currentLayout();
    if (layout) { active.layout = layout; markLiveBase(); }
    flushPendingLayoutSave();
  }
  writeStore();
}

/** Temporarily release another set's assignment only on explicit drops here to reuse existing open and split logic. */
export function dropSessionHere(sessionId: string, place: () => PlaceResult): PlaceResult {
  const source = storedDragSource(sessionId);
  if (!source) return heldInOtherSet(sessionId) ? 'kept' : place();
  const from = findSet(source.setId);
  if (!from || paneShowing(sessionId) || awaitingFirstState() || isTemporarySession(sessionId)) return 'kept';
  const before = from.layout;
  vacateStoredPane(from, source.paneId);
  let opened: Pane | undefined;
  try {
    const result = place();
    if (result !== 'opened') return result;
    opened = paneShowing(sessionId);
    if (!opened) return 'kept';
  } finally {
    if (!opened) from.layout = before;
  }
  finishSessionDrop(sessionId, source, currentSetId(), opened.id);
  return 'opened';
}

/** For drops on another set name, clear the source only after securing a vacancy or adding a pane. */
export function dropSessionElsewhere(setId: string, sessionId: string): PlaceResult {
  const target = findSet(setId);
  if (!store || !target || setId === store.activeId || isTemporarySession(sessionId)) return 'kept';
  const live = paneShowing(sessionId);
  const stored = storedDragSource(sessionId);
  if (stored?.setId === setId) return 'focused';
  if (!live && !stored) {
    // A chat just closed onscreen may remain in the saved layout.
    flushPendingLayoutSave();
    return placeInSet(setId, sessionId, 'grow').result;
  }
  if (live?.terminal || (live && stored) || awaitingFirstState()) return 'kept';
  const source = live ? { setId: store.activeId, paneId: live.id } : stored;
  const from = source && findSet(source.setId);
  if (!source || !from) return 'kept';
  const next = { ...target };
  const result = putInLayout(next, sessionId, 'grow');
  if (result !== 'opened') return result;
  if (live) {
    showNewChat(live, false, false, { keepFocus: true });
  } else {
    vacateStoredPane(from, source.paneId);
  }
  target.layout = next.layout;
  finishSessionDrop(sessionId, source, setId);
  return 'opened';
}

/**
 * Close a nonterminal chat in another saved set as the inverse of placeInSet. Preserve visible set, focus and display without notifications.
 * Promote the sibling via removeLeaf and redirect affected focus to its first leaf. Discard only a matching stashed chat at that ID to prevent switchTo restoring it. Keep other content such as shells.
 * Return missing for active sets or absent sets or panes (caller handles active sets), last for the sole pane.
 */
export function removeFromSet(setId: string, sessionId: string): 'ok' | 'last' | 'missing' {
  const target = findSet(setId);
  if (!store || !target || setId === store.activeId) return 'missing';
  const layout = target.layout;
  const paneId = leaves(layout.tree).find(id => {
    const entry: SavedLayout['panes'][string] | undefined = layout.panes[id];
    return entry !== undefined && !entry.terminal && entry.sessionId === sessionId;
  });
  return paneId ? removePaneOfSet(target, paneId) : 'missing';
}

/**
 * Close an inactive saved pane by one-based pane-set-list order including empty new chats. Leave terminals open and return terminal.
 * Return missing for active or absent sets or invalid numbers and last for the sole pane. Otherwise follow removeFromSet.
 */
export function removeNumberedFromSet(setId: string, number: number): 'ok' | 'last' | 'missing' | 'terminal' {
  const target = findSet(setId);
  if (!store || !target || setId === store.activeId) return 'missing';
  const paneId = leaves(target.layout.tree)[number - 1];
  if (!paneId) return 'missing';
  if (target.layout.panes[paneId]?.terminal) return 'terminal';
  return removePaneOfSet(target, paneId);
}

function removePaneOfSet(target: PaneSet, paneId: string): 'ok' | 'last' {
  const layout = target.layout;
  if (leaves(layout.tree).length < 2) return 'last';
  const next = siblingFirstLeaf(layout.tree, paneId);
  const tree = target.manual ? removeLeaf(layout.tree, paneId) : autoPaneTree(leaves(layout.tree).filter(id => id !== paneId));
  const { [paneId]: gone, ...panes } = layout.panes;
  const focusedPaneId = layout.focusedPaneId === paneId ? next ?? leaves(tree)[0] : layout.focusedPaneId;
  target.layout = { ...layout, tree, panes, focusedPaneId };
  // Stop protecting panes closed by users or AI.
  if (gone?.sessionId) placed.get(target.id)?.delete(gone.sessionId);
  const held = stashes.get(target.id) ?? [];
  // Discard a stash only if ID and saved chat content match. Preserve other content such as shells.
  const stale = held.find(pane => pane.id === paneId && !pane.terminal && (pane.showingNew || isTemporarySession(pane.sessionId) ? null : pane.sessionId ?? null) === (gone?.sessionId ?? null));
  if (stale) {
    const rest = held.filter(pane => pane !== stale);
    if (rest.length) stashes.set(target.id, rest); else stashes.delete(target.id);
    drop(stale);
  }
  writeStore();
  return 'ok';
}

/**
 * Apply AI layout changes to an inactive saved tree without changing the visible set, input focus or display.
 * Retain every existing pane and focus. New IDs become empty new chats. Stable existing IDs leave stashes untouched.
 * Return false for active or missing sets or omitted panes. Signal list to redraw the overview.
 */
export function setTreeOfSet(setId: string, tree: TreeNode): boolean {
  const target = findSet(setId);
  if (!store || !target || setId === store.activeId) return false;
  const layout = target.layout;
  const next = leaves(tree);
  if (next.length > MAX_LEAVES || !leaves(layout.tree).every(id => next.includes(id))) return false;
  const panes: SavedLayout['panes'] = {};
  for (const id of next) panes[id] = layout.panes[id] ?? { sessionId: null };
  target.manual = true;
  target.layout = { ...layout, tree, panes };
  writeStore();
  emit('list');
  return true;
}

/** Create a set from recent project chats once without tracking later changes. Return null for missing projects. */
export function createSetFromProject(projectId: string, name?: string): SetBrief | null {
  const project = app.snapshot?.projects.find(item => item.id === projectId);
  if (!project) return null;
  return createSet(name ?? project.name, recentSessionsOf(projectId));
}

/** Create and switch to a new set. */
export function createAndSwitch(name?: string, sessions?: readonly string[]): boolean {
  const created = createSet(name, sessions);
  return created ? switchTo(created.id, 'human') : false;
}

export function renameSet(id: string, name: string): boolean {
  const set = findSet(id);
  const clean = cleanName(name);
  if (!set || !clean) return false;
  if (visibleName(set) === clean) return true;
  if (startup || !ack.sets.has(id)) ack.renamed.add(id);
  set.name = clean;
  set.auto = 0;
  delete set.copy;
  writeStore();
  emit('name');
  return true;
}

/** Clear copied chat slots and reopen duplicate terminals. Strip IDs to prevent sharing terminal IDs or engine chats and replace engine terminals with new chat panes. */
function copyLayout(layout: SavedLayout): SavedLayout {
  const copy = JSON.parse(JSON.stringify(layout)) as SavedLayout;
  for (const id of Object.keys(copy.panes)) {
    const terminal = copy.panes[id].terminal;
    if (!terminal) {
      if (copy.panes[id].sessionId) copy.panes[id] = { sessionId: null };
      continue;
    }
    if (terminal.sessionId) copy.panes[id] = { sessionId: null };
    else { const { id: _pty, ...rest } = terminal; copy.panes[id] = { sessionId: null, terminal: rest }; }
  }
  // Detach during duplication so other sets' stashes cannot cause display-only renumbering.
  return withUniqueIds(copy, new Set(leaves(copy.tree)));
}

/** Insert a duplicate immediately after its source using live layout for the active set. Return null at capacity. */
export function duplicateSet(id: string): SetBrief | null {
  const source = findSet(id);
  const layout = layoutOfSet(id);
  if (!store || !source || !layout || full()) return null;
  // Store original base and copy depth for localized display. Keep creation text in name for older clients.
  const copy: { base: number | string; depth: number } = source.copy
    ? { base: source.copy.base, depth: Math.min(source.copy.depth + 1, COPY_DEPTH_MAX) }
    : source.auto && source.auto >= 1 ? { base: source.auto, depth: 1 } : { base: source.name, depth: 1 };
  const set: PaneSet = { id: newSetId(), name: cleanName(panesText('panes.sets.copyName', { name: visibleName(source) })), auto: 0, copy, ...(source.manual ? { manual: true } : {}), layout: copyLayout(layout) };
  const at = indexOfSet(id) + 1;
  store.sets.splice(at, 0, set);
  writeStore();
  emit('list');
  return { id: set.id, number: at + 1, name: visibleName(set), current: false };
}

/** Move one position left (-1) or right (1). Return false at boundaries. Number shortcuts (Command+N on Mac, Ctrl+N elsewhere) follow user-defined order. */
export function moveSet(id: string, dir: -1 | 1): boolean {
  const from = indexOfSet(id);
  return from >= 0 && reorderSet(id, from + dir);
}

/** Drag a set to index and return true if order changed. */
export function reorderSet(id: string, index: number): boolean {
  if (!store) return false;
  const from = indexOfSet(id);
  if (from < 0 || index < 0 || index >= store.sets.length || index === from) return false;
  const [set] = store.sets.splice(from, 1);
  store.sets.splice(index, 0, set);
  writeStore();
  emit('list');
  return true;
}

export type RemoveResult = 'ok' | 'last' | 'missing' | 'cancelled';

/**
 * Remove only the layout, retaining chats. Never delete the last set. For the active set switch right or, failing that, left.
 * Discard all its stashes and end terminals. Ask first for running programs unless confirmed via the AI approval card.
 */
/** endTerminals true ends stashed terminals after AI confirmation. Default to ending on local deletion. False detaches only since remote deletions may share a CLI across devices or windows. */
export async function removeSet(id: string, options: { confirmed?: boolean; notifyList?: boolean; endTerminals?: boolean } = {}): Promise<RemoveResult> {
  if (!store || !findSet(id)) return 'missing';
  if (store.sets.length <= 1) return 'last';
  const terminals = [...(id === store.activeId ? app.panes : []), ...(stashes.get(id) ?? [])].filter(pane => pane.terminal);
  if (!options.confirmed && terminals.length && !(await confirmCloseTerminals(terminals))) return 'cancelled';
  const endTerminals = options.endTerminals ?? (!options.confirmed && terminals.length > 0);
  // The list may change during confirmation.
  if (!store || !findSet(id)) return 'missing';
  if (store.sets.length <= 1) return 'last';
  if (id === store.activeId) {
    const at = indexOfSet(id);
    const neighbor = store.sets[at + 1] ?? store.sets[at - 1];
    if (!switchTo(neighbor.id, 'automatic')) return 'missing';
  }
  for (const pane of stashes.get(id) ?? []) drop(pane, endTerminals);
  stashes.delete(id);
  evictedScrolls.delete(id);
  forgetChatHolder(id);
  placed.delete(id);
  const visited = visits.indexOf(id);
  if (visited >= 0) visits.splice(visited, 1);
  if (!sync?.isOnline()) {
    const initial = startup?.initial.find(set => set.id === id) ?? store.sets[indexOfSet(id)];
    const key = ack.sets.get(id)?.key ?? (ack.renamed.has(id) ? `layout:${canon(initial.layout)}` : canon(initial));
    ack.deleted.set(id, key);
  } else if (ack.sets.has(id) || sync.sending(id)) ack.removed.add(id);
  ack.renamed.delete(id);
  store.sets.splice(indexOfSet(id), 1);
  if (store.lastId === id) store.lastId = null;
  writeStore();
  if (options.notifyList !== false) emit('list');
  return 'ok';
}

// Switching

/**
 * Renumber saved pane IDs colliding with other sets' stashes because grids and observer maps use IDs as keys.
 * One pass suffices since newPaneId avoids every saved layout, stash and live pane via reservedIds, including this layout's other IDs.
 */
function withUniqueIds(layout: SavedLayout, taken: ReadonlySet<string>): SavedLayout {
  let tree = layout.tree;
  const panes = { ...layout.panes };
  let focused = layout.focusedPaneId;
  for (const id of leaves(layout.tree)) {
    if (!taken.has(id)) continue;
    const next = newPaneId();
    tree = renameLeaf(tree, id, next);
    panes[next] = panes[id] ?? { sessionId: null };
    delete panes[id];
    if (focused === id) focused = next;
  }
  return taken.size ? { ...layout, tree, panes, focusedPaneId: focused } : layout;
}

function forgetChatHolder(setId: string) {
  const at = chatOrder.indexOf(setId);
  if (at >= 0) chatOrder.splice(at, 1);
}

function dropChatPanes(panes: readonly Pane[], remembered = new Map<string, PaneScrollMemory>()) {
  for (const pane of panes) {
    if (pane.terminal) continue;
    const saved = drop(pane);
    if (saved) remembered.set(pane.id, saved);
  }
  return remembered;
}

/** Stash departing panes. Above the total chat limit, evict chats from the oldest departures first and retain terminals. */
function stow(setId: string, panes: Pane[]) {
  // Preserve terminals already stashed by reattachment alongside outgoing panes.
  const earlier = (stashes.get(setId) ?? []).filter(pane => pane.terminal && !panes.includes(pane));
  const all = [...earlier, ...panes];
  if (all.length) stashes.set(setId, all); else stashes.delete(setId);
  forgetChatHolder(setId);
  chatOrder.push(setId);
  const chatCount = (id: string) => (stashes.get(id) ?? []).filter(pane => !pane.terminal).length;
  let total = chatOrder.reduce((sum, id) => sum + chatCount(id), 0);
  while (total > STASHED_CHAT_PANES_MAX && chatOrder.length) {
    const oldId = chatOrder.shift()!;
    const old = stashes.get(oldId);
    if (!old) continue;
    total -= chatCount(oldId);
    const terminals = old.filter(pane => pane.terminal);
    const remembered = dropChatPanes(old);
    if (remembered.size) evictedScrolls.set(oldId, remembered);
    if (terminals.length) stashes.set(oldId, terminals); else stashes.delete(oldId);
  }
}

/**
 * Switch to id and return true on change. Save the outgoing layout and reattach detached panes. On first visit query chats lightly per pane
 * without calling openSession for each. Fetch global state once via the focused pane's full query. Exit enlarged view.
 * When following a chat, focusPaneId identifies its saved pane. Set focus before attachment so only that pane receives the full query including drafts.
 */
export function switchTo(id: string, source: SetSwitchSource, focusPaneId?: string): boolean {
  if (!store || id === store.activeId) return false;
  const target = findSet(id);
  const leaving = findSet(store.activeId);
  const layout = currentLayout();
  if (!target || !leaving || !layout) return false;
  if (startup) startup.switched = true;
  if (source === 'human') peekPane?.peek.close();
  // Signal any enlarged window to close as openSession does in state.ts.
  document.dispatchEvent(new CustomEvent('lair:pane-change'));
  // Overwrite only after local edits. Matching baseline and pane IDs mean stale live state must leave newer saved layouts intact.
  // Keep saved layouts while panes await initial state. Cancel startup baseline observation because markLiveBase resets it after switching.
  const untouched = liveBase !== null && canon(layout) === liveBase && leaves(layout.tree).join('\n') === leaves(leaving.layout.tree).join('\n');
  if (!untouched && !awaitingFirstState()) leaving.layout = layout;
  stopBaseWait?.();
  stopBaseWait = null;
  // Record reading positions before detachment loses them.
  ops?.holdPaneViews(app.panes);
  const detached = detachPanes();
  const own = stashes.get(id) ?? [];
  stashes.delete(id);
  forgetChatHolder(id);
  stow(leaving.id, detached);
  // Reattach only matching IDs and chats or terminals. Discard unmatched chats to avoid retaining layout mismatches or remote replacements.
  // Keep unmatched terminals running in this set's stash before attaching to prevent ID collisions.
  const wanted = new Set(leaves(target.layout.tree));
  const fitted = fitPanes(own, target.layout);
  // Protect stashed drafts from incoming content opened elsewhere at the same ID. writeStore below sends adjusted layouts.
  const drafts = keepDrafts(target.layout, fitted.rest, !!target.manual);
  if (drafts.changed) target.layout = drafts.layout;
  const kept = [...fitted.keep, ...drafts.kept];
  const rest = fitted.rest.filter(pane => !drafts.kept.includes(pane));
  const remembered = dropChatPanes(rest, evictedScrolls.get(id));
  const parked = rest.filter(pane => pane.terminal);
  if (parked.length) stashes.set(id, parked);
  const focused = focusPaneId && wanted.has(focusPaneId) ? { ...target.layout, focusedPaneId: focusPaneId } : target.layout;
  const fresh = attachLayout(focused, kept, false, remembered);
  evictedScrolls.delete(id);
  markLiveBase();
  store.lastId = leaving.id;
  const visited = visits.indexOf(leaving.id);
  if (visited >= 0) visits.splice(visited, 1);
  visits.push(leaving.id);
  store.activeId = id;
  if (!target.manual && measured) sync?.resizeAuto(id);
  flushPendingLayoutSave();
  if (source === 'human') {
    if (openingPick) openingPick.selected = undefined;
    try { localStorage.setItem(hostScoped(PANE_SET_LAST_CHOSEN_KEY), id); } catch { /* Complete the switch within this window. */ }
  }
  // Keep placed protection so active sets also recover placements after competing saves before acknowledgment. Clear only on closure, deletion or acknowledgment.
  // Remove protections absent from the outgoing live layout as locally closed so later merges cannot resurrect them.
  const leftKeep = placed.get(leaving.id);
  if (leftKeep) {
    for (const sessionId of [...leftKeep.keys()]) if (!Object.values(layout.panes).some(pane => !pane.terminal && pane.sessionId === sessionId)) leftKeep.delete(sessionId);
    if (!leftKeep.size) placed.delete(leaving.id);
  }
  writeStore();
  loadPanes(fresh);
  emit('active');
  if (source !== 'ai' && !peekPane) requestAnimationFrame(() => ops?.focusCurrentPane());
  return true;
}

/** Lightly query changed reattached chats and all new panes. One full focused query also synchronizes global state and drafts. */
function loadPanes(fresh: readonly Pane[], sameSet = false) {
  const focused = focusedPane();
  const summaries = sameSet ? null : sessionMap();
  const isNew = new Set(fresh);
  for (const pane of app.panes) {
    if (pane === focused || pane.terminal || pane.showingNew || !pane.sessionId) continue;
    if (!isNew.has(pane)) {
      if (!summaries) continue;
      const summary = summaries.get(pane.sessionId);
      // Skip idle panes whose fetched update timestamp matches the list.
      if (summary && pane.session && summary.updatedAt === pane.session.updatedAt && summary.status === 'idle') continue;
    }
    void refreshPane(pane, lightRefreshMarked(pane));
  }
  if (sameSet && !isNew.has(focused) && (focused.session || focused.terminal || focused.showingNew)) return;
  // Avoid a duplicate full query if attachPanes syncComposer already started one for a stale draft. Another request would queue a follow-up refresh.
  if (!(focused.refreshing && focused.refreshTicket === focused.ticket)) void refreshPane(focused);
}

function step(dir: -1 | 1): boolean {
  if (!store || store.sets.length < 2) return false;
  const count = store.sets.length;
  return switchTo(store.sets[(indexOfSet(store.activeId) + dir + count) % count].id, 'human');
}

export const nextSet = (): boolean => step(1);
export const prevSet = (): boolean => step(-1);

/** Switch to the previous set or return false if absent or deleted. */
export function lastSet(): boolean {
  return Boolean(store?.lastId && findSet(store.lastId)) && switchTo(store!.lastId!, 'human');
}

/** Switch by one-based number or return false if missing. */
export function switchToNumber(number: number): boolean {
  const set = store?.sets[number - 1];
  return Boolean(set) && switchTo(set!.id, 'human');
}

/** pane-set-9 selects the final listed set (ninth with nine sets), distinct from lastSet's previous visit. Return false if empty. */
export function switchToLastInOrder(): boolean {
  const list = store?.sets ?? [];
  const set = list[list.length - 1];
  return Boolean(set) && switchTo(set!.id, 'human');
}
