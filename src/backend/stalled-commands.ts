// Stop stalled shell commands. An AI engine command waiting without progress (e.g. osascript waiting on a GUI app) can stall a chat.
// Terminate only that command's process tree and report in chat progress. The engine continues after receiving the command failure.
// For development tests only, positive integer LAIR_NEXT_TEST_STALL_SECONDS=S scales five minutes to S seconds, three to ceil(S*0.6) and two to ceil(S*0.4).
// Scale the 30-second interval to max(5, ceil(S/10)) seconds. Always disable this override in packaged builds (LAIR_NEXT_PACKAGED=1).
// No timer without monitored commands. Read the process table only for commands older than two minutes. Avoid synchronous I/O.
// Terminate only a unique topmost match containing every title word among descendants of live engine roots launched by the turn's sessionId.
// Restart sampling when process membership changes from the previous sample. Recheck start identity immediately before forced termination.
import type { EngineEvent } from './engine-contract';
import { captureStartId } from './process-tree';
import { liveEngineRoots } from './system-resources/owners';
import { POWERSHELL_TIMEOUT_MS, runCommand } from './system-resources/exec';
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
interface ProcessRow { pid: number; ppid: number; cpu: number; command: string }

const MINUTE_MS = 60_000;
const KILL_GRACE_MS = 5_000;
const FORGOTTEN_MAX = 200;
const KEYWORD_MIN = 3;
const KEYWORD_MAX = 5;

interface Limits { stall: number; quiet: number; probe: number; tick: number }

function limits(): Limits {
  const base: Limits = { stall: 5 * MINUTE_MS, quiet: 3 * MINUTE_MS, probe: 2 * MINUTE_MS, tick: 30_000 };
  if (process.env.LAIR_NEXT_PACKAGED === '1') return base;
  const seconds = Number(process.env.LAIR_NEXT_TEST_STALL_SECONDS);
  if (!Number.isInteger(seconds) || seconds <= 0) return base;
  return { stall: seconds * 1000, quiet: Math.ceil(seconds * 0.6) * 1000, probe: Math.ceil(seconds * 0.4) * 1000, tick: Math.max(5, Math.ceil(seconds / 10)) * 1000 };
}

/** Convert cumulative ps CPU time [[dd-]hh:]mm:ss(.ss) to seconds. Return zero if unreadable. */
function cpuSeconds(text: string): number {
  const [days, clock] = text.includes('-') ? text.split('-', 2) : ['0', text];
  let clockSeconds = 0;
  for (const part of clock.split(':')) clockSeconds = clockSeconds * 60 + Number(part);
  const value = Number(days) * 86400 + clockSeconds;
  return Number.isFinite(value) ? value : 0;
}

async function readTable(): Promise<ProcessRow[] | undefined> {
  const rows: ProcessRow[] = [];
  if (process.platform === 'win32') {
    // Force UTF-8 output for Korean command lines as in system-resources/disks.ts.
    const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
      + "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$([math]::Floor(($_.UserModeTime + $_.KernelModeTime) / 1e7))`t$($_.CommandLine -replace '[\\r\\n\\t]', ' ')\" }";
    const output = await runCommand(systemPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], POWERSHELL_TIMEOUT_MS);
    if (output === null) return undefined;
    for (const line of output.split(/\r?\n/)) {
      const [pid, ppid, cpu, ...rest] = line.split('\t');
      if (!/^\d+$/.test(pid ?? '') || !/^\d+$/.test(ppid ?? '')) continue;
      rows.push({ pid: Number(pid), ppid: Number(ppid), cpu: Number(cpu) || 0, command: rest.join('\t') });
    }
    return rows;
  }
  const output = await runCommand('ps', ['-ax', '-o', 'pid=,ppid=,time=,command='], undefined, 'C.UTF-8');
  if (output === null) return undefined;
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), cpu: cpuSeconds(match[3]), command: match[4] });
  }
  return rows;
}

/**
 * Take up to five longest unquoted title words of at least three characters. Return an empty list if none qualify.
 * If the engine appended an ellipsis to a long title, drop it and the possibly truncated last word.
 */
function keywords(title: string): string[] {
  const words = new Set<string>();
  const tokens = title.split(/\s+/);
  if (title.endsWith('…')) tokens.pop();
  for (const raw of tokens) {
    const word = raw.replace(/^['"`]+|['"`]+$/g, '');
    if (word.length >= KEYWORD_MIN) words.add(word);
  }
  return [...words].sort((a, b) => b.length - a.length).slice(0, KEYWORD_MAX);
}

/** Build child lists by parent. */
function childrenOf(rows: ProcessRow[]): Map<number, ProcessRow[]> {
  const map = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = map.get(row.ppid);
    if (list) list.push(row); else map.set(row.ppid, [row]);
  }
  return map;
}

/** Collect descendants excluding root in breadth-first order. Visit cycles only once. */
function descendantsOf(root: number, children: Map<number, ProcessRow[]>): ProcessRow[] {
  const out: ProcessRow[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Among backend grandchildren and deeper descendants, find the topmost process whose command line contains every word and whose parent fails that test.
 * Require exactly one match. Return undefined for zero or multiple matches because two chats might run the same command.
 */
function findRoot(words: string[], candidates: ProcessRow[]): ProcessRow | undefined {
  if (!words.length) return undefined;
  const matched = candidates.filter(row => words.every(word => row.command.includes(word)));
  const ids = new Set(matched.map(row => row.pid));
  const tops = matched.filter(row => !ids.has(row.ppid));
  return tops.length === 1 ? tops[0] : undefined;
}

type SignalResult = 'ok' | 'gone' | 'failed';

function signal(pid: number, name: NodeJS.Signals | 0): SignalResult {
  try { process.kill(pid, name); return 'ok'; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'failed'; }
}

/**
 * End a process this run did not start, with its descendants: SIGTERM first, SIGKILL after five seconds (taskkill /T /F on Windows).
 * Never signals a process group, because an engine without its own group shares the app's. The caller has verified the identity of root.
 */
export async function endProcessTree(root: number): Promise<boolean> {
  if (process.platform === 'win32') return (await runCommand(systemTaskkillPath(), ['/PID', String(root), '/T', '/F'], POWERSHELL_TIMEOUT_MS)) !== null;
  const rows = await readTable() ?? [];
  const pids = [root, ...descendantsOf(root, childrenOf(rows)).map(row => row.pid)].reverse();
  const startIds = await Promise.all(pids.map(pid => captureStartId(pid)));
  for (const pid of pids) signal(pid, 'SIGTERM');
  const gone = async (limitMs: number): Promise<boolean> => {
    const until = Date.now() + limitMs;
    while (pids.some(pid => signal(pid, 0) !== 'gone')) {
      if (Date.now() >= until) return false;
      await new Promise(done => setTimeout(done, 50));
    }
    return true;
  };
  if (await gone(KILL_GRACE_MS)) return true;
  for (const [index, pid] of pids.entries()) if (startIds[index] && await captureStartId(pid) === startIds[index]) signal(pid, 'SIGKILL');
  return gone(1_000);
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
  const killLeftovers = async (tree: ProcessRow[], startIds: (string | null)[]): Promise<void> => {
    const rows = await readTable();
    if (!rows || disposed) return;
    const now = new Map(rows.map(row => [row.pid, row.command]));
    for (const [index, row] of tree.entries()) {
      if (now.get(row.pid) !== row.command) continue;
      const startId = await captureStartId(row.pid);
      if (disposed) return;
      if (startId === startIds[index]) signal(row.pid, 'SIGKILL');
    }
  };

  /**
   * Send SIGTERM descendants first, then SIGKILL to survivors after five seconds. On Windows run taskkill /T /F once. Never signal process groups.
   * Return true on termination, false on failure or undefined if the top process already exited on macOS/Linux.
   */
  const terminate = async (root: ProcessRow, children: Map<number, ProcessRow[]>): Promise<boolean | undefined> => {
    if (process.platform === 'win32') {
      return (await runCommand(systemTaskkillPath(), ['/PID', String(root.pid), '/T', '/F'], POWERSHELL_TIMEOUT_MS)) !== null;
    }
    const tree = [root, ...descendantsOf(root.pid, children)].reverse();
    const startIds = await Promise.all(tree.map(row => captureStartId(row.pid)));
    if (disposed) return false;
    let rootResult: SignalResult = 'failed';
    let anyFailed = false;
    for (const row of tree) {
      const result = signal(row.pid, 'SIGTERM');
      if (row === root) rootResult = result;
      if (result === 'failed') anyFailed = true;
    }
    if (rootResult === 'gone') return undefined;
    if (anyFailed) return false;
    const grace = setTimeout(() => {
      graceTimers.delete(grace);
      if (disposed) return;
      void killLeftovers(tree, startIds).catch(() => undefined);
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
      const rows = await readTable();
      if (!rows || disposed) return;
      const children = childrenOf(rows);
      // Consider only descendants of live engine roots launched by this chat. Skip evaluation without such roots.
      const roots = liveEngineRoots();
      const candidatesBySession = new Map<string, ProcessRow[]>();
      const candidatesOf = (sessionId: string): ProcessRow[] => {
        let list = candidatesBySession.get(sessionId);
        if (!list) {
          const seen = new Set<number>();
          list = roots.filter(root => root.owner === sessionId)
            .flatMap(root => descendantsOf(root.pid, children))
            .filter(row => !seen.has(row.pid) && seen.add(row.pid));
          candidatesBySession.set(sessionId, list);
        }
        return list;
      };
      const at = Date.now();
      // If commands in two chats point to the same process, ownership is uncertain. Terminate neither.
      const found = due.map(entry => findRoot(keywords(entry.command.title), candidatesOf(entry.record.sessionId)));
      const claims = new Map<number, number>();
      for (const root of found) if (root) claims.set(root.pid, (claims.get(root.pid) ?? 0) + 1);
      for (const [index, { turnId, record, command }] of due.entries()) {
        if (turns.get(turnId) !== record || record.commands.get(command.id) !== command) continue;
        const root = found[index];
        if (!root || (claims.get(root.pid) ?? 0) > 1) continue;
        const group = [root, ...descendantsOf(root.pid, children)];
        const cpu = group.reduce((sum, row) => sum + row.cpu, 0);
        const pids = new Set(group.map(row => row.pid));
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
        unwatch(record, command.id);
        const minutes = Math.max(1, Math.round((at - Math.max(record.lastEventAt, base.at)) / MINUTE_MS));
        const firstLine = command.title.split('\n')[0] ?? '';
        const result = await terminate(root, children);
        if (result === undefined) continue;
        // Never log raw commands because they may contain keys.
        if (!result) {
          deps.log(/* i18n-keep: Backend log. */ `멈춘 명령을 끊지 못했어. 이 명령은 더 보지 않아: pid ${root.pid}`);
          continue;
        }
        deps.log(/* i18n-keep: Backend log. */ `멈춘 명령을 끊었어. ${minutes}분 진행 없음: pid ${root.pid}`);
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
      const { id, title, titleI18n, status, action } = event.activity;
      if (record) record.lastEventAt = now;
      // Skip file reading, search and listing tools.
      if (action) { if (record) unwatch(record, id); return; }
      if (status !== 'running') { if (record) unwatch(record, id); return; }
      // Leave titles empty for app placeholders and only monitor. Update the title when a real command arrives with the same ID.
      const shownTitle = titleI18n ? '' : title;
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
