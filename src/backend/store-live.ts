import type { ChildResult, PendingRecovery, QueuedRequest } from '../shared/contracts';
import { installLive, touchLive, type LiveRead } from './live-copies';
import { sqliteError, storeNative, type SessionDb } from './store-native';

export interface LiveFields {
  queue?: QueuedRequest[];
  childResults?: ChildResult[];
  recovery?: PendingRecovery;
}

interface LiveNative {
  lvRead(db: SessionDb, id: string, knownRev: number): LiveRead;
  lvPut(db: SessionDb, id: string, names: string[], values: string[]): number;
  lvSettle(db: SessionDb, id: string, keep: boolean): number;
  lvForget(db: SessionDb, id: string): void;
}

export function openLive(db: SessionDb): () => void {
  const native = storeNative<LiveNative>();
  return installLive((id, known) => native.lvRead(db, id, known));
}

export function liveCall<T>(id: string, run: () => T): T {
  try { return run(); }
  finally { touchLive(id); }
}

export function checkLive(code: number): void {
  if (code) throw sqliteError({ value: code, message: `Live session update failed (${code})` });
}

export function putLive(db: SessionDb, id: string, fields: LiveFields): void {
  const values = Object.values(fields).map(value => JSON.stringify(value) ?? '');
  checkLive(liveCall(id, () => storeNative<LiveNative>().lvPut(db, id, Object.keys(fields), values)));
}

/** Returns an undo for the live values as they are now, for a failure after a native call already changed them. */
export function snapshotLive(db: SessionDb, id: string): () => void {
  const native = storeNative<LiveNative>();
  const before = native.lvRead(db, id, 0);
  checkLive(before.code);
  const values = [before.queueSet ? `[${before.queue.join(',')}]` : '', before.childResults, before.recovery];
  return () => {
    checkLive(liveCall(id, () => native.lvPut(db, id, ['queue', 'childResults', 'recovery'], values)));
    settleLive(db, id, true);
  };
}

export function settleLive(db: SessionDb, id: string, keep: boolean): void {
  checkLive(liveCall(id, () => storeNative<LiveNative>().lvSettle(db, id, keep)));
}

export function forgetLive(db: SessionDb, id: string): void {
  liveCall(id, () => storeNative<LiveNative>().lvForget(db, id));
}
