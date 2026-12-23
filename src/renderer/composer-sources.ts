// Track source tabs for pending browser attachments (tab copies, selected text and element annotations) in the composer.
// Map attachment IDs to { tabId, url, title, kind } per conversation. This UI state disappears on reopen without contract or storage changes.
// Mark tab copies changed or closed on tab events. No new timers. Compare only pending copy chips when present.
// Shared dependency of composer.ts, mention.ts, composer-chip-menu.ts and browser-panel.ts. Avoid importing them to prevent cycles.
import type { PreviewTab, Turn } from '../shared/contracts.js';
import { tabAttachBridge } from './browser-bridge.js';
import { scheduleRender } from './state.js';

export type SourceKind = 'tab' | 'selection' | 'pick';
export type SourceMark = 'changed' | 'closed';

export interface ComposerSource { tabId: string; url: string; title: string; kind: SourceKind }

/** One @ tab candidate filtered from the existing list by browser-panel.ts. */
export interface MentionTab { id: string; title: string; url: string; host: string; suspended: boolean; shown: boolean; lastUsed: number }

interface Entry { source: ComposerSource; mark?: SourceMark }

const tables = new Map<string, Map<string, Entry>>();
/** Index tab copies by source tab ID so tab events check only matching entries. */
const copiesByTab = new Map<string, Set<Entry>>();
/** Tab event unsubscribe function. Unsubscribe when no sources remain and resubscribe when one appears. */
let unwatch: (() => void) | null = null;

function indexEntry(entry: Entry): void {
  if (entry.source.kind !== 'tab') return;
  let set = copiesByTab.get(entry.source.tabId);
  if (!set) { set = new Set(); copiesByTab.set(entry.source.tabId, set); }
  set.add(entry);
}

function unindexEntry(entry: Entry): void {
  const set = copiesByTab.get(entry.source.tabId);
  if (!set) return;
  set.delete(entry);
  if (!set.size) copiesByTab.delete(entry.source.tabId);
}

/** Remove one entry and clean up its index. */
function removeEntry(table: Map<string, Entry>, attachmentId: string): void {
  const entry = table.get(attachmentId);
  if (!entry) return;
  unindexEntry(entry);
  table.delete(attachmentId);
}

/** Drop empty maps and unsubscribe from tab events when no sources remain. */
function settle(sessionId: string): void {
  if (tables.get(sessionId)?.size === 0) tables.delete(sessionId);
  if (!tables.size && unwatch) { unwatch(); unwatch = null; }
}

/** Record an attachment source and subscribe to tab events on the first source. */
export function setSource(sessionId: string, attachmentId: string, source: ComposerSource): void {
  let table = tables.get(sessionId);
  if (!table) { table = new Map(); tables.set(sessionId, table); }
  removeEntry(table, attachmentId);
  const entry: Entry = { source };
  table.set(attachmentId, entry);
  indexEntry(entry);
  watchTabs();
}

export function sourceOf(sessionId: string, attachmentId: string): ComposerSource | undefined {
  return tables.get(sessionId)?.get(attachmentId)?.source;
}

export function markOf(sessionId: string, attachmentId: string): SourceMark | undefined {
  return tables.get(sessionId)?.get(attachmentId)?.mark;
}

/** Chip list key component that triggers redraw when a sourced chip changes kind, title, URL or badge. */
export function sourceKey(sessionId: string, attachmentId: string): string {
  const entry = tables.get(sessionId)?.get(attachmentId);
  return entry ? `${entry.source.kind}|${entry.source.tabId}|${entry.source.title}|${entry.source.url}|${entry.mark ?? ''}` : '';
}

export function dropSource(sessionId: string, attachmentId: string): void {
  const table = tables.get(sessionId);
  if (!table) return;
  removeEntry(table, attachmentId);
  settle(sessionId);
}

/** Remove IDs absent from pending attachments after removal or sending. Return immediately for conversations without a map. */
export function pruneSources(sessionId: string, liveIds: readonly string[]): void {
  const table = tables.get(sessionId);
  if (!table) return;
  const live = new Set(liveIds);
  for (const id of Array.from(table.keys())) if (!live.has(id)) removeEntry(table, id);
  settle(sessionId);
}

/**
 * Drop maps for closed or deleted conversations only during renderComposer on conversation list changes. Avoid scanning on each tab event.
 * Return immediately without maps. Callers skip this until the conversation list arrives.
 */
export function pruneClosedSessions(exists: (sessionId: string) => boolean): void {
  if (!tables.size) return;
  for (const sessionId of Array.from(tables.keys())) {
    if (exists(sessionId)) continue;
    const table = tables.get(sessionId);
    if (table) for (const id of Array.from(table.keys())) removeEntry(table, id);
    settle(sessionId);
  }
}

/** Compare URL and title only for pending copies of the notified tab. Redraw only on actual badge changes. */
function onTabChange(change: PreviewTab | { id: string; closed: true }): void {
  const copies = copiesByTab.get(change.id);
  if (!copies) return;
  const closed = 'closed' in change;
  let changed = false;
  for (const entry of copies) {
    if (entry.mark === 'closed') continue;
    const next: SourceMark | undefined = closed ? 'closed'
      : (change as PreviewTab).url !== entry.source.url || (change as PreviewTab).title !== entry.source.title ? 'changed' : undefined;
    if (entry.mark === next) continue;
    entry.mark = next;
    changed = true;
  }
  if (changed) scheduleRender();
}

function watchTabs(): void {
  if (unwatch) return;
  const bridge = tabAttachBridge();
  if (!bridge) return;
  unwatch = bridge.onTab(onTabChange);
}

// browser-panel.ts supplies tab listing and viewing functions to avoid an import cycle.

type TabSupply = (sessionId: string) => MentionTab[];
type TabViewer = (tabId: string) => boolean;
let supply: TabSupply | null = null;
let viewer: TabViewer | null = null;

export function setMentionTabs(next: TabSupply | null): void { supply = next; }
export function setTabViewer(next: TabViewer | null): void { viewer = next; }

/** Filter existing tabs for this composer. Return an empty list in windows without tabAttachBridge support for tab copies. */
export function mentionTabs(sessionId: string): MentionTab[] {
  return tabAttachBridge() && supply ? supply(sessionId) : [];
}

/** One file changed in this reply for @ change candidates. A false counted flag means unknown line counts. */
export interface TurnFileRow { path: string; added: number; removed: number; counted: boolean }
type TurnFilesSupply = (turn: Turn) => TurnFileRow[];
let turnFilesSupply: TurnFilesSupply | null = null;

/** result-card.ts supplies changedFiles because it imports composer.ts and importing it here would create a cycle. */
export function setMentionTurnFiles(next: TurnFilesSupply | null): void { turnFilesSupply = next; }

/** Files changed in this request using only existing request history. Return an empty list until a provider exists. */
export function mentionTurnFiles(turn: Turn): TurnFileRow[] {
  return turnFilesSupply ? turnFilesSupply(turn) : [];
}

/** Select this tab in the browser panel. Return false if the tab is missing or the panel cannot open. */
export function viewTab(tabId: string): boolean {
  return viewer ? viewer(tabId) : false;
}

/** Check the current tab ID list by lookup only to decide whether the chip menu offers tab viewing. */
export function tabListed(sessionId: string, tabId: string): boolean {
  return mentionTabs(sessionId).some(tab => tab.id === tabId);
}
