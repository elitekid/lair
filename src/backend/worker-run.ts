import { processes } from './process-native';

/** groupLastSeen tracks the last observation of known members per group. With expandGroups, cleanup also terminates live processes in those groups (workers only). */
interface RunTracker { rootPid: number; seen: Map<number, string>; groupLastSeen: Map<number, number>; expandGroups: boolean; timer: ReturnType<typeof setInterval> | undefined; reading: boolean }
const trackers = new Map<string, RunTracker>();
let schedule: readonly number[] | undefined;
function workerPlan() { return schedule ??= processes().workerPlan(); }
/** Surviving descendants (PID to start time). Retry SIGKILL on every subsequent call while the same process is alive. */
const lingering = new Map<number, string>();
let lingerTimer: ReturnType<typeof setInterval> | undefined;

function psCommandError(args: string[]): Error {
  return new Error('Command failed: /bin/ps ' + args.join(' '));
}

/** Batch only requests arriving together before execution. Rechecks before and after signaling never join an in-progress ps. */
function psReader(args: string[], maxBuffer: number, tracking: boolean) {
  let queued: Promise<Buffer> | undefined;
  let queuedTimeout = 0;
  let joinedTimeout: number | undefined;
  return (timeout: number, batchTimers = false): Promise<Buffer> => {
    if (queued && timeout === joinedTimeout) return queued;
    const deadline = processes().psCaptureAction(queued ? 0 : -1, performance.now(), timeout, queuedTimeout);
    if (deadline === -1) {
      joinedTimeout = timeout;
      return queued!;
    }
    joinedTimeout = undefined;
    queuedTimeout = timeout;
    const request = new Promise<Buffer>((resolve, reject) => {
      function start() {
        if (queued === request) queued = undefined;
        try {
          processes().readReservedPs(args, deadline, performance.now(), Date.now(), maxBuffer, process.platform, tracking).then(bytes => {
            if (!bytes) reject(psCommandError(args));
            else resolve(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          }, reject);
        } catch (error) { reject(error); }
      }
      // Microtasks run even between tracking timers expiring in the same turn.
      if (batchTimers) setImmediate(start);
      else queueMicrotask(start);
    });
    queued = request;
    return request;
  };
}

/** macOS 26 hides other processes' environments. Use only ancestry, process groups and start times. */
const trackingTable = psReader(['-ax', '-o', 'pid=,ppid=,pgid=,lstart='], 16 * 1024 * 1024, true);
export const readDescendantTable = psReader(['-A', '-o', 'pid=,ppid=,pgid='], 8 * 1024 * 1024, false);

function readProcessTable(): Promise<Buffer | undefined> {
  return trackingTable(workerPlan()[2]).catch(() => undefined);
}

/** After ps completes, evaluate the latest markers and group timestamps and apply changes in the same turn. */
function observe(tracker: RunTracker, ps: Buffer, live: boolean, verified = false): LiveSnapshot | undefined {
  const api = processes();
  const sampledAt = Date.now();
  let plan: Float64Array;
  try {
    const history = live ? tracker.groupLastSeen : undefined;
    plan = verified ? api.adoptRun(ps, tracker.rootPid, process.pid, [])
      : api.observeTable(ps, [...tracker.seen.keys()], [...tracker.seen.values()], history ? [...history.keys()] : [],
        history ? [...history.values()] : [], tracker.rootPid, process.pid, process.pid, sampledAt, tracker.expandGroups, live);
  } catch {
    return undefined;
  }
  if (!plan.length) return undefined;
  let dates: number[] | undefined;
  let markers: Map<number, string> | undefined;
  if (live && tracker.expandGroups) {
    for (let at = 1; at < plan.length; at += 5) {
      if (plan[at + 2] === -1 || plan[at + 4] === -1) continue;
      const marker = ps.toString('utf8', plan[at + 2], plan[at + 3]);
      (markers ??= new Map()).set(at, marker);
      (dates ??= []).push(Date.parse(marker));
    }
    if (dates && api.screenOrphans(plan, dates) !== dates.length) return undefined;
  }
  const pids: number[] = [];
  for (let at = 1; at < plan.length; at += 5) {
    const pid = plan[at];
    if (pid === 0) continue;
    const group = plan[at + 1];
    if (plan[at + 2] !== -1) {
      tracker.seen.set(pid, markers?.get(at) ?? ps.toString('utf8', plan[at + 2], plan[at + 3]));
    }
    if (group !== -1) tracker.groupLastSeen.set(group, sampledAt);
    if (live) pids.push(pid);
  }
  return { pids, rootGroupSafe: Boolean(plan[0]) };
}

/**
 * Start tracking our own child. Every 0.5 seconds scan the process table and add descendants of rootPid to a set of PID and start time pairs.
 * A root not seen yet is accepted only while it is our child, so an unrelated process that reused its PID is left alone. A double fork within 0.5 seconds may escape ancestry tracking but remains within the boundary. Forced app termination loses the tracking set.
 */
export function trackRun(runId: string, rootPid: number | undefined, expandGroups = false): void {
  if (lingering.size) void killLingering();
  if (!rootPid || trackers.has(runId)) return;
  startTracking(runId, createTracker(rootPid, expandGroups));
}

/**
 * Track a process that is not our child, such as one an earlier app run left behind. verify runs after the table is read,
 * so the root adopted from that table is the verified process. A failed lookup is retried because the caller gets no
 * second chance. Return false without tracking if it still cannot be confirmed.
 */
export async function trackVerified(runId: string, rootPid: number, verify: () => Promise<boolean>): Promise<boolean> {
  const plan = workerPlan();
  // Slots 3..5 specify the delay after each failed lookup.
  for (let attempt = 0; ; attempt++) {
    const ps = await readProcessTable();
    if (ps && await verify()) {
      const tracker = createTracker(rootPid, false);
      if (!observe(tracker, ps, false, true)) return false;
      startTracking(runId, tracker);
      return true;
    }
    const delay = plan[3 + attempt];
    if (!delay) return false;
    await new Promise<void>(resolve => setTimeout(resolve, delay));
  }
}

function createTracker(rootPid: number, expandGroups: boolean): RunTracker {
  return { rootPid, seen: new Map(), groupLastSeen: new Map(), expandGroups, reading: false, timer: undefined };
}

function startTracking(runId: string, tracker: RunTracker): void {
  const plan = workerPlan();
  function tick(periodic = false): void {
    if (tracker.reading) return;
    tracker.reading = true;
    try {
      const batch = plan[20 + 3 * Number(periodic) + Math.min(trackers.size, 2)];
      void trackingTable(plan[2], !!batch).then(onTable, onFailure);
    } catch (error) {
      untrackWorkerRun(runId);
      if (!periodic) throw error;
    }
  }
  function onFailure() {
    tracker.reading = false;
  }
  function onTable(ps: Buffer) {
    try {
      if (trackers.get(runId) !== tracker) return;
      observe(tracker, ps, false);
    } finally { tracker.reading = false; }
  }
  tracker.timer = setInterval(tick, plan[0], true);
  tracker.timer.unref?.();
  trackers.set(runId, tracker);
  tick();
}

/** Stop tracking and discard the set. */
export function untrackWorkerRun(runId: string): void {
  const tracker = trackers.get(runId);
  if (!tracker) return;
  if (tracker.timer) clearInterval(tracker.timer);
  trackers.delete(runId);
}

/** Tracked PIDs still alive with matching start times, excluding PID reuse. Return undefined if the process table is unreadable. */
interface LiveSnapshot { pids: number[]; rootGroupSafe: boolean }
function liveSnapshot(tracker: RunTracker, ps: Buffer | undefined): LiveSnapshot | undefined {
  return ps && observe(tracker, ps, true);
}

/**
 * Signal the root group only if the current root PID matches its recorded start time and leads its own group.
 * Worker cleanup already ran terminateGroup. Reuse of the original PID as another run's group ID could terminate an unrelated group.
 * If the table is unreadable, root is absent or start time differs, signal individual PIDs only.
 */
function signalRun(tracker: RunTracker, signal: number, live: LiveSnapshot | undefined): void {
  if (!live || (!live.rootGroupSafe && !live.pids.length)) return;
  const api = processes();
  try { api.signalRun(Float64Array.from(live.pids), tracker.rootPid, live.rootGroupSafe, signal); }
  catch { /* Check survivors on the next scan. */ }
}

/**
 * Send SIGTERM to live tracked processes with matching start times and the entire root group. After 1.5 seconds send SIGKILL to survivors.
 * Recheck and return the survivor count (0 confirms termination, -1 means unreadable table). Return 0 if untracked.
 */
export async function endRun(runId: string): Promise<number> {
  await killLingering();
  const tracker = trackers.get(runId);
  if (!tracker) return 0;
  return endTracked(tracker, liveSnapshot(tracker, await readProcessTable()));
}

async function endTracked(tracker: RunTracker, live: LiveSnapshot | undefined): Promise<number> {
  const plan = workerPlan();
  for (let at = 6; at < 10; at += 2) {
    signalRun(tracker, plan[at], live);
    await new Promise<void>(resolve => setTimeout(resolve, plan[at + 1]));
    live = liveSnapshot(tracker, await readProcessTable());
  }
  return live?.pids.length ?? -1;
}

function lingerActions(ps: Buffer | undefined, pending: Map<number, string>, retry: boolean): Float64Array {
  const api = processes();
  const ids = [...pending.keys()];
  const starts = [...pending.values()];
  const current = retry ? ids.map(pid => lingering.get(pid) ?? '') : [];
  return api.lingerTable(ps ?? Buffer.alloc(0), ids, starts, current, process.pid, retry);
}

async function killLingering(): Promise<void> {
  if (lingering.size === 0) return;
  const pending = new Map(lingering);
  const actions = lingerActions(await readProcessTable(), pending, true);
  const pids: number[] = [];
  for (const action of actions) {
    if (action < 0) lingering.delete(-action);
    else pids.push(action);
  }
  if (pids.length) {
    const api = processes();
    try { api.signalRun(Float64Array.from(pids), 0, false, workerPlan()[8]); }
    catch { /* Retry on the next scan. */ }
  }
  if (lingering.size === 0 && lingerTimer) { clearInterval(lingerTimer); lingerTimer = undefined; }
}

/**
 * At run end, retry termination once. Move survivors to lingering, including PIDs that an unreadable process table prevents us from verifying, then stop tracking.
 */
export async function finishRun(runId: string): Promise<number> {
  const tracker = trackers.get(runId);
  if (!tracker) return 0;
  return finishTracked(runId, tracker, await endRun(runId));
}

async function finishTracked(runId: string, tracker: RunTracker, left: number): Promise<number> {
  if (trackers.get(runId) !== tracker) return left;
  const plan = workerPlan();
  if (plan[10 + Number(left !== 0)] === 1) left = await endRun(runId);
  if (plan[12 + Number(left !== 0)] === 2) {
    const ps = await readProcessTable();
    for (const pid of lingerActions(ps, tracker.seen, false)) {
      lingering.set(pid, tracker.seen.get(pid)!);
    }
    if (lingering.size > 0 && !lingerTimer) {
      lingerTimer = setInterval(() => { void killLingering(); }, plan[1]);
      lingerTimer.unref?.();
    }
  }
  if (trackers.get(runId) === tracker) untrackWorkerRun(runId);
  return left;
}

/**
 * Start delegated worker tracking and return its key on macOS and Linux. Track descendants even when shell tools start separate process groups.
 * Without a PID or on Windows (job objects group descendants), skip tracking and return undefined. Pass the key to terminateProcessTree as trackKey.
 */
export function trackWorkerRun(engine: string, pid: number | undefined): string | undefined {
  if (!pid || pid <= 0 || process.platform === 'win32') return undefined;
  const key = `worker:${engine}:${pid}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  trackRun(key, pid, true);
  return key;
}

/**
 * Final worker cleanup. Signal remaining tracked processes and processes in previously observed members' groups individually by PID (TERM then KILL), then stop tracking.
 * Return remaining PID count (0 means none observed, -1 means unreadable table). Zero cannot confirm all descendants are gone because some may leave the parent chain
 * within 0.5 seconds. Callers must never set reaped true from this zero. If none are alive, release immediately without waiting for the grace period.
 */
export async function reapWorkerRun(key: string): Promise<number> {
  const tracker = trackers.get(key);
  if (!tracker) return 0;
  const live = liveSnapshot(tracker, await readProcessTable());
  if (trackers.get(key) !== tracker) return 0;
  const snapshot = live ? (live.pids.length ? 2 : 1) : 0;
  const action = workerPlan()[14 + snapshot + 3 * Number(lingering.size > 0)];
  if (action === 2) { untrackWorkerRun(key); return 0; }
  if (action === 1) return finishRun(key);
  return finishTracked(key, tracker, await endTracked(tracker, live));
}
