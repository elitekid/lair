// App-managed agy (Antigravity CLI) account directories and per-run permissions.
// agy binds logins to HOME, so each account gets its own HOME. agy reads permissions only once at startup from settings.json there.
// Replace the rules before each launch and serialize startup per HOME from writing rules through spawning the process to receiving init.
import { agyToolMatcher } from './agy-hooks';
import { APP_MCP_SERVER } from './app-tool-names';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { delimiter, join } from 'node:path';
import { accountHome } from './accounts';
import type { AccountRef } from './engine-contract';
import { LOCATE_RUN_BUDGET_MS, locateAgy, locateForRun } from './engine-locate';
import { shellGuardFolder } from './shell-delegation-guard';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import type { WorkerCapabilities } from '../shared/worker-capabilities';

/** Maximum wait for an earlier launch in this HOME before the next launch can proceed without init. */
export const AGY_START_WAIT_MS = 60_000;

/** Derive the default app-specific agy directory from the records directory each time. */
export function agyHomeOf(dataDir: string): string { return join(dataDir, 'engine-homes', 'agy', 'default'); }

/** Accept only the additional account path derived from its ID, as in grok-home.ts accountFolder. */
function accountFolder(dataDir: string, account: AccountRef): string {
  const expected = accountHome(dataDir, 'agy', account.id);
  if (account.home !== expected) throw new WireError(wire('wireEngine.agy.folder.unverified'), 'agy 계정 폴더를 확인하지 못해 쓰지 않았습니다.');
  return expected;
}

async function ensureFolder(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireEngine.agy.folder.notFolder', { path }), `앱 agy 폴더 자리에 폴더가 아닌 것이 있습니다: ${path}`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new WireError(wire('wireEngine.agy.folder.notOwner', { path }), `앱 agy 폴더의 주인이 이 사용자가 아닙니다: ${path}`);
}

/** Windows may temporarily block replacement while agy reads the file. Real permission errors on other systems still surface after 375 ms. */
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** Delays between replacement attempts. The final undefined stops retries without another wait. */
const RENAME_RETRY_MS = [25, 50, 100, 200, undefined];

/** Replace changed content via a sibling temporary file. Reject symlinks and directories as in grok-home.ts writeManaged, adding retries for agy. */
async function writeManaged(path: string, content: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new WireError(wire('wireEngine.agy.folder.managedFileOther', { path }), `앱이 관리하는 agy 파일 자리에 다른 것이 있습니다: ${path}`);
    if (await readFile(path, 'utf8') === content) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    // Windows EPERM while agy reads the file often clears in tens of milliseconds. Retry only transient errors for up to 375 ms total, then throw the last error.
    for (const wait of RENAME_RETRY_MS) {
      try { await rename(temp, path); break; } catch (error) {
        if (wait === undefined || !RENAME_BUSY.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
        await delay(wait);
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Apply shared agy environment adjustments in place and return env. */
export function agyCommonEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // On Windows x64 the detached updater's agy --version flashes a new console because hiding the parent skips grandchildren. Only the string 'true' disables updates.
  if (process.platform === 'win32' && !env.AGY_CLI_DISABLE_AUTO_UPDATE) env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return env;
}

/**
 * agy reads only one login store. SSH or AGY_CLI_FORCE_FILE_TOKEN_STORAGE selects an account file. Otherwise it uses OS credentials.
 * Record the successful store in the account directory for all future runs, even after logout, to avoid reviving stale logins. Inherit the environment if unset.
 */
export type AgyLoginStore = 'file' | 'keyring';
const LOGIN_STORE_FILE = '.lair-agy-login';
/** SSH markers for the remote login PTY only. They prompt for a pasted code without opening a browser or making an SSH connection. */
export const AGY_SSH_MARKS = { SSH_CONNECTION: '127.0.0.1 50022 127.0.0.1 22', SSH_CLIENT: '127.0.0.1 50022 22', SSH_TTY: '/dev/pts/0' } as const;
/** Select file storage without making child shells and tools infer a remote session from SSH markers. */
const FILE_STORE_FLAG = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';

export async function saveAgyLoginStore(home: string, store: AgyLoginStore): Promise<void> {
  await writeManaged(join(home, LOGIN_STORE_FILE), store);
}

export async function readAgyLoginStore(home: string): Promise<AgyLoginStore | undefined> {
  const store = await readFile(join(home, LOGIN_STORE_FILE), 'utf8').catch(() => undefined);
  return store === 'file' || store === 'keyring' ? store : undefined;
}

/** Update and return env. File mode forces storage and preserves SSH values. Keyring mode removes the override and three connection markers but keeps SSH_AUTH_SOCK and peers. */
export function agyStoreEnvironment(env: NodeJS.ProcessEnv, store: AgyLoginStore): NodeJS.ProcessEnv {
  if (store === 'file') {
    env[FILE_STORE_FLAG] = 'true';
    return env;
  }
  for (const key of [...Object.keys(AGY_SSH_MARKS), FILE_STORE_FLAG]) delete env[key];
  return env;
}

/**
 * Outside macOS the OS credential store has a single agy entry per user, shared by every HOME.
 * Keep additional accounts in their own file there, even before the first sign-in, so the default login never shows through.
 */
export function fixedAgyLoginStore(account?: AccountRef): AgyLoginStore | undefined {
  return account && process.platform !== 'darwin' ? 'file' : undefined;
}

async function applyAgyLoginStore(env: NodeJS.ProcessEnv, home: string, account?: AccountRef): Promise<void> {
  const store = fixedAgyLoginStore(account) ?? await readAgyLoginStore(home);
  if (store) agyStoreEnvironment(env, store);
}

/** Remove markers from the agent session that launched the app and set HOME (also USERPROFILE on Windows) to the account directory. */
async function agyEnvironment(home: string, account?: AccountRef): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(SESSION_ID|PARENT_SESSION_ID|DELEG_.*)$/.test(key) || key === 'CLAUDECODE' || key === 'CLAUDE_CODE_ENTRYPOINT') delete env[key];
  }
  // Point Git at the original global config so child commands keep it. Other home-relative tool settings still use the account directory.
  const gitconfig = join(process.env.HOME ?? process.env.USERPROFILE ?? homedir(), '.gitconfig');
  const hasGitconfig = await lstat(gitconfig).then(() => true, () => false);
  env.HOME = home;
  if (process.platform === 'win32') env.USERPROFILE = home;
  if (hasGitconfig && !env.GIT_CONFIG_GLOBAL) env.GIT_CONFIG_GLOBAL = gitconfig;
  agyCommonEnvironment(env);
  await applyAgyLoginStore(env, home, account);
  // agy bypasses engine-path.ts. Once ready, prepend the shell delegation guidance directory to PATH without duplicates.
  const guard = shellGuardFolder();
  if (guard) {
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    env[pathKey] = [guard, ...(env[pathKey] ?? '').split(delimiter).filter(folder => folder && folder !== guard)].join(delimiter);
  }
  return env;
}

/**
 * Prepare the app's agy directory and environment for each request and status check. Use the additional account directory when account is set.
 * Outside macOS, additional accounts always use file storage (fixedAgyLoginStore).
 */
export async function prepareAgyHome(dataDir: string, account?: AccountRef): Promise<{ home: string; env: NodeJS.ProcessEnv; keychainFailure?: string }> {
  const base = join(dataDir, 'engine-homes');
  await ensureFolder(base);
  await ensureFolder(join(base, 'agy'));
  const home = account ? accountFolder(dataDir, account) : agyHomeOf(dataDir);
  await ensureFolder(home);
  if (process.platform !== 'win32') await chmod(home, 0o700);
  const keychainFailure = process.platform === 'darwin' ? await ensureAgyKeychain(home) : undefined;
  return { home, env: await agyEnvironment(home, account), ...(keychainFailure ? { keychainFailure } : {}) };
}

/** Run /usr/bin/security with the account HOME to confine keychain settings to its Library/Preferences. */
function securityAt(home: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    execFile('/usr/bin/security', args, { env: { ...process.env, HOME: home }, timeout: 15_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (error as unknown as { code: number }).code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });
}

/**
 * On macOS, agy calls /usr/bin/security with the default keychain. An isolated HOME lacks one,
 * so agy shows a missing-keychain dialog and falls back to files. Create a private keychain per HOME,
 * set it as the default and search list, and unlock it before launch. Store its password alongside file tokens with mode 0600.
 * The user's com.apple.security.plist and keychain list stay unchanged. Return errors for logging and let agy fall back to files.
 * Serialize setup per HOME within this process so concurrent first launches cannot overwrite each other's passwords or keychains.
 */
const keychainTails = new Map<string, Promise<unknown>>();

function ensureAgyKeychain(home: string): Promise<string | undefined> {
  const previous = keychainTails.get(home) ?? Promise.resolve();
  const mine = previous.then(() => ensureAgyKeychainOnce(home), () => ensureAgyKeychainOnce(home));
  keychainTails.set(home, mine);
  void mine.then(() => { if (keychainTails.get(home) === mine) keychainTails.delete(home); });
  return mine;
}

/** Throw on symlinks or unexpected types. Return false only for ENOENT and propagate other errors. */
async function plainEntry(path: string, kind: 'dir' | 'file'): Promise<boolean> {
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (info.isSymbolicLink() || (kind === 'dir' ? !info.isDirectory() : !info.isFile())) throw new Error(`키체인 준비 자리에 예상 밖 항목(링크 등)이 있어 멈췄습니다: ${path}`);
  return true;
}

async function ensureAgyDir(path: string): Promise<void> {
  if (!await plainEntry(path, 'dir')) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await plainEntry(path, 'dir');
  }
}

async function ensureAgyKeychainOnce(home: string): Promise<string | undefined> {
  try {
    const library = join(home, 'Library');
    const folder = join(library, 'Keychains');
    // security can report success without saving the search list or default keychain if Library/Preferences is missing under this HOME.
    await ensureAgyDir(library);
    await ensureAgyDir(folder);
    await ensureAgyDir(join(library, 'Preferences'));
    const keychain = join(folder, 'lair-agy.keychain-db');
    const passFile = join(home, '.lair-keychain');
    let pass: string | undefined;
    if (await plainEntry(passFile, 'file')) {
      // Let catch report read errors other than ENOENT without changing anything.
      await chmod(passFile, 0o600);
      pass = (await readFile(passFile, 'utf8')).trim() || undefined;
    }
    const exists = await plainEntry(keychain, 'file');
    if (!exists || !pass) {
      // Preserve an existing keychain by renaming it if its password was lost.
      if (exists) await rename(keychain, `${keychain}.lost-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      pass = randomBytes(24).toString('hex');
      await writeFile(passFile, `${pass}\n`, { mode: 0o600 });
      await chmod(passFile, 0o600);
      const created = await securityAt(home, ['create-keychain', '-p', pass, keychain]);
      if (created.code !== 0) return `키체인 만들기 실패(코드 ${created.code}): ${created.out.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`;
      // Disable the lock timeout so long-running workers can still save credentials.
      await securityAt(home, ['set-keychain-settings', keychain]);
    }
    const current = await securityAt(home, ['default-keychain', '-d', 'user']);
    // Compare full paths because moving or restoring the records directory can leave stale absolute paths.
    const currentPath = await realpath(current.out.trim().replace(/^["'\s]+|["'\s]+$/g, '')).catch(() => undefined);
    if (currentPath === undefined || currentPath !== await realpath(keychain)) {
      await securityAt(home, ['list-keychains', '-d', 'user', '-s', keychain]);
      await securityAt(home, ['default-keychain', '-d', 'user', '-s', keychain]);
    }
    const unlocked = await securityAt(home, ['unlock-keychain', '-p', pass, keychain]);
    if (unlocked.code !== 0) return `키체인 잠금 해제 실패(코드 ${unlocked.code}): ${unlocked.out.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, '')}`;
    return undefined;
  } catch (error) { return `키체인 준비 실패: ${error instanceof Error ? error.message : String(error)}`; } // agy falls back to files.
}

export interface AgyRules { allow?: string[]; deny?: string[] }

/**
 * Replace .gemini/antigravity-cli/settings.json under this HOME even for empty rules to clear the previous run's permissions.
 * extra supplies additional fields. This function controls toolPermission and permissions.
 */
export async function writeAgyRules(home: string, rules: AgyRules, extra?: object): Promise<void> {
  const folder = join(home, '.gemini');
  await ensureFolder(folder);
  await ensureFolder(join(folder, 'antigravity-cli'));
  const permissions: AgyRules = {};
  if (rules.allow?.length) permissions.allow = rules.allow;
  if (rules.deny?.length) permissions.deny = rules.deny;
  await writeManaged(join(folder, 'antigravity-cli', 'settings.json'),
    `${JSON.stringify({ ...extra, toolPermission: 'request-review', permissions }, null, 2)}\n`);
}

const APPROVAL_TIMEOUT_SECONDS = 86400;
const hookClient = `
const http = require('node:http');
const event = process.argv[2];
const tool = event === 'PreToolUse';
const env = process.env;
const url = env.LAIR_AGY_HOOK_URL || (!tool && env.LAIR_AGY_STEER_URL);
const token = env.LAIR_AGY_HOOK_TOKEN || (!tool && env.LAIR_AGY_STEER_TOKEN);
let finished = false;
function output(body) {
  if (finished) return;
  finished = true;
  process.stdout.write(body);
}
function fail() { output(tool ? '{"decision":"deny","reason":"Lair approval unavailable"}' : '{}'); }
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', part => { raw += part; });
process.stdin.on('error', fail);
process.stdin.on('end', () => {
  try {
    const body = JSON.stringify({ token, event, input: JSON.parse(raw) });
    const request = http.request(url, { method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', part => { data += part; });
      response.on('error', fail);
      response.on('end', () => response.statusCode === 200 && data ? output(data) : fail());
    });
    request.on('error', fail);
    request.end(body);
  } catch { fail(); }
});
`;

function hookWrapper(windows: boolean): string {
  if (windows) return [
    '@echo off', 'setlocal DisableDelayedExpansion', 'chcp 65001 >nul',
    'if "%~1"=="PreToolUse" if not defined LAIR_AGY_HOOK_URL goto skip',
    'if "%~1"=="PreInvocation" if not defined LAIR_AGY_STEER_FLAG goto skip',
    'if "%~1"=="PreInvocation" if not exist "%LAIR_AGY_STEER_FLAG%" goto skip',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"${process.execPath.replaceAll('%', '%%')}" lair-agy-hook.cjs "%~1"`,
    'exit /b %errorlevel%', ':skip', 'echo {}', 'exit /b 0', '',
  ].join('\r\n');
  const executable = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
  return `#!/bin/sh
case "$1" in
  PreToolUse) [ -n "$LAIR_AGY_HOOK_URL" ] || { echo '{}'; exit 0; } ;;
  PreInvocation) [ -f "$LAIR_AGY_STEER_FLAG" ] || { echo '{}'; exit 0; } ;;
esac
ELECTRON_RUN_AS_NODE=1 exec ${executable} lair-agy-hook.cjs "$1"
`;
}

/** An entry belongs to Lair if it contains at least one command and every command invokes a Lair wrapper. */
function lairOwned(entry: unknown): boolean {
  const commands: unknown[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) key === 'command' ? commands.push(item) : walk(item);
    }
  };
  walk(entry);
  return commands.length > 0 && commands.every(command => typeof command === 'string' && /^(sh \.\/)?lair-agy-hook\.(sh|cmd) \w+$/.test(command));
}

/** Call only inside withAgyStart. Fall back to the existing deny rules if user settings cannot be read or merged. */
export async function writeAgyHooks(home: string): Promise<boolean> {
  const folder = join(home, '.gemini', 'config');
  const file = join(folder, 'hooks.json');
  try {
    await ensureFolder(join(home, '.gemini'));
    await ensureFolder(folder);
    let source = '';
    try {
      if (!(await lstat(file)).isFile()) return false;
      source = await readFile(file, 'utf8');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    const config = source.trim() ? JSON.parse(source) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
    if (Object.values(config).some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) return false;
    const windows = process.platform === 'win32';
    const wrapper = windows ? 'lair-agy-hook.cmd' : 'lair-agy-hook.sh';
    const handler = (event: string, timeout: number) => ({
      type: 'command', command: `${windows ? wrapper : 'sh ./' + wrapper} ${event}`, timeout,
    });
    const lair = {
      PreToolUse: [{ matcher: agyToolMatcher, hooks: [handler('PreToolUse', APPROVAL_TIMEOUT_SECONDS)] }],
      PreInvocation: [handler('PreInvocation', 30)],
    };
    // Preserve user handlers even on name collisions. Replace only old entries made entirely of Lair wrappers.
    const current = config.lair;
    const same = current !== undefined && JSON.stringify(current) === JSON.stringify(lair);
    if (current !== undefined && !same && !lairOwned(current)) return false;
    await writeManaged(join(folder, 'lair-agy-hook.cjs'), hookClient);
    await writeManaged(join(folder, wrapper), hookWrapper(windows));
    if (!same) {
      await writeManaged(file, JSON.stringify({ ...config, lair }, null, 2) + '\n');
    }
    return true;
  } catch { return false; }
}

export interface AgyMcpEntry { name: string; url: string; authorization: string }

/** MCP name suffix for one run (app backend PID plus randomness), as in lair_<app|slug>_<suffix>. */
export function agyMcpKey(): string { return `${process.pid}_${randomBytes(4).toString('hex')}`; }
const RUN_ENTRY = /^lair_[a-z0-9_]+?_(\d+)_[0-9a-f]{8}$/;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

const mcpEdits = new Map<string, Promise<void>>();

/**
 * agy reloads mcp_config.json during execution and can lose tools when entries change. Each run adds and removes only its own names.
 * Serialize edits per HOME. On add, clear entries from dead app processes and the legacy lair_app entry. Preserve user entries from agy mcp add.
 */
function editAgyMcp(home: string, change: (servers: Record<string, unknown>) => void): Promise<void> {
  const next = (mcpEdits.get(home) ?? Promise.resolve()).then(async () => {
    const folder = join(home, '.gemini', 'config');
    await ensureFolder(folder);
    const file = join(folder, 'mcp_config.json');
    // Treat only absent or empty files as empty settings. Preserve unreadable, corrupt or malformed files to protect user entries.
    const unreadable = () => new WireError(wire('wireEngine.agy.mcpConfigUnreadable', { path: file }), `agy MCP 설정 파일을 읽지 못해 고치지 않았습니다: ${file}`);
    const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
    let config: Record<string, unknown> = {};
    try {
      const text = await readFile(file, 'utf8');
      if (text.trim()) {
        const parsed: unknown = JSON.parse(text);
        if (!isRecord(parsed)) throw unreadable();
        config = parsed;
      }
    } catch (error) {
      if (error instanceof WireError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unreadable();
    }
    const current = config.mcpServers;
    if (current !== undefined && !isRecord(current)) throw unreadable();
    const servers: Record<string, unknown> = { ...current };
    change(servers);
    await writeManaged(file, `${JSON.stringify({ ...config, mcpServers: servers })}\n`);
  });
  const tail = next.catch(() => undefined);
  mcpEdits.set(home, tail);
  void tail.then(() => { if (mcpEdits.get(home) === tail) mcpEdits.delete(home); });
  return next;
}

/** Remove per-run names only after their app process exits. Always remove the legacy lair_app name. */
function staleEntry(name: string): boolean {
  const owner = RUN_ENTRY.exec(name);
  return name === APP_MCP_SERVER || (owner !== null && !alive(Number(owner[1])));
}

/** agy caches tool descriptions in .gemini/antigravity-cli/mcp/<server name>/. Per-run names would accumulate indefinitely. */
async function removeToolNotes(home: string, names: string[]): Promise<void> {
  const folder = join(home, '.gemini', 'antigravity-cli', 'mcp');
  for (const name of names) if (name === APP_MCP_SERVER || RUN_ENTRY.test(name)) await rm(join(folder, name), { recursive: true, force: true }).catch(() => undefined);
}

export async function addAgyMcp(home: string, entries: AgyMcpEntry[]): Promise<void> {
  const stale: string[] = [];
  await editAgyMcp(home, servers => {
    for (const name of Object.keys(servers)) if (staleEntry(name)) { delete servers[name]; stale.push(name); }
    for (const entry of entries) servers[entry.name] = { serverUrl: entry.url, headers: { Authorization: entry.authorization }, disabled: false };
  });
  // Also remove orphaned description directories left by abrupt exits after config removal.
  const notes = await readdir(join(home, '.gemini', 'antigravity-cli', 'mcp')).catch(() => [] as string[]);
  await removeToolNotes(home, [...stale, ...notes.filter(staleEntry)]);
}

export async function removeAgyMcp(home: string, names: string[]): Promise<void> {
  await editAgyMcp(home, servers => { for (const name of names) delete servers[name]; });
  await removeToolNotes(home, names);
}

const tails = new Map<string, Promise<void>>();
const TERMINAL_HOLD_MS = 10_000;
/**
 * Last terminal group per HOME. tail holds its slot until every 10-second window ends. turn resolves on admission or rejects on timeout.
 * Join only if no startup queued behind the group. If the first terminal fails, each joiner queues again with a fresh 60-second wait.
 */
const terminalTurns = new Map<string, { tail: Promise<void>; turn: Promise<void> }>();

export interface AgyStartSection {
  /**
   * Signal init or confirmed process exit before init. If supplied, wait for the after promise to settle before releasing the slot.
   * Only the first call counts. If startup throws without calling this, release immediately.
   */
  finish(after?: Promise<unknown>): void;
}

function startAborted(): Error { return Object.assign(new Error('agy 시작 전에 중지했습니다.'), { name: 'AbortError', i18n: wire('wireEngine.agy.startAborted') }); }

/**
 * Serialize startup per HOME. start writes rules, launches the process and waits for init or confirmed exit on failure.
 * Only finish lets the next launch write rules. After 60 seconds reject just the waiting request without writing any rules.
 * Even rejected slots wait for their predecessors to finish. Skip start if signal was aborted before or just after admission.
 * App terminals sharing default rules share a slot (prepareAgyTerminal).
 */
export function withAgyStart<T>(home: string, signal: AbortSignal | undefined, start: (section: AgyStartSection) => Promise<T>): Promise<T> {
  const previous = tails.get(home) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(done => { release = done; });
  // Release only after the preceding startup ends so early rejection cannot let later requests jump the queue.
  const tail = previous.then(() => mine);
  tails.set(home, tail);
  void tail.then(() => { if (tails.get(home) === tail) tails.delete(home); });
  let finished = false;
  const section: AgyStartSection = {
    finish(after) {
      if (finished) return;
      finished = true;
      if (after) void after.then(release, release); else release();
    },
  };
  const turn = new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => { cleanup(); reject(startAborted()); };
    const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    if (signal?.aborted) { reject(startAborted()); return; }
    timer = setTimeout(() => { cleanup(); reject(new WireError(wire('wireEngine.agy.startWaitTimeout', { seconds: Math.round(AGY_START_WAIT_MS / 1000) }), `같은 agy 계정의 앞선 시작이 ${Math.round(AGY_START_WAIT_MS / 1000)}초 안에 끝나지 않아 이 요청을 시작하지 않았습니다.`)); }, AGY_START_WAIT_MS);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
    void previous.then(() => { cleanup(); resolve(); });
  });
  return turn.then(() => {
    if (signal?.aborted) throw startAborted();
    return start(section);
  }).then(
    value => value,
    error => { section.finish(); throw error; },
  );
}

/** Prepare terminal HOME and restore default ask rules to avoid inheriting the last chat's permissions. agy reads rules only at startup. */
export async function prepareAgyTerminal(dataDir: string, account?: AccountRef): Promise<{ home: string; env: NodeJS.ProcessEnv; keychainFailure?: string }> {
  const prepared = await prepareAgyHome(dataDir, account);
  const home = prepared.home;
  // The terminal launches after this returns. Hold the slot another 10 seconds so agy can read the rules before replacement. Release immediately on failure.
  const hold = () => delay(TERMINAL_HOLD_MS, undefined, { ref: false });
  const queued = async () => {
    const started = withAgyStart(home, undefined, section => writeAgyRules(home, {}).then(() => section.finish(hold())));
    const tail = tails.get(home)!; // Slot reserved synchronously by withAgyStart for this terminal.
    const turn = started.then(() => undefined);
    // Close the group on timeout or rule write failure so new terminals queue with their own deadlines.
    turn.catch(() => { if (terminalTurns.get(home)?.turn === turn) terminalTurns.delete(home); });
    terminalTurns.set(home, { tail, turn });
    void tail.then(() => { if (terminalTurns.get(home)?.tail === tail) terminalTurns.delete(home); });
    await started;
    return prepared;
  };
  const enter = async (): Promise<typeof prepared> => {
    const joined = terminalTurns.get(home);
    if (!joined || tails.get(home) !== joined.tail) return queued();
    // No launch is queued behind the last terminal. Join its group since identical rules need no serial 10-second waits that could exhaust the 60-second limit.
    // Wait for the first terminal to acquire its slot and write rules after the preceding chat reads its own. Block the next write until all 10-second windows end.
    let release!: () => void;
    const tail = Promise.all([joined.tail, new Promise<void>(done => { release = done; })]).then(() => undefined);
    tails.set(home, tail);
    terminalTurns.set(home, { tail, turn: joined.turn });
    void tail.then(() => {
      if (tails.get(home) === tail) tails.delete(home);
      if (terminalTurns.get(home)?.tail === tail) terminalTurns.delete(home);
    });
    try {
      await joined.turn;
    } catch {
      // The first terminal failed. Release this share and requeue with a fresh timeout, joining any group that already requeued.
      release();
      if (terminalTurns.get(home)?.turn === joined.turn) terminalTurns.delete(home);
      return enter();
    }
    void hold().then(release);
    return prepared;
  };
  return enter();
}

/** Use real paths because agy ignores symlink paths. Reject characters that break rule syntax. */
export async function agyRulePath(path: string): Promise<string> {
  const real = await realpath(path);
  if (/[*\u0000-\u001f]/.test(real)) throw new WireError(wire('wireEngine.agy.folder.rulePathChars', { path: real }), `agy 권한 규칙에 쓸 수 없는 글자가 경로에 있습니다: ${real}`);
  return real;
}

export type AgyRuleKind = 'research' | 'generate' | 'write' | 'check' | 'main-full' | 'main-workspace' | 'main-ask';

/**
 * Even full main access grants only writes, commands, web access and this run's MCP servers. Avoid --dangerously-skip-permissions to isolate runs sharing HOME.
 * agy reads these rules only at startup. Main ask mode explicitly denies writes and commands without an approval hook.
 * paths.root is the real path of the write worker's copy or main workspace. Additional project paths in paths.extra follow the same rules.
 * paths.web requires chat web access and a main or research run. Otherwise block read_url, including for write and check workers.
 * paths.caps holds effective worker capabilities. command requires shell approval capability. read_url requires web policy capability and paths.web.
 * Deny both without capabilities. Generation blocks even read tools, so it always denies read_url and command.
 */
export function rulesFor(kind: AgyRuleKind, paths: { approvalHook?: boolean; mcp?: string[]; root?: string; extra?: string[]; web?: boolean; caps?: Pick<WorkerCapabilities, 'shell' | 'web'> } = {}): AgyRules {
  const needRoot = () => { if (!paths.root) throw new Error('agy 쓰기 규칙에 허용할 폴더가 없습니다.'); return paths.root; };
  const allowCommand = paths.caps?.shell === 'approval';
  const denyCommand = allowCommand ? [] : ['command(*)'];
  const denyReadUrl = paths.caps?.web === 'policy' && paths.web === true ? [] : ['read_url(*)'];
  // Allow only servers registered by this run (mcp(<server>/*)). In -p mode agy automatically rejects other servers.
  const gateway = (paths.mcp ?? []).map(name => `mcp(${name}/*)`);
  const mainDeny = [...(paths.approvalHook ? [] : ['command(*)']), 'execute_url(*)', ...(gateway.length ? [] : ['mcp(*)']), ...(paths.web ? [] : ['read_url(*)'])];
  switch (kind) {
    // Research uses --mode plan, so -p rejects even reads pending review. Allow reads only in the workspace.
    case 'research': return { allow: [...(paths.root ? [`read_file(${paths.root})`] : []), ...(allowCommand ? ['command(*)'] : [])], deny: ['write_file(*)', ...denyCommand, ...denyReadUrl, 'execute_url(*)', 'mcp(*)'] };
    case 'generate': return { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] };
    case 'write': return { allow: [`write_file(${needRoot()})`, ...(allowCommand ? ['command(*)'] : [])], deny: [`write_file(${join(needRoot(), '.git')})`, ...denyCommand, ...denyReadUrl, 'execute_url(*)', 'mcp(*)'] };
    case 'check': return { ...(allowCommand ? { allow: ['command(*)'] } : {}), deny: ['write_file(*)', ...denyCommand, ...denyReadUrl, 'execute_url(*)', 'mcp(*)'] };
    case 'main-workspace': {
      const roots = [needRoot(), ...(paths.extra ?? [])];
      return { allow: [...gateway, ...(paths.approvalHook ? [] : roots.map(root => `write_file(${root})`))], deny: [...roots.map(root => `write_file(${join(root, '.git')})`), ...mainDeny] };
    }
    case 'main-ask': return { ...(gateway.length ? { allow: gateway } : {}), deny: paths.approvalHook ? mainDeny : ['write_file(*)', ...mainDeny] };
    case 'main-full': return { allow: ['write_file(*)', 'command(*)', 'execute_url(*)', ...(paths.web ? ['read_url(*)'] : []), ...gateway], deny: [...(gateway.length ? [] : ['mcp(*)']), ...(paths.web ? [] : ['read_url(*)'])] };
  }
}

/**
 * Use the shared locateAgy resolver for LAIR_NEXT_AGY_BIN, the saved path and automatic discovery.
 * Keep the selected source (env, setting or auto) and any configuration error for EngineInfo.binaryPath as with other engines.
 * Throw on an invalid explicit path without falling back to discovery.
 */
export async function findAgyBinary(): Promise<string> {
  const chosen = await locateAgy();
  if (chosen.binary) return chosen.binary;
  throw agyMissing(chosen.detail, chosen.detailI18n);
}

function agyMissing(detail: string, detailI18n?: WireText): Error {
  const sentence = detail || 'agy(Antigravity CLI)를 찾지 못했습니다. 설치한 뒤 다시 확인해 주세요.';
  if (detail) return detailI18n ? new WireError(detailI18n, sentence) : new Error(sentence);
  return new WireError(wire('wireSetup.locate.miss', { label: 'agy' }), sentence);
}

/** Launch only. Briefly retry failed automatic discovery and report the same errors as findAgyBinary. */
export async function findAgyBinaryForRun(signal: AbortSignal | undefined, stopped: () => Error, budgetMs: number = LOCATE_RUN_BUDGET_MS): Promise<string> {
  return locateForRun<string>(async () => {
    const chosen = await locateAgy();
    if (chosen.binary) return { ok: true, value: chosen.binary };
    return { ok: false, retry: !chosen.explicitUnusable, error: agyMissing(chosen.detail, chosen.detailI18n) };
  }, signal, budgetMs, stopped);
}
