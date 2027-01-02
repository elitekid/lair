// Track engine process owners. AsyncLocalStorage confines the owner session ID to the run's asynchronous context.
// Record PID, start ID and owner at spawnEngine launch. Move exited roots to an in-memory history of the latest 200.
// Avoid importing process-tree.ts because it calls back through engine-children.ts, which imports this module.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EngineRootProcess } from '../engine-process';
import { resourcePolicy } from './hardware';
import { processes } from '../process-native';
import { COMMAND_OUTPUT_MAX, COMMAND_TIMEOUT_MS, enqueue } from './exec';

export interface EngineRoot {
  pid: number;
  /** Start ID matching process-tree.ts captureStartId (macOS ps lstart or Linux /proc stat start ticks). Null on Windows or failure. */
  startId: string | null;
  /** Session ID that started this run, undefined outside runs such as checks or summaries. */
  owner: string | undefined;
  engine: string;
  /** Launch time in ms. */
  startedAtMs: number;
  /** Detached macOS and Linux processes lead their own groups (group ID equals PID). Only these support leftover detection. */
  groupLeader: boolean;
  /** Exit time in ms for exited roots only. */
  endedAtMs?: number;
}

const ownerStore = new AsyncLocalStorage<{ sessionId: string; onStart?: (child: EngineRootProcess, groupLeader: boolean) => void }>();
const live = new Map<number, EngineRoot>();
let ended: EngineRoot[] = [];

/** Assign the session ID to engine processes started inside run and return its result unchanged. onStart receives each of them. */
export function withRunOwner<T>(sessionId: string, run: () => T, onStart?: (child: EngineRootProcess, groupLeader: boolean) => void): T {
  return ownerStore.run({ sessionId, onStart }, run);
}

/** Keep the owner but not onStart, for delegated workers: their own records decide what happens to them after a restart. */
export function withoutStartNotice<T>(run: () => T): T {
  const owner = ownerStore.getStore();
  return owner ? ownerStore.run({ sessionId: owner.sessionId }, run) : run();
}

/** Asynchronously read macOS or Linux start IDs via serialized commands. Return null on Windows or failure. */
async function readStartId(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    return processes().readLinuxOwnerStartId(`/proc/${pid}/stat`).catch(() => null);
  }
  if (process.platform === 'darwin') {
    return enqueue(() => processes().readMacOwnerStartId(['-p', String(pid), '-o', 'lstart='], COMMAND_TIMEOUT_MS, COMMAND_OUTPUT_MAX));
  }
  return null;
}

/** Called immediately after spawnEngine launches a process. Move it from live records to exited roots on exit. */
export function recordEngineRoot(child: EngineRootProcess, engine: string, detached: boolean): void {
  const pid = child.pid;
  if (pid === undefined) return;
  const owner = ownerStore.getStore();
  const record: EngineRoot = { pid, startId: null, owner: owner?.sessionId, engine, startedAtMs: Date.now(), groupLeader: detached && process.platform !== 'win32' };
  live.set(pid, record);
  owner?.onStart?.(child, record.groupLeader);
  // Update only the original record even if the process exits or its PID is reused during lookup.
  void readStartId(pid).then(id => { record.startId = id; });
  child.once('exit', () => {
    if (live.get(pid) === record) live.delete(pid);
    record.endedAtMs = Date.now();
    // Only session-owned roots qualify for cleanup. Exclude processes launched outside sessions such as login flows.
    const historyLimit = resourcePolicy().history[Number(record.groupLeader) + 2 * Number(!!record.owner)];
    if (!historyLimit) return;
    ended.push(record);
    if (ended.length > historyLimit) ended = ended.slice(-historyLimit);
  });
}

/** Live engine roots. */
export const liveEngineRoots = (): readonly EngineRoot[] => [...live.values()];

/** Latest 200 exited roots that led process groups. */
export const endedEngineRoots = (): readonly EngineRoot[] => ended;
