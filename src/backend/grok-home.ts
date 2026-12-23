// App-specific Grok directory and execution environment.
// Set GROK_HOME to the app directory and preserve HOME. The app writes configuration and approval hooks. Grok writes login credentials.
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountHome } from './accounts';
import type { AccountRef } from './engine-contract';
import { engineShellPrefix } from './engine-choice';
import { withEngineFolders } from './engine-path';
import type { DelegationToolFailure, WorkerMode } from '../shared/contracts';
import { engineText, ENGINE_TEXT } from '../shared/engine-text';
import { grokHookFile } from './engine-terminal';
import { grokProviderPrepare, redactProviderKeys } from './provider-accounts';
import { grokSkillsOffToml } from './skills-off';
import { wire, WireError } from '../shared/i18n/wire';

/** Recompute the app's Grok directory from the history directory each time without storing its path. */
export function grokHomeOf(dataDir: string): string { return join(dataDir, 'engine-homes', 'grok', 'default'); }

/** App home containing the session's Grok copy (target, account directory for additional accounts) and original home (source, GROK_HOME or ~/.grok) for undoing imports. */
export function grokHomesFor(dataDir: string, account: string | undefined): { target: string; source: string } {
  return {
    target: account ? accountHome(dataDir, 'grok', account) : grokHomeOf(dataDir),
    source: process.env.GROK_HOME?.trim() || join(homedir(), '.grok'),
  };
}

/**
 * Leader socket for Grok login, logout and login checks. Without an explicit path Grok shares the host's
 * ~/.grok/leader.sock. Use a short, distinct name per directory under the temporary directory to fit macOS socket path limits.
 * Leave unset on Windows because behavior is unverified.
 */
function leaderArgs(home: string): string[] {
  if (process.platform === 'win32') return [];
  return ['--leader-socket', join(tmpdir(), `lair-grok-${createHash('sha256').update(home).digest('hex').slice(0, 12)}.sock`)];
}

/** Use an additional account directory only when it matches the path recomputed from its ID. */
function accountFolder(dataDir: string, account: AccountRef): string {
  const expected = accountHome(dataDir, 'grok', account.id);
  if (account.home !== expected) throw new WireError(wire('wireEngine.grok.home.accountUnverified'), 'Grok 계정 폴더를 확인하지 못해 쓰지 않았어.');
  return expected;
}
/** Empty state directory for channel plugins Grok reads from the actual HOME. */
function channelDirOf(dataDir: string): string { return join(dataDir, 'engine-homes', 'grok', 'channels-empty'); }

/**
 * Route permission prompts to the app for Claude's command, file write, edit and MCP tools plus Grok-specific generation tools and workflows.
 * Names come from Grok 1.0.41 session tool definitions.
 */
const ASK_TOOLS = ['run_terminal_command', 'write', 'search_replace', 'use_tool', 'image_gen', 'image_edit', 'image_to_video',
  'reference_to_video', 'workflow'];
/** Reject unsupported tools for schedules that outlive requests, external feedback and questions the app cannot yet receive. */
const DENY_TOOLS = ['scheduler_create', 'scheduler_delete', 'send_feedback', 'ask_user_question'];
const ASK_SET = new Set(ASK_TOOLS);

/** Require app approval for these calls, including MCP tools (server__tool). */
export function grokAsks(tool: string): boolean { return ASK_SET.has(tool) || tool.includes('__'); }

// Rewrite Grok configuration per request. Disable Claude and Cursor compatibility for MCP and hooks to prevent user Claude hooks from changing Grok tools.
// Disable auto-updates, telemetry and automatic marketplace installs. Use ask permissions and never background commands on timeout.
const CONFIG = `# Lair가 관리하는 파일이다. 앱이 요청마다 이 내용으로 다시 쓴다.
[cli]
auto_update = false

[marketplace]
official_marketplace_auto_installed = true
default_skills_installs_purged = true

[features]
telemetry = false
feedback = false

[telemetry]
trace_upload = false

[compat.claude]
mcps = false
hooks = false

[compat.cursor]
mcps = false
hooks = false

[session]
load_envrc = false

[toolset.bash]
auto_background_on_timeout = false

[ui]
permission_mode = "ask"
`;

function hookCommand(decision: 'ask' | 'deny', reason: string): string {
  const json = JSON.stringify({ decision, reason });
  // Hook commands are single shell lines. Use printf on macOS and Linux. Grok on Windows runs hooks in PowerShell (Windows x64 measurement with 1.0.41:
  // cmd-style echo {…} failed with a syntax error). PowerShell prints single-quoted strings literally, so keep single quotes out of reasons.
  // Grok allows calls through on hook failure, so the runner's safeguard stops the request.
  return process.platform === 'win32' ? `echo '${json}'` : `printf '%s' '${json}'`;
}

function hookFile(): string {
  const exact = (names: string[]) => `^(${names.join('|')})$`;
  return `${JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: `${exact(ASK_TOOLS)}|__`, hooks: [{ type: 'command', command: hookCommand('ask', engineText(ENGINE_TEXT.grokHook, 'en').ask), timeout: 10 }] },
        { matcher: exact(DENY_TOOLS), hooks: [{ type: 'command', command: hookCommand('deny', engineText(ENGINE_TEXT.grokHook, 'en').deny), timeout: 10 }] },
      ],
    },
  }, null, 2)}\n`;
}

async function ensureFolder(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new WireError(wire('wireEngine.grok.home.notFolder', { path }), `앱 Grok 폴더 자리에 폴더가 아닌 것이 있어: ${path}`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new WireError(wire('wireEngine.grok.home.notOwner', { path }), `앱 Grok 폴더의 주인이 이 사용자가 아니야: ${path}`);
}

/** Replace via a sibling temporary file only when contents differ from the app's intended value. Stop without writing for symlinks or directories. */
async function writeManaged(path: string, content: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new WireError(wire('wireEngine.grok.home.notFile', { path }), `앱이 관리하는 Grok 파일 자리에 다른 것이 있어: ${path}`);
    if (await readFile(path, 'utf8') === content) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove markers from the session that launched the app and host Grok and xAI credentials. Supply the app directory and empty channel directories. */
function grokEnvironment(home: string, channels: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^LAIR_(SESSION_ID|PARENT_SESSION_ID|DELEG_.*)$/.test(key) || key === 'CLAUDECODE' || key === 'CLAUDE_CODE_ENTRYPOINT'
      || /^GROK_/.test(key) || /^XAI_/.test(key) || /^(TELEGRAM|DISCORD|IMESSAGE)_/.test(key)) delete env[key];
  }
  env.GROK_HOME = home;
  // Official channel plugins exit immediately with empty state and no token.
  env.TELEGRAM_STATE_DIR = channels;
  env.TELEGRAM_BOT_TOKEN = '';
  env.DISCORD_STATE_DIR = channels;
  env.DISCORD_BOT_TOKEN = '';
  env.IMESSAGE_STATE_DIR = channels;
  env.IMESSAGE_DB_PATH = join(channels, 'none.db');
  return withEngineFolders(env, [join(homedir(), '.grok', 'bin')], engineShellPrefix('grok'));
}

/**
 * Prepare the app Grok directory and return the environment on every request, status check and login. Use the additional account directory when supplied,
 * writing the same configuration and approval hooks as for the default account. leader supplies arguments for login, logout and login checks.
 */
export async function prepareGrokHome(dataDir: string, account?: AccountRef): Promise<{ home: string; env: NodeJS.ProcessEnv; leader: string[]; searchIssue?: GrokSearchIssue; sandboxProfileWritten?: boolean }> {
  const base = join(dataDir, 'engine-homes');
  await ensureFolder(base);
  await ensureFolder(join(base, 'grok'));
  const home = account ? accountFolder(dataDir, account) : grokHomeOf(dataDir);
  await ensureFolder(home);
  if (process.platform !== 'win32') await chmod(home, 0o700);
  await ensureFolder(join(home, 'hooks'));
  const channels = channelDirOf(dataDir);
  await ensureFolder(channels);
  // Grok grep extracts bundled ripgrep to vendor on first use. Prepare the same directory and sandbox profile across roles, platforms and accounts.
  // The profile adds only write access to this directory to strict. prepareGrokWorker selects it.
  // Return failures in searchIssue without throwing so login, status checks and generation can proceed without search.
  // Set sandboxProfileWritten only after writing sandbox.toml successfully. Vendor setup or write failure leaves it false.
  let searchIssue: GrokSearchIssue | undefined;
  let sandboxProfileWritten = false;
  try {
    const vendor = join(home, 'vendor');
    await ensureFolder(vendor);
    await writeManaged(join(home, 'sandbox.toml'), workerSandboxToml(vendor));
    sandboxProfileWritten = true;
  } catch (error) { searchIssue = vendorIssue(error); }
  // For custom endpoints and local models, add [model."lair-<12 characters>"] per model to config.toml. Pass keys only through the environment, never files.
  const linked = account?.provider ? grokProviderPrepare(account.provider) : undefined;
  await writeManaged(join(home, 'config.toml'), `${linked?.toml ? `${linked.session ? CONFIG.replace('load_envrc = false\n', `load_envrc = false\n${linked.session}`) : CONFIG}${linked.toml}` : CONFIG}${grokSkillsOffToml()}`);
  await writeManaged(join(home, 'hooks', 'lair-approval.json'), hookFile());
  // Engine terminal status hook. In chat mode the event file variable is absent, so the hook does nothing.
  const terminalHooks = grokHookFile();
  if (terminalHooks) await writeManaged(join(home, 'hooks', 'lair-terminal.json'), terminalHooks);
  return { home, env: linked ? { ...grokEnvironment(home, channels), ...linked.env } : grokEnvironment(home, channels), leader: leaderArgs(home),
    ...(searchIssue ? { searchIssue } : {}), sandboxProfileWritten };
}

// Grok enables all tools for empty or unknown tool entries, so even the generation worker profile
// names one tool (todo_write). Skip rules files. Grok appends the body to its system instructions.
function workerProfile(tools: string, body: string): string {
  return `---\nname: lair-worker\ndescription: Lair delegation worker\nprompt_mode: full\nmodel: inherit\npermission_mode: default\n`
    + `agents_md: false\ntools: ${tools}\n---\n\n${body}\n`;
}
const WORKER_PROFILES: Record<WorkerMode, string> = {
  research: workerProfile('read_file, list_dir, grep', 'You are a read-only delegation worker for the Lair app. Another model handed you a task. '
    + 'Read and search files inside the working folder to answer it. Never create, edit or delete files and never run commands.'),
  generate: workerProfile('todo_write', 'You are a delegation worker for the Lair app. Another model handed you a writing task. '
    + 'Answer with text only. Do not read files, run commands or use any tool.'),
  write: workerProfile('read_file, list_dir, grep, write, search_replace', 'You are a delegation worker for the Lair app working in a separate copy of the project. '
    + 'Edit files only inside the working folder to complete the task. You cannot run commands. '
    + 'At the end, briefly say what you changed and what you could not verify.'),
  check: workerProfile('read_file, list_dir, grep, run_terminal_command', 'You are a verification worker for the Lair app working in the project folder. '
    + 'Read files and run commands to check the task. Every command needs the user\'s approval, so keep commands few and focused. '
    + 'Never create, edit or delete files. At the end, briefly say what you ran and what you observed.'),
};

/** For research workers with web enabled by session policy, add only web search and page opening to read tools. No writes or commands. */
const RESEARCH_WEB_PROFILE = workerProfile('read_file, list_dir, grep, web_search, web_fetch', 'You are a read-only delegation worker for the Lair app. Another model handed you a task. '
  + 'Read and search files inside the working folder, and search the web or open web pages when the task needs outside sources, to answer it. '
  + 'Never create, edit or delete files and never run commands.');

/**
 * Prepare workers using the main app Grok directory and login. Store profiles in its lair subdirectory
 * outside the automatically loaded agents directory. Disable memory and use Grok strict isolation on macOS. Windows lacks Grok isolation
 * and Linux is unverified, so rely only on app tool decisions there.
 */
export async function prepareGrokWorker(dataDir: string, mode: WorkerMode, account?: AccountRef, web = false): Promise<{ home: string; env: NodeJS.ProcessEnv; profile: string }> {
  const prepared = await prepareGrokHome(dataDir, account);
  // Block only modes using search on search setup failure. Generation does not use search.
  if (prepared.searchIssue && mode !== 'generate') throw searchPrepareError(prepared.searchIssue);
  await ensureFolder(join(prepared.home, 'lair'));
  // Include web tools only in research mode when session web policy enables them.
  const withWeb = web && mode === 'research';
  const profile = join(prepared.home, 'lair', withWeb ? 'worker-research-web.md' : `worker-${mode}.md`);
  await writeManaged(profile, withWeb ? RESEARCH_WEB_PROFILE : WORKER_PROFILES[mode]);
  // Server-side search (backend_tools) bypasses the app pre-hook, causing updates without approval IDs that trigger the worker stop safeguard.
  // Disable it in every mode to use client web_search with app checks.
  const env: NodeJS.ProcessEnv = { ...prepared.env, GROK_MEMORY: '0', GROK_BACKEND_SEARCH: '0' };
  // prepareGrokHome wrote profiles to every home. Select the profile name only on platforms where the app enables isolation.
  // If writing failed and generation proceeded, fall back to built-in strict instead of an undefined profile. Never disable isolation.
  if (WORKER_SANDBOX_PLATFORMS.has(process.platform)) env.GROK_SANDBOX = prepared.sandboxProfileWritten ? WORKER_SANDBOX : 'strict';
  return { home: prepared.home, env, profile };
}

/** App sandbox profile name distinct from Grok defaults such as strict. */
export const WORKER_SANDBOX = 'lair-worker-strict';
/** Platforms where the app enables Grok worker isolation. Use the same profile for any additions. */
const WORKER_SANDBOX_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set<NodeJS.Platform>(['darwin']);

/** Tool error indicating Grok 1.0.46 failed to start bundled ripgrep. Retrying gives the same result. */
const RG_START_FAILURE = /failed to launch rg|ripgrep could not start|ripgrep is not available on this worker|failed to spawn ripgrep|ensure ripgrep is installed/i;
export function isRipgrepStartFailure(detail: string): boolean { return RG_START_FAILURE.test(detail); }
/** Search tool name check shared by grok-acp.ts and grok-worker.ts. Check for ripgrep startup failures only for this tool. */
export function isGrepTool(name: string | undefined): boolean { return name?.trim().toLowerCase() === 'grep'; }
/** grep update classification. start means a persistent ripgrep launch failure, error means a recoverable rg error such as an invalid regex. */
export interface GrepIssue { kind: 'start' | 'error'; text: string }
/** Decode stderr bytes or a string into short text. */
function stderrText(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, '');
  if (!Array.isArray(value)) return '';
  const bytes = value.slice(0, 2000).filter((byte): byte is number => Number.isInteger(byte) && byte >= 0 && byte <= 255);
  return bytes.length ? Buffer.from(bytes).toString('utf8') : '';
}
/**
 * Classify grep updates. exit_code 0 and 1 are normal (matches and none), negative codes mean launch failure, and codes >= 2 indicate launch failure only with matching stderr.
 * Otherwise they indicate rg errors. Only when exit_code is absent inspect stderr and content text, excluding matched lines in file_matches and stdout.
 */
export function grepStartFailure(update: { content?: unknown; rawOutput?: unknown } | undefined): GrepIssue | undefined {
  if (!update) return undefined;
  const raw = update.rawOutput !== null && typeof update.rawOutput === 'object' && !Array.isArray(update.rawOutput) ? update.rawOutput as Record<string, unknown> : undefined;
  const code = typeof raw?.exit_code === 'number' ? raw.exit_code : undefined;
  if (code === 0 || code === 1) return undefined;
  const err = stderrText(raw?.stderr).trim();
  // Exclude fields containing matched lines to avoid false positives from file contents.
  const rest = raw ? Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'file_matches' && key !== 'stdout' && key !== 'stderr')) : update.rawOutput;
  const body = toolOutputText(update.content, rest).trim();
  const short = redactProviderKeys((err || body).replace(/\s+/g, ' ')).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  if (code !== undefined && code < 0) return { kind: 'start', text: short };
  if (code === undefined) {
    if (RG_START_FAILURE.test(err) || RG_START_FAILURE.test(body)) return { kind: 'start', text: short };
    return err ? { kind: 'error', text: short } : undefined;
  }
  return { kind: RG_START_FAILURE.test(err) ? 'start' : 'error', text: short };
}

/** Search setup failure. message briefly identifies the stage and failure holds one diagnostic. */
export interface GrokSearchIssue { message: string; failure: DelegationToolFailure }

/**
 * Collect text from variable-shaped content and rawOutput fields. Scan strings in arrays and objects up to depth 5, 20 entries per level and 4000 characters total.
 */
export function toolOutputText(...values: unknown[]): string {
  const parts: string[] = [];
  let size = 0;
  const LIMIT = 4000;
  const walk = (value: unknown, depth: number): void => {
    if (depth > 5 || size >= LIMIT) return;
    if (typeof value === 'string') { if (value) { const piece = value.slice(0, LIMIT - size).replace(/[\uD800-\uDBFF]$/, ''); parts.push(piece); size += piece.length; } return; }
    if (Array.isArray(value)) { for (const entry of value.slice(0, 20)) walk(entry, depth + 1); return; }
    if (value !== null && typeof value === 'object') for (const entry of Object.values(value as Record<string, unknown>).slice(0, 20)) walk(entry, depth + 1);
  };
  for (const value of values) walk(value, 0);
  return parts.join('\n');
}

/** Return search setup failures as result fields without throwing so callers can decide by mode. */
function vendorIssue(error: unknown): GrokSearchIssue {
  const detail = redactProviderKeys(error instanceof Error ? error.message : String(error)).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
  return { message: `검색 프로그램 폴더를 준비하지 못했어(준비 단계). ${detail}`,
    failure: { tool: 'ripgrep', at: new Date().toISOString(), stage: 'prepare', kind: 'vendor-folder', message: detail } };
}

/** Search setup error before execution. Attach setup diagnostics directly to partial. */
function searchPrepareError(issue: GrokSearchIssue): Error {
  return Object.assign(new Error(issue.message), { partial: { usage: null, toolFailures: [{ ...issue.failure }] } });
}

/** Add only vendor directory writes to strict. Escape the path as a TOML basic string including spaces, backslashes, quotes and control characters. */
function workerSandboxToml(vendor: string): string {
  const escaped = vendor.replace(/[\\"\u0000-\u001f\u007f]/g, ch => ch === '\\' ? '\\\\' : ch === '"' ? '\\"'
    : ch === '\n' ? '\\n' : ch === '\t' ? '\\t' : ch === '\r' ? '\\r' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `# Lair가 관리하는 파일이다. 앱이 요청마다 이 내용으로 다시 쓴다.\n[profiles.${WORKER_SANDBOX}]\nextends = "strict"\nread_write = ["${escaped}"]\n`;
}
