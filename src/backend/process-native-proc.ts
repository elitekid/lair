import type { LocateResult } from './engine-choice';

/** Native functions for process trees, terminals, job tracking and engine discovery. */
export interface ProcNative {
  /** Write self's PGID (0 if unknown) to out, then positive PIDs and negative PGIDs in breadth-first order. Return slots used, 0 on failure or a negative required size. */
  processDescendants(ps: Uint8Array, root: number, self: number, out: Float64Array): number;
  /** macOS lstart, Linux start ticks or Windows UTC ticks. Timeout in milliseconds. */
  startMarker(pid: number, limitMs: number): Promise<string | null>;
  startMarkerSync(pid: number): string | null;
  bootSeconds(output: string): string | null;
  rowStartMatch(recorded: string, text: string, start: number, tick?: string): number;
  cleanupBatch(rows: Float64Array, signal: 0 | 1 | 9): boolean;
  cleanupSignal(pid: number, signal: 0 | 9 | 15, expected: string, current: string, ownerLive: boolean): 0 | 1 | 2 | 3;
  terminalStatus(output: Uint8Array, roots: Float64Array, windows: boolean): Float64Array;
  startTickSpan(stat: Uint8Array): number;
  /** Return raw stdout, including an empty string, on success or null on failure. */
  runCommand(file: string, args: readonly string[], timeoutMs: number, locale: string, capBytes: number): Promise<string | null>;
  /** Accept one value packed by signalCode. Return 0 for success, 1 for ESRCH, 2 for EPERM or 3 for other errors. */
  signalRaw(code: number): number;
  /** One signalRaw result byte per input PID in order. */
  signalRawBatch(pids: Float64Array, group: boolean, signal: 0 | 1 | 9 | 15): Uint8Array;
  /** 0 for direct termination, 1 for group termination, 2 for taskkill. */
  loginStopPlan(engine: string, windows: boolean, hasPid: boolean): number;
  /** First marker and locale compatibility comparison result. */
  verifiedStart(pid: number, limitMs: number, recorded: string, args: readonly string[], cached?: string): Promise<[string | null, string | null]>;
  validProcessPid(pid: number): boolean;
  validLoginPid(pid: number, selfPid: number): boolean;
  /** Low two bits encode identity status, 4 permits signaling, 8 requests ownership verification and 16 indicates an invalid PID. Includes OS and liveness checks. */
  probeProcessIdentity(pid: number, recorded: string | null): number;
  missingIdentity(code: string, status: number): number;
  /** -1 for gone, 0 for timeout, -2 for macOS EPERM recheck, positive milliseconds until next poll. */
  groupPollAction(pid: number, first: boolean, retried: boolean, started: number, now: number, timeout: number): number;
  readPsTable(args: readonly string[], deadline: number, budget: number, cap: number, platform: string, tracking: boolean): Promise<Uint8Array | null>;
  /** Phase -1 creates a reservation, 0 checks an existing one (-1 joins, otherwise closes). */
  psCaptureAction(phase: number, now: number, value: number, state: number): number;
  psBatchTimers(periodic: boolean, trackers: number): boolean;
  /** Root group permission first, then PID, updated group, new marker start (-1 to omit) and end, and orphan start cutoff. */
  observeTable(
    ps: Uint8Array, seen: readonly number[], starts: readonly string[], groups: readonly number[], times: readonly number[],
    root: number, selfPid: number, sampled: number, expand: boolean, live: boolean,
  ): Float64Array;
  orphanStartedBy(started: number, limit: number): boolean;
  /** Positive PIDs to register or resend, negative PIDs to remove. */
  lingerTable(
    ps: Uint8Array, pids: readonly number[], starts: readonly string[], current: readonly string[],
    selfPid: number, retry: boolean,
  ): Float64Array;
  hiddenCleanupPlan(windows: boolean): readonly number[];
  grokProbePlan(win32: boolean): readonly number[];
  grokLauncherFile(path: string, absolute: boolean, candidate: string): boolean;
  /** First slot gives slots per UTF-16 range. A single slot encodes start × 2^26 + end. */
  pathEntries(raw: string, delimiter: string): Float64Array;
  /** PATH position first (-1 if absent), then indices of keys to exclude. */
  /** Merged PATH string. Treat empty guard as absent and return null if unchanged. */
  mergeEnginePath(
    raw: string, delimiter: string, guard: string, prepend: readonly string[], append: readonly string[],
  ): string | null;
  cursorVersions(names: readonly string[]): Float64Array;
  /** Modes are 0 normal, 1 explicit ACP, 2 installed ACP and 3 ACP for checking raw npm bin text. */
  classifyExecutable(candidate: string, win32: boolean, mode?: 0 | 1 | 2 | 3, grok?: boolean, bin?: string): {
    result: LocateResult; real?: string; script?: boolean; skip?: boolean;
  };
}

/** Export names for module configuration checks. */
export const PROC_NATIVE: readonly (keyof ProcNative)[] = [
  'rowStartMatch',
  'terminalStatus', 'cleanupBatch', 'cleanupSignal', 'bootSeconds', 'startMarkerSync', 'processDescendants', 'startMarker', 'runCommand',
  'signalRaw', 'signalRawBatch', 'loginStopPlan', 'verifiedStart', 'startTickSpan',
  'validProcessPid', 'validLoginPid', 'probeProcessIdentity', 'missingIdentity', 'groupPollAction', 'readPsTable', 'psCaptureAction',
  'psBatchTimers', 'observeTable', 'orphanStartedBy', 'lingerTable',
  'hiddenCleanupPlan', 'grokProbePlan', 'grokLauncherFile', 'pathEntries',
  'mergeEnginePath', 'cursorVersions', 'classifyExecutable',
];

/**
 * Pack signalRaw arguments by value conversion only. signal_code in os.pruv unpacks and validates.
 * Accept only integer OS PIDs from child.pid, pty.pid, descendant tables or requestIdentity. Packing loses fractional distinctions.
 */
export function signalCode(pid: number, group: boolean, signal: 0 | 1 | 9 | 15): number {
  return pid * 32 + (group ? 16 : 0) + signal;
}
