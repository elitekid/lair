// Handle pane-sets-read, pane-sets-save and pane-sets-import.
// Store one set per pane_sets row in src/backend/store-pane-sets.ts. Inject callbacks without importing service or storage classes.
// paneSetHandlers commits changes in one transaction. Notify via deps.changed() only on changes so only pane-sets views refresh.
import { randomUUID } from 'node:crypto';
import { autoPaneTree, leaves, MAX_LEAVES, type autoGrid, type TreeNode } from '../../logic/pane-layout-tree';
import { isDeepStrictEqual } from 'node:util';
import { setIdentity } from '../../logic/pane-set-identity';
import { isPaneNode, layoutSessions, otherSetSessions, paneSession, pruneLayout } from '../../logic/pane-set-prune';
import type { Session } from '../../shared/contracts';
import { PANE_SETS_MAX, PANE_SET_RECORD_MAX } from '../../shared/pane-sets-policy';
import type { PaneSetRecord, PaneSetResult } from '../../shared/requests/pane-sets';
import type { PaneSetRow, PaneSetWrite } from '../store-pane-sets';
import type { AppRequestHandlers } from './types';

type Child = Pick<Session, 'id' | 'parent' | 'temporary' | 'terminal' | 'engine' | 'projectPath' | 'createdAt' | 'turns'>;

export interface PaneSetDeps {
  tables(): { rows(): readonly PaneSetRow[]; write(change: PaneSetWrite, insideSession?: boolean): void };
  running(id: string): boolean;
  terminalLive(sessionId: string): boolean;
  session(id: string): Pick<Session, 'parent'> | undefined;
  childLinks(parent: string): Iterable<Child>;
  /** Notify of changes. */
  changed(): void;
  /** Require confirmed deletion during this run. Locally absent conversations may belong to other computers. */
  deleted(sessionId: string): boolean;
}

// Keep automatic layout exceptions within the set row. Windows, clones and exports never own them.
type ChildEntry = { child: string; parent: string; declined?: string[]; closed?: true };
type Stored = PaneSetRecord & { children?: ChildEntry[] };

/** Read set records from storage. Exclude corrupt rows from display without ever deleting them. */
function readRows(rows: readonly PaneSetRow[]) {
  const positions = new Map<string, number>();
  const sets = new Map<string, Stored>();
  const cleaned = new Set<string>();
  const owners = new Map<string, string>();
  for (const row of rows) {
    positions.set(row.id, row.position);
    try {
      const value = JSON.parse(row.record) as Stored | null;
      if (!value || typeof value !== 'object' || value.id !== row.id) continue;
      // Keep legacy duplicates in the first set by list order. Preserve remaining layouts and empty panes.
      const layout = owners.size ? pruneLayout(value.layout, id => owners.has(id), true) : null;
      for (const key of layoutSessions(layout ?? value.layout)) owners.set(key, row.id);
      if (layout) cleaned.add(row.id);
      sets.set(row.id, layout ? { ...value, layout } : value);
    } catch { /* Leave unreadable rows intact. */ }
  }
  return { positions, sets, cleaned, owners };
}

/** Return a copy with missing conversation panes closed or the original when unchanged. */
const pruned = <T extends PaneSetRecord>(record: T, gone: (id: string) => boolean): T => {
  const layout = pruneLayout(record.layout, gone, record.manual);
  return layout ? { ...record, layout } : record;
};

const tooBig = (record: PaneSetRecord): boolean => JSON.stringify(record).length > PANE_SET_RECORD_MAX;

type Layout = { tree: TreeNode; panes: Record<string, { sessionId: string | null; terminal?: unknown; autoChild?: true }>; focusedPaneId: string };
type Grid = ReturnType<typeof autoGrid>;
type IncomingLayout = Layout & { grid?: Grid; occupied?: unknown; closedChildren?: unknown; displacedChildren?: unknown; resetAuto?: unknown };
/**
 * Restore running engine terminal panes omitted by legacy layouts without revisions. Preserve names and other edits.
 * incoming covers all open conversations in this request. Skip moved panes. Reuse vacant pane IDs or append within capacity. The UI retains overflow.
 */
function keepLive(record: PaneSetRecord, stored: Stored, incoming: ReadonlySet<string>, live: (sessionId: string) => boolean): PaneSetRecord {
  const base = record.layout as Layout;
  const old = stored.layout as Layout;
  if (!isPaneNode(base?.tree) || !base.panes || !isPaneNode(old?.tree) || !old.panes) return record;
  let tree: TreeNode = base.tree;
  const panes = { ...base.panes };
  let changed = false;
  for (const key of leaves(old.tree)) {
    const pane = old.panes[key];
    const id = pane ? paneSession(pane) : null;
    if (!pane || !id || incoming.has(id) || !live(id)) continue;
    const here = leaves(tree).includes(key) ? panes[key] : undefined;
    if (here && !paneSession(here) && !here.terminal) { panes[key] = pane; changed = true; continue; }
    if (leaves(tree).length >= MAX_LEAVES) continue;
    const added = here || panes[key] ? `pane-kept-${randomUUID().slice(0, 8)}` : key;
    panes[added] = pane;
    changed = true;
    tree = record.manual ? { type: 'split', dir: 'h', a: tree, b: { type: 'leaf', paneId: added }, sizeA: 0.5 } : autoPaneTree([...leaves(tree), added]);
  }
  return changed ? { ...record, layout: { ...base, tree, panes } } : record;
}

/** Older clients also send set records. Leave unreadable layouts unchanged. */
function paneOrder(layout: Layout): string[] {
  if (!isPaneNode(layout?.tree) || !layout.panes) return [];
  const ids = leaves(layout.tree);
  return ids.every(id => typeof id === 'string' && layout.panes[id]) ? ids : [];
}

export function createPaneSetRequests(deps: PaneSetDeps) {
  /** Increment on each change. Restart from the current time to keep revisions monotonic. */
  let revision = Date.now();
  // Cache up to nine rows. For child-only changes replace only committed rows after reading the list.
  let cached: ReturnType<typeof readRows> | undefined;
  const current = () => cached ??= readRows(deps.tables().rows());
  /** Always include partial to distinguish legacy responses. Flag omitted unreadable rows so recipients know the list is incomplete. Preserve stored rows. */
  const view = (overflow: PaneSetRecord[]): PaneSetResult => {
    const { sets, positions } = current();
    const records = [...sets.values()].map(({ children, ...record }) => record);
    return { sets: structuredClone(records), revision, overflow, partial: sets.size < positions.size };
  };
  /** Apply changes, advance the revision and notify only when something changed. */
  const committed = (replaced?: ReturnType<typeof readRows>) => {
    cached = replaced;
    revision = Math.max(revision + 1, Date.now());
    deps.changed();
  };
  const commit = (change: Omit<PaneSetWrite, 'now'>): void => {
    if (!change.put.length && !change.remove.length) return;
    deps.tables().write({ ...change, now: Date.now() });
    committed();
  };
  // Keep last reported row and column counts in memory per set. New windows adjust on first measurement.
  const grids = new Map<string, Grid>();
  let lastGrid: Grid | undefined;

  function refill(record: Stored, held: ReadonlyMap<string, string> | ReadonlySet<string>, busy: readonly string[] = [], creating?: Child, reset = false, previous?: Layout): Stored {
    if (record.manual) return record;
    const layout = record.layout as Layout;
    const ids = paneOrder(layout);
    if (!ids.length) return record;
    const grid = grids.get(record.id) ?? lastGrid;
    const limit = grid ? Math.min(MAX_LEAVES, grid.rows * grid.columns) : ids.length;
    const panes = { ...layout.panes };
    const shown = new Map<string, string>();
    const vacant: string[] = [];
    for (const key of ids) {
      const pane = panes[key];
      const sessionId = paneSession(pane);
      if (sessionId) shown.set(sessionId, key);
      else if (!pane.terminal && !busy.includes(key)) vacant.push(key);
    }
    if (!shown.size && ids.length === 1) return record;

    // Automatic layout fills vacancies without removing conversations. Only manual close, move and insert operations change membership.
    const exceptions = new Map(record.children?.map(entry => [entry.child, entry]));
    let changed = false;
    const working: Child[] = [];
    const waiting: Child[] = [];
    function consider(child: Child) {
      const key = shown.get(child.id);
      if (key) {
        // On re-enabling automatic layout, adopt existing child panes and preserve manually placed engine terminals.
        if (reset && !panes[key].terminal && !panes[key].autoChild) {
          panes[key] = { ...panes[key], autoChild: true };
          changed = true;
        }
        return;
      }
      if (held.has(child.id) || exceptions.get(child.id)?.closed) return;
      const running = child.terminal ? ['working', 'asking'].includes(child.terminal.state ?? '') : deps.running(child.id);
      if (running) {
        if (working.length < limit) working.push(child);
      } else if (waiting.length < limit) waiting.push(child);
    }
    for (const parent of shown.keys()) {
      for (const child of deps.childLinks(parent)) {
        // Delegated screen work stays a card in its parent until the user opens it.
        if (child.parent?.role !== 'screen' && !child.temporary && !deps.deleted(child.id)) consider(child);
      }
      if (creating?.parent?.sessionId === parent && creating.parent.role !== 'screen') consider(creating);
    }

    const remove = (key: string) => {
      ids.splice(ids.indexOf(key), 1);
      delete panes[key];
      changed = true;
    };
    const oldOrder = previous && !reset ? paneOrder(previous) : [];
    const gaps = oldOrder.filter(key => !panes[key]);
    for (const child of [...working, ...waiting]) {
      if (!child.parent || !shown.has(child.parent.sessionId)) continue;
      const declined = exceptions.get(child.id)?.declined;
      const empty = vacant.findIndex(key => !declined?.includes(key));
      let key: string;
      if (empty >= 0) key = vacant.splice(empty, 1)[0];
      else if (ids.length < limit) {
        key = 'pane-' + randomUUID();
        const gap = gaps.shift();
        ids.splice(gap ? oldOrder.indexOf(gap) : ids.length, 0, key);
      } else continue;
      panes[key] = child.terminal
        ? { autoChild: true, sessionId: null, terminal: { sessionId: child.id, shellId: child.engine, engine: child.engine, cwd: child.projectPath } }
        : { autoChild: true, sessionId: child.id };
      changed = true;
    }
    if (reset) for (const key of vacant) if (ids.length > 1) remove(key);
    // Hide overflow temporarily in narrow windows without persisting the smaller layout so widening restores it.
    const keepTree = !reset && (!grid || ids.length > limit);
    const tree = keepTree ? layout.tree : autoPaneTree(ids, grid);
    if (!changed && isDeepStrictEqual(tree, layout.tree)) return record;
    const focusedPaneId = panes[layout.focusedPaneId] ? layout.focusedPaneId : ids[0];
    return { ...record, layout: { ...layout, tree, panes, focusedPaneId } };
  }

  function saved(record: PaneSetRecord, held: ReadonlyMap<string, string>, prior?: Stored): Stored {
    const { occupied, closedChildren, displacedChildren, resetAuto, grid: measured, ...layout } = record.layout as IncomingLayout;
    const reset = !record.manual && (resetAuto === true || !!prior?.manual);
    // Preserve the previous grid on single-column web or narrow window measurements. Accept the first grid to allow automatic panes.
    const narrow = measured?.columns === 1 && !!(grids.get(record.id) ?? lastGrid);
    const grid = narrow && !reset ? undefined : measured;
    if (grid && [grid.columns, grid.rows].every(n => Number.isInteger(n) && n >= 1 && n <= MAX_LEAVES)) {
      // When re-enabled in a narrow window, use the measurement for this layout only without saving it.
      if (!narrow) grids.set(record.id, lastGrid = { columns: grid.columns, rows: grid.rows });
    }
    const busy = Array.isArray(occupied) ? occupied.filter(id => typeof id === 'string') : [];
    const closed = new Set<string>(Array.isArray(closedChildren) ? closedChildren.filter(id => typeof id === 'string') : []);
    const displaced = new Set(Array.isArray(displacedChildren) ? displacedChildren : []);
    // Rebuild waiting entries from the parent index. Persist only manually closed children and draft-blocked positions.
    const children = new Map<string, ChildEntry>();
    if (!reset) {
      // Reserve yielded panes only while occupied by manual conversations or drafts. Allow reuse once vacant or automatic.
      const kept = (key: string) => {
        const pane = layout.panes?.[key];
        if (!pane) return false;
        const id = paneSession(pane);
        // Preserve reservations when a saving window omits drafts because vacancy is unknown.
        if (!id) return !Array.isArray(occupied) || busy.includes(key);
        const old = (prior?.layout as Layout | undefined)?.panes?.[key];
        return !(old?.autoChild && paneSession(old) === id);
      };
      for (const entry of prior?.children ?? []) {
        if (entry.closed && !held.has(entry.child)) children.set(entry.child, entry);
        else if (entry.declined?.length) {
          const declined = entry.declined.filter(kept);
          if (declined.length) children.set(entry.child, { ...entry, declined });
        }
      }
      const before = prior?.layout as Layout;
      for (const key of paneOrder(before)) {
        const child = paneSession(before.panes[key]);
        if (!child || held.has(child)) continue;
        const parent = deps.session(child)?.parent?.sessionId;
        if (!parent) continue;
        // A displaced automatic child cannot reclaim a manually occupied pane.
        // Compare layouts before and after saving because opening another conversation in an acknowledged automatic pane leaves no conflict or displacement marker.
        const now = layout.panes?.[key] && paneSession(layout.panes[key]);
        const replaced = !!now && now !== child;
        if (displaced.has(child) || (before.panes[key].autoChild && !record.manual && replaced)) {
          if (replaced) {
            children.set(child, { child, parent, declined: [...new Set([...(children.get(child)?.declined ?? []), key])] });
          }
          continue;
        }
        if (busy.includes(key) && layout.panes?.[key]?.sessionId === null && !closed.has(child)) {
          const declined = new Set(children.get(child)?.declined);
          declined.add(key);
          children.set(child, { child, parent, declined: [...declined] });
        } else if (!layout.panes?.[key]) closed.add(child);
      }
    }
    // Manual child closures within the same scheduled save after re-enabling create new exceptions.
    for (const child of closed) {
      const parent = deps.session(child)?.parent?.sessionId;
      if (parent && !held.has(child)) children.set(child, { child, parent, closed: true });
    }
    // Restore automatic assignment markers removed by UI normalization only for unchanged pane and conversation pairs.
    if (!record.manual && prior && !prior.manual) {
      const before = prior.layout as Layout;
      for (const key of paneOrder(layout)) {
        const pane = before.panes?.[key];
        if (pane?.autoChild && paneSession(pane) === paneSession(layout.panes[key])) {
          layout.panes[key] = { ...layout.panes[key], autoChild: true };
        }
      }
    }
    const next: Stored = { ...record, layout };
    if (children.size) next.children = [...children.values()];
    if (!grid && !reset && !closed.size && !busy.length && prior && isDeepStrictEqual(layout, prior.layout)) return next;
    return refill(next, held, busy, undefined, reset, prior?.layout as Layout);
  }

  return {
    /** Commit creation and separation with the conversation. After run start or finish, write only layout changes. */
    childPane(parent: string, child: string, action: 'open' | 'sync' | 'detach', creating?: Child) {
      const state = current();
      const { sets, owners, positions } = state;
      const target = owners.get(parent);
      if (action !== 'detach' && !target) return;
      const put: PaneSetRow[] = [];
      const updates = new Map<string, Stored>();
      for (const id of action === 'detach' ? sets.keys() : [target!]) {
        const record = sets.get(id)!;
        let next: Stored;
        if (action === 'detach') {
          if (!record.children?.some(entry => entry.child === child && entry.parent === parent)) continue;
          const children = record.children.filter(entry => entry.child !== child);
          next = { ...record, children };
          if (!children.length) delete next.children;
        } else {
          next = refill(record, owners, [], creating);
          if (next === record) return;
        }
        const data = JSON.stringify(next);
        if (data.length > PANE_SET_RECORD_MAX) return;
        put.push({ id, position: positions.get(id)!, record: data });
        updates.set(id, next);
      }
      if (!put.length) return;
      const write = () => deps.tables().write({ put, remove: [], now: Date.now() }, action !== 'sync');
      const applied = () => {
        // With legacy duplicates, clearing a pane can also change membership in later sets.
        if (state !== cached || state.cleaned.size) return committed();
        for (const [id, next] of updates) {
          for (const key of layoutSessions(sets.get(id)!.layout)) owners.delete(key);
          for (const key of layoutSessions(next.layout)) owners.set(key, id);
          sets.set(id, next);
        }
        committed(state);
      };
      if (action !== 'sync') return { write, committed: applied };
      write();
      applied();
    },
    /** Ordered sets and revision. */
    read(): PaneSetResult { return view([]); },

    /**
     * Apply changed sets only. Delete, upsert and then reorder. Preserve existing ID positions and append new IDs.
     * Return new or edited sets exceeding nine entries or size limits in overflow. Keep sets omitted from order at the end.
     * On optional revision mismatch, return conflict and the current list without writing so callers can merge and retry. Without revision restore only omitted running engine terminals.
     */
    save(upsert: readonly PaneSetRecord[], removed: readonly string[], order: readonly string[] | undefined, expected?: number): PaneSetResult {
      if (expected !== undefined && expected !== revision) return { ...view([]), conflict: true };
      const { positions: before, sets: previous, cleaned, owners } = current();
      const ids = [...before.keys()].filter(id => !removed.includes(id));
      const put = new Map<string, PaneSetRecord>();
      const overflow: PaneSetRecord[] = [];
      // Return filtered conversations so the UI removes them from placed immediately and avoids restoring them.
      const cut = new Set<string>();
      const gone = (id: string): boolean => { const deleted = deps.deleted(id); if (deleted) cut.add(id); return deleted; };
      // Prevent stale layouts from other windows from restoring deleted conversations.
      const records = upsert.map(item => pruned(item, gone));
      const incoming = expected === undefined ? new Set(records.flatMap(item => layoutSessions(item.layout))) : undefined;
      for (let record of records) {
        const stored = previous.get(record.id);
        if (incoming && stored) record = keepLive(record, stored, incoming, deps.terminalLive);
        if (tooBig(record)) { overflow.push(record); continue; }
        if (!ids.includes(record.id)) {
          if (ids.length >= PANE_SETS_MAX) { overflow.push(record); continue; }
          ids.push(record.id);
        }
        put.set(record.id, record);
      }
      const ordered = order ? [...order.filter((id, at) => ids.includes(id) && order.indexOf(id) === at), ...ids.filter(id => !order.includes(id))] : ids;
      // Preserve membership in unchanged sets. Retained membership takes priority over new assignments in this request.
      const held = new Map<string, string>();
      for (const [key, id] of owners) {
        if (!put.has(id) && !removed.includes(id)) held.set(key, id);
      }
      for (const id of ordered) {
        const pending = put.get(id);
        if (!pending) continue;
        for (const key of layoutSessions(pending.layout)) {
          if (!held.has(key) || (owners.get(key) === id && !removed.includes(id))) held.set(key, id);
        }
      }
      // Fill vacancies with children only after assigning every explicit position.
      const moves = ordered.flatMap((id, position) => {
        const pending = put.get(id);
        const stored = previous.get(id);
        let record = cleaned.has(id) ? stored : undefined;
        if (pending) {
          const layout = pruneLayout(pending.layout, key => held.get(key) !== id, true);
          const placed = layout ? { ...pending, layout } : pending;
          record = saved(placed, held, stored);
          if (tooBig(record)) { overflow.push(pending); return []; }
          if (record.layout !== placed.layout) {
            for (const key of layoutSessions(record.layout)) held.set(key, id);
          }
        }
        // Skip writing, notifying and advancing revisions if normalized content and positions match storage, including legacy resaves.
        if (record && stored && !cleaned.has(id) && before.get(id) === position && isDeepStrictEqual(stored, record)) return [];
        if (record) return [{ id, position, record: JSON.stringify(record) }];
        return before.get(id) === position ? [] : [{ id, position }];
      });
      commit({ put: moves, remove: removed.filter(id => before.has(id)) });
      for (const id of removed) if (!put.has(id)) grids.delete(id);
      return cut.size ? { ...view(overflow), pruned: [...cut] } : view(overflow);
    },

    /**
     * Close deleted conversation panes across all sets including hidden ones. Skip unchanged writes and notifications. Suppress failures because deletion already completed.
     * Close only confirmed deletions to preserve remote conversations. For bulk deletion such as import undo, call once after all deletions.
     */
    prune(ids: readonly string[]): void {
      if (!ids.length) return;
      const gone = (id: string): boolean => ids.includes(id);
      try {
        const { positions, sets: previous } = current();
        const sets = new Map(previous);
        const put = [...sets].flatMap(([id, record]) => {
          const layout = pruneLayout(record.layout, gone, record.manual);
          const children = record.children?.filter(entry => !gone(entry.child) && !gone(entry.parent));
          if (!layout && children?.length === record.children?.length) return [];
          const next = refill({ ...record, layout: layout ?? record.layout, children }, otherSetSessions(sets.values(), id), [], undefined, false, record.layout as Layout);
          sets.set(id, next);
          return [{ id, position: positions.get(id)!, record: JSON.stringify(next) }];
        });
        commit({ put, remove: [] });
      } catch { /* Preserve deletion on cleanup failure. Close the pane when opened. */ }
    },

    /**
     * Merge legacy sets by appending up to nine. Skip existing IDs and matching setIdentity values in storage or this batch without counting duplicates as overflow.
     * Deduplicate within the transaction to prevent simultaneous window imports from creating duplicates. Return unadded sets including oversized ones in overflow.
     */
    importSets(sets: readonly PaneSetRecord[]): PaneSetResult {
      const { positions, sets: previous } = current();
      const known = new Set(positions.keys());
      const keys = new Set<string>();
      const setsInUse = [...previous.values()];
      for (const record of setsInUse) {
        const key = setIdentity(record);
        if (key !== null) keys.add(key);
      }
      const put: PaneSetWrite['put'] = [];
      const overflow: PaneSetRecord[] = [];
      let next = Math.max(-1, ...positions.values()) + 1;
      for (const raw of sets) {
        let record = pruned(raw, deps.deleted); // Prevent another window's stale cache from restoring deleted conversations.
        if (known.has(record.id)) continue;
        const key = setIdentity(record);
        if (key !== null && keys.has(key)) continue;
        const held = otherSetSessions(setsInUse, record.id);
        const layout = pruneLayout(record.layout, id => held.has(id), true);
        if (layout) record = { ...record, layout };
        if (tooBig(record) || known.size >= PANE_SETS_MAX) { overflow.push(record); continue; }
        put.push({ id: record.id, position: next, record: JSON.stringify(record) });
        next += 1;
        setsInUse.push(record);
        known.add(record.id);
        if (key !== null) keys.add(key);
      }
      commit({ put, remove: [] });
      return view(overflow);
    },
  };
}

export type PaneSetRequests = ReturnType<typeof createPaneSetRequests>;

/** Request kinds matching paneSetHandlers entries. */
export type PaneSetKind = 'pane-sets-read' | 'pane-sets-save' | 'pane-sets-import';

export function paneSetHandlers(a: PaneSetRequests): AppRequestHandlers<PaneSetKind> {
  return {
    'pane-sets-read': () => a.read(),
    'pane-sets-save': request => a.save(request.upsert ?? [], request.removed ?? [], request.order, request.revision),
    'pane-sets-import': request => a.importSets(request.sets),
  };
}
