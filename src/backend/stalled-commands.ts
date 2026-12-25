// Stop stalled shell commands. An AI engine command waiting without progress (e.g. osascript waiting on a GUI app) can stall a chat.
// Terminate only that command's process tree and report in chat progress. The engine continues after receiving the command failure.
// For development tests only, positive integer LAIR_NEXT_TEST_STALL_SECONDS=S scales five minutes to S seconds, three to ceil(S*0.6) and two to ceil(S*0.4).
// Scale the 30-second interval to max(5, ceil(S/10)) seconds. Always disable this override in packaged builds (LAIR_NEXT_PACKAGED=1).
// No timer without monitored commands. Read the process table only for commands older than two minutes. Avoid synchronous I/O.
// Terminate only a unique topmost match containing every title word among descendants of live engine roots launched by the turn's sessionId.
// Without such a match on macOS/Linux, use a unique topmost process whose whole command line is the last command of the title, because shells become it.
// Never terminate a process older than the command: an earlier server with the same words is not the command's.
// Restart sampling when process membership changes from the previous sample. Recheck start identity immediately before forced termination.
import type { EngineEvent } from './engine-contract';
import { processes } from './process-native';
import type { StalledGroup } from './process-native-stalled';
import { captureStartId } from './process-tree';
import { liveEngineRoots } from './system-resources/owners';
import { POWERSHELL_TIMEOUT_MS, runCommand, runCommandBytes } from './system-resources/exec';
import { systemPowerShellPath, systemTaskkillPath } from './windows-system';

export interface StalledCommandsDeps {
  /** Report termination in chat progress. command contains the entire raw first line. The recipient must redact before truncating. */
  addNotice(sessionId: string, turnId: string, minutes: number, command: string): void;
  log(text: string): void;
}

export interface StalledCommands {
  note(sessionId: string, turnId: string, event: EngineEvent): void;
  forget(turnId: string): void;
  dispose(): void;
}

interface Sample { at: number; cpu: number; pids: Set<number> }
/** Empty title indicates an app placeholder such as command preparation. Monitor without evaluating. */
interface Watched { id: string; title: string; startedAt: number; samples: Sample[] }
interface TurnRecord { sessionId: string; lastEventAt: number; commands: Map<string, Watched> }

const MINUTE_MS = 60_000;
const KILL_GRACE_MS = 5_000;
const FORGOTTEN_MAX = 200;
/** A process may start this long before its command's first event arrives. ps also reports whole seconds. */
const START_SLACK_MS = 5_000;
/** .NET ticks of the Unix epoch. */
const EPOCH_TICKS = 621_355_968_000_000_000;

interface Limits { stall: number; quiet: number; probe: number; tick: number }

function limits(): Limits {
  const base: Limits = { stall: 5 * MINUTE_MS, quiet: 3 * MINUTE_MS, probe: 2 * MINUTE_MS, tick: 30_000 };
  if (process.env.LAIR_NEXT_PACKAGED === '1') return base;
  const seconds = Number(process.env.LAIR_NEXT_TEST_STALL_SECONDS);
  if (!Number.isInteger(seconds) || seconds <= 0) return base;
  return { stall: seconds * 1000, quiet: Math.ceil(seconds * 0.6) * 1000, probe: Math.ceil(seconds * 0.4) * 1000, tick: Math.max(5, Math.ceil(seconds / 10)) * 1000 };
}

function readTable(): Promise<Uint8Array | null> {
  if (process.platform === 'win32') {
    // Force UTF-8 output for Korean command lines as in system-resources/disks.ts.
    const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
      + "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$([math]::Floor(($_.UserModeTime + $_.KernelModeTime) / 1e7))`t$($_.CommandLine -replace '[\\r\\n\\t]', ' ')\" }";
    return runCommandBytes(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], POWERSHELL_TIMEOUT_MS);
  }
  return runCommandBytes('ps', ['-ax', '-o', 'pid=,ppid=,time=,command='], undefined, 'C.UTF-8');
}

type SignalResult = 'ok' | 'gone' | 'failed';

function signal(pid: number, name: NodeJS.Signals | 0): SignalResult {
  try { process.kill(pid, name); return 'ok'; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'failed'; }
}

/** When the process started. Undefined when it cannot be read. */
async function startedAt(pid: number): Promise<number | undefined> {
  if (process.platform === 'win32') {
    const ticks = Number(await captureStartId(pid));
    return ticks ? (ticks - EPOCH_TICKS) / 10_000 : undefined;
  }
  // Elapsed time as [[dd-]hh:]mm:ss, the same on macOS and Linux.
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(await runCommand('ps', ['-o', 'etime=', '-p', String(pid)]) ?? '');
  if (!match) return undefined;
  const [days, hours, minutes, seconds] = match.slice(1).map(part => Number(part ?? 0));
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

const samePids = (a: Set<number>, b: Set<number>): boolean => a.size === b.size && [...a].every(pid => b.has(pid));

export function createStalledCommands(deps: StalledCommandsDeps): StalledCommands {
  const turns = new Map<string, TurnRecord>();
  /** Remember the last 200 forgotten turn IDs so late events cannot restart monitoring. */
  const forgotten = new Set<string>();
  const graceTimers = new Set<NodeJS.Timeout>();
  let timer: NodeJS.Timeout | undefined;
  let watchedCount = 0;
  let checking = false;
  let disposed = false;

  const refresh = (): void => {
    if (!disposed && watchedCount > 0) {
      if (!timer) { timer = setInterval(() => { void check(); }, limits().tick); timer.unref?.(); }
    } else if (timer) { clearInterval(timer); timer = undefined; }
  };
  /** Update the monitored count and toggle the timer only on transitions between zero and one. */
  const adjust = (delta: number): void => {
    const before = watchedCount;
    watchedCount = Math.max(0, watchedCount + delta);
    if ((before === 0) !== (watchedCount === 0)) refresh();
  };
  const unwatch = (record: TurnRecord, id: string): void => {
    if (record.commands.delete(id)) adjust(-1);
  };

  /** After five seconds reread the process table. Send SIGKILL only if PID, command line and original start identity still match. */
  const killLeftovers = async ({ pids, commands }: StalledGroup, startIds: (string | null)[]): Promise<void> => {
    const bytes = await readTable();
    if (!bytes || disposed) return;
    const same = processes().stalledSurvivors(bytes, pids, commands);
    for (const [index, pid] of pids.entries()) {
      if (!same[index]) continue;
      const startId = await captureStartId(pid);
      if (disposed) return;
      if (startId === startIds[index]) signal(pid, 'SIGKILL');
    }
  };

  /**
   * Send SIGTERM descendants first, then SIGKILL to survivors after five seconds. On Windows run taskkill /T /F once. Never signal process groups.
   * Return true on termination, false on failure or undefined if the top process already exited on macOS/Linux.
   */
  const terminate = async (group: StalledGroup): Promise<boolean | undefined> => {
    if (process.platform === 'win32') {
      return (await runCommand(systemTaskkillPath(), ['/PID', String(group.pids[0]), '/T', '/F'], POWERSHELL_TIMEOUT_MS)) !== null;
    }
    const pids = group.pids.reverse();
    group.commands.reverse();
    const startIds = await Promise.all(pids.map(pid => captureStartId(pid)));
    if (disposed) return false;
    let rootResult: SignalResult = 'failed';
    let anyFailed = false;
    for (const [index, pid] of pids.entries()) {
      const result = signal(pid, 'SIGTERM');
      if (index === pids.length - 1) rootResult = result;
      if (result === 'failed') anyFailed = true;
    }
    if (rootResult === 'gone') return undefined;
    if (anyFailed) return false;
    const grace = setTimeout(() => {
      graceTimers.delete(grace);
      if (disposed) return;
      void killLeftovers(group, startIds).catch(() => undefined);
    }, KILL_GRACE_MS);
    grace.unref?.();
    graceTimers.add(grace);
    return true;
  };

  const check = async (): Promise<void> => {
    if (checking || disposed) return;
    const limit = limits();
    const now = Date.now();
    const due = [...turns.entries()].flatMap(([turnId, record]) => [...record.commands.values()]
      .filter(command => command.title && now - command.startedAt > limit.probe).map(command => ({ turnId, record, command })));
    if (!due.length) return;
    checking = true;
    try {
      const bytes = await readTable();
      if (!bytes || disposed) return;
      const roots = liveEngineRoots().flatMap(({ pid, owner }) => owner === undefined ? [] : [{ pid, owner }]);
      const at = Date.now();
      const groups = processes().stalledGroups(bytes, process.platform === 'win32', roots,
        due.map(({ record, command }) => ({ session: record.sessionId, title: command.title })));
      for (const group of groups) {
        const { turnId, record, command } = due[group.index];
        if (turns.get(turnId) !== record || record.commands.get(command.id) !== command) continue;
        const rootPid = group.pids[0];
        const cpu = group.cpu;
        const pids = new Set(group.pids);
        // Compare against the newest sample older than three minutes (quiet). Skip evaluation until enough history exists.
        const base = command.samples.filter(sample => at - sample.at >= limit.quiet).pop();
        const sample: Sample = { at, cpu, pids };
        const previous = command.samples[command.samples.length - 1];
        if (previous && !samePids(previous.pids, pids)) {
          // Changed membership indicates activity as children start or exit. Discard previous samples and restart now.
          command.samples = [sample];
          continue;
        }
        command.samples.push(sample);
        // Of samples older than three minutes keep only the newest used for comparison.
        command.samples = command.samples.filter(entry => at - entry.at < limit.quiet || entry === base);
        if (!base) continue;
        const stalled = at - command.startedAt >= limit.stall && at - record.lastEventAt >= limit.quiet && cpu - base.cpu < 1;
        if (!stalled) continue;
        const rootStarted = await startedAt(rootPid);
        // Output or a reply that arrived during the read counts as progress.
        if (disposed || turns.get(turnId) !== record || record.commands.get(command.id) !== command || at - record.lastEventAt < limit.quiet) continue;
        if (rootStarted === undefined || rootStarted < command.startedAt - START_SLACK_MS) continue;
        unwatch(record, command.id);
        const minutes = Math.max(1, Math.round((at - Math.max(record.lastEventAt, base.at)) / MINUTE_MS));
        const firstLine = command.title.split('\n')[0] ?? '';
        const result = await terminate(group);
        if (result === undefined) continue;
        // Never log raw commands because they may contain keys.
        if (!result) {
          deps.log(/* i18n-keep: Backend log. */ `멈춘 명령을 끊지 못했어. 이 명령은 더 보지 않아: pid ${rootPid}`);
          continue;
        }
        deps.log(/* i18n-keep: Backend log. */ `멈춘 명령을 끊었어. ${minutes}분 진행 없음: pid ${rootPid}`);
        deps.addNotice(record.sessionId, turnId, minutes, firstLine);
      }
    } catch (error) {
      deps.log(/* i18n-keep: Backend log. */ `멈춘 명령 판정에 실패했어. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      checking = false;
      refresh();
    }
  };

  return {
    note(sessionId, turnId, event) {
      if (disposed) return;
      const now = Date.now();
      let record = turns.get(turnId);
      // Called for each reply chunk. For non-command events just update the timestamp and return.
      if (event.kind !== 'activity' || event.activity.kind !== 'command') {
        if (record) record.lastEventAt = now;
        return;
      }
      if (forgotten.has(turnId)) return;
      const { id, title, titleCut, titleI18n, status, action } = event.activity;
      if (record) record.lastEventAt = now;
      // Skip file reading, search and listing tools.
      if (action) { if (record) unwatch(record, id); return; }
      if (status !== 'running') { if (record) unwatch(record, id); return; }
      // Leave titles empty for app placeholders and only monitor. Update the title when a real command arrives with the same ID.
      // A cut title does not end where its command ends.
      const shownTitle = titleI18n ? '' : titleCut && !title.endsWith('…') ? `${title} …` : title;
      if (!record) { record = { sessionId, lastEventAt: now, commands: new Map() }; turns.set(turnId, record); }
      const watched = record.commands.get(id);
      if (watched) {
        if (watched.title !== shownTitle) { watched.title = shownTitle; watched.samples = []; }
        return;
      }
      record.commands.set(id, { id, title: shownTitle, startedAt: now, samples: [] });
      adjust(1);
    },
    forget(turnId) {
      forgotten.delete(turnId);
      forgotten.add(turnId);
      if (forgotten.size > FORGOTTEN_MAX) forgotten.delete(forgotten.values().next().value as string);
      const record = turns.get(turnId);
      if (!record) return;
      turns.delete(turnId);
      adjust(-record.commands.size);
    },
    dispose() {
      disposed = true;
      turns.clear();
      watchedCount = 0;
      if (timer) { clearInterval(timer); timer = undefined; }
      for (const grace of graceTimers) clearTimeout(grace);
      graceTimers.clear();
    },
  };
}
