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
import { resourcePolicy } from './hardware';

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
async function stateOf(item: Leftover): Promise<number> {
  const output = await runColumns('state', 'ps', ['-p', String(item.pid), '-o', 'lstart='], undefined, Float64Array.of(item.pid), item.startText);
  return output?.rows[0] ?? 2;
}

let running: Promise<SystemResourcesCleanupResult> | undefined;

async function cleanup(ownerRunning: (owner: string) => boolean): Promise<SystemResourcesCleanupResult> {
  const table = await readProcessColumns();
  // Throw on unreadable process tables because the result cannot distinguish failure from zero candidates.
  if (!table) throw new WireError(wire('wireEngine.local.processTableUnavailable'), '프로세스 목록을 읽지 못했습니다.');
  const api = processes();
  const selected = selectLeftovers(table, endedEngineRoots(), liveEngineRoots(), ownerRunning, true);
  if (!selected.length) return { stopped: 0, skipped: 0 };
  const roots: string[] = [];
  for (const { root, probe } of selected) {
    roots.push(probe === undefined || probe < 0 ? await sameProcess(root.pid, root.startId) : roots[probe]);
  }
  const [blocked, ...free] = api.cleanupFree(roots);
  const candidates = free.map(i => selected[i]);
  if (!candidates.length) return { stopped: 0, skipped: blocked };
  // Read all start times together, then signal each target without awaiting. On read failure throw before sending any signals.
  const starts = await startsOf(candidates);
  if (!starts) throw new WireError(wire('wireEngine.local.processTableUnavailable'), '프로세스 목록을 읽지 못했습니다.');
  const sent = new Float64Array(candidates.length);
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const now = starts.get(item.pid);
    if (now === undefined) { sent[i] = 1; continue; }
    const ownerLive = item.root.owner !== undefined && ownerRunning(item.root.owner);
    sent[i] = send(item, 15, now, ownerLive);
  }
  const [refused, ...signaled] = api.cleanupResults(sent, false);
  const skipped = blocked + refused;
  if (!signaled.length) return { stopped: 0, skipped };
  const { grace, killWait, escalate } = resourcePolicy();
  await pause(grace);
  const states = new Float64Array(signaled.length);
  const killed: number[] = [];
  for (let i = 0; i < signaled.length; i++) {
    const item = candidates[signaled[i]];
    states[i] = await stateOf(item);
    if (!escalate[states[i]] || (item.root.owner !== undefined && ownerRunning(item.root.owner))) continue;
    send(item, 9);
    killed.push(i);
  }
  if (killed.length) {
    await pause(killWait);
    for (const i of killed) states[i] = await stateOf(candidates[signaled[i]]);
  }
  const [stopped] = api.cleanupResults(states, true);
  return { stopped, skipped };
}

/** Share one cleanup result across concurrent calls. ownerRunning checks current owner activity as in the detail view. */
export function cleanupLeftovers(ownerRunning: (owner: string) => boolean): Promise<SystemResourcesCleanupResult> {
  if (process.platform === 'win32') return Promise.resolve({ stopped: 0, skipped: 0 });
  running ??= cleanup(ownerRunning).finally(() => { running = undefined; });
  return running;
}
