import { spawn } from 'node:child_process';
import type { SchedulePrecheckFail } from '../../shared/contracts';
import { commandEnvironment } from '../command-run';
import { attachWindowsJob, stopWindowsJob, killWindowsTree } from '../win-job';

/**
 * Run a one-line command in the user's shell for schedule-precheck.ts and the local task runner (runner.ts).
 * Disable stdin and terminate the process group on timeout. Capture up to the first 64 KiB and last 8 KiB of stdout.
 * Callers mask secrets and truncate text. Keep raw commands out of logs.
 */
export const PRECHECK_COLLECT_BYTES = 64 * 1024;
const STDOUT_TAIL_BYTES = 8 * 1024;
/** Grace period between SIGTERM and SIGKILL, shared with script-host.ts. */
export const KILL_GRACE_MS = 3000;
/** Existing cleanup wait threshold. Keep the execution lease until cleanup actually finishes even beyond this threshold. */
export const TERMINATE_CAP_MS = 8000;
/** A timer delayed beyond this threshold suggests system sleep or an app stall. */
export const LATE_TIMER_MS = 2000;

export type PrecheckOutcome = { stdout: string; stdoutOmittedBytes?: number; stdoutTail?: string; stderr: string } & (
  | { kind: 'run' }
  | { kind: 'empty' }
  | { kind: 'fail'; fail: SchedulePrecheckFail; exitCode?: number }
  /** Cancelled at shutdown. Skip execution and leave the run for startup reconciliation. */
  | { kind: 'aborted' });

/** Shell diagnostic prefix ending in a colon after a shell name (optional path, login dash and [pid]) or (eval). */
export const SHELL_DIAGNOSTIC = /^\s*(?:-?(?:\/[^\s:]*\/)?(?:ba|z|da|k|mk|fi|tc|c)?sh|\(eval\))(?:\[\d+\])?:/;

/** Extend PATH as for engines and remove LAIR_ variables (app, remote and delegation secrets) and Node execution variables. */
export function precheckEnvironment(): NodeJS.ProcessEnv {
  const env = commandEnvironment();
  for (const key of Object.keys(env)) if (/^LAIR_/i.test(key) || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS') delete env[key];
  return env;
}

/** Shell and arguments for one-line commands. script-host.ts uses the same shell. */
export function shellInvocation(command: string): { shell: string; args: string[] } {
  const win = process.platform === 'win32';
  return { shell: win ? 'cmd.exe' : process.env.SHELL || '/bin/sh', args: win ? ['/d', '/s', '/c', `"${command}"`] : ['-lc', command] };
}

/** Reuse supplied env unchanged so frequent callers can avoid rebuilding it. */
export function runLocalCommand(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<PrecheckOutcome> {
  return new Promise(resolve => {
    const win = process.platform === 'win32';
    const { shell, args } = shellInvocation(command);
    let out = Buffer.alloc(0);
    let suffix: Buffer | undefined;
    let suffixWrite = 0;
    let beforeSuffix: number | undefined;
    let overflowBytes = 0;
    let err = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    const text = () => {
      const stderr = err.toString('utf8');
      if (!suffix) return { stdout: out.toString('utf8'), stderr };
      // Include any incomplete trailing UTF-8 character in the omitted region.
      let lead = out.length - 1;
      while (lead >= 0 && out.length - lead < 4 && (out[lead] & 0xc0) === 0x80) lead--;
      const byte = out[lead];
      const width = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 1;
      const end = width > out.length - lead ? lead : out.length;
      const stdout = out.subarray(0, end).toString('utf8');
      const length = Math.min(overflowBytes, suffix.length);
      const tail = length < suffix.length ? suffix.subarray(0, length)
        : suffixWrite === 0 ? suffix
        : Buffer.concat([suffix.subarray(suffixWrite), suffix.subarray(0, suffixWrite)]);
      // Drop partial lines whose missing prefix prevents identifying diagnostics or raw commands.
      const newline = beforeSuffix === 0x0a ? -1 : tail.indexOf(0x0a);
      const start = beforeSuffix === 0x0a ? 0 : newline < 0 ? tail.length : newline + 1;
      const stdoutOmittedBytes = overflowBytes - length + start + out.length - end;
      return { stdout, stdoutTail: tail.toString('utf8', start), stdoutOmittedBytes, stderr };
    };
    let abort: (() => void) | undefined;
    const finish = (value: PrecheckOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(capTimer);
      if (abort) signal?.removeEventListener('abort', abort);
      resolve(value);
    };
    let child;
    try {
      child = spawn(shell, args, { cwd, env: env ?? precheckEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], detached: !win, windowsHide: true, ...(win ? { windowsVerbatimArguments: true } : {}) });
    } catch { finish({ kind: 'fail', fail: 'spawn', ...text() }); return; }
    const pid = child.pid;
    // On Windows, settle only after job cleanup or taskkill descendant cleanup finishes.
    // If the helper exits first, closing the job can kill the shell with status 0. Treat this as abnormal.
    const helperLost = win ? attachWindowsJob(child) : undefined;
    let windowsStop: Promise<void> | undefined;
    const stopWindows = (): Promise<void> => {
      windowsStop ??= (async () => {
        if (pid === undefined) return;
        const stopped = await stopWindowsJob(pid);
        if (!stopped.handled && child.exitCode === null && child.signalCode === null) await killWindowsTree(pid);
      })().catch((error: unknown) => {
        // Discard failed cleanup attempts so cancellation, shutdown or close can retry.
        windowsStop = undefined;
        throw error;
      });
      return windowsStop;
    };
    if (win) child.once('exit', () => { void stopWindows().catch(() => undefined); });
    // Terminate surviving descendants in the same group.
    const killGroup = (signal: NodeJS.Signals) => { if (pid === undefined || win) return; try { process.kill(-pid, signal); } catch { /* Already gone */ } };
    child.stdout.on('data', (chunk: Buffer) => {
      const take = Math.min(chunk.length, PRECHECK_COLLECT_BYTES - out.length);
      if (take) out = Buffer.concat([out, chunk.subarray(0, take)]);
      const overflow = chunk.length - take;
      if (!overflow) return;
      if (!suffix) {
        suffix = Buffer.alloc(STDOUT_TAIL_BYTES);
        beforeSuffix = out[out.length - 1];
      }
      overflowBytes += overflow;
      if (overflow > suffix.length) {
        const start = chunk.length - suffix.length;
        beforeSuffix = chunk[start - 1];
        chunk.copy(suffix, 0, start);
        suffixWrite = 0;
        return;
      }
      const nextWrite = (suffixWrite + overflow) % suffix.length;
      // Remember the byte preceding the new tail before overwriting.
      if (overflowBytes > suffix.length) beforeSuffix = suffix[(nextWrite + suffix.length - 1) % suffix.length];
      const first = Math.min(overflow, suffix.length - suffixWrite);
      chunk.copy(suffix, suffixWrite, take, take + first);
      if (first < overflow) chunk.copy(suffix, 0, take + first);
      suffixWrite = nextWrite;
    });
    // Keep the last 64 KB for useful error details.
    child.stderr.on('data', (chunk: Buffer) => { err = Buffer.concat([err, chunk]); if (err.length > PRECHECK_COLLECT_BYTES) err = err.subarray(err.length - PRECHECK_COLLECT_BYTES); });
    child.once('error', () => finish({ kind: 'fail', fail: 'spawn', ...text() }));
    child.once('close', (code, signal) => {
      void complete(code, signal);
    });
    const complete = async (code: number | null, signal: NodeJS.Signals | null): Promise<void> => {
      // Skip group signals on late close after TERMINATE_CAP_MS settled an interrupted run.
      if (settled) return;
      // Decide the outcome at command completion so cleanup delays cannot cause a timeout.
      clearTimeout(timer);
      const wasAborted = aborted;
      const wasTimedOut = timedOut;
      if (win) {
        // Settle even if cleanup fails (e.g. process already gone) to release the task lease.
        try { await stopWindows(); } catch { /* Continue to settlement */ }
      }
      // Cancel deferred SIGKILL after reaping the shell to avoid signaling a reused group ID.
      // Signal immediately for surviving descendants that still hold the group ID (see sameProcess in process-tree).
      clearTimeout(killTimer);
      killGroup('SIGKILL');
      const output = text();
      if (wasAborted) finish({ kind: 'aborted', ...output });
      else if (wasTimedOut) finish({ kind: 'fail', fail: 'timeout', ...output });
      else if (helperLost?.()) finish({ kind: 'fail', fail: 'signal', ...output });
      else if (code === 0) finish({ kind: 'run', ...output });
      // zsh syntax and bash eval errors also exit with 1. Shell diagnostics indicate check failure even when this code normally means no work.
      else if (code === 1 && !output.stderr.split('\n').some(line => SHELL_DIAGNOSTIC.test(line))) finish({ kind: 'empty', ...output });
      else if (code === null || signal) finish({ kind: 'fail', fail: 'signal', ...output });
      else finish({ kind: 'fail', fail: 'exit', exitCode: code, ...output });
    };
    // Hold the lease until close and Windows cleanup finish regardless of elapsed time.
    // After interruption, descendants outside cleanup scope (e.g. a new session) may hold output open after shell exit. Settle after TERMINATE_CAP_MS if close never arrives.
    // Skip group SIGKILL here because the group ID may have been reused since reaping the shell.
    const armCap = () => {
      if (capTimer || settled || !(timedOut || aborted) || (child.exitCode === null && child.signalCode === null)) return;
      capTimer = setTimeout(() => {
        void (async () => {
          if (win) { try { await stopWindows(); } catch { /* Still settle */ } }
          finish(aborted ? { kind: 'aborted', ...text() } : { kind: 'fail', fail: 'timeout', ...text() });
        })();
      }, TERMINATE_CAP_MS);
      capTimer.unref();
    };
    child.once('exit', armCap);
    // Schedule only one SIGKILL even if shutdown repeats cancellation during timeout grace. close cancels it.
    const terminate = () => {
      if (win) {
        // If job cleanup and taskkill both fail, terminate the surviving shell. Its exit starts the settlement cap.
        void stopWindows().catch(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch { /* Already gone */ } } });
      } else {
        killGroup('SIGTERM');
        if (!killTimer) { killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS); killTimer.unref(); }
      }
      armCap();
    };
    // After wake, a delayed timer can precede close for a finished command and falsely report timeout.
    // If substantially delayed, awake time is unknown. Restart the timeout now and let the command continue.
    let deadline = performance.now() + timeoutMs;
    const onDeadline = () => {
      if (performance.now() - deadline > LATE_TIMER_MS) {
        deadline = performance.now() + timeoutMs;
        timer = setTimeout(onDeadline, timeoutMs);
        timer.unref();
        return;
      }
      timedOut = true;
      terminate();
    };
    timer = setTimeout(onDeadline, timeoutMs);
    timer.unref();
    if (signal) {
      abort = () => {
        if (settled || aborted) return;
        aborted = true;
        clearTimeout(timer);
        terminate();
      };
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    }
  });
}
