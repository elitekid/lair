// agy (Antigravity CLI) has no login command and displays first-run sign-in only on a TTY.
// Launch it with the account HOME in a hidden PTY (hidden-pty.ts) run by the terminal helper. Answer terminal queries,
// confirm Google OAuth is selected from the screen text, press Enter and accept only the expected Google OAuth URL format.
// Locally, agy opens the default browser and listens on 127.0.0.1. Remote mode (SSH_*) prompts for a code from the browser.
// Verify completion via `agy models` (check). Serialize checks triggered by output changes, code submission or the timer.
import { processes } from './process-native';
import type { AccountRef } from './engine-contract';
import { AGY_SSH_MARKS, agyStoreEnvironment, findAgyBinary, fixedAgyLoginStore, prepareAgyHome, saveAgyLoginStore, type AgyLoginStore } from './agy-home';
import { startHiddenPty, type HiddenPtyExit } from './hidden-pty';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
// The main process (src/desktop/login-pages.ts) reopens only URLs matching this same login pattern.
import { isAgyLoginPage } from '../logic/agy-login-page';


const COLS = 1000;
const ROWS = 40;
/** If neither a method prompt nor URL appears within this interval after launch or Enter, check once and fail unless already signed in. */
const STAGE_MS = 30_000;
const EXPIRE_MS = 10 * 60_000;
/** After URL capture, check after output settles, after code entry and periodically regardless of output. */
const DEBOUNCE_MS = 1_500;
const SUBMIT_CHECK_MS = 2_000;
/** Retry window after code submission. agy 1.6 can take over two seconds to exchange a code, making the first check appear to fail. */
const SUBMIT_WINDOW_MS = 12_000;
const RECHECK_MS = 15_000;
/** Minimum interval for screen updates and retries. Code submission and PTY exit bypass it. */
const MIN_GAP_MS = 5_000;
/** Recheck after output settles in case a URL was split at the line boundary. */
const URL_SETTLE_MS = 250;
const BOUNDARY = 4096;
const EXIT_WAIT_MS = 8_000;

/** EngineLoginView.failure distinguishes failures. 'no-url' and 'no-pty' offer terminal sign-in. */
export type AgyLoginFailure = 'no-url' | 'no-pty' | 'expired' | 'exited';

/** Clear stale logins from the other store after sign-in without throwing on failure. */
export type AgyForgetOther = (binary: string, prepared: { home: string; env: NodeJS.ProcessEnv; keychainFailure?: string }, store: AgyLoginStore) => Promise<void>;

export type AgyCheck = (binary: string, prepared: { home: string; env: NodeJS.ProcessEnv }, signal?: AbortSignal) => Promise<'ready' | 'login-required' | 'unknown'>;

/** Compatible with both EngineLoginSession and AccountLoginSession. */
export interface AgyLoginSession {
  url: string;
  expiresAt: string;
  already?: boolean;
  submit?(code: string): Promise<void>;
  done: Promise<void>;
  cancel(): void;
  exited: Promise<void>;
}

function aborted(): Error { return Object.assign(new Error('agy login cancelled'), { name: 'AbortError' }); }

function failure(kind: AgyLoginFailure, text: WireText): WireError {
  return Object.assign(new WireError(text), { failure: kind });
}
const noUrl = () => failure('no-url', wire('wireEngine.login.agyNoUrl'));
const noPty = (reason: string) => failure('no-pty', wire('wireEngine.login.agyNoPty', { reason: reason.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') }));
const expired = () => failure('expired', wire('wireEngine.login.agyExpired'));
const exitedEarly = () => failure('exited', wire('wireEngine.login.agyExited'));

/** Track hidden PTY and check processes for shutdown. Wait up to the limit, then stop them as in claudeLoginChildrenClosed/stopClaudeLoginChildren. */
const active = new Set<{ cancel(): void; exited: Promise<void> }>();

export function agyLoginChildrenClosed(): Promise<void> {
  const pending = [...active];
  if (pending.length === 0) return Promise.resolve();
  return Promise.all(pending.map(item => item.exited)).then(() => agyLoginChildrenClosed());
}

export async function stopAgyLogins(): Promise<void> {
  const pending = [...active];
  for (const item of pending) item.cancel();
  await Promise.all(pending.map(item => item.exited));
}

/**
 * Start sign-in and wait for a URL, confirmation of an existing login or failure.
 * Reuse the executable and account HOME from prepareAgyHome throughout. Throw WireError with a failure field on error.
 */
export async function startAgyLogin(options: { dataDir: string; account?: AccountRef; remote: boolean; signal?: AbortSignal; check: AgyCheck; forgetOther: AgyForgetOther }): Promise<AgyLoginSession> {
  const { dataDir, account, remote, signal, check, forgetOther } = options;
  if (signal?.aborted) throw aborted();
  const binary = await findAgyBinary();
  const prepared = await prepareAgyHome(dataDir, account);
  if (signal?.aborted) throw aborted();

  // Keep the prepared PTY environment. Clear SSH_*, override any previous store choice and add three SSH markers only for remote login.
  const store: AgyLoginStore = fixedAgyLoginStore(account) ?? (remote ? 'file' : 'keyring');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(agyStoreEnvironment({ ...prepared.env }, store))) if (typeof value === 'string' && !key.toUpperCase().startsWith('SSH_')) env[key] = value;
  env.TERM = 'xterm-256color';
  if (remote) Object.assign(env, AGY_SSH_MARKS);
  // Match the PTY's SSH markers so checks read the same store as sign-in.
  const checked = { home: prepared.home, env };

  return new Promise<AgyLoginSession>((resolveStart, rejectStart) => {
    let pty: ReturnType<typeof startHiddenPty>;
    try { pty = startHiddenPty({ file: binary, args: [], cwd: prepared.home, env, cols: COLS, rows: ROWS }); }
    catch (error) { rejectStart(noPty(error instanceof Error ? error.message : String(error))); return; }

    const life = new AbortController();
    const timers = new Set<NodeJS.Timeout>();
    const waiters = new Map<NodeJS.Timeout, (error: Error) => void>();
    const later = (ms: number, run: () => void): NodeJS.Timeout => {
      const timer = setTimeout(() => { timers.delete(timer); run(); }, ms);
      timer.unref();
      timers.add(timer);
      return timer;
    };
    const unlater = (timer: NodeJS.Timeout | undefined) => { if (timer) { clearTimeout(timer); timers.delete(timer); } };
    const wait = (ms: number) => new Promise<void>((resolve, reject) => {
      const timer = later(ms, () => { waiters.delete(timer); resolve(); });
      waiters.set(timer, reject);
    });

    let closed = false;
    let startSettled = false;
    let deciding = false;
    let enterSent = false;
    let urlFound = false;
    let text = '';
    let rawPending = '';
    let queryTail = '';
    let stageTimer: NodeJS.Timeout | undefined;
    let debounceTimer: NodeJS.Timeout | undefined;
    let urlTimer: NodeJS.Timeout | undefined;
    let recheckTimer: NodeJS.Timeout | undefined;

    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => undefined);
    let resolveExited!: () => void;
    const exited = new Promise<void>(resolve => { resolveExited = resolve; });
    // Keep this subscription after close to detect actual PTY termination.
    const ptyEnded = new Promise<void>(resolve => { pty.onExit(() => resolve()); });

    // Run one `agy models` check at a time with the original executable and environment.
    let running: Promise<void> | null = null;
    const verify = async (): Promise<boolean> => {
      while (running) await running;
      if (closed) return false;
      let ready = false;
      const work = (async () => {
        try {
          ready = await check(binary, checked, life.signal) === 'ready';
          if (ready && !closed) {
            // Record file as the actual store when app keychain setup fails and agy falls back to files.
            await saveAgyLoginStore(prepared.home, prepared.keychainFailure ? 'file' : store);
            await forgetOther(binary, { ...checked, keychainFailure: prepared.keychainFailure }, store);
          }
        } catch { ready = false; }
      })();
      running = work;
      await work;
      lastCheck = Date.now();
      if (running === work) running = null;
      return ready && !closed;
    };

    const session: AgyLoginSession = { url: '', expiresAt: new Date(Date.now() + EXPIRE_MS).toISOString(), done, cancel: () => fail(aborted()), exited };

    function close(): void {
      closed = true;
      for (const [timer, reject] of waiters) { clearTimeout(timer); reject(aborted()); }
      waiters.clear();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      stopData();
      stopExit();
      signal?.removeEventListener('abort', session.cancel);
      life.abort();
      pty.kill();
      // Settle after the PTY and any active check exit, or release on timeout.
      const settled = Promise.all([ptyEnded, running ?? Promise.resolve()]).then(() => undefined);
      void Promise.race([settled, new Promise<void>(resolve => setTimeout(resolve, EXIT_WAIT_MS).unref())]).then(resolveExited);
    }
    function succeed(): void {
      if (closed) return;
      const first = !startSettled;
      startSettled = true;
      if (first) session.already = true;
      close();
      if (first) resolveStart(session);
      resolveDone();
    }
    function fail(error: Error): void {
      if (closed) return;
      const first = !startSettled;
      startSettled = true;
      close();
      if (first) void exited.then(() => rejectStart(error)); else rejectDone(error);
    }
    const handle = { cancel: () => fail(aborted()), exited };
    active.add(handle);
    void exited.then(() => { active.delete(handle); });
    signal?.addEventListener('abort', session.cancel, { once: true });

    let lastCheck = 0;
    const tryCheck = () => {
      if (running || closed || Date.now() - lastCheck < MIN_GAP_MS) return;
      void verify().then(ready => { if (ready) succeed(); });
    };
    const armDebounce = () => { unlater(debounceTimer); debounceTimer = later(DEBOUNCE_MS, tryCheck); };
    const armRecheck = () => { unlater(recheckTimer); recheckTimer = later(RECHECK_MS, () => { tryCheck(); armRecheck(); }); };

    /** No URL or method prompt appeared. Finish immediately if already signed in, otherwise fail. */
    const withoutUrl = async () => {
      if (closed || deciding || urlFound) return;
      deciding = true;
      const ready = await verify();
      deciding = false;
      if (closed || urlFound) return;
      if (ready) succeed(); else fail(noUrl());
    };
    const armStage = () => { unlater(stageTimer); stageTimer = later(STAGE_MS, () => { void withoutUrl(); }); };

    const found = (url: string) => {
      urlFound = true;
      startSettled = true;
      unlater(stageTimer);
      unlater(urlTimer);
      session.url = url;
      session.expiresAt = new Date(Date.now() + EXPIRE_MS).toISOString();
      later(EXPIRE_MS, () => fail(expired()));
      armRecheck();
      resolveStart(session);
    };

    const info = new Float64Array(5);
    const accept = (items: string[], start: number, end: number) => {
      for (let i = start; i < end; i++) {
        if (isAgyLoginPage(items[i])) { found(items[i]); break; }
      }
    };
    const settledUrl = () => {
      if (closed || urlFound) return;
      const urls = processes().loginScreen('', '', text, true, false, info);
      accept(urls, 0, urls.length);
    };
    const onData = (chunk: string) => {
      if (closed) return;
      const input = rawPending + chunk;
      info.fill(0);
      const items = processes().loginScreen(input, queryTail, text.slice(-BOUNDARY), false, urlFound, info);
      const [held, replies, links, method, scan] = info;
      rawPending = input.slice(input.length - held);
      if (!items.length) return;
      for (let i = 0; i < replies; i++) pty.write(items[i]);
      queryTail = (queryTail + input.slice(0, input.length - held)).slice(-16);
      if (!urlFound) accept(items, replies, links);
      const add = items[links];
      if (!add) return;
      if (urlFound) { armDebounce(); return; }
      text = (text + add).slice(-2 * BOUNDARY);
      if (!enterSent && method) {
        enterSent = true;
        pty.write('\r');
        armStage();
      }
      if (scan) {
        accept(items, links + 1, items.length);
        if (!urlFound) { unlater(urlTimer); urlTimer = later(URL_SETTLE_MS, settledUrl); }
      }
    };

    const onExit = (exit: HiddenPtyExit) => {
      if (closed) return;
      if (exit.failed) { fail(noPty(exit.failed)); return; }
      void (async () => {
        const ready = await verify();
        if (closed) return;
        if (ready) succeed(); else fail(urlFound ? exitedEarly() : noUrl());
      })();
    };

    const stopData = pty.onData(onData);
    const stopExit = pty.onExit(onExit);
    armStage();

    // Accept codes locally too. Some agy versions redirect to antigravity.google/oauth-callback to show a code for pasting.
    session.submit = async (raw: string) => {
      const code = typeof raw === 'string' ? raw.trim() : '';
      if (closed || !urlFound) throw aborted();
      if (!processes().loginCodeValid('agy', code)) throw new WireError(wire('wireEngine.login.agyBadCode'));
      pty.write(`${code}\r`);
      const until = Date.now() + SUBMIT_WINDOW_MS;
      while (Date.now() + SUBMIT_CHECK_MS < until) {
        await wait(SUBMIT_CHECK_MS);
        if (closed) return;
        if (await verify()) { succeed(); return; }
        if (closed) return;
      }
      throw new WireError(wire('wireEngine.login.agyCodeUnconfirmed'));
    };
  });
}
