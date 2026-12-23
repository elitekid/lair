// Sign in, sign out and check login status for additional Claude accounts.
// When piped, claude auth login opens the default browser, prints the URL and waits for a pasted code.
// Always set CLAUDE_CONFIG_DIR to the account directory to protect the host login.
import { type ChildProcess } from 'node:child_process';
import { spawnEngine } from './engine-children';
import { realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { AccountLoginSession, AccountRef } from './engine-contract';
import { wire, WireError } from '../shared/i18n/wire';

const LOGIN_TIMEOUT = 10 * 60_000;
const URL_TIMEOUT = 30_000;
const COMMAND_TIMEOUT = 30_000;
const MAX_OUTPUT = 16 * 1024;
/** The main process reopens only login URLs matching this format. */
export const CLAUDE_LOGIN_PAGE = /^https:\/\/(?:claude\.com|claude\.ai)\/[\w/.-]*oauth\/authorize\?[\w%&=.~+-]+$/;

function aborted(): Error { return Object.assign(new Error('로그인을 취소했어.'), { name: 'AbortError', i18n: wire('wireEngine.account.loginCancelled') }); }

interface TrackedLoginChild {
  child: ChildProcess;
  exited?: Promise<void>;
  settle?: () => void;
}
const claudeLoginChildren = new Set<TrackedLoginChild>();
const resolved = Promise.resolve();

function waitForClose(entry: TrackedLoginChild): Promise<void> {
  return entry.exited ??= new Promise<void>(resolve => { entry.settle = resolve; });
}

/** Register login children for forced termination and close checks if shutdown times out. */
function trackClaudeLoginChild(child: ChildProcess, onClosed?: () => void): void {
  const entry: TrackedLoginChild = { child };
  claudeLoginChildren.add(entry);
  const done = () => {
    if (!claudeLoginChildren.delete(entry)) return;
    // Return a settled promise to late waiters if close fires during kill.
    if (entry.settle) entry.settle();
    else entry.exited = resolved;
    onClosed?.();
  };
  child.on('close', done);
  child.on('error', () => { if (child.pid === undefined) done(); });
}

/** Await close for registered login children including any registered while waiting. */
export async function claudeLoginChildrenClosed(): Promise<void> {
  while (claudeLoginChildren.size) {
    if (claudeLoginChildren.size === 1) {
      await waitForClose(claudeLoginChildren.values().next().value!);
      // Wait through Promise.all completion to include registrations scheduled by close.
      await resolved;
    } else {
      await Promise.all(Array.from(claudeLoginChildren, waitForClose));
    }
  }
}

function killClaudeLoginChild(entry: TrackedLoginChild): Promise<void> {
  try { entry.child.kill('SIGKILL'); } catch { /* Check on close. */ }
  return waitForClose(entry);
}

async function killTrackedClaudeLoginChildren(): Promise<void> {
  if (!claudeLoginChildren.size) return;
  if (claudeLoginChildren.size === 1) {
    await killClaudeLoginChild(claudeLoginChildren.values().next().value!);
    // Match Promise.all timing across children to catch re-registration scheduled after cancellation.
    await resolved;
    return;
  }
  // Handle children registered by close during kill on the next pass.
  await Promise.all([...claudeLoginChildren].map(killClaudeLoginChild));
}

/** Force termination of overdue login children and wait for close. */
export async function stopClaudeLoginChildren(): Promise<void> {
  await killTrackedClaudeLoginChildren();
  await resolved;
  if (claudeLoginChildren.size) await killTrackedClaudeLoginChildren();
}

/** Require the account directory in CLAUDE_CONFIG_DIR before running commands to protect the host login. */
function guard(env: NodeJS.ProcessEnv, account: AccountRef): void {
  const home = account.home;
  if (!env.CLAUDE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR !== home || basename(home) !== account.id
    || basename(dirname(home)) !== 'claude' || basename(dirname(dirname(home))) !== 'engine-homes') {
    throw new WireError(wire('wireEngine.login.claudeGuard'), '계정 폴더를 확인하지 못해 Claude 계정 명령을 돌리지 않았어.');
  }
}

/** Append the CLI output tail to failures with URLs masked and routine browser, URL and code prompts removed. */
function lastLines(text: string): string {
  return text.replace(/https:\/\/\S+/g, '(주소)')
    .replace(/Opening browser to sign in[.…]*|If the browser didn't open, visit:\s*\(주소\)|Paste code here if prompted\s*>/gi, '\n')
    .trim().split('\n').map(line => line.trim()).filter(Boolean).slice(-3).join(' ').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
}

/** Detect CLI failure after code submission. Invalid codes produce "Login failed: …" and exit code 1. */
const WRONG_CODE = /invalid code|login failed/i;
const WRONG_CODE_MESSAGE = '붙여 넣은 코드로 로그인하지 못했어. 코드가 틀렸거나 시간이 지나 만료됐을 수 있어. 다시 로그인해서 새 코드를 넣어 줘.';
const wrongCodeError = (): WireError => new WireError(wire('wireEngine.login.claudeWrongCode'), WRONG_CODE_MESSAGE);

/** Run a short account command and collect stdout and exit code. */
function runCommand(binary: string, args: string[], env: NodeJS.ProcessEnv, account: AccountRef): Promise<{ code: number | null; stdout: string; stderr: string }> {
  guard(env, account);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnEngine('claude', binary, args, { cwd: account.home, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* Already exited. */ } }, COMMAND_TIMEOUT);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout = (stdout + chunk).slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, ''); });
    child.on('error', error => { clearTimeout(timer); rejectPromise(error); });
    child.on('close', code => { clearTimeout(timer); resolvePromise({ code, stdout, stderr }); });
  });
}

/** Read login status and email via claude auth status --json in this account directory. Throw if unverifiable. */
export async function claudeAccountStatus(binary: string, env: NodeJS.ProcessEnv, account: AccountRef): Promise<{ loggedIn: boolean; email?: string }> {
  const { stdout } = await runCommand(binary, ['auth', 'status', '--json'], env, account);
  let value: { loggedIn?: unknown; email?: unknown; configDirectory?: unknown };
  try { value = JSON.parse(stdout.trim()) as typeof value; } catch { throw new WireError(wire('wireEngine.login.claudeStatusFormat'), 'Claude Code 로그인 상태의 형식을 알 수 없어.'); }
  if (typeof value.configDirectory === 'string' && value.configDirectory !== account.home
    && value.configDirectory !== await realpath(account.home).catch(() => account.home)) throw new WireError(wire('wireEngine.login.claudeOtherConfig'), 'Claude Code가 다른 설정 폴더를 봤어.');
  return { loggedIn: value.loggedIn === true, ...(typeof value.email === 'string' ? { email: value.email } : {}) };
}

/** Sign out only in this account directory and throw if the login remains active. */
export async function logoutClaudeAccount(binary: string, env: NodeJS.ProcessEnv, account: AccountRef): Promise<void> {
  const result = await runCommand(binary, ['auth', 'logout'], env, account);
  const status = await claudeAccountStatus(binary, env, account);
  if (status.loggedIn) {
    const tail = result.code !== 0 ? ` ${lastLines(`${result.stdout}\n${result.stderr}`)}` : '';
    throw new WireError(wire('wireEngine.login.logoutStillSignedIn', { tail }), `로그아웃한 뒤에도 이 계정이 로그인돼 있어 해제하지 않았어.${tail}`);
  }
}

/**
 * Start claude auth login in the account directory. Return the URL when available and forward submit codes to CLI input.
 * End this attempt on invalid codes. Never log codes.
 */
export function startClaudeLogin(binary: string, env: NodeJS.ProcessEnv, account: AccountRef, signal?: AbortSignal): Promise<AccountLoginSession> {
  guard(env, account);
  return new Promise((resolveStart, rejectStart) => {
    if (signal?.aborted) { rejectStart(aborted()); return; }
    const child = spawnEngine('claude', binary, ['auth', 'login'], { cwd: account.home, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let childClosed = false;
    let killTimer: NodeJS.Timeout | undefined;
    let afterClose: (() => void) | undefined;
    trackClaudeLoginChild(child, () => {
      childClosed = true;
      if (killTimer) clearTimeout(killTimer);
      // Resolve exited in the child registry first, then settle the login result in the next microtask.
      if (afterClose) {
        queueMicrotask(afterClose);
        afterClose = undefined;
      }
    });
    const expiresAt = new Date(Date.now() + LOGIN_TIMEOUT).toISOString();
    let output = '';
    // Collect only post-submission output to avoid mistaking setup prompts for failures.
    let afterSubmit: string | undefined;
    let started = false;
    let finished = false;
    let submitted: { resolve(): void; reject(error: Error): void } | undefined;
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    // Prevent unhandled rejections from stopping the app when no caller is listening.
    done.catch(() => undefined);
    const kill = () => {
      if (childClosed || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch { /* Already exited. */ }
      if (childClosed) return;
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
        }
      }, 2000);
      killTimer.unref();
    };
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(urlTimer);
      clearTimeout(loginTimer);
      signal?.removeEventListener('abort', cancel);
      const settle = () => {
        if (error) {
          if (!started) { started = true; rejectStart(error); }
          rejectDone(error);
          submitted?.reject(error);
        } else {
          resolveDone();
          submitted?.resolve();
        }
        submitted = undefined;
      };
      if (error) kill();
      // Settle only after close so shutdown cannot skip a child on early success or rejection.
      if (childClosed) settle();
      else afterClose = settle;
    };
    const cancel = () => finish(aborted());
    const session: AccountLoginSession = {
      url: '',
      expiresAt,
      submit(code: string) {
        const value = code.trim();
        if (!value || value.length > 2000 || /\s/.test(value)) return Promise.reject(new WireError(wire('wireEngine.login.claudeBadCodeShape'), '붙여 넣은 코드 모양이 틀려. 브라우저에 나온 코드를 그대로 넣어 줘.'));
        if (finished) return Promise.reject(new WireError(wire('wireEngine.login.claudeAlreadyDone'), '이 로그인은 이미 끝났어. 다시 로그인해 줘.'));
        if (submitted) return Promise.reject(new WireError(wire('wireEngine.login.claudeVerifying'), '코드를 확인하고 있어. 잠시 뒤 다시 봐 줘.'));
        return new Promise<void>((resolve, reject) => {
          submitted = { resolve, reject };
          afterSubmit = '';
          try { child.stdin.write(`${value}\n`); }
          catch (error) { submitted = undefined; reject(error instanceof Error ? error : new Error(String(error))); }
        });
      },
      done,
      cancel,
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const urlTimer = setTimeout(() => { if (!started) finish(new WireError(wire('wireEngine.login.claudeNoUrl'), 'Claude Code가 로그인 주소를 알리지 않았어.')); }, URL_TIMEOUT);
    const loginTimer = setTimeout(() => finish(new WireError(wire('wireEngine.login.timeout10m'), '10분 안에 로그인이 끝나지 않아 멈췄어. 다시 로그인해 줘.')), LOGIN_TIMEOUT);
    const onData = (chunk: string) => {
      if (finished) return;
      output = (output + chunk).slice(-MAX_OUTPUT).replace(/^[\uDC00-\uDFFF]/, '');
      if (!started) {
        const found = /https:\/\/\S+/.exec(output.slice(output.indexOf('visit:') >= 0 ? output.indexOf('visit:') : 0));
        if (found && CLAUDE_LOGIN_PAGE.test(found[0])) {
          started = true;
          session.url = found[0];
          resolveStart(session);
        }
      }
      // End the attempt on an invalid code so login can restart.
      if (afterSubmit !== undefined) {
        afterSubmit = (afterSubmit + chunk).slice(-4096);
        if (submitted && WRONG_CODE.test(afterSubmit)) finish(wrongCodeError());
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => { /* Check writes after exit on close. */ });
    child.on('error', error => finish(error));
    child.on('close', code => {
      if (finished) return;
      if (code === 0 && started) finish();
      else if (afterSubmit !== undefined && WRONG_CODE.test(afterSubmit)) finish(wrongCodeError());
      else {
        const rest = lastLines(output);
        const tail = rest ? ` ${rest}` : '';
        finish(new WireError(code === null ? wire('wireEngine.login.claudeNotFinished', { tail }) : wire('wireEngine.login.claudeNotFinishedCode', { code: String(code), tail }),
          `Claude 로그인이 끝나지 않았어${code === null ? '' : `(종료 코드 ${code})`}. ${rest}`.trim()));
      }
    });
  });
}
