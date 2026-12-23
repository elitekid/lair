// Device code sign-in and sign-out for additional Codex accounts.
// Never start sign-in in the default account home (~/.codex). Keep codes out of logs and errors.
import { lstat } from 'node:fs/promises';
import type { AccountLoginSession, AccountRef } from './engine-contract';
import { probeCodexAccount, type AccountProbe } from './codex-account';
import { wire, WireError, wireOf, type WireText } from '../shared/i18n/wire';
import { spawnCodexOwned, type CodexOwnedCloseResult, type CodexOwnedRun } from './codex-owned-runner';
import { PendingCalls } from './rpc-pending';
import { wireReason } from './wire-reason';
import {
  CODEX_MANAGED_STORE_MESSAGE, CODEX_UNSUPPORTED_FILE_MESSAGE, CODEX_UNSUPPORTED_LOGIN_MESSAGE, assertCodexAccountSpawnAllowed,
  CODEX_CLEANUP_UNKNOWN_MESSAGE, codexAccountCleanupBlocked, codexAccountCleanupBlockedWire, codexAuthFileDamaged, codexAuthFileFresh, codexAuthFileReady,
  codexAuthPath, codexCleanupResultWire, codexManagedStoreBlocked, codexNoProcessCleanup, codexOwnedCloseSuccess, isHostCodexHome, logCodexAccountProcess, prepareCodexAccount, recheckCodexAccountCleanup, removeStaleCodexAuth, trackCodexAccountWork,
} from './codex-home';

const LOGIN_WINDOW = 10 * 60_000;
const ANNOUNCE_TIMEOUT = 30_000;
const CANCEL_WAIT = 2_000;
const LOGOUT_RPC = 10_000;
const MAX_LINE = 1024 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const INIT = { clientInfo: { name: 'lair', title: 'Lair', version: '0.0.1' }, capabilities: { experimentalApi: false, requestAttestation: false } };
type RecordValue = Record<string, unknown>;

class RpcResponseError extends Error {}

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}
function abortError(text: string): Error { return Object.assign(new Error(text), { name: 'AbortError' }); }
function asError(value: unknown): Error { return value instanceof Error ? value : new Error(String(value)); }

/** Strip the code and the URL's user_code. Keep only the first 300 characters for errors. */
function scrub(text: string, code?: string): string {
  let out = code ? text.split(code).join('***') : text;
  return out.replace(/user_code=[A-Za-z0-9_-]+/gi, 'user_code=***').replace(/https:\/\/auth\.openai\.com\/\S+/gi, 'https://auth.openai.com/…');
}
function redact(text: string, code?: string): string { return scrub(text, code).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''); }

function policyError(probe: AccountProbe): Error | undefined {
  if (codexManagedStoreBlocked(probe.managedStore)) return new WireError(wire('wireEngine.detail.codexManagedStore'), CODEX_MANAGED_STORE_MESSAGE);
  if (probe.chatgptLoginAllowed === false) return new WireError(wire('wireEngine.detail.codexUnsupportedLogin'), CODEX_UNSUPPORTED_LOGIN_MESSAGE);
  return undefined;
}

/** Track attempts per account. Older attempts cannot use newer files as evidence or delete them. */
const loginAttempts = new Map<string, number>();

function beginAttempt(accountId: string): number {
  const next = (loginAttempts.get(accountId) ?? 0) + 1;
  loginAttempts.set(accountId, next);
  return next;
}

function attemptCurrent(accountId: string, attempt: number): boolean {
  return loginAttempts.get(accountId) === attempt;
}

function loggedIn(probe: AccountProbe): boolean {
  return probe.account !== null && probe.account !== undefined;
}

interface Prepared {
  home: string;
  env: NodeJS.ProcessEnv;
  args: string[];
}

/** One app-server in the additional account directory. The owning runner cleans up the process tree. */
class CodexServer {
  private readonly run: CodexOwnedRun;
  private readonly waiting = new PendingCalls<string>();
  private readonly notifications = new Set<(method: string, params: RecordValue) => void>();
  private buffer = '';
  private received = 0;
  private closed = false;
  private closing = false;
  private stderr = '';
  private failure: Error | undefined;
  private terminalSent = false;
  private terminalHandler?: (error?: Error) => void;
  private closeResult?: CodexOwnedCloseResult;
  readonly exited: Promise<void>;
  private resolveExit!: () => void;
  readonly cleanup: Promise<CodexOwnedCloseResult>;

  constructor(binary: string, prepared: Prepared, accountId: string, purpose: string) {
    assertCodexAccountSpawnAllowed(accountId);
    if (isHostCodexHome(prepared.home)) throw new WireError(wire('wireEngine.login.codexHostFolder'), '기본 Codex 계정 폴더에서는 로그인을 시작하지 않아.');
    logCodexAccountProcess(purpose, accountId);
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
    this.run = spawnCodexOwned({
      command: binary,
      args: ['app-server', '--stdio', ...prepared.args],
      cwd: prepared.home,
      env: prepared.env,
    });
    const tracked = trackCodexAccountWork(accountId, purpose, this.run);
    this.cleanup = tracked.cleanup;
    this.run.onStdout((text: string) => this.onStdout(text));
    this.run.onStderr((text: string) => { this.stderr = scrub(this.stderr + text).slice(-2000).replace(/^[\uDC00-\uDFFF]/, ''); });
    this.run.onChildClose(() => this.markClosed());
  }

  onNotification(handler: (method: string, params: RecordValue) => void): void { this.notifications.add(handler); }

  /** Report unexpected child exit or disconnection once to trigger sign-in finalization. */
  onTerminal(handler: (error?: Error) => void): void { this.terminalHandler = handler; }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = `lair-codex:${this.waiting.next()}`;
      const timer = setTimeout(() => {
        this.waiting.forget(id);
        reject(new WireError(wire('wireEngine.codex.responseTimeout'), 'Codex 응답 시간이 초과됐어.'));
      }, timeoutMs);
      this.waiting.add(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { this.waiting.take(id); reject(asError(error)); }
    });
  }

  notify(method: string, params: unknown): void { this.write({ method, params }); }

  async close(): Promise<void> {
    if (this.closing) {
      const result = await this.cleanup;
      this.closeResult ??= result;
      this.throwIfCleanupFailed(result);
      return;
    }
    this.closing = true;
    this.run.endStdin();
    await this.run.close();
    const result = await this.cleanup;
    this.closeResult = result;
    this.throwIfCleanupFailed(result);
    await this.exited;
  }

  private throwIfCleanupFailed(result: CodexOwnedCloseResult): void {
    if (codexOwnedCloseSuccess(result)) return;
    throw new WireError(codexCleanupResultWire(result), result.cleanupError ?? CODEX_CLEANUP_UNKNOWN_MESSAGE);
  }

  private write(value: unknown): void {
    if (this.closed) throw new WireError(wire('wireEngine.codex.connectionClosed'), 'Codex 연결이 닫혔어.');
    this.run.write(`${JSON.stringify(value)}\n`);
  }

  private fail(error: Error): void {
    const first = this.failure === undefined;
    this.failure ??= error;
    this.waiting.clear(error);
    if (first) this.noteTerminal();
  }

  private noteTerminal(): void {
    if (this.terminalSent) return;
    this.terminalSent = true;
    this.terminalHandler?.(this.failure);
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    const tail = this.stderr.trim();
    const base = this.failure ?? new WireError(wire('wireEngine.codex.exitedBeforeReply', { tail: tail ? ` ${tail}` : '' }), tail ? `Codex 앱 서버가 응답 전에 끝났어. ${tail}` : 'Codex 앱 서버가 응답 전에 끝났어.');
    this.fail(/allowed[_ ]login|forced_login_method|login method/i.test(`${base.message} ${tail}`) ? new WireError(wire('wireEngine.detail.codexUnsupportedLogin'), CODEX_UNSUPPORTED_LOGIN_MESSAGE) : base);
    this.resolveExit();
  }

  private onStdout(text: string): void {
    this.received += Buffer.byteLength(text);
    if (this.received > MAX_OUTPUT) { this.fail(new WireError(wire('wireEngine.codex.outputOverLimit'), 'Codex 응답이 처리 한도를 넘었어.')); return; }
    this.buffer += text;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handle(line);
    }
    if (this.buffer.length > MAX_LINE) this.fail(new WireError(wire('wireEngine.codex.lineOverLimit'), 'Codex 응답 한 줄이 처리 한도를 넘었어.'));
  }

  private handle(line: string): void {
    let message: RecordValue | undefined;
    try { message = object(JSON.parse(line)); } catch { this.fail(new WireError(wire('wireEngine.codex.responseUnparsable'), 'Codex 응답을 해석할 수 없어.')); return; }
    if (!message) return;
    if (typeof message.method === 'string') {
      const params = object(message.params) ?? {};
      for (const handler of this.notifications) handler(message.method, params);
      if (message.id !== undefined) {
        try { this.write({ id: message.id, error: { code: -32601, message: 'Lair Codex 계정 로그인에서는 처리하지 않는 요청이야.' } }); }
        catch { /* About to exit. */ }
      }
      return;
    }
    const id = typeof message.id === 'string' ? message.id : undefined;
    const entry = id ? this.waiting.take(id) : undefined;
    if (!id || !entry) return;
    if (message.error !== undefined) {
      const detail = object(message.error)?.message;
      entry.reject(typeof detail === 'string' && detail
        ? new RpcResponseError(redact(detail))
        : Object.assign(new RpcResponseError('Codex가 요청을 거절했어.'), { i18n: wire('wireEngine.codex.requestRejected') }));
    } else entry.resolve(message.result);
  }
}

async function handshake(server: CodexServer, timeoutMs: number): Promise<void> {
  await server.request('initialize', INIT, timeoutMs);
  server.notify('initialized', {});
}

async function readProbe(binary: string, prepared: Prepared, account: AccountRef, signal: AbortSignal | undefined, purpose: string): Promise<AccountProbe> {
  assertCodexAccountSpawnAllowed(account.id);
  return probeCodexAccount(binary, prepared.env, signal, prepared.args, {
    readPolicy: true, accountId: account.id, purpose, cwd: prepared.home,
  });
}

async function codexAuthFilePresent(home: string): Promise<boolean> {
  try {
    const info = await lstat(codexAuthPath(home));
    return !info.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}

function probeFailed(error: unknown): Error {
  const base = asError(error);
  const reasons = wireReason(base);
  return new WireError(wire('wireEngine.login.codexAccountCheckFailed', reasons), `Codex 계정 확인이 실패했어. ${base.message}`);
}

/** Never reclassify cleanup failures or blocked results as policy, eligibility or general check errors. */
function prioritizeAccountError(error: unknown, accountId: string): Error {
  const blocked = codexAccountCleanupBlocked(accountId);
  if (blocked) {
    const blockedWire = codexAccountCleanupBlockedWire(accountId);
    return blockedWire ? new WireError(blockedWire, blocked) : new Error(blocked);
  }
  const err = asError(error);
  if (err.message.includes(CODEX_CLEANUP_UNKNOWN_MESSAGE)) return err;
  return err;
}

function isAccountCleanupError(error: unknown, accountId: string): boolean {
  if (codexAccountCleanupBlocked(accountId)) return true;
  return asError(error).message.includes(CODEX_CLEANUP_UNKNOWN_MESSAGE);
}

function throwProbeVerificationError(error: unknown, accountId: string, message: string, i18n: WireText): never {
  if (isAccountCleanupError(error, accountId)) throw prioritizeAccountError(error, accountId);
  throw new WireError(i18n, message);
}

function throwIfLoginProbeCancelled(signal: AbortSignal | undefined, accountId: string, attempt: number): void {
  if (signal?.aborted || !attemptCurrent(accountId, attempt)) throw abortError('Codex 로그인을 취소했어.');
}

/** Before sign-in, delete only a corrupt auth.json and retry the read once. */
async function readLoginProbe(binary: string, prepared: Prepared, account: AccountRef, signal: AbortSignal | undefined, attempt: number): Promise<AccountProbe> {
  try {
    return await readProbe(binary, prepared, account, signal, '로그인 확인');
  } catch (firstError) {
    const err = asError(firstError);
    if (isAccountCleanupError(firstError, account.id)) throw prioritizeAccountError(firstError, account.id);
    if (err.name === 'AbortError' || signal?.aborted) throw err.name === 'AbortError' ? err : abortError('Codex 로그인을 취소했어.');
    throwIfLoginProbeCancelled(signal, account.id, attempt);
    if (!await codexAuthFilePresent(prepared.home)) throw err;
    if (!await codexAuthFileDamaged(prepared.home)) throw probeFailed(firstError);
    throwIfLoginProbeCancelled(signal, account.id, attempt);
    assertCodexAccountSpawnAllowed(account.id);
    await removeStaleCodexAuth(prepared.home, () => throwIfLoginProbeCancelled(signal, account.id, attempt), account.id);
    throwIfLoginProbeCancelled(signal, account.id, attempt);
    try {
      return await readProbe(binary, prepared, account, signal, '로그인 확인');
    } catch (secondError) {
      if (isAccountCleanupError(secondError, account.id)) throw prioritizeAccountError(secondError, account.id);
      throw probeFailed(secondError);
    }
  }
}

/** Read persisted state in a fresh process after the sign-in child exits. Ignore file evidence if the attempt changed. */
async function verifyFresh(binary: string, prepared: Prepared, account: AccountRef, signal: AbortSignal | undefined, startedAt: number, attempt: number): Promise<'fresh' | 'out' | 'blocked' | 'nofile' | 'stale'> {
  if (!attemptCurrent(account.id, attempt)) return 'stale';
  assertCodexAccountSpawnAllowed(account.id);
  const probe = await readProbe(binary, prepared, account, signal, '로그인 확인');
  if (!attemptCurrent(account.id, attempt)) return 'stale';
  if (policyError(probe)) return 'blocked';
  if (!loggedIn(probe) || probe.account?.kind !== 'chatgpt') return 'out';
  let fresh: boolean;
  try { fresh = await codexAuthFileFresh(prepared.home, startedAt); }
  catch (error) {
    if (isAccountCleanupError(error, account.id)) throw prioritizeAccountError(error, account.id);
    throw probeFailed(error);
  }
  if (!attemptCurrent(account.id, attempt)) return 'stale';
  return fresh ? 'fresh' : 'nofile';
}

function serverNoteWire(server: 'confirmed' | 'failed' | 'unknown'): WireText {
  return wire(server === 'confirmed' ? 'wireEngine.logout.serverConfirmed' : server === 'failed' ? 'wireEngine.logout.serverFailed' : 'wireEngine.logout.serverUnknown');
}

/** Format the server sign-out result in both languages to append to verification errors. */
function serverNoteReasons(server: 'confirmed' | 'failed' | 'unknown'): { reason: string; reasonEn: string } {
  return wireReason(new WireError(serverNoteWire(server)));
}

function serverNote(server: 'confirmed' | 'failed' | 'unknown'): string {
  if (server === 'confirmed') return '서버 로그아웃은 확인됐어.';
  if (server === 'failed') return '서버 로그아웃은 실패했어.';
  return '서버 로그아웃은 확인하지 못했어.';
}

function staleNotApplied(): WireError { return new WireError(wire('wireEngine.login.staleNotApplied'), '이전 로그인 시도라 결과를 반영하지 않았어.'); }
function staleNotErased(): WireError { return new WireError(wire('wireEngine.login.staleNotErased'), '이전 로그인 시도라 자격을 지우지 않았어.'); }

/**
 * For additional accounts, assess server sign-out (confirmed, failed or unknown) separately from local sign-out.
 * Return a note if local sign-out succeeds. Throw if the account remains signed in.
 */
export async function logoutCodexAccount(dataDir: string, binary: string, baseEnv: NodeJS.ProcessEnv, account: AccountRef, allow: () => boolean = () => true): Promise<{ note: string; noteI18n?: WireText; cleanup: Promise<CodexOwnedCloseResult> }> {
  if (!allow()) throw new WireError(wire('wireEngine.login.staleNotCleaned'), '이전 로그인 시도라 정리하지 않았어.');
  await recheckCodexAccountCleanup(account.id);
  const prepared = await prepareCodexAccount(dataDir, account, baseEnv);
  let server: 'confirmed' | 'failed' | 'unknown' = 'unknown';
  const rpc = new CodexServer(binary, prepared, account.id, '로그아웃');
  const cleanup = rpc.cleanup;
  let closeError: Error | undefined;
  try {
    await handshake(rpc, LOGOUT_RPC);
    await rpc.request('account/logout', null, LOGOUT_RPC);
    server = 'confirmed';
  } catch (error) {
    server = error instanceof RpcResponseError ? 'failed' : 'unknown';
  } finally {
    try { await rpc.close(); }
    catch (error) { closeError = prioritizeAccountError(error, account.id); }
  }
  if (closeError) throw closeError;
  if (!allow()) throw staleNotApplied();
  assertCodexAccountSpawnAllowed(account.id);
  let after: AccountProbe;
  try { after = await readProbe(binary, prepared, account, undefined, '로그아웃 확인'); }
  catch (error) { throwProbeVerificationError(error, account.id, `로그아웃 뒤 계정 상태를 확인하지 못했어. ${serverNote(server)}`, wire('wireEngine.logout.verifyFailed', serverNoteReasons(server))); }
  if (!allow()) throw staleNotApplied();
  if (!loggedIn(after)) return { note: serverNote(server), noteI18n: serverNoteWire(server), cleanup };
  if (!allow()) throw staleNotErased();
  assertCodexAccountSpawnAllowed(account.id);
  await removeStaleCodexAuth(prepared.home, () => {
    if (!allow()) throw staleNotErased();
    assertCodexAccountSpawnAllowed(account.id);
  }, account.id);
  if (!allow()) throw staleNotApplied();
  let again: AccountProbe;
  try { again = await readProbe(binary, prepared, account, undefined, '로그아웃 확인'); }
  catch (error) { throwProbeVerificationError(error, account.id, `자격 파일을 지운 뒤 계정 상태를 확인하지 못했어. ${serverNote(server)}`, wire('wireEngine.logout.verifyAfterEraseFailed', serverNoteReasons(server))); }
  if (!allow()) throw staleNotApplied();
  if (!loggedIn(again)) return { note: '이 컴퓨터의 자격은 지웠어. 서버 쪽 로그아웃은 확인하지 못했어.', noteI18n: wire('wireEngine.logout.localCleared'), cleanup };
  throw new WireError(wire(server === 'confirmed' ? 'wireEngine.login.stillSignedInConfirmed' : server === 'failed' ? 'wireEngine.login.stillSignedInFailed' : 'wireEngine.login.stillSignedInUnknown'), `이 계정은 아직 로그인돼 있어. ${serverNote(server)}`);
}

const cleanupFailures = new Map<string, Error>();

function cleanupKey(accountId: string, attempt: number): string {
  return `${accountId}:${attempt}`;
}

/** Repeated sign-out cleanup calls for the same attempt reuse the first error result. */
async function cleanup(dataDir: string, binary: string, baseEnv: NodeJS.ProcessEnv, account: AccountRef, attempt: number): Promise<Error | undefined> {
  if (!attemptCurrent(account.id, attempt)) return undefined;
  const key = cleanupKey(account.id, attempt);
  const cached = cleanupFailures.get(key);
  if (cached) return cached;
  try {
    await logoutCodexAccount(dataDir, binary, baseEnv, account, () => attemptCurrent(account.id, attempt));
    return undefined;
  } catch (error) {
    const failure = prioritizeAccountError(error, account.id);
    cleanupFailures.set(key, failure);
    return failure;
  }
}

/**
 * Skip the device code prompt if the additional account is already signed in.
 * Success requires account/read in a fresh process after the child exits and auth.json written since this attempt began.
 */
export async function startCodexAccountLogin(dataDir: string, binary: string, baseEnv: NodeJS.ProcessEnv, account: AccountRef, signal?: AbortSignal): Promise<AccountLoginSession> {
  if (signal?.aborted) throw abortError('Codex 로그인을 시작하기 전에 멈췄어.');
  const attempt = beginAttempt(account.id);
  await recheckCodexAccountCleanup(account.id);
  const prepared = await prepareCodexAccount(dataDir, account, baseEnv);
  const seen = await readLoginProbe(binary, prepared, account, signal, attempt);
  if (!attemptCurrent(account.id, attempt)) throw abortError('Codex 로그인을 취소했어.');
  const blocked = policyError(seen);
  if (blocked) {
    const cleanupErr = await cleanup(dataDir, binary, baseEnv, account, attempt);
    if (cleanupErr) throw cleanupErr;
    throw blocked;
  }
  if (seen.account?.kind === 'chatgpt') {
    try {
      if (!await codexAuthFileReady(prepared.home)) {
        const cleanupErr = await cleanup(dataDir, binary, baseEnv, account, attempt);
        if (cleanupErr) throw cleanupErr;
        throw new WireError(wire('wireEngine.detail.codexUnsupportedFile', { head: 'Codex', ...{ headEn: 'Codex' } }), CODEX_UNSUPPORTED_FILE_MESSAGE);
      }
    } catch (error) {
      if (!attemptCurrent(account.id, attempt)) throw abortError('Codex 로그인을 취소했어.');
      if (isAccountCleanupError(error, account.id)) throw prioritizeAccountError(error, account.id);
      if (error instanceof Error && error.message === CODEX_UNSUPPORTED_FILE_MESSAGE) throw error;
      throw probeFailed(error);
    }
    const done = Promise.resolve();
    return { url: '', expiresAt: new Date().toISOString(), already: true, done, exited: done, cleanup: codexNoProcessCleanup, cancel() {} };
  }
  if (seen.account) {
    const cleanupErr = await cleanup(dataDir, binary, baseEnv, account, attempt);
    if (cleanupErr) throw cleanupErr;
    throw new WireError(wire('wireEngine.detail.codexUnsupportedLogin'), CODEX_UNSUPPORTED_LOGIN_MESSAGE);
  }
  if (!attemptCurrent(account.id, attempt)) throw abortError('Codex 로그인을 취소했어.');
  assertCodexAccountSpawnAllowed(account.id);
  await removeStaleCodexAuth(prepared.home, () => throwIfLoginProbeCancelled(signal, account.id, attempt), account.id);
  throwIfLoginProbeCancelled(signal, account.id, attempt);
  const startedAt = Date.now();
  return deviceLogin(dataDir, binary, baseEnv, prepared, account, startedAt, attempt, signal);
}

function deviceLogin(dataDir: string, binary: string, baseEnv: NodeJS.ProcessEnv, prepared: Prepared, account: AccountRef, startedAt: number, attempt: number, signal?: AbortSignal): Promise<AccountLoginSession> {
  return new Promise((resolve, reject) => {
    let server: CodexServer;
    try { server = new CodexServer(binary, prepared, account.id, '로그인'); }
    catch (error) { reject(asError(error)); return; }
    let announced = false;
    let finishing = false;
    let cancelRequested = false;
    let expired = false;
    let loginId: string | undefined;
    let userCode: string | undefined;
    let completed: { success: boolean; error?: string } | undefined;
    let pendingError: Error | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let finishDone: { resolve(): void; reject(error: Error): void } | undefined;
    const done = new Promise<void>((ok, bad) => { finishDone = { resolve: ok, reject: bad }; });
    done.catch(() => undefined);
    const exited = server.exited;

    const rejectDone = (error: Error) => finishDone?.reject(error);
    const settle = async (): Promise<void> => {
      if (!attemptCurrent(account.id, attempt)) { rejectDone(abortError('Codex 로그인을 취소했어.')); return; }
      let state: 'fresh' | 'out' | 'blocked' | 'nofile' | 'stale';
      try {
        assertCodexAccountSpawnAllowed(account.id);
        state = await verifyFresh(binary, prepared, account, undefined, startedAt, attempt);
      } catch (error) {
        if (isAccountCleanupError(error, account.id)) { rejectDone(prioritizeAccountError(error, account.id)); return; }
        const err = asError(error);
        rejectDone(cancelRequested && !expired ? abortError('Codex 로그인을 취소했어.') : err);
        return;
      }
      if (!attemptCurrent(account.id, attempt) || state === 'stale') { rejectDone(abortError('Codex 로그인을 취소했어.')); return; }
      if (state === 'fresh') { finishDone?.resolve(); return; }
      if (state === 'blocked' || state === 'nofile') {
        const cleanupErr = await cleanup(dataDir, binary, baseEnv, account, attempt);
        if (!attemptCurrent(account.id, attempt)) { rejectDone(abortError('Codex 로그인을 취소했어.')); return; }
        if (cleanupErr) { rejectDone(cleanupErr); return; }
        rejectDone(state === 'blocked'
          ? new WireError(wire('wireEngine.detail.codexManagedStore'), CODEX_MANAGED_STORE_MESSAGE)
          : new WireError(wire('wireEngine.detail.codexUnsupportedFile', { head: 'Codex', ...{ headEn: 'Codex' } }), CODEX_UNSUPPORTED_FILE_MESSAGE));
        return;
      }
      if (cancelRequested && !expired) { rejectDone(abortError('Codex 로그인을 취소했어.')); return; }
      if (expired) { rejectDone(new WireError(wire('wireEngine.login.codeExpired'), '코드를 확인하는 시간(10분)이 지났어. 다시 로그인해 줘.')); return; }
      if (completed && !completed.success) {
        const outside = completed.error?.trim();
        rejectDone(outside ? new Error(redact(outside, userCode)) : new WireError(wire('wireEngine.login.codexNotFinished'), 'Codex 로그인이 끝나지 않았어.'));
        return;
      }
      const pendingWire = pendingError ? wireOf(pendingError) : undefined;
      const pendingArgs = pendingWire?.args ? Object.fromEntries(Object.entries(pendingWire.args).map(([name, value]) => [name, typeof value === 'string' ? redact(value, userCode) : value])) : undefined;
      rejectDone(pendingError ? (pendingWire ? new WireError({ key: pendingWire.key, ...(pendingArgs ? { args: pendingArgs } : {}) }, redact(pendingError.message, userCode)) : new Error(redact(pendingError.message, userCode))) : new WireError(wire('wireEngine.login.codexNoCredentials'), 'Codex 로그인 뒤에 계정 폴더의 자격을 확인하지 못했어.'));
    };

    let announceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = async (error?: Error): Promise<void> => {
      if (finishing) return;
      finishing = true;
      if (announceTimer) clearTimeout(announceTimer);
      if (error && /allowed[_ ]login|forced_login_method|login method/i.test(error.message)) error = new WireError(wire('wireEngine.detail.codexUnsupportedLogin'), CODEX_UNSUPPORTED_LOGIN_MESSAGE);
      if (expiry) clearTimeout(expiry);
      signal?.removeEventListener('abort', onAbort);
      if (error) pendingError ??= error;
      if (loginId && !completed) {
        await Promise.race([
          server.request('account/login/cancel', { loginId }, CANCEL_WAIT).catch(() => undefined),
          new Promise(resolveWait => setTimeout(resolveWait, CANCEL_WAIT)),
        ]);
      }
      let closeError: Error | undefined;
      try { await server.close(); }
      catch (error) { closeError = prioritizeAccountError(error, account.id); }
      if (closeError) {
        reject(closeError);
        rejectDone(closeError);
        return;
      }
      if (!announced) {
        const failure = pendingError ?? new WireError(wire('wireEngine.login.codexStartFailed'), 'Codex 로그인을 시작하지 못했어.');
        reject(failure);
        rejectDone(failure);
        return;
      }
      await settle();
    };

    const onAbort = () => { cancelRequested = true; void finish(abortError('Codex 로그인을 취소했어.')); };
    if (signal?.aborted) { void finish(abortError('Codex 로그인을 취소했어.')); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    server.onTerminal(error => { void finish(error); });
    server.onNotification((method, params) => {
      if (method !== 'account/login/completed' || finishing) return;
      if (loginId && typeof params.loginId === 'string' && params.loginId !== loginId) return;
      completed = { success: params.success === true, error: typeof params.error === 'string' ? params.error : undefined };
      void finish();
    });

    announceTimer = setTimeout(() => {
      if (!announced) void finish(new WireError(wire('wireEngine.login.codexNoCodeIn30s'), 'Codex가 30초 안에 로그인 코드를 알리지 않았어.'));
    }, ANNOUNCE_TIMEOUT);

    void (async () => {
      await handshake(server, ANNOUNCE_TIMEOUT);
      const result = object(await server.request('account/login/start', { type: 'chatgptDeviceCode' }, ANNOUNCE_TIMEOUT));
      if (!result || result.type !== 'chatgptDeviceCode' || typeof result.loginId !== 'string'
        || typeof result.userCode !== 'string' || !result.userCode || typeof result.verificationUrl !== 'string' || !result.verificationUrl) {
        throw new WireError(wire('wireEngine.login.codexNoCodeReply'), 'Codex가 로그인 코드 응답을 주지 않았어.');
      }
      if (finishing) return;
      clearTimeout(announceTimer);
      loginId = result.loginId;
      userCode = result.userCode;
      announced = true;
      const expiresAt = new Date(Date.now() + LOGIN_WINDOW).toISOString();
      expiry = setTimeout(() => { expired = true; cancelRequested = true; void finish(new WireError(wire('wireEngine.login.codeExpired'), '코드를 확인하는 시간(10분)이 지났어. 다시 로그인해 줘.')); }, LOGIN_WINDOW);
      resolve({
        url: result.verificationUrl, code: result.userCode, expiresAt, done, exited, cleanup: server.cleanup,
        cancel() { cancelRequested = true; void finish(abortError('Codex 로그인을 취소했어.')); },
      });
    })().catch(error => { clearTimeout(announceTimer); void finish(asError(error)); });
  });
}
