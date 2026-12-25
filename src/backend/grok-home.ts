// App-specific Grok directory and execution environment.
// Set GROK_HOME to the app directory and preserve HOME. The app writes configuration and approval hooks. Grok writes login credentials.
import { createHash } from 'node:crypto';
import { prepareFolders } from './engine-homes';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountHome } from './accounts';
import type { AccountRef } from './engine-contract';
import { engineShellPrefix } from './engine-choice';
import { withEngineFolders } from './engine-path';
import type { DelegationToolFailure, WorkerMode } from '../shared/contracts';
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
 * Names come from Grok 1.0.41 session tool definitions. ho_approval in homes.pruv writes the same list into the hook file.
 */
const ASK_TOOLS = ['run_terminal_command', 'write', 'search_replace', 'use_tool', 'image_gen', 'image_edit', 'image_to_video',
  'reference_to_video', 'workflow'];
const ASK_SET = new Set(ASK_TOOLS);

/** Require app approval for these calls, including MCP tools (server__tool). */
export function grokAsks(tool: string): boolean { return ASK_SET.has(tool) || tool.includes('__'); }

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
  return prepareGrok(dataDir, account, '');
}

async function prepareGrok(dataDir: string, account: AccountRef | undefined, mode: string) {
  const base = join(dataDir, 'engine-homes');
  const channels = channelDirOf(dataDir);
  const linked = account?.provider ? grokProviderPrepare(account.provider) : undefined;
  const { home, vendor } = await prepareFolders('grok', base, () => account ? accountFolder(dataDir, account) : grokHomeOf(dataDir), {
    mode, session: linked?.session ?? '', toml: linked?.toml ?? '', skills: grokSkillsOffToml(), terminal: grokHookFile() || '',
  });
  const searchIssue = vendor ? vendorIssue(vendor) : undefined;
  const sandboxProfileWritten = !vendor;
  return { home, env: linked ? { ...grokEnvironment(home, channels), ...linked.env } : grokEnvironment(home, channels), leader: leaderArgs(home),
    ...(searchIssue ? { searchIssue } : {}), sandboxProfileWritten };
}

/**
 * Prepare workers using the main app Grok directory and login. Store profiles in its lair subdirectory
 * outside the automatically loaded agents directory. Disable memory and use Grok strict isolation on macOS. Windows lacks Grok isolation
 * and Linux is unverified, so rely only on app tool decisions there.
 */
export async function prepareGrokWorker(dataDir: string, mode: WorkerMode, account?: AccountRef, web = false): Promise<{ home: string; env: NodeJS.ProcessEnv; profile: string }> {
  const name = web && mode === 'research' ? 'research-web' : mode;
  const prepared = await prepareGrok(dataDir, account, name);
  if (prepared.searchIssue && mode !== 'generate') throw searchPrepareError(prepared.searchIssue);
  const profile = join(prepared.home, 'lair', `worker-${name}.md`);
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
