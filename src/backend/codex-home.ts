import { refreshDecisionAccount } from './process-decision-state';
// Codex directories and environments for additional accounts.
// Set CODEX_HOME to engine-homes/codex/<id> and leave HOME unchanged.
// Never start login or force storage, login method or provider for the default account (~/.codex).
import { realpathSync, statSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { accountHome } from './accounts';
import type { CodexOwnedCloseResult, CodexOwnedRun, CodexTreeGone } from './codex-owned-runner';
import type { AccountRef } from './engine-contract';
import { engineFolderPath, sameStringOrder } from './engine-path';
import { processes } from './process-native';
import { wire, WireError, wireKo, wireOf, type WireText } from '../shared/i18n/wire';
import { codexProviderPrepare } from './provider-accounts';
import { wireReason } from './wire-reason';

/** Strip these variables, including the host CODEX_HOME, so only the account directory applies. Pass this list to the terminal to remove values reintroduced by login shell profiles. */
export const CODEX_ACCOUNT_STRIPPED_ENV: readonly string[] = ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_FEDERATION_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE',
  'OPENAI_WORKLOAD_IDENTITY_CONTEXT', 'OPENAI_API_KEY', 'CODEX_HOME'];

/**
 * Pass these options in order to every Codex process for an additional account.
 * Force file storage, ChatGPT login and OpenAI as provider. Omit these options for the default account.
 */
export const CODEX_ACCOUNT_ARGS = [
  '-c', 'cli_auth_credentials_store="file"',
  '-c', 'forced_login_method="chatgpt"',
  '-c', 'model_provider="openai"',
];

const AUTH_NAME = 'auth.json';
/** Empty credential files and files over 1 MB do not count as evidence. */
const AUTH_MIN = 1;
const AUTH_MAX = 1024 * 1024;

export const CODEX_CLEANUP_UNKNOWN_MESSAGE = 'Codex 계정 프로세스 정리를 확인하지 못했어. 앱을 다시 시작한 뒤 다시 해 줘.';

export function codexAuthPath(home: string): string { return join(home, AUTH_NAME); }

/** Use the host CODEX_HOME or fall back to ~/.codex. Never start login here. */
export function hostCodexHome(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

/**
 * Resolve existing paths with realpath. For missing paths, append the remainder to an existing ancestor's realpath.
 * If permissions or a loop prevent resolution, distinguish paths by device and inode at that point.
 */
function canonicalPath(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        try {
          const info = statSync(current);
          const id = `dev:${String(info.dev)}:ino:${String(info.ino)}`;
          return missing.length === 0 ? id : `${id}/${missing.join('/')}`;
        } catch { /* Try the parent. */ }
      }
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** Compare device and inode only when both exist. Follow links. */
function sameFile(left: string, right: string): boolean {
  try {
    const a = statSync(left);
    const b = statSync(right);
    return a.dev === b.dev && a.ino === b.ino;
  } catch { return false; }
}

/** Reject execution, login and deletion for additional accounts sharing the default home. Compare resolved paths. */
export function isHostCodexHome(home: string): boolean {
  const target = canonicalPath(home);
  const host = canonicalPath(hostCodexHome());
  const dot = canonicalPath(join(homedir(), '.codex'));
  if (target === host || target === dot) return true;
  return sameFile(home, hostCodexHome()) || sameFile(home, join(homedir(), '.codex'));
}

/** Write only if the path matches the one derived from the ID. Reject the default home. */
export function codexAccountFolder(dataDir: string, account: AccountRef): string {
  const expected = accountHome(dataDir, 'codex', account.id);
  if (account.home !== expected) throw new Error('Codex 계정 폴더를 확인하지 못해 쓰지 않았어.');
  if (isHostCodexHome(expected)) throw new WireError(wire('wireEngine.account.folder.codexHostExecution'), '기본 Codex 계정 폴더에서는 추가 계정으로 실행하지 않아.');
  return expected;
}

async function ensureFolder(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireEngine.account.folder.codexNotFolder', { path }), `Codex 계정 폴더 자리에 폴더가 아닌 것이 있어: ${path}`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new WireError(wire('wireEngine.account.folder.codexWrongOwner', { path }), `Codex 계정 폴더의 주인이 이 사용자가 아니야: ${path}`);
}

interface ChildPlan {
  keys: string[];
  drop: string[];
  pathKey: string;
}

const childPlans: ChildPlan[] = [];

function childPlan(keys: string[]): ChildPlan {
  for (const plan of childPlans) {
    if (sameStringOrder(keys, plan.keys)) return plan;
  }
  const plan = prepareChildPlan(keys);
  if (keys.length <= 2048) {
    if (childPlans.length === 4) childPlans.pop();
    childPlans.unshift(plan);
  }
  return plan;
}

let childKeys: InstanceType<ReturnType<typeof processes>['CodexChildKeys']> | undefined;
const keyIds = new Map<string, number>();

function prepareChildPlan(keys: string[]): ChildPlan {
  if (!childKeys || keyIds.size > 2048) {
    childKeys = new (processes().CodexChildKeys)();
    keyIds.clear();
  }
  const fresh: string[] = [];
  const slots = new Float64Array(keys.length + 1);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    let id = keyIds.get(key);
    if (id === undefined) {
      id = keyIds.size;
      keyIds.set(key, id);
      fresh.push(key);
    }
    slots[i + 1] = id;
  }
  const end = childKeys.slots(fresh, slots);
  if (!end) {
    childKeys = undefined;
    throw new Error('invalid child key slots');
  }
  const pathKey = slots[0] < 0 ? 'PATH' : keys[slots[0]];
  const drop: string[] = [];
  for (let i = 0, kept = 1; i < keys.length; i++) {
    if (kept < end && slots[kept] === i) kept++;
    else drop.push(keys[i]);
  }
  return { keys, drop, pathKey };
}

/**
 * Remove six variables and the host CODEX_HOME, set the account directory and preserve the inherited HOME.
 * Also remove only the session markers that launched this app, as in the default account's childEnvironment.
 */
export function codexAccountEnvironment(home: string, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(base ?? process.env) };
  const plan = childPlan(Object.keys(env));
  for (const key of plan.drop) delete env[key];
  env.CODEX_HOME = home;
  const path = engineFolderPath(env[plan.pathKey] ?? '');
  if (path !== undefined) env[plan.pathKey] = path;
  return env;
}

/** Prepare a 0700 account directory and return the environment and shared arguments. Reject the default home. */
export async function prepareCodexAccount(dataDir: string, account: AccountRef, baseEnv?: NodeJS.ProcessEnv): Promise<{ home: string; env: NodeJS.ProcessEnv; args: string[]; apiKey?: string }> {
  assertCodexAccountSpawnAllowed(account.id);
  const base = join(dataDir, 'engine-homes');
  await ensureFolder(base);
  await ensureFolder(join(base, 'codex'));
  const home = codexAccountFolder(dataDir, account);
  await ensureFolder(home);
  if (process.platform !== 'win32') await chmod(home, 0o700);
  // Connected accounts use connection-specific arguments and environment. Use apiKey only for in-memory login immediately after app server startup.
  if (account.provider) {
    const linked = codexProviderPrepare(account.provider);
    const env = Object.assign(codexAccountEnvironment(home, baseEnv), linked.env);
    return { home, env, args: linked.args, ...(linked.apiKey ? { apiKey: linked.apiKey } : {}) };
  }
  return { home, env: codexAccountEnvironment(home, baseEnv), args: [...CODEX_ACCOUNT_ARGS] };
}

/**
 * Status and existing login checks require a regular 0600 credential file of 1 byte to 1 MB.
 * Reject symlinks, other modes and empty files. Check freshness for a new login separately.
 */
export async function codexAuthFileReady(home: string): Promise<boolean> {
  try {
    const info = await lstat(codexAuthPath(home));
    if (info.isSymbolicLink() || !info.isFile()) return false;
    if (info.size < AUTH_MIN || info.size > AUTH_MAX) return false;
    if (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) return false;
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Login success also requires a write since this attempt started.
 * Allow just 1.5 seconds of slack for filesystems with whole-second timestamps.
 */
function isJwtThreeParts(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const parts = value.split('.');
  return parts.length === 3 && parts.every(part => part.length > 0);
}

function authJsonRoot(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Inspect only auth.json structure. Missing, unreadable or structurally valid files do not indicate corruption. */
export async function codexAuthFileDamaged(home: string): Promise<boolean> {
  let info;
  try { info = await lstat(codexAuthPath(home)); }
  catch { return false; }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  let raw: string;
  try { raw = await readFile(codexAuthPath(home), 'utf8'); }
  catch { return false; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return true; }
  const root = authJsonRoot(parsed);
  if (!root) return true;
  const tokens = authJsonRoot(root.tokens);
  if (!tokens) return true;
  if (typeof tokens.refresh_token !== 'string') return true;
  if (!isJwtThreeParts(tokens.id_token)) return true;
  return false;
}

export async function codexAuthFileFresh(home: string, startedAtMs: number): Promise<boolean> {
  if (!await codexAuthFileReady(home)) return false;
  try {
    const info = await lstat(codexAuthPath(home));
    return info.mtimeMs + 1500 >= startedAtMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Managed policy forces credential storage outside a file. */
export const CODEX_MANAGED_STORE_MESSAGE = '이 컴퓨터는 관리 정책으로 Codex 자격 저장 방식이 정해져 있어 추가 계정을 쓸 수 없어.';
/** Managed requirements block ChatGPT login. */
export const CODEX_UNSUPPORTED_LOGIN_MESSAGE = '이 컴퓨터는 관리 정책으로 ChatGPT 로그인을 막아 추가 계정을 지원하지 않아.';
/** Login succeeded but the account directory has no credential file. */
export const CODEX_UNSUPPORTED_FILE_MESSAGE = '지원하지 않는 저장 방식이야. 계정 폴더에 자격 파일이 없어.';

/** Effective storage is advisory when unmanaged. Use managed requirements (codexManagedStoreBlocked) to decide whether to block. */
export function codexStoreBlocked(store: string | null | undefined): boolean {
  return store === 'keyring' || store === 'ephemeral';
}

/**
 * For absent or file requirements, check the file itself.
 * Explicit keyring, ephemeral, auto or any other non-file value cannot establish file storage.
 */
export function codexManagedStoreBlocked(store: 'file' | 'keyring' | 'auto' | 'ephemeral' | null | undefined): boolean {
  return store !== undefined && store !== 'file';
}

interface AccountWork {
  token: number;
  accountId: string;
  purpose: string;
  run: CodexOwnedRun;
  childDone: boolean;
  treeGone: CodexTreeGone | false;
  cleanupError?: string;
  cleanup: Promise<CodexOwnedCloseResult>;
}

/** As with run.done, settlement does not imply successful cleanup. */
export function codexOwnedCloseSuccess(result: CodexOwnedCloseResult): boolean {
  return result.childDone === true && result.treeGone === true && !result.cleanupError;
}

/** Synthetic cleanup success for login that finished without a process (already). */
export const codexNoProcessCleanup: Promise<CodexOwnedCloseResult> = Promise.resolve({ childDone: true, treeGone: true });

/** Immediately before spawning or changing files, reject shutdown or unknown cleanup status. */
export function assertCodexAccountSpawnAllowed(accountId: string): void {
  if (codexAccountProcessesStopping()) throw new WireError(wire('wireEngine.account.processesStopped'), 'Codex 계정 작업을 멈췄어.');
  const blocked = codexAccountCleanupBlocked(accountId);
  if (blocked) throw new WireError(codexAccountCleanupBlockedWire(accountId) ?? wire('wireEngine.account.cleanupUnknown'), blocked);
}

/** Cleanup wire message. Use the producer's message for app reasons, preserve external text as the reason and default if absent. */
export function codexCleanupResultWire(result: CodexOwnedCloseResult): WireText {
  if (result.notStarted) {
    if (result.cleanupI18n) return result.cleanupI18n;
    const reason = (result.cleanupError ?? '').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
    const args: Record<string, string> = { reason, reasonEn: reason };
    return wire('wireEngine.account.startFailed', args as { reason: string });
  }
  if (result.cleanupI18n) return cleanupFailedWire([wireReason({ i18n: result.cleanupI18n })]);
  return result.cleanupError ? cleanupFailedWire([{ reason: result.cleanupError, reasonEn: result.cleanupError }]) : wire('wireEngine.account.cleanupUnknown');
}

let nextWorkToken = 1;
const accountWorks = new Map<number, AccountWork>();
/** Keep cleanup failures by operation token even after deregistration. */
const tokenCleanupFailures = new Map<number, CleanupFailure>();
/** Per-account callbacks to release authentication locks held after cleanup failure when the block clears. */
const cleanupClearReleases = new Map<string, (() => void)[]>();

interface CleanupFailure {
  accountId: string;
  message: string;
  reason?: string;
  i18n?: WireText;
  /** Recheck this run's remaining processes. Without this callback, verification is impossible. */
  leftover?: CodexOwnedRun['leftover'];
  /** Latest recheck result, either remaining PIDs or unverifiable. Absent before the first check. */
  hint?: { pid: number } | 'unverifiable';
  /** Active recheck, at most one per record. */
  recheck?: Promise<void>;
}
let accountProcessesStopping = false;
let shutdownCleanup: Promise<void> | undefined;

/** After shutdown times out and forces children to exit, prevent new login and check processes until that shutdown is deferred. */
export function codexAccountProcessesStopping(): boolean { return accountProcessesStopping; }

/** Set synchronously immediately after closing=true, before cancellation callbacks. */
export function beginCodexAccountProcessesStopping(): void { accountProcessesStopping = true; }

/** Clear the block when a deferred shutdown resets closing. It lasts only for that attempt. */
export function releaseCodexAccountProcesses(): void {
  accountProcessesStopping = false;
}

/** For accounts blocked by uncertain cleanup, return an error listing all outstanding failures. */
export function codexAccountCleanupBlocked(accountId: string): string | undefined {
  if (tokenCleanupFailures.size === 0) return undefined;
  const messages = [...tokenCleanupFailures.values()]
    .filter(entry => entry.accountId === accountId)
    .map(entry => entry.message);
  if (messages.length === 0) return undefined;
  const hints = cleanupHints(accountId).map(hint => wireKo(hint));
  return [...messages, ...hints].join(' ');
}

/** Deduplicated notices from the last recheck. Empty before the first recheck. */
function cleanupHints(accountId: string): WireText[] {
  const hints = new Map<string, WireText>();
  for (const entry of tokenCleanupFailures.values()) {
    if (entry.accountId !== accountId || !entry.hint) continue;
    if (entry.hint === 'unverifiable') hints.set('unverifiable', wire('wireEngine.account.cleanupUnverifiable'));
    else hints.set(`pid:${entry.hint.pid}`, wire('wireEngine.account.cleanupLeftover', { pid: entry.hint.pid }));
  }
  return [...hints.values()];
}

/** Check for recorded cleanup failures without building messages on every snapshot for every account. */
export function codexAccountCleanupFailed(accountId: string): boolean {
  if (tokenCleanupFailures.size === 0) return false;
  for (const entry of tokenCleanupFailures.values()) if (entry.accountId === accountId) return true;
  return false;
}

/**
 * Recheck remaining Codex processes only for accounts with cleanup failures, only at the start of a user action, never periodically.
 * Clear records and unblock if none remain. Otherwise, including unverifiable results, keep blocking and record a notice. Without records only query the map.
 */
export async function recheckCodexAccountCleanup(accountId: string): Promise<void> {
  if (tokenCleanupFailures.size === 0 && !cleanupClearReleases.has(accountId)) return;
  const targets = [...tokenCleanupFailures.entries()].filter(([, entry]) => entry.accountId === accountId);
  await Promise.all(targets.map(([token, entry]) => {
    entry.recheck ??= (async () => {
      try {
        // Always await so finally cannot run before recheck is assigned.
        const result: Awaited<ReturnType<CodexOwnedRun['leftover']>> = await (entry.leftover ? entry.leftover() : Promise.resolve({ gone: false }));
        if (result.gone) {
          if (tokenCleanupFailures.get(token) === entry) {
            tokenCleanupFailures.delete(token);
            refreshDecisionAccount(accountId);
          }
        } else {
          entry.hint = result.pid === undefined ? 'unverifiable' : { pid: result.pid };
        }
      } catch {
        entry.hint = 'unverifiable';
      } finally {
        entry.recheck = undefined;
      }
    })();
    return entry.recheck;
  }));
  if (codexAccountCleanupBlocked(accountId)) return;
  const releases = cleanupClearReleases.get(accountId);
  if (!releases) return;
  cleanupClearReleases.delete(accountId);
  for (const release of releases) release();
}

/** Register callbacks to release authentication locks held after cleanup failures. Run each once and clear them when the account unblocks. */
export function releaseWhenCodexCleanupClears(accountId: string, release: () => void): void {
  const list = cleanupClearReleases.get(accountId);
  if (list) list.push(release);
  else cleanupClearReleases.set(accountId, [release]);
}

/**
 * Choose the cleanup block wire message at the source without comparing text. codexAccountCleanupBlocked returns the original sentence.
 * Use the default app key for failures without reasons. Otherwise pass the original reason. With name, use the key prefixed by the name and a middle dot.
 */
export function codexAccountCleanupBlockedWire(accountId: string, name?: string): WireText | undefined {
  if (tokenCleanupFailures.size === 0) return undefined;
  const entries = [...tokenCleanupFailures.values()].filter(entry => entry.accountId === accountId);
  if (entries.length === 0) return undefined;
  // Append recheck notices in the combined format below only when present.
  const hints = cleanupHints(accountId);
  if (hints.length === 0 && entries.every(entry => entry.reason === undefined)) return name === undefined ? wire('wireEngine.account.cleanupUnknown') : wire('wireEngine.account.cleanupUnknownNamed', { name });
  // Build each reason in both languages. Render app messages in ko/en, preserve external text in both and use cleanupUnknown for defaults.
  const parts = entries.map(entry => {
    if (entry.i18n) return wireReason({ i18n: entry.i18n });
    if (entry.reason !== undefined) return { reason: entry.reason, reasonEn: entry.reason };
    return wireReason({ i18n: wire('wireEngine.account.cleanupUnknown') });
  });
  for (const hint of hints) parts.push(wireReason({ i18n: hint }));
  return cleanupFailedWire(parts, name);
}

/** Pass both reason lists through one wrapper key. Add the name only via its name argument and limit length per language. */
function cleanupFailedWire(parts: { reason: string; reasonEn: string }[], name?: string): WireText {
  const reason = parts.map(part => part.reason).join(' ').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
  const reasonEn = parts.map(part => part.reasonEn).join(' ').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
  // The en dictionary assumes the ko shape ({reason}), so the argument type lacks reasonEn. Adapt the arguments once via a variable.
  const args: Record<string, string> = { reason, reasonEn };
  return name === undefined ? wire('wireEngine.account.cleanupFailed', args as { reason: string }) : wire('wireEngine.account.cleanupFailedNamed', { ...args, name } as { reason: string; name: string });
}

/** Include reason only for failures with original reason text. Otherwise use the app default. */
function noteCleanupFailure(token: number, accountId: string, error?: string, reason?: string, i18n?: WireText, leftover?: CodexOwnedRun['leftover']): void {
  tokenCleanupFailures.set(token, {
    accountId,
    message: error?.trim() ? error : CODEX_CLEANUP_UNKNOWN_MESSAGE,
    ...(reason?.trim() ? { reason } : {}),
    ...(reason?.trim() && i18n ? { i18n } : {}),
    ...(leftover ? { leftover } : {}),
  });
  refreshDecisionAccount(accountId);
}

function settleWork(entry: AccountWork, childDone: boolean, treeGone: CodexTreeGone, cleanupError?: string, cleanupI18n?: WireText): void {
  entry.childDone = childDone;
  entry.treeGone = treeGone;
  if (!childDone || cleanupError || treeGone !== true) {
    entry.cleanupError = cleanupError ?? CODEX_CLEANUP_UNKNOWN_MESSAGE;
    noteCleanupFailure(entry.token, entry.accountId, entry.cleanupError, cleanupError, cleanupI18n, () => entry.run.leftover());
  }
}

/**
 * Register the owned runner for an additional account. Cleanup settles with run.done's CodexOwnedCloseResult, which may indicate failure.
 * Shutdown awaits the same cleanup promise.
 */
export function trackCodexAccountWork(accountId: string, purpose: string, run: CodexOwnedRun): { token: number; cleanup: Promise<CodexOwnedCloseResult> } {
  const token = nextWorkToken++;
  let cleanupResolve!: (result: CodexOwnedCloseResult) => void;
  const cleanup = new Promise<CodexOwnedCloseResult>(resolve => { cleanupResolve = resolve; });
  const entry: AccountWork = { token, accountId, purpose, run, childDone: false, treeGone: false, cleanup };
  accountWorks.set(token, entry);
  void run.done.then(result => {
    settleWork(entry, result.childDone, result.treeGone, result.notStarted ? undefined : result.cleanupError, result.cleanupI18n);
    cleanupResolve(result);
    accountWorks.delete(token);
  }).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    const cleanupI18n = wireOf(error);
    const failed: CodexOwnedCloseResult = { childDone: false, treeGone: 'unknown', cleanupError: message, ...(cleanupI18n ? { cleanupI18n } : {}) };
    settleWork(entry, false, 'unknown', message, cleanupI18n);
    cleanupResolve(failed);
    accountWorks.delete(token);
  });
  return { token, cleanup };
}

/** Await cleanup for registered additional account operations, including any added while waiting. */
export function codexAccountChildrenClosed(): Promise<void> {
  const pending = [...accountWorks.values()].map(work => work.cleanup);
  if (pending.length === 0) return Promise.resolve();
  return Promise.all(pending).then(() => codexAccountChildrenClosed());
}

/**
 * Force overdue login and check children to exit and check until treeGone and cleanup arrive.
 * Set the flag first to prevent checks and cleanup from spawning new processes.
 */
export async function stopCodexAccountChildren(): Promise<void> {
  beginCodexAccountProcessesStopping();
  const closeAll = async (): Promise<void> => {
    const pending = [...accountWorks.values()];
    await Promise.all(pending.map(work => work.run.close().catch(() => undefined)));
    await Promise.all(pending.map(work => work.cleanup));
  };
  if (!shutdownCleanup) shutdownCleanup = closeAll();
  await shutdownCleanup;
  await Promise.resolve();
  await closeAll();
}

/** True only for successful cleanup with no token failure or unfinished operation on the same account. */
export function codexAccountWorkReleased(accountId: string, cleanup: Promise<CodexOwnedCloseResult>): Promise<boolean> {
  return cleanup.then(result => {
    if (!codexOwnedCloseSuccess(result) && !result.notStarted) return false;
    if (codexAccountCleanupBlocked(accountId)) return false;
    for (const work of accountWorks.values()) if (work.accountId === accountId) return false;
    return true;
  });
}

/**
 * Log child argument and environment boundaries for additional accounts without values or secrets. Console output appears under [backend].
 * Format includes purpose, account ID, account-local CODEX_HOME, file storage, ChatGPT login, OpenAI provider and stripped variable names.
 */
export function logCodexAccountProcess(purpose: string, accountId: string): void {
  console.log(`Codex 추가 계정 ${purpose} · 계정 ${accountId} · CODEX_HOME=계정 폴더 · 인자 -c cli_auth_credentials_store="file" -c forced_login_method="chatgpt" -c model_provider="openai" · 뺀 변수 ${CODEX_ACCOUNT_STRIPPED_ENV.join(' ')}`);
}

export async function removeStaleCodexAuth(home: string, beforeRemove?: () => void, accountId?: string): Promise<void> {
  if (isHostCodexHome(home)) throw new WireError(wire('wireEngine.account.folder.codexHostCredentials'), '기본 Codex 계정 폴더의 자격은 지우지 않아.');
  if (accountId) assertCodexAccountSpawnAllowed(accountId);
  const path = codexAuthPath(home);
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (info.isSymbolicLink() || !info.isFile()) throw new WireError(wire('wireEngine.account.folder.codexAuthNotFile'), 'Codex 자격 파일 자리에 다른 것이 있어 지우지 않았어.');
  beforeRemove?.();
  if (accountId) assertCodexAccountSpawnAllowed(accountId);
  await rm(path, { force: false });
}
