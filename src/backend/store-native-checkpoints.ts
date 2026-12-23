import type { CheckpointRecord, Delegation, RestoreOp } from '../shared/contracts';
import { CHECKPOINT_KEEP_REQUESTS } from '../logic/write-undo';
import { storeNative, sqliteError, type SessionDb } from './store-native';
import type { SaveResult as Result } from './store-delegations';

function decode<T>(result: Result): T[] {
  return result.rows.map(raw => JSON.parse(raw) as T);
}

function first<T>(result: Result): T | undefined {
  return result.rows.length ? JSON.parse(result.rows[0]) as T : undefined;
}

export interface CheckpointState {
  isTemporary(id: string): boolean;
  TemporaryWriteError: new () => Error;
  readWrite(item: Record<string, unknown>): boolean;
}

interface CheckpointIndex {
  id: string; key: string; sessionId: string; turnId: string; ref: string;
  at: string; addedBytes: number | null; usedAt: number | null;
}

function checked(result: Result, state?: CheckpointState): Result {
  if (result.code === 2) throw sqliteError(result);
  if (result.code === 40 && state) throw new state.TemporaryWriteError();
  if (result.code) throw new Error(result.message);
  return result;
}

interface Native {
  scSaveCheckpoint(db: SessionDb, args: string[]): Result;
  scHasCheckpointKey(db: SessionDb, args: string[]): Result;
  scCheckpointRepos(db: SessionDb, args: string[]): Result;
  scReadCheckpoint(db: SessionDb, args: string[]): Result;
  scLastCheckpoint(db: SessionDb, args: string[]): Result;
  scTouchCheckpoints(db: SessionDb, args: string[]): Result;
  scListCheckpointIndex(db: SessionDb, args: string[]): Result;
  scRecentCheckpointRequests(db: SessionDb, args: string[]): Result;
  scReadCheckpointDelegation(db: SessionDb, args: string[]): Result;
  scCheckpointKeys(db: SessionDb, args: string[]): Result;
  scCheckpointGapKeys(db: SessionDb, args: string[]): Result;
  scBrowserProjectKeys(db: SessionDb, args: string[]): Result;
  scRuleTargetKeys(db: SessionDb, args: string[]): Result;
  scGithubPrFolders(db: SessionDb, args: string[]): Result;
  scRecentCheckpoints(db: SessionDb, args: string[]): Result;
  scDeleteCheckpoints(db: SessionDb, args: string[]): Result;
  scMarkCheckpointGap(db: SessionDb, args: string[]): Result;
  scTakeCheckpointGap(db: SessionDb, args: string[]): Result;
  scHasCheckpointGap(db: SessionDb, args: string[]): Result;
  scCheckpointsSince(db: SessionDb, args: string[]): Result;
  scCheckpointsOfOtherKeysSince(db: SessionDb, args: string[]): Result;
  scSaveRestoreOp(db: SessionDb, args: string[]): Result;
  scReadRestoreOp(db: SessionDb, args: string[]): Result;
  scRestoreOpByRequest(db: SessionDb, args: string[]): Result;
  scListRestoreOps(db: SessionDb, args: string[]): Result;
  scRestoreProtectedCheckpoints(db: SessionDb, args: string[]): Result;
}

export function saveCheckpoint(db: SessionDb, state: CheckpointState, value: CheckpointRecord, repo?: string, addedBytes?: number): void {
  checked(storeNative<Native>().scSaveCheckpoint(db, [String(Number(state.isTemporary(value.sessionId))), JSON.stringify(value), JSON.stringify([repo, addedBytes])]), state);
}

export function hasCheckpointKey(db: SessionDb, key: string): boolean {
  return checked(storeNative<Native>().scHasCheckpointKey(db, [key])).value > 0;
}

export function checkpointRepos(db: SessionDb): Array<{ key: string; repo: string }> {
  return decode(checked(storeNative<Native>().scCheckpointRepos(db, [])));
}

export function readCheckpoint(db: SessionDb, id: string): CheckpointRecord | undefined {
  return first(checked(storeNative<Native>().scReadCheckpoint(db, [id])));
}

export function lastCheckpoint(db: SessionDb, key: string): CheckpointRecord | undefined {
  return first(checked(storeNative<Native>().scLastCheckpoint(db, [key])));
}

export function touchCheckpoints(db: SessionDb, used: ReadonlyMap<string, number>): void {
  checked(storeNative<Native>().scTouchCheckpoints(db, [JSON.stringify(Object.fromEntries(used))]));
}

export function listCheckpointIndex(db: SessionDb, key?: string): CheckpointIndex[] {
  return decode(checked(storeNative<Native>().scListCheckpointIndex(db, key === undefined ? [] : [key])));
}

export function recentCheckpointRequests(db: SessionDb, sessionId: string): string[] {
  return decode(checked(storeNative<Native>().scRecentCheckpointRequests(db, [sessionId, String(CHECKPOINT_KEEP_REQUESTS)])));
}

export function readCheckpointDelegation(db: SessionDb, state: CheckpointState, sessionId: string, delegationId: string): Pick<Delegation, 'id' | 'status' | 'write'> | undefined {
  const item = first<Record<string, unknown>>(checked(storeNative<Native>().scReadCheckpointDelegation(db, [sessionId, delegationId])));
  return item && state.readWrite(item) ? item as Pick<Delegation, 'id' | 'status' | 'write'> : undefined;
}

export function checkpointKeys(db: SessionDb): string[] {
  return decode(checked(storeNative<Native>().scCheckpointKeys(db, [])));
}

export function checkpointGapKeys(db: SessionDb): string[] {
  return decode(checked(storeNative<Native>().scCheckpointGapKeys(db, [])));
}

export function browserProjectKeys(db: SessionDb): string[] {
  return decode(checked(storeNative<Native>().scBrowserProjectKeys(db, [])));
}

export function ruleTargetKeys(db: SessionDb): string[] {
  return decode(checked(storeNative<Native>().scRuleTargetKeys(db, [])));
}

export function githubPrFolders(db: SessionDb): string[] {
  return decode(checked(storeNative<Native>().scGithubPrFolders(db, [])));
}

export function recentCheckpoints(db: SessionDb, key: string, limit: number): CheckpointRecord[] {
  return decode(checked(storeNative<Native>().scRecentCheckpoints(db, [key, String(limit)])));
}

export function deleteCheckpoints(db: SessionDb, ids: string[]): void {
  checked(storeNative<Native>().scDeleteCheckpoints(db, [JSON.stringify(ids)]));
}

export function markCheckpointGap(db: SessionDb, key: string): void {
  checked(storeNative<Native>().scMarkCheckpointGap(db, [key, new Date().toISOString()]));
}

export function takeCheckpointGap(db: SessionDb, key: string): boolean {
  return checked(storeNative<Native>().scTakeCheckpointGap(db, [key])).value > 0;
}

export function hasCheckpointGap(db: SessionDb, key: string): boolean {
  return checked(storeNative<Native>().scHasCheckpointGap(db, [key])).value > 0;
}

export function checkpointsSince(db: SessionDb, id: string): CheckpointRecord[] {
  return decode(checked(storeNative<Native>().scCheckpointsSince(db, [id])));
}

export function checkpointsOfOtherKeysSince(db: SessionDb, key: string, at: string): CheckpointRecord[] {
  return decode(checked(storeNative<Native>().scCheckpointsOfOtherKeysSince(db, [key, at])));
}

export function saveRestoreOp(db: SessionDb, state: CheckpointState, value: RestoreOp): void {
  checked(storeNative<Native>().scSaveRestoreOp(db, [String(Number(state.isTemporary(value.sessionId))), JSON.stringify(value)]), state);
}

export function readRestoreOp(db: SessionDb, id: string): RestoreOp | undefined {
  return first(checked(storeNative<Native>().scReadRestoreOp(db, [id])));
}

export function restoreOpByRequest(db: SessionDb, requestId: string): RestoreOp | undefined {
  return first(checked(storeNative<Native>().scRestoreOpByRequest(db, [requestId])));
}

export function listRestoreOps(db: SessionDb, stages: string[]): RestoreOp[] {
  return decode(checked(storeNative<Native>().scListRestoreOps(db, [JSON.stringify(stages)])));
}

// Always query the database without caching to avoid stale lists after restore records change.
export function restoreProtectedCheckpoints(db: SessionDb): readonly string[] {
  return decode<string>(checked(storeNative<Native>().scRestoreProtectedCheckpoints(db, [])));
}
