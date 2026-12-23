// Run delegated commands by selecting a trusted shell path and asking command-supervisor.ts to launch it.
// The supervisor starts a new process group and manages the output file, tail and cleanup. This wrapper talks to it and returns the result.
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isWireText, wire, wireLocal, type WireText } from '../shared/i18n/wire';
import { claudeEnvironment } from './claude-engine';
import { redactProviderKeys } from './provider-accounts';
import { shellGuardFolder } from './shell-delegation-guard';
import { systemPowerShellPath } from './windows-system';

/** Number of trailing characters kept separately from the 64 MB output file limit. */
export const OUTPUT_FILE_LIMIT = 64 * 1024 * 1024;
export const OUTPUT_TAIL_CHARS = 20_000;

/** Redact the supervisor's tail and keep the last OUTPUT_TAIL_CHARS. If cut, discard the incomplete first line first as it may contain part of a key. */
export function redactedCommandTail(tail: string, cut: boolean): string {
  // Redact the entire tail first to mask intact keys. If truncated at the front, discard the partial first line that might expose a key fragment.
  // Drop through the first newline within 4096 characters, or just 256 characters if none occurs, preserving legitimate single-line output.
  const clean = redactProviderKeys(tail);
  const newline = cut ? clean.slice(0, 4096).indexOf('\n') : -1;
  const kept = !cut ? clean : newline >= 0 ? clean.slice(newline + 1) : clean.slice(256);
  return kept.slice(-OUTPUT_TAIL_CHARS).replace(/^[\uDC00-\uDFFF]/, '');
}
const READY_MS = 10_000;
/** Wait this long after stop for the supervisor's shutdown sequence (5s + 3s) and report. On timeout disconnect IPC without killing it. Only cleanup of the group (Windows Job) by the disconnect handler is guaranteed. */
const STOP_WAIT_MS = 15_000;
const TRUSTED_SHELL_FOLDERS = ['/bin/', '/usr/bin/', '/usr/local/bin/', '/opt/homebrew/bin/'];

export interface CommandShell { shell: string; args: (command: string) => string[]; label: string }

/**
 * Choose a trusted absolute shell path. On macOS/Linux use $SHELL with -lc if it is a regular file under /bin, /usr/bin, /usr/local/bin or /opt/homebrew/bin.
 * Fall back to /bin/zsh, then /bin/sh. On Windows use system PowerShell with -NoProfile -NonInteractive -Command and return the command's $LASTEXITCODE,
 * or 0 for success and 1 for failure if unset.
 */
export function chooseShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): CommandShell {
  if (platform === 'win32') {
    return { shell: systemPowerShellPath(env), label: 'PowerShell',
      args: command => ['-NoProfile', '-NonInteractive', '-Command',
        `$global:LASTEXITCODE = $null\n${command}\n$__lairOk = $?\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }\nif ($__lairOk) { exit 0 } else { exit 1 }`] };
  }
  const given = env.SHELL;
  let chosen: string | undefined;
  if (given && given.startsWith('/') && TRUSTED_SHELL_FOLDERS.some(folder => given.startsWith(folder))) {
    try {
      const real = realpathSync(given);
      // The resolved file must still be a regular file in a trusted directory. Reject links into home directories.
      if (statSync(real).isFile() && TRUSTED_SHELL_FOLDERS.some(folder => real.startsWith(folder))) chosen = given;
    } catch { /* Use the fallback below. */ }
  }
  chosen ??= ['/bin/zsh', '/bin/sh'].find(path => existsSync(path)) ?? '/bin/sh';
  // Login shell initialization (path_helper, .zprofile) reorders PATH. Put the supplied directory back first before running the user command.
  const guard = shellGuardFolder();
  const guardPrefix = guard ? `PATH='${guard.replace(/'/g, `'\\''`)}':"$PATH"; export PATH\n` : '';
  return { shell: chosen, label: chosen, args: command => ['-lc', `${guardPrefix}${command}`] };
}

/**
 * Withhold parent model credentials and account directory variables from ordinary local commands. Only model delegations receive app-selected account settings.
 * Match each engine's removal list in claude-engine.ts ACCOUNT_STRIP (ANTHROPIC_*, CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_USE_BEDROCK/VERTEX, CLAUDE_CONFIG_DIR),
 * codex-home.ts STRIPPED(CODEX_API_KEY·CODEX_ACCESS_TOKEN·CODEX_HOME·OPENAI_API_KEY·OPENAI_FEDERATION_RULE_ID·OPENAI_IDENTITY_TOKEN_FILE·OPENAI_WORKLOAD_IDENTITY_CONTEXT),
 * grok-home.ts (GROK_*, XAI_*) and host/inherited-env.ts (CLAUDE_CONFIG_DIR, CODEX_HOME). Include provider endpoints and organizations (e.g. OPENAI_BASE_URL), Gemini and Kiro.
 * Strip only this command's child environment. Preserve login and credential files, the keychain, the app environment and explicit input.env values.
 */
const MODEL_AUTH_ENV = /^(ANTHROPIC_.*|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|VERTEX)|CLAUDE_CONFIG_DIR|CODEX_(HOME|API_KEY|ACCESS_TOKEN)|OPENAI_(API_KEY|BASE_URL|API_BASE|ORG_ID|ORGANIZATION|PROJECT|FEDERATION_RULE_ID|IDENTITY_TOKEN_FILE|WORKLOAD_IDENTITY_CONTEXT)|GROK_.*|XAI_.*|GEMINI_API_KEY|KIRO_HOME)$/i;

/**
 * Supplement PATH as for Claude, including Finder launches. Remove app and remote access credentials and tokens (LAIR_NEXT_*, LAIR_REMOTE_*),
 * production Lair delegation permissions (LAIR_SESSION_ID, LAIR_DELEG_*, etc., as for Claude children) and parent model credentials and account directories (MODEL_AUTH_ENV).
 * Preserve PATH, HOME, GIT_*, SSH_AUTH_SOCK, npm, build and language settings. Leave login files untouched.
 */
export function commandEnvironment(): NodeJS.ProcessEnv {
  const env = { ...claudeEnvironment() };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(NEXT|REMOTE)_/i.test(key) || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS' || MODEL_AUTH_ENV.test(key)) delete env[key];
  }
  return env;
}

export interface CommandOutcome {
  /** Shell exit code, or null if signaled or unknown. */
  code: number | null;
  signal: string | null;
  /** Last 20,000 characters of actual output. */
  tail: string;
  /** Output exceeded 64 MB. The file contains only the beginning. */
  truncated: boolean;
  /** Reason the output file could not be created or written. */
  fileError?: string;
  /** Present only with raw fileError and accompanying wire text from the supervisor. Never used for decisions. */
  fileErrorI18n?: WireText;
  /** Whether a stop request (card, timeout or app shutdown) or broken pipe triggered cleanup. */
  stopped: boolean;
  /** Whether cleanup of all remaining group members was confirmed. Some may remain if false. */
  reaped: boolean;
  /** Why shell launch failed or the supervisor could not finish reporting. */
  failure?: string;
  /** Optional translation metadata only for built-in failure messages. Never used for decisions. */
  failureI18n?: WireText;
  /**
   * How much of the result was verified. If absent, use failure as before.
   * 'not-started' = Certain the command never ran (supervisor or shell launch failed, or command never sent). Treat as a pre-launch failure.
   * 'reported' = The supervisor reported completion. Its code, signal and tail are reliable.
   * 'unconfirmed' = The supervisor disappeared after dispatch without reporting, or the helper failed. Shell execution and completion are unknown. Infer neither failure nor cancellation.
   */
  phase?: 'not-started' | 'reported' | 'unconfirmed';
  /** Why the supervisor could not write <output file>.result.json. Only attempted with a delegation ID. Absent on success or if never attempted. */
  resultFileError?: string;
}

/** Reported immediately after shell launch. Compare startedAt after restart to identify the same process. Uses captureStartId format (macOS ps lstart, Linux /proc start ticks, Windows StartTime tick string), or null if unavailable. */
export interface CommandStarted { pid: number; startedAt: string | null; supervisorPid: number }

/** Supervisor result file beside the output file. */
export function commandResultFile(outputFile: string): string { return `${outputFile}.result.json`; }

export interface CommandRun {
  /** Shell PID if reported by the supervisor after launch. Never persisted. */
  done: Promise<CommandOutcome>;
  /** Terminate the group via SIGTERM, wait five seconds, then SIGKILL (terminate the tree on Windows). Runs only once across repeated calls. */
  stop(): void;
}

function supervisorScript(): string {
  return join(__dirname, 'command-supervisor.cjs');
}

/** Launch the supervisor and dispatch the command. If its bundle is missing or launch fails, done reports failure and the command never ran. */
export function runCommand(input: { command: string; cwd: string; outputFile: string; env?: Record<string, string>;
  /** Delegation ID and attempt for the result file. Sent only via supervisor IPC and the file, never the shell environment. Omit to skip the file. */
  delegationId?: string; attempt?: number;
  /** Called once immediately after shell launch with PID, start time and supervisor PID. */
  onStarted?: (started: CommandStarted) => void }): CommandRun {
  const shell = chooseShell();
  let supervisor: ChildProcess | undefined;
  let settled = false;
  let stopSent = false;
  let resolveDone!: (outcome: CommandOutcome) => void;
  const done = new Promise<CommandOutcome>(resolve => { resolveDone = resolve; });
  const settle = (outcome: CommandOutcome) => { if (settled) return; settled = true; resolveDone(outcome); };
  // For an unconfirmed phase the shell may have run and cleanup is unverified, so reaped must be false.
  // For not-started nothing ran or needs cleanup, so true is valid. Honor an explicit reaped value in extra.
  const failed = (failure: string, extra: Partial<CommandOutcome> = {}) => {
    const phase = extra.phase ?? (runSent ? 'unconfirmed' : 'not-started');
    settle({ code: null, signal: null, tail: '', truncated: false, stopped: stopSent, reaped: phase !== 'unconfirmed', failure, ...extra, phase });
  };
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  /** Once 'run' is sent the shell may have run. Any subsequent exit without a report leaves the outcome unknown. */
  let runSent = false;
  let runDelivered = false;

  try {
    supervisor = fork(supervisorScript(), [], { detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, ...{ windowsHide: true } });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    failed(`명령 감독 프로세스를 띄우지 못했어: ${detail}`, { failureI18n: wire('wireWork.command.supervisorStartFailed', { detail }) });
    return { done, stop() {} };
  }
  const child = supervisor;
  readyTimer = setTimeout(() => {
    if (started) return;
    try { child.disconnect(); } catch { /* Already disconnected. */ }
    try { child.kill('SIGKILL'); } catch { /* Already gone. */ }
    failed('명령 감독 프로세스가 준비되지 않았어.', { failureI18n: wire('wireWork.command.supervisorNotReady') });
  }, READY_MS);
  child.on('message', (message: Record<string, unknown>) => {
    if (message?.type === 'ready') {
      started = true;
      clearTimeout(readyTimer);
      try {
        // Mark immediately before sending. Delivery may be uncertain even if send returns normally, so err on the side of an unknown outcome.
        runSent = true;
        child.send({ type: 'run', shell: shell.shell, args: shell.args(input.command), cwd: input.cwd, env: input.env ? { ...commandEnvironment(), ...input.env } : commandEnvironment(),
          outputFile: input.outputFile, fileLimit: OUTPUT_FILE_LIMIT, tailChars: OUTPUT_TAIL_CHARS,
          ...(input.delegationId !== undefined ? { delegationId: input.delegationId } : {}), ...(input.attempt !== undefined ? { attempt: input.attempt } : {}) });
        runDelivered = true;
        // Forward any stop requested before readiness now.
        if (stopSent) child.send({ type: 'stop' });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        failed(`명령을 감독 프로세스에 보내지 못했어: ${detail}`, { phase: runDelivered ? 'unconfirmed' : 'not-started', failureI18n: wire('wireWork.command.supervisorSendFailed', { detail }) });
      }
    } else if (message?.type === 'started') {
      if (typeof message.pid === 'number' && input.onStarted) {
        try {
          input.onStarted({ pid: message.pid, startedAt: typeof message.startedAt === 'string' ? message.startedAt : null,
            supervisorPid: typeof message.supervisorPid === 'number' ? message.supervisorPid : child.pid ?? 0 });
        } catch { /* Notification errors must not disrupt command supervision. */ }
      }
    } else if (message?.type === 'exit') {
      clearTimeout(stopTimer);
      if (typeof message.spawnError === 'string') {
        // A supervisor report of shell launch failure means execution never started. A helper error (unconfirmed) may follow actual execution.
        // Render nested reasons in both languages using valid supervisor wire text paired with the original. Otherwise use the original in both.
        const nested = isWireText(message.spawnErrorI18n) ? message.spawnErrorI18n : undefined;
        const args = { reason: nested ? wireLocal(nested, message.spawnError, 'ko') : message.spawnError, reasonEn: nested ? wireLocal(nested, message.spawnError, 'en') : message.spawnError };
        failed(`셸을 띄우지 못했어: ${message.spawnError}`, { phase: message.unconfirmed === true ? 'unconfirmed' : 'not-started', failureI18n: wire('wireWork.command.shellSpawnFailed', args) });
        return;
      }
      settle({ code: typeof message.code === 'number' ? message.code : null, signal: typeof message.signal === 'string' ? message.signal : null,
        tail: typeof message.tail === 'string' ? redactedCommandTail(message.tail, message.tailCut === true) : '', truncated: message.truncated === true,
        ...(typeof message.fileError === 'string' ? { fileError: message.fileError } : {}),
        ...(typeof message.fileError === 'string' && isWireText(message.fileErrorI18n) ? { fileErrorI18n: message.fileErrorI18n } : {}),
        ...(typeof message.resultFileError === 'string' ? { resultFileError: message.resultFileError } : {}), stopped: stopSent || message.stopped !== undefined,
        reaped: message.reaped !== false, phase: 'reported' });
    }
  });
  child.once('error', error => failed(`명령 감독 프로세스 오류: ${error.message}`, { failureI18n: wire('wireWork.command.supervisorError', { detail: error.message }) }));
  // The supervisor died without reporting. The command may survive, so cleanup is unverified.
  // failed uses runSent to distinguish possible execution after dispatch (unconfirmed) from pre-dispatch failure (not-started).
  child.once('exit', () => { clearTimeout(readyTimer); clearTimeout(stopTimer); failed('명령 감독 프로세스가 결과를 알리지 않고 끝났어.', { reaped: false, failureI18n: wire('wireWork.command.supervisorNoReport') }); });

  return {
    done,
    stop() {
      if (stopSent || settled) return;
      stopSent = true;
      if (!started) return;
      try { child.send({ type: 'stop' }); } catch { /* Clean up within the timeout below. */ }
      // If the supervisor stops responding, disconnect IPC only. Let its disconnect handler reap the group or Job without killing the supervisor directly.
      stopTimer = setTimeout(() => { try { child.disconnect(); } catch { /* Already disconnected. */ } }, STOP_WAIT_MS);
      stopTimer.unref?.();
    },
  };
}
