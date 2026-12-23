// Clean up processes left by finished sessions and delegations on macOS and Linux. Windows job objects handle termination. Signal only PIDs selected by leftovers.ts, never use pkill or killall.
// Check that exited root PIDs are free via process-tree sameProcess. Refresh all candidate start times with one queued ps call. Without awaiting, recheck owner activity and send SIGTERM immediately for matching start times.
// Count mismatches as skipped. Skip EPERM as an unowned process without counting termination. Throw on process table read failure.
// Repeat checks before SIGKILL after the grace period. Count only confirmed exits (missing or changed start times) as stopped.
import { wire, WireError } from '../../shared/i18n/wire';
import type { SystemResourcesCleanupResult } from '../../shared/requests/system-resources';
import { processes } from '../process-native';
import { sameProcess } from '../process-tree';
import { runColumns } from './exec';
import { selectLeftovers, type Leftover } from './leftovers';
import { endedEngineRoots, liveEngineRoots } from './owners';
import { readProcessColumns } from './processes';

/** Maximum processes per cleanup. */
const CLEANUP_MAX = 200;
/** Grace period between SIGTERM and SIGKILL. */
const GRACE_MS = 2_000;
/** Brief delay before verifying termination after SIGKILL. */
const KILL_WAIT_MS = 300;

/** Read raw start times by PID in one ps call, omitting absent PIDs. Filter the full table because ps -p exits 1 for any missing PID. Return null on failure. */
async function startsOf(items: readonly Leftover[]): Promise<Map<number, string> | null> {
  const output = await runColumns('starts', 'ps', ['-ax', '-o', 'pid=,lstart='], undefined, Float64Array.from(items, item => item.pid));
  if (output === null) return null;
  const starts = new Map<number, string>();
  const { rows } = output;
  let field = 0;
  let stamp = '';
  for (let i = 0; i < rows.length; i += 2) {
    if (!rows[i + 1]) stamp = output.field(field++);
    starts.set(rows[i], stamp);
  }
  return starts;
}

/** 0 sent, 1 gone, 2 identity mismatch, insufficient permission or other error, 3 owner running. */
function send(item: Leftover, signal: 9 | 15, current = item.startText, ownerLive = false): number {
  return processes().cleanupSignal(item.pid, signal, item.startText, current, ownerLive);
}

/** The unref'ed one-shot grace timer allows app shutdown. */
const pause = (ms: number): Promise<void> => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); });

/** After signaling, ended means absent or changed start time, same means still running and unknown means unreadable start time. */
async function stateOf(item: Leftover): Promise<'ended' | 'same' | 'unknown'> {
  const output = await runColumns('state', 'ps', ['-p', String(item.pid), '-o', 'lstart='], undefined, Float64Array.of(item.pid), item.startText);
  return (['same', 'ended', 'unknown'] as const)[output?.rows[0] ?? 2];
}

let running: Promise<SystemResourcesCleanupResult> | undefined;

async function cleanup(ownerRunning: (owner: string) => boolean): Promise<SystemResourcesCleanupResult> {
  const table = await readProcessColumns();
  // Throw on unreadable process tables because the result cannot distinguish failure from zero candidates.
  if (!table) throw new WireError(wire('wireEngine.local.processTableUnavailable'), '프로세스 목록을 읽지 못했습니다.');
  let skipped = 0;
  const rootFree = new Map<number, boolean>();
  const candidates = selectLeftovers(table, endedEngineRoots(), liveEngineRoots(), ownerRunning);
  // This call owns the selection. Compact only initially capped candidates with free root PIDs to the front.
  if (candidates.length > CLEANUP_MAX) candidates.length = CLEANUP_MAX;
  let kept = 0;
  for (const item of candidates) {
    let free = rootFree.get(item.root.pid);
    if (free === undefined) { free = (await sameProcess(item.root.pid, item.root.startId)) === 'gone'; rootFree.set(item.root.pid, free); }
    if (!free) { skipped += 1; continue; }
    candidates[kept++] = item;
  }
  candidates.length = kept;
  if (!candidates.length) return { stopped: 0, skipped };
  // Read all start times together, then signal each target without awaiting. On read failure throw before sending any signals.
  const starts = await startsOf(candidates);
  if (!starts) throw new WireError(wire('wireEngine.local.processTableUnavailable'), '프로세스 목록을 읽지 못했습니다.');
  const signaled: Leftover[] = [];
  for (const item of candidates) {
    const now = starts.get(item.pid);
    if (now === undefined) continue;
    // Recheck owner activity just before signaling because the session may have restarted since selection.
    const ownerLive = item.root.owner !== undefined && ownerRunning(item.root.owner);
    const sent = send(item, 15, now, ownerLive);
    if (sent === 0) signaled.push(item);
    else if (sent === 2) skipped += 1;
  }
  if (!signaled.length) return { stopped: 0, skipped };
  await pause(GRACE_MS);
  let stopped = 0;
  const killed: Leftover[] = [];
  for (const item of signaled) {
    const state = await stateOf(item);
    if (state === 'ended') { stopped += 1; continue; }
    if (state !== 'same' || (item.root.owner !== undefined && ownerRunning(item.root.owner))) continue;
    send(item, 9);
    killed.push(item);
  }
  if (killed.length) {
    await pause(KILL_WAIT_MS);
    for (const item of killed) if ((await stateOf(item)) === 'ended') stopped += 1;
  }
  return { stopped, skipped };
}

/** Share one cleanup result across concurrent calls. ownerRunning checks current owner activity as in the detail view. */
export function cleanupLeftovers(ownerRunning: (owner: string) => boolean): Promise<SystemResourcesCleanupResult> {
  if (process.platform === 'win32') return Promise.resolve({ stopped: 0, skipped: 0 });
  running ??= cleanup(ownerRunning).finally(() => { running = undefined; });
  return running;
}
