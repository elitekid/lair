// Clean up workers and child commands. On macOS and Linux send SIGTERM to the detached process group, then SIGKILL after a grace period.
// On Windows, if win-job.ts assigned a KILL_ON_JOB_CLOSE job immediately after launch, terminate the job first and verify zero remaining processes.
// If no job exists or verification fails, use `taskkill /PID <pid> /T /F` on the tree. macOS and Linux require detached: true at launch.
// Target only processes matching the recorded PID and start time to avoid killing unrelated processes after PID reuse. Our own job objects need no such check.
// Windows limitation: taskkill alone misses orphaned descendants if the parent exits first. Grandchildren created before job assignment also escape the job (see win-job.ts).
// On Windows reaped requires both an empty job and a clean descendant lookup for the original worker PID. Without trackKey on macOS/Linux, return true if kill(-pid, 0) reports ESRCH after signaling, false if the group survives grace and SIGKILL, null if unverifiable.
// Shell tools in separate process groups can escape group signals on macOS/Linux. With trackKey, also terminate by PID remaining tracked descendants (PID and start time) and processes left in groups of previously observed members.
// Tracked macOS/Linux workers never return true. Return false for group failure, observed survivors or unreadable tracking data, and null if the group is gone and tracking finds none.
// Sampling every 0.5 seconds can miss descendants orphaned between checks, such as a shell launching `nohup x &` then exiting. Previously observed groups recover some, but cannot prove none remain.
import { spawn } from 'node:child_process';
import { readProcessStartIdWithin, requestLinuxStartId } from '../terminal/process-id';
import { processes } from './process-native';
import { signalCode } from './process-native-proc';
import { reapWorkerRun, untrackWorkerRun } from './worker-run';
import { hasWindowsJob, stopWindowsJob } from './win-job';
import { systemTaskkillPath } from './windows-system';

export type StartId = string | null;

export type TerminateResult = {
  /** true confirms an empty job and no escaped descendants (never for tracked macOS/Linux workers). false means verification failed or survivors were seen. null means unverified (taskkill, group signal, skipped or escapes cannot be ruled out). */
  reaped: boolean | null;
};

export type TerminateOptions = {
  /** Grace period in milliseconds between SIGTERM and SIGKILL. Defaults to 3000. */
  graceMs?: number;
  /** Start time recorded at launch (captureStartId result or promise). null means the start time could not be verified. */
  startId?: StartId | Promise<StartId>;
  /** Log taskkill results and remaining process checks. */
  log?: (message: string) => void;
  /** macOS/Linux key from trackWorkerRun. After group cleanup, terminate remaining tracked processes and members of their groups, combine results and release tracking. Never return true here. */
  trackKey?: string;
  /** Is the child unreaped by its launcher (Node exitCode and signalCode both null)? Its PID cannot be reused, so macOS/Linux can identify it without start time. Unused on Windows. */
  owned?: () => boolean;
};

let windowsSelfStartId: string | undefined;
const UNIX_START_LIMIT_MS = 2_000;

/** On Windows use UTC start ticks distinct from terminal PID strings. Return null if unavailable. */
export function captureStartId(pid: number | undefined, recorded?: string): Promise<StartId> {
  return Promise.resolve(requestStartId(pid, recorded));
}

function requestStartId(pid: number | undefined, recorded?: string): StartId | Promise<StartId> {
  if (!pid || pid <= 0) return null;
  // Return null even if starting the lookup throws or rejects so cleanup survives start time verification.
  if (process.platform === 'linux') return requestLinuxStartId(pid, UNIX_START_LIMIT_MS);
  return process.platform === 'win32' ? captureWindowsStartId(pid) : readProcessStartIdWithin(pid, UNIX_START_LIMIT_MS, recorded);
}

function captureWindowsStartId(pid: number): Promise<StartId> {
  const api = processes();
  if (pid === process.pid && windowsSelfStartId !== undefined) return Promise.resolve(windowsSelfStartId);
  try {
    return api.startMarker(pid, 5_000).then(value => {
      if (pid === process.pid && value) windowsSelfStartId = value;
      return value || null;
    }, () => null);
  } catch {
    return Promise.resolve(null);
  }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : '';
}

export function processGoneByError(error: unknown): boolean {
  return processes().missingIdentity(errorCode(error), 0) === 5;
}

const KILL_CONFIRM_MS = 1000;

/** Poll briefly for the group to disappear within timeoutMs. */
function waitGroupGone(pid: number, timeoutMs: number): Promise<boolean> {
  const api = processes();
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let retried = false;
    function poll(first = false) {
      try {
        const action = api.groupPollAction(pid, first, retried, started, Date.now(), timeoutMs);
        if (action === -1) return resolve(true);
        if (action === 0) return resolve(false);
        if (action === -2) {
          retried = true;
          setTimeout(poll, 1);
          return;
        }
        setTimeout(poll, action);
      } catch (error) {
        reject(error);
      }
    }
    poll(true);
  });
}

/** End a Windows process tree. Call only while the PID is known to be that process. */
export function taskkill(pid: number, log?: (message: string) => void): void {
  try {
    const run = spawn(systemTaskkillPath(), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    run.on('error', error => log?.(`taskkill 실행 실패: ${error.message}`));
    run.on('close', code => log?.(`taskkill /PID ${pid} /T /F 종료 코드 ${code}`));
  } catch (error) { log?.(`taskkill 실행 실패: ${(error as Error).message}`); }
}

type ProcessState = 'same' | 'gone' | 'other' | 'unknown';

/**
 * Check whether cleanup is safe. Matching start times identify the same process. Never touch a reused PID with a different start time.
 * On macOS/Linux allow an absent PID (null) too. Group IDs remain reserved while members exist and creating a new group requires
 * a process with that ID, so `-pid` reaches only surviving descendants in the old group. Windows cannot clean up an absent PID.
 */
export function sameProcess(pid: number, recorded: StartId): Promise<ProcessState> {
  const action = requestIdentity(pid, recorded);
  return statePromises[action & 3];
}

const processStates: readonly ProcessState[] = ['unknown', 'gone', 'same', 'other'];
const statePromises = processStates.map(state => Promise.resolve(state));
const ownPid = process.pid;

// Reuse only invalid ID results and our own confirmed start marker. Query other PIDs afresh.
let invalidPid: number | undefined;
let matchingMarker: string | undefined;
let differentMarker: string | undefined;
let ownMissingRecord = false;

function requestIdentity(pid: number, recorded: StartId): number {
  if (pid === invalidPid) return 16;
  if (pid === ownPid) {
    if (matchingMarker !== undefined && recorded === matchingMarker) return 6;
    if (differentMarker !== undefined && recorded === differentMarker) return 3;
    if (recorded === null && ownMissingRecord) return 8;
  }
  try {
    const action = processes().probeProcessIdentity(pid, recorded);
    if (action === 16) invalidPid = pid;
    if (pid === ownPid) {
      if (recorded === null) ownMissingRecord = action === 8 && process.platform !== 'win32';
      else if (action === 6) matchingMarker = recorded;
      else if (action === 3) differentMarker = recorded;
    }
    return action;
  } catch {
    return 8;
  }
}

/** Ask whether the child is unreaped only when native code requests ownership verification. */
function canSignalGroup(action: number, options: Pick<TerminateOptions, 'owned'>): boolean {
  return (action & 8) ? options.owned?.() === true : Boolean(action & 4);
}

const defaultOptions: TerminateOptions = {};
const skipped = Object.freeze({ reaped: null });
const skippedResult = Promise.resolve(skipped);

/** Terminate the tree rooted at pid. Never signal a group if differing start times indicate PID reuse. */
export function terminateProcessTree(pid: number | undefined, options: TerminateOptions = defaultOptions): Promise<TerminateResult> {
  const key = options.trackKey;
  if (!key || process.platform === 'win32') {
    if (pid === undefined || pid === invalidPid) return skippedResult;
    return terminateGroup(pid, options);
  }
  return terminateTrackedGroup(pid, options, key);
}

// On macOS/Linux, finish tracked survivors including separate shell groups and descendants after group cleanup and combine results.
async function terminateTrackedGroup(pid: number | undefined, options: TerminateOptions, key: string): Promise<TerminateResult> {
  const group = await terminateGroup(pid, options);
  let left: number;
  try { left = await reapWorkerRun(key); } catch (error) { options.log?.(`추적 집합 정리 중 오류: ${(error as Error).message}`); untrackWorkerRun(key); left = -1; }
  // A false group result (survivors or verification failure) overrides tracking results.
  if (group.reaped === false) return group;
  // Tracking lookup failure counts as failed verification and returns false, never null.
  if (left < 0) { options.log?.(`PID ${pid} 추적 집합의 남은 자손을 확인하지 못했어`); return { reaped: false }; }
  if (left > 0) { options.log?.(`PID ${pid} 추적 집합에 남은 자손 ${left}개가 보여`); return { reaped: false }; }
  // Descendants leaving the parent chain within 0.5 seconds may be missed. Return null even for zero survivors because absence cannot be confirmed.
  return skipped;
}

function taskkillWithRetry(pid: number, recorded: StartId, grace: number, log: TerminateOptions['log']): void {
  taskkill(pid, log);
  setTimeout(() => {
    void sameProcess(pid, recorded).then(again => {
      if (again === 'same') {
        log?.(`PID ${pid} 가 남아 한 번 더 종료`);
        taskkill(pid, log);
      }
    });
  }, grace).unref();
}

async function terminateGroup(pid: number | undefined, options: TerminateOptions): Promise<TerminateResult> {
  if (pid === undefined || pid === invalidPid) return skipped;
  const grace = options.graceMs ?? 3000;
  const log = options.log;
  try {
    // On Windows terminate remaining job descendants even if the main process exited. Fall through to taskkill on failure or uncertain outcome.
    // An empty job alone cannot prove cleanup because descendants created before assignment can escape (see win-job.ts). Require confirmation of no survivors or unassigned descendants for true.
    // Unless the job check returns true, continue to taskkill but preserve the job verdict (false for failure, null for unverified).
    const startId = options.startId ?? null;
    let recorded: StartId;
    if (startId === null || typeof startId === 'string') recorded = startId;
    else {
      // For invalid PIDs skip waiting even on a start time promise that never settles.
      if (!processes().validProcessPid(pid)) {
        invalidPid = pid;
        return skipped;
      }
      recorded = await startId ?? null;
    }
    // On macOS/Linux compare the fresh marker and decide whether to signal in the same turn.
    const action = requestIdentity(pid, recorded);
    if (action === 16) return skipped;
    let state = processStates[action & 3];
    let jobVerdict: boolean | null = null;
    // Check identity before looking up the holder by PID to avoid stopping another worker's holder after PID reuse.
    // For an unreaped child Node holds the handle and prevents PID reuse, so the holder is ours even without a start time.
    if (process.platform === 'win32' && hasWindowsJob(pid)) {
      if (options.owned?.() === true || state === 'same' || state === 'gone') {
        const stopped = await stopWindowsJob(pid, log);
        if (stopped.handled && stopped.reaped === true) { log?.(`PID ${pid} 를 작업 개체로 끝내고 남은 프로세스·빠진 자손 없음을 확인했어`); return { reaped: true }; }
        if (stopped.handled) {
          jobVerdict = stopped.reaped;
          state = await sameProcess(pid, recorded);
        }
        log?.(`PID ${pid} 작업 개체 정리 ${stopped.handled ? (stopped.reaped === null ? '로 빠진 자손 없음을 확인하지 못' : '확인에 실패') + '해' : '불가(보관자 없음·준비 실패)해'} taskkill 로 이어가`);
      } else log?.(/* i18n-keep: internal log only */ `PID ${pid} 시작 시각 판정이 ${state}라 그 번호의 작업 개체를 건드리지 않았어`);
    }
    if (state === 'other') {
      // If the initial snapshot was missed, tracking may also include the new process and its descendants.
      if (options.trackKey && process.platform !== 'win32') untrackWorkerRun(options.trackKey);
      log?.(`PID ${pid} 는 다른 프로세스(시작 시각 다름)라 정리하지 않았어`);
      return jobVerdict === null ? skipped : { reaped: jobVerdict };
    }
    if (process.platform === 'win32') {
      if (state !== 'same') { log?.(`PID ${pid} 를 ${state === 'gone' ? '이미 끝나 있어' : '시작 시각을 몰라'} 정리하지 못했어(작업 개체가 없으면 Windows 는 본체가 끝난 뒤 남은 자손을 찾지 못해)`); return { reaped: jobVerdict }; }
      taskkillWithRetry(pid, recorded, grace, log);
      return { reaped: jobVerdict };
    }
    if (!canSignalGroup(action, options)) {
      log?.(`PID ${pid} 시작 시각을 대조할 수 없어(기록 없음·조회 실패) 정리하지 않았어`);
      return skipped;
    }
    // On macOS/Linux verify group disappearance after signaling (ESRCH from kill(-pid, 0)). Return true immediately if already empty.
    const api = processes();
    const sent = api.signalRaw(signalCode(pid, true, 15));
    if (sent === 1) return { reaped: true };
    if (sent !== 0) {
      log?.(sent === 2 ? `PID ${pid} 그룹에 신호를 보낼 권한이 없어 정리를 확인하지 못했어`
        : /* i18n-keep: internal log only */ `PID ${pid} 그룹에 SIGTERM을 보내지 못해 정리를 확인하지 못했어`);
      return skipped;
    }
    if (await waitGroupGone(pid, grace)) return { reaped: true };
    // Recheck immediately before SIGKILL because the PID may have been reused during the grace period.
    const again = requestIdentity(pid, recorded);
    if (!canSignalGroup(again, options)) {
      const latestState = processStates[again & 3];
      if (latestState === 'other' && options.trackKey) untrackWorkerRun(options.trackKey);
      log?.(/* i18n-keep: internal log only */ `PID ${pid} 그룹의 종료를 SIGTERM 뒤 확인하지 못했고 시작 시각 판정이 ${latestState}이라 SIGKILL 을 보내지 않았어`);
      return skipped;
    }
    api.signalRaw(signalCode(pid, true, 9));
    const killed = await waitGroupGone(pid, KILL_CONFIRM_MS);
    if (!killed) log?.(`PID ${pid} 그룹이 SIGKILL 뒤 종료됐는지 확인하지 못했어`);
    return { reaped: killed };
  } catch (error) {
    log?.(`PID ${pid} 정리 중 오류: ${(error as Error).message}`);
    return skipped;
  }
}
