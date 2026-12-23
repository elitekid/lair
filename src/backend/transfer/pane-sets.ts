// Collect, preview, import and undo split pane sets and referenced sessions together in one package.
// Reuse collectSessions, previewSessions, applySessions and undoSessions from sessions.ts. Access service pane-sets-read, import and save via
// PaneSetAccess for the same validation, 9-set and 256 KB limits, notifications and markers as UI saves.
import { randomUUID } from 'node:crypto';
import { PANE_SETS_MAX, PANE_SET_NAME_MAX } from '../../shared/pane-sets-policy';
import type { PaneSetRecord, PaneSetRequest, PaneSetResult } from '../../shared/requests/pane-sets';
import type { TransferPreviewItem, TransferProjectTargets, TransferSelection } from '../../shared/requests/transfer';
import type { TransferManifest, TransferPaneSet } from '../../shared/requests/transfer-package';
import type { SessionStore } from '../store';
import type { UndoRow } from '../store-transfer';
import { safeId, type CollectedPaneSets } from './package';
import { copyTitle } from './i18n';
import { ID } from './schema';
import { applySessions, collectSessions, previewSessions, type SessionApplyInput, type SessionTransferStore, type TransferSessionDeps } from './sessions';

/** Call the service pane-sets handlers directly for consistent markers, notifications and validation. Return PaneSetResult. */
export type PaneSetAccess = (request: PaneSetRequest) => unknown;

type PaneEntry = { sessionId?: unknown; terminal?: unknown; dest?: unknown };
const read = (paneSets: PaneSetAccess): PaneSetResult => paneSets({ kind: 'pane-sets-read' }) as PaneSetResult;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Read layout.panes as a map of pane IDs to objects or an empty map if malformed. The UI interprets layout. */
function panesOf(layout: object): Record<string, PaneEntry> {
  const panes = (layout as { panes?: unknown }).panes;
  return isObject(panes) ? panes as Record<string, PaneEntry> : {};
}

/**
 * Collect selected sets and referenced local sessions without children. Clear terminal panes by removing terminal and setting sessionId to null. Remove dest.
 * Preserve nonlocal session IDs for panes on other computers.
 */
export function collectPaneSets(store: SessionTransferStore, deps: TransferSessionDeps, paneSets: PaneSetAccess, selection: Extract<TransferSelection, { kind: 'pane-sets' }>): CollectedPaneSets {
  const all = new Map(read(paneSets).sets.map(set => [set.id, set]));
  const picked = [...new Set(selection.ids)].map(id => {
    const set = all.get(safeId(id));
    if (!set) throw new Error('transfer-missing-pane-set');
    return set;
  });
  const sessionIds = new Set<string>();
  const sets = picked.map((set): TransferPaneSet => {
    const layout = structuredClone(set.layout) as { panes?: unknown };
    const panes = panesOf(layout);
    for (const [paneId, entry] of Object.entries(panes)) {
      if (!isObject(entry)) continue;
      if (entry.terminal !== undefined) { panes[paneId] = { sessionId: null }; continue; }
      delete entry.dest;
      const id = entry.sessionId;
      if (typeof id !== 'string' || !ID.test(id)) continue;
      const session = deps.session(id);
      if (session && !session.temporary) sessionIds.add(id);
    }
    return { sourceId: safeId(set.id), name: set.name, layout, ...(set.manual ? { manual: true } : {}), ...(set.auto !== undefined ? { auto: set.auto } : {}), ...(set.copy !== undefined ? { copy: set.copy } : {}) };
  });
  const collected = collectSessions(store, deps, { kind: 'sessions', ids: [...sessionIds] });
  return { ...collected, paneSets: sets };
}

/** Include paneSet:<sourceId> rows (create or skip) and previewSessions rows. Allow only skip at the receiver's 9-set limit. */
export function previewPaneSets(store: SessionTransferStore, deps: TransferSessionDeps, paneSets: PaneSetAccess, manifest: TransferManifest, language: string): { items: TransferPreviewItem[]; projectTargets: TransferProjectTargets } {
  const { items: sessionItems, projectTargets } = previewSessions(store, deps, manifest, language);
  const carried = new Set((manifest.sessions ?? []).map(source => source.sourceId));
  let room = PANE_SETS_MAX - read(paneSets).sets.length;
  const setItems = (manifest.paneSets ?? []).map((set): TransferPreviewItem => {
    const entries = Object.values(panesOf(set.layout)).filter(isObject);
    const base = { key: `paneSet:${set.sourceId}`, itemKind: 'paneSet' as const, title: set.name, bytes: Buffer.byteLength(JSON.stringify(set.layout)), updatedAt: manifest.source.sentAt,
      state: 'new' as const, copyTitle: copyTitle(set.name, manifest.source.computerName, language), paneCount: entries.length,
      sessionPaneCount: entries.filter(entry => typeof entry.sessionId === 'string' && carried.has(entry.sessionId)).length };
    if (room <= 0) return { ...base, overLimit: true, defaultChoice: 'skip', choices: ['skip'] };
    room -= 1;
    return { ...base, defaultChoice: 'create', choices: ['create', 'skip'] };
  });
  return { items: [...setItems, ...sessionItems], projectTargets };
}

export interface PaneSetApplyInput extends SessionApplyInput { paneSets: PaneSetAccess }

/**
 * Build a new set with receiver IDs via localOf for packaged sessions (null if skipped or failed). Preserve IDs outside the package.
 * Strip terminal and dest again for older or manually assembled packages.
 */
function remapped(set: TransferPaneSet, localOf: ReadonlyMap<string, string | null>): PaneSetRecord {
  const layout = structuredClone(set.layout) as { panes?: unknown };
  const panes = panesOf(layout);
  for (const [paneId, entry] of Object.entries(panes)) {
    if (!isObject(entry)) continue;
    if (entry.terminal !== undefined) { panes[paneId] = { sessionId: null }; continue; }
    delete entry.dest;
    const id = entry.sessionId;
    if (typeof id === 'string' && localOf.has(id)) entry.sessionId = localOf.get(id) ?? null;
  }
  return { id: randomUUID(), name: set.name.slice(0, PANE_SET_NAME_MAX).replace(/[\uD800-\uDBFF]$/, ''), layout,
    ...(set.manual ? { manual: true } : {}), ...(set.auto !== undefined ? { auto: set.auto } : {}), ...(set.copy !== undefined ? { copy: set.copy } : {}) };
}

/**
 * Import sessions first via applySessions, then create sets using remapped IDs without overwriting. Report limit errors for count or size overflow.
 * Record each new set under the same undoId with local_kind 'pane-set'.
 */
export function applyPaneSets(input: PaneSetApplyInput): void {
  const { store, manifest, result, selected } = input;
  applySessions({ ...input, items: input.items.filter(item => item.itemKind === 'session') });
  const localOf = new Map<string, string | null>((manifest.sessions ?? []).map(source => [source.sourceId, null]));
  const existingOf = new Map(input.items.filter(item => item.existing).map(item => [item.key, item.existing!.id]));
  for (const entry of result.items) {
    const sourceId = entry.key.slice('session:'.length);
    if (!entry.key.startsWith('session:') || !localOf.has(sourceId)) continue;
    // Link skipped sessions to existing imports when possible to avoid empty panes.
    localOf.set(sourceId, entry.localId ?? (entry.choice === 'skip' ? existingOf.get(entry.key) ?? null : null));
  }
  const sources = new Map((manifest.paneSets ?? []).map(set => [set.sourceId, set]));
  const made: Array<{ key: string; record: PaneSetRecord }> = [];
  for (const item of input.items) {
    if (item.itemKind !== 'paneSet') continue;
    const choice = selected.get(item.key) ?? item.defaultChoice;
    const source = sources.get(item.key.slice('paneSet:'.length));
    if (choice !== 'create' || !source) {
      result.counts.skip++;
      result.items.push({ key: item.key, choice: 'skip', localId: null });
      continue;
    }
    made.push({ key: item.key, record: remapped(source, localOf) });
  }
  if (!made.length) return;
  let overflow = new Set<string>();
  let failed = false;
  try { overflow = new Set((input.paneSets({ kind: 'pane-sets-import', sets: made.map(entry => entry.record) }) as PaneSetResult).overflow.map(record => record.id)); }
  catch { failed = true; }
  const now = Date.now();
  for (const { key, record } of made) {
    if (failed || overflow.has(record.id)) {
      result.items.push({ key, choice: 'create', localId: null, errorCode: failed ? 'write-failed' : 'limit' });
      continue;
    }
    try {
      store.transfer.putUndo(input.undoId, 'pane-set', record.id, JSON.stringify({ created: record }), now);
    } catch {
      try { input.paneSets({ kind: 'pane-sets-save', removed: [record.id] }); } catch { /* Failed removal leaves the set without an undo row. */ }
      result.items.push({ key, choice: 'create', localId: null, errorCode: 'write-failed' });
      continue;
    }
    result.undoId = input.undoId;
    result.counts.create++;
    result.items.push({ key, choice: 'create', localId: record.id });
  }
}

/**
 * Delete newly created sets on undo. The caller runs undoSessions first so a refusal leaves all sets intact.
 * Skip deleted sets and return the number undone.
 */
export function checkPaneSetsUndo(paneSets: PaneSetAccess, rows: readonly UndoRow[]): void {
  const current = new Map(read(paneSets).sets.map(set => [set.id, set]));
  for (const row of rows) {
    const set = current.get(row.local_id);
    if (!set) continue;
    const created = (JSON.parse(row.record) as { created?: PaneSetRecord }).created;
    if (!created || JSON.stringify(created) !== JSON.stringify({ id: set.id, name: set.name, layout: set.layout, ...(set.manual ? { manual: true } : {}), ...(set.auto !== undefined ? { auto: set.auto } : {}), ...(set.copy !== undefined ? { copy: set.copy } : {}) })) throw new Error('transfer-undo-blocked');
  }
}

export function undoPaneSets(store: Pick<SessionStore, 'transfer'>, paneSets: PaneSetAccess, undoId: string, rows: readonly UndoRow[]): number {
  const ids = rows.filter(row => row.local_kind === 'pane-set').map(row => row.local_id);
  const present = new Set(read(paneSets).sets.map(set => set.id));
  const remove = ids.filter(id => present.has(id));
  if (remove.length) paneSets({ kind: 'pane-sets-save', removed: remove });
  for (const id of ids) store.transfer.deleteUndoItem(undoId, 'pane-set', id);
  return ids.length;
}
