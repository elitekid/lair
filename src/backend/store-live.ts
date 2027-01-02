import type { ChildResult, Delegation, PendingRecovery, QueuedRequest, SessionView } from '../shared/contracts';
import { delegationsOf, forgetCopies, installLive, touchBudget, touchLive, type BudgetRead, type DelegationRead, type LiveRead } from './live-copies';
import { sqliteError, storeNative, type SessionDb } from './store-native';

export type ImportedThreads = Required<Pick<SessionView, 'engineThreads' | 'externalThread'>>;

export interface LiveFields extends Pick<SessionView, 'engineThreads' | 'externalThread'> {
  queue?: QueuedRequest[];
  childResults?: ChildResult[];
  recovery?: PendingRecovery;
}

interface LiveNative {
  bgRead(db: SessionDb, id: string, known: number): BudgetRead;
  bgSettle(db: SessionDb, id: string, keep: boolean): number;
  dlRead(db: SessionDb, id: string, known: number): DelegationRead;
  dlLoad(db: SessionDb, id: string, set: boolean, records: string[], dirty: boolean[], guard: boolean): number;
  dlPut(db: SessionDb, id: string, records: string[], removed: string[], order: string[], state: number): number;
  dlSettle(db: SessionDb, id: string, keep: boolean): number;
  dlForget(db: SessionDb, id: string): void;
  dlConflicts(db: SessionDb, session: string, id: string, expected: string, count: number): number;
  dlRemove(db: SessionDb, session: string, id: string): number;
  dlPutPaths(db: SessionDb, session: string, paths: { name: string; value: string }[], directory: boolean): number;
  lvRead(db: SessionDb, id: string, knownRev: number): LiveRead;
  lvPut(db: SessionDb, id: string, names: string[], values: string[]): number;
  lvSettle(db: SessionDb, id: string, keep: boolean): number;
  lvTemporary(db: SessionDb, id: string): number;
  lvForget(db: SessionDb, id: string): void;
}

export function openLive(db: SessionDb): () => void {
  const native = storeNative<LiveNative>();
  return installLive((id, known) => native.lvRead(db, id, known), (id, known) => native.dlRead(db, id, known),
    (id, known) => native.bgRead(db, id, known));
}

export function liveCall<T>(id: string, run: () => T, touch = touchLive): T {
  try { return run(); }
  finally { touch(id); }
}

export function checkLive(code: number): void {
  if (code) throw sqliteError({ value: code, message: `Live session update failed (${code})` });
}

export function putLive(db: SessionDb, id: string, fields: LiveFields): void {
  const values = Object.values(fields).map(value => JSON.stringify(value) ?? '');
  checkLive(liveCall(id, () => storeNative<LiveNative>().lvPut(db, id, Object.keys(fields), values)));
}

// Include preparation in the failure boundary: slOutcome can stage a binding before rows are built.
export function withLiveSave(db: SessionDb, id: string, write: () => void): void {
  let keep = false;
  try {
    write();
    keep = true;
  } finally {
    settleLive(db, id, keep);
  }
}

export function settleBudget(db: SessionDb, id: string, keep: boolean): void {
  checkLive(liveCall(id, () => storeNative<LiveNative>().bgSettle(db, id, keep), touchBudget));
}

/** Returns an undo for the live values as they are now, for a failure after a native call already changed them. */
export function snapshotLive(db: SessionDb, id: string): () => void {
  const native = storeNative<LiveNative>();
  const before = native.lvRead(db, id, 0);
  checkLive(before.code);
  const values = [before.queueSet ? `[${before.queue.join(',')}]` : '', before.childResults, before.recovery, before.threads, before.external];
  return () => {
    // The budget is still staged while the temporary ledger can refuse the turn.
    settleBudget(db, id, false);
    checkLive(liveCall(id, () => native.lvPut(db, id, ['queue', 'childResults', 'recovery', 'engineThreads', 'externalThread'], values)));
    settleLive(db, id, true);
  };
}

export function settleLive(db: SessionDb, id: string, keep: boolean): void {
  checkLive(liveCall(id, () => storeNative<LiveNative>().lvSettle(db, id, keep)));
}

export function temporaryLive(db: SessionDb, id: string): void {
  checkLive(storeNative<LiveNative>().lvTemporary(db, id));
}

export function forgetLive(db: SessionDb, id: string): void {
  const native = storeNative<LiveNative>();
  forgetCopies(id);
  native.lvForget(db, id);
  native.dlForget(db, id);
}

export function loadGuard(db: SessionDb, id: string, guard: Delegation[] = []): void {
  const rows = guard.map(item => JSON.stringify(item));
  checkLive(liveCall(id, () => storeNative<LiveNative>().dlLoad(db, id, rows.length > 0, rows, rows.map(() => false), true)));
}

/** Only import copies carry an explicit list. Unchanged entries share frozen projections. */
export function putImportedDelegations(db: SessionDb, id: string, items: Delegation[]): void {
  const prior = new Map(delegationsOf({ id })?.map(item => [item.id, item] as const));
  const records = items.flatMap(item => prior.get(item.id) === item ? [] : [JSON.stringify(item)]);
  const order = items.map(item => item.id);
  for (const key of order) prior.delete(key);
  checkLive(liveCall(id, () => storeNative<LiveNative>().dlPut(db, id, records, [...prior.keys()], order, 1)));
}

export function settleDelegations(db: SessionDb, id: string, keep: boolean): void {
  checkLive(liveCall(id, () => storeNative<LiveNative>().dlSettle(db, id, keep)));
}

export function putDelegationPaths(db: SessionDb, id: string, paths: { name: string; value: string }[], directory: boolean): void {
  checkLive(liveCall(id, () => storeNative<LiveNative>().dlPutPaths(db, id, paths, directory)));
}

export function recordConflicts(db: SessionDb, session: string, id: string, expected: string, count: number): void {
  checkLive(liveCall(session, () => storeNative<LiveNative>().dlConflicts(db, session, id, expected, count)));
}

export function removeDelegation(db: SessionDb, session: string, id: string): void {
  checkLive(liveCall(session, () => storeNative<LiveNative>().dlRemove(db, session, id)));
}
