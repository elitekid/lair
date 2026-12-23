// Locate, read and parse MCP settings from other tools.
// Centralize decisions here and return values without user-facing text. Avoid importing mcp-registry.ts to prevent cycles.
// Keep entries.raw and parsed env, headers and clientSecret within this module and the registry. Never include them in responses.
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { McpDefaultPolicy, McpImportNote, McpImportReconnect, McpImportRefused, McpSourceKind, McpTransport } from '../shared/mcp-types';
import { readMcpDefaultPolicy } from './mcp-default-policy';
import { qwenGlobalDir } from './engine-import';
import { CODEX_TOML_LIMIT } from './migrate/checkup-io';
import { withinPath } from './path-compare';
import { redactProviderKeys } from './provider-accounts';
import { sensitivePath } from './sensitive-paths';

const FILE_LIMIT = CODEX_TOML_LIMIT;
const PROFILE_LIMIT = 20;
const GIT_ROOT_DEPTH = 32;
const CODE_FLAVORS = ['Code', 'Code - Insiders'] as const;
const CLINE_EXTENSION = 'saoudrizwan.claude-dev';
const ROO_EXTENSION = 'rooveterinaryinc.roo-cline';

export interface McpSourceLocationInput { folder?: string; env: NodeJS.ProcessEnv; home: string; platform: NodeJS.Platform }
export interface McpSourceLocation { kind: McpSourceKind; path: string; base?: string; table: 'servers' | 'mcpServers' | 'mcp'; bare?: true; profiles?: boolean }

// ---- Locations ----

function vscodeUserFolders(input: McpSourceLocationInput): string[] {
  const { env, home, platform } = input;
  return CODE_FLAVORS.map(flavor => {
    if (platform === 'darwin') return join(home, 'Library', 'Application Support', flavor, 'User');
    if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), flavor, 'User');
    return join(env.XDG_CONFIG_HOME || join(home, '.config'), flavor, 'User');
  });
}

function configHome(input: McpSourceLocationInput): string {
  return input.env.XDG_CONFIG_HOME || join(input.home, '.config');
}

/** Use opencode under absolute XDG_CONFIG_HOME, otherwise <home>/.config/opencode, including on Windows. Inspections use this base for rules and related files too. */
export function opencodeConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg && isAbsolute(xdg) ? join(xdg, 'opencode') : join(home, '.config', 'opencode');
}

/** User source locations before scanning profile directories. */
function userLocations(input: McpSourceLocationInput): McpSourceLocation[] {
  const { env, home, platform } = input;
  const out: McpSourceLocation[] = [];
  const mcp = (kind: McpSourceKind, path: string, extra: Partial<McpSourceLocation> = {}) => out.push({ kind, path, table: 'mcpServers', ...extra });
  mcp('cursor-user', join(home, '.cursor', 'mcp.json'));
  mcp('windsurf-user', join(home, '.codeium', 'windsurf', 'mcp_config.json'));
  mcp('devin-user', platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'devin', 'mcp_config.json') : join(home, '.config', 'devin', 'mcp_config.json'));
  mcp('gemini-user', join(home, '.gemini', 'settings.json'));
  mcp('copilot-user', join(env.COPILOT_HOME || join(home, '.copilot'), 'mcp-config.json'));
  mcp('cline-user', env.CLINE_MCP_SETTINGS_PATH || join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'));
  const claudeDesktop = platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude')
    : platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude') : join(configHome(input), 'Claude');
  mcp('claude-desktop', join(claudeDesktop, 'claude_desktop_config.json'));
  for (const user of vscodeUserFolders(input)) {
    out.push({ kind: 'vscode-user', path: join(user, 'mcp.json'), table: 'servers', profiles: true });
    mcp('cline-user', join(user, 'globalStorage', CLINE_EXTENSION, 'settings', 'cline_mcp_settings.json'));
    mcp('roo-user', join(user, 'globalStorage', ROO_EXTENSION, 'settings', 'mcp_settings.json'));
  }
  for (const name of ['opencode.json', 'opencode.jsonc', 'config.json']) mcp('opencode-user', join(opencodeConfigDir(env, home), name), { table: 'mcp' });
  mcp('qwen-user', join(qwenGlobalDir(env, home), 'settings.json'));
  mcp('kiro-user', join(env.KIRO_HOME?.trim() || join(home, '.kiro'), 'settings', 'mcp.json'));
  mcp('agy-user', join(home, '.gemini', 'config', 'mcp_config.json'));
  return out;
}

/** Project sources for one folder. Copilot CLI also reads `.mcp.json`. Read it once as a Claude project source. */
function projectLocations(base: string): McpSourceLocation[] {
  const at = (kind: McpSourceKind, ...parts: string[]): McpSourceLocation => ({ kind, path: join(base, ...parts), base, table: 'mcpServers' });
  return [
    at('claude-project', '.mcp.json'),
    at('cursor-project', '.cursor', 'mcp.json'),
    at('devin-project', '.devin', 'mcp_config.json'),
    at('devin-project', '.devin', 'mcp_config.local.json'),
    at('gemini-project', '.gemini', 'settings.json'),
    { ...at('copilot-project', '.github', 'mcp.json'), bare: true },
    { ...at('vscode-project', '.vscode', 'mcp.json'), table: 'servers' },
    at('roo-project', '.roo', 'mcp.json'),
    at('qwen-project', '.qwen', 'settings.json'),
    at('kiro-project', '.kiro', 'settings', 'mcp.json'),
    at('agy-project', '.agents', 'mcp_config.json'),
    ...[['opencode.json'], ['opencode.jsonc'], ['.opencode', 'opencode.json'], ['.opencode', 'opencode.jsonc']].map(parts => ({ ...at('opencode-project', ...parts), table: 'mcp' as const })),
  ];
}

/** Walk upward from folder to the first directory containing .git. Stop at home or depth 32. */
async function gitRootOf(folder: string, home: string, platform: NodeJS.Platform): Promise<string | undefined> {
  let current = resolve(folder);
  for (let depth = 0; depth < GIT_ROOT_DEPTH; depth++) {
    // Exclude home as a Git root to avoid rereading user files as project files.
    if (samePathText(current, resolve(home), platform)) return undefined;
    try { await stat(join(current, '.git')); return current; } catch { /* Continue upward if absent. */ }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/** User sources plus project sources at folder and its Git root when provided. Deduplicate matching locations. */
export async function mcpSourceLocations(input: McpSourceLocationInput): Promise<McpSourceLocation[]> {
  const out = userLocations(input);
  if (input.folder && isAbsolute(input.folder)) {
    const bases = [resolve(input.folder)];
    const root = await gitRootOf(input.folder, input.home, input.platform);
    if (root && !bases.includes(root)) bases.push(root);
    for (const base of bases) out.push(...projectLocations(base));
  }
  return out;
}

// ---- JSONC ----

/** Strip leading BOM, line and block comments and trailing commas while preserving strings, then call JSON.parse. */
export function parseJsonc(text: string): unknown {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  // Route likely comments or trailing commas directly to the existing parser, excluding common HTTP(S) URLs.
  if (!/(?<!https?:)\/\/|\/\*|,\s*[}\]]/.test(source)) {
    try {
      return JSON.parse(source);
    } catch {
      // Preserve the parser's results and errors below even for malformed input.
    }
  }
  let out = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index++;
    } else if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end < 0) throw new SyntaxError('닫히지 않은 블록 주석');
      index = end + 2;
      out += ' ';
    } else {
      out += char;
      index++;
    }
  }
  return JSON.parse(removeTrailingCommas(out));
}

function removeTrailingCommas(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end + 1;
    } else if (char === ',') {
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next++;
      if (text[next] !== '}' && text[next] !== ']') out += char;
      index++;
    } else {
      out += char;
      index++;
    }
  }
  return out;
}

// ---- File reading ----

export interface McpSourceFile {
  kind: McpSourceKind;
  path: string;
  /** Folder for this project source. */
  base?: string;
  link: boolean;
  problem?: 'unreadable' | 'sensitive';
  entries: Array<{ name: string; raw: unknown }>;
}

export interface McpSourceReadInput extends McpSourceLocationInput { dataDir?: string }

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Bare copilot-project map whose values are all objects with command or url. */
function bareTable(json: Record<string, unknown>): Record<string, unknown> | undefined {
  const values = Object.values(json);
  if (!values.length) return undefined;
  const ok = values.every(value => isObject(value) && (typeof value.command === 'string' || typeof value.url === 'string'));
  return ok ? json : undefined;
}

function tableOf(location: McpSourceLocation, json: unknown): Record<string, unknown> {
  if (!isObject(json)) return {};
  const table = json[location.table];
  if (isObject(table)) return table;
  if (location.bare && json.mcpServers === undefined) return bareTable(json) ?? {};
  return {};
}

/**
 * Adapt OpenCode mcp entries to the shared parser. For local entries split command into executable and args and map environment to env.
 * Remote entries use url and headers over HTTP. Return undefined for non-array commands or unknown types so the shared parser rejects the shape.
 * Preserve enabled:false for origin-off. Omit oauth because the shared login parser cannot handle OpenCode's format.
 */
function fromOpencode(raw: unknown): unknown {
  if (!isObject(raw)) return undefined;
  const out: Record<string, unknown> = raw.enabled === false ? { enabled: false } : {};
  if (raw.type === 'local') {
    const command = raw.command;
    if (!Array.isArray(command) || typeof command[0] !== 'string') return undefined;
    out.command = command[0];
    out.args = command.slice(1);
    if (raw.environment !== undefined) out.env = raw.environment;
    return out;
  }
  if (raw.type === 'remote') {
    out.type = 'http';
    out.url = raw.url;
    if (raw.headers !== undefined) out.headers = raw.headers;
    return out;
  }
  // Preserve disabled state even for missing or unknown types to avoid counting them as enabled.
  return raw.enabled === false ? out : undefined;
}

const sensitiveOptions = (input: McpSourceReadInput) => ({ home: input.home, ...(input.dataDir ? { dataDir: input.dataDir } : {}), reuse: true });

/** Compare strings ignoring case on case-insensitive platforms. */
function samePathText(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function readOneFile(location: McpSourceLocation, input: McpSourceReadInput): Promise<McpSourceFile | undefined> {
  let info;
  try { info = await lstat(location.path); } catch { return undefined; }
  const file: McpSourceFile = { kind: location.kind, path: location.path, ...(location.base ? { base: location.base } : {}), link: info.isSymbolicLink(), entries: [] };
  try {
    const target = await realpath(location.path);
    // Allow exact listed locations even under sensitive paths (~/.gemini/settings.json). For intermediate links such as .cursor itself, check the resolved path.
    const anchor = location.base ?? input.home;
    const own = withinPath(anchor, location.path, true, input.platform) ? join(await realpath(anchor), relative(anchor, location.path)) : undefined;
    file.link = own ? !samePathText(target, own, input.platform) : target !== location.path;
    if ((!own || file.link) && sensitivePath(target, sensitiveOptions(input))) return { ...file, problem: 'sensitive' };
    const real = await stat(target);
    if (!real.isFile() || real.size > FILE_LIMIT) return { ...file, problem: 'unreadable' };
    const text = await readFile(target, 'utf8');
    if (text.length > FILE_LIMIT) return { ...file, problem: 'unreadable' };
    const table = tableOf(location, parseJsonc(text));
    return { ...file, entries: Object.entries(table).map(([name, raw]) => ({ name, raw: location.table === 'mcp' ? fromOpencode(raw) : raw })) };
  } catch { return { ...file, problem: 'unreadable' }; }
}

/** VS Code profile mcp.json locations, up to 20. */
async function profileLocations(location: McpSourceLocation): Promise<McpSourceLocation[]> {
  const profiles = join(dirname(location.path), 'profiles');
  try {
    const names = (await readdir(profiles, { withFileTypes: true })).filter(item => item.isDirectory() || item.isSymbolicLink()).map(item => item.name).sort().slice(0, PROFILE_LIMIT);
    return names.map(name => ({ kind: location.kind, path: join(profiles, name, 'mcp.json'), table: location.table }));
  } catch { return []; }
}

/** Omit missing files and use asynchronous operations only. */
export async function readMcpSourceFiles(input: McpSourceReadInput): Promise<McpSourceFile[]> {
  const locations: McpSourceLocation[] = [];
  // Skip project files in sensitive folders using the inspection criteria. Missing folders have no project files.
  let folder = input.folder;
  if (folder) {
    try { if (sensitivePath(await realpath(folder), sensitiveOptions(input))) folder = undefined; } catch { /* Missing folder. */ }
  }
  const { folder: _given, ...others } = input;
  for (const location of await mcpSourceLocations({ ...others, ...(folder ? { folder } : {}) })) {
    locations.push(location);
    if (location.profiles) locations.push(...await profileLocations(location));
  }
  const seen = new Set<string>();
  const out: McpSourceFile[] = [];
  for (const location of locations) {
    // Read each file once. User locations come first and take precedence.
    const key = location.path;
    if (seen.has(key)) continue;
    seen.add(key);
    const file = await readOneFile(location, input);
    if (file) out.push(file);
  }
  return out;
}

// ---- Variable detection ----

export type McpVariableKind = 'input' | 'file-ref' | 'variable';

/** Variable forms include `${...}`, `{env:X}`, `{file:X}`, `$NAME` at line start or after whitespace, /, : or =, and `%NAME%` anywhere. */
export function findVariables(text: string): McpVariableKind[] {
  const found: McpVariableKind[] = [];
  for (const match of text.matchAll(/\$\{([^}]*)\}|\{(env|file):[^}]*\}/g)) {
    const body = match[1];
    if (body !== undefined) found.push(body.startsWith('input:') ? 'input' : body.startsWith('file:') ? 'file-ref' : 'variable');
    else found.push(match[2] === 'file' ? 'file-ref' : 'variable');
  }
  // Ignore percent encoding such as %E2%80.
  if (/(?:^|[\s/:=])\$[A-Za-z_][A-Za-z0-9_]*/.test(text) || /%(?![0-9A-Fa-f]{2}%)[A-Za-z_][A-Za-z0-9_]*%/.test(text)) found.push('variable');
  return found;
}

// ---- Field parsing ----

export interface McpSourceEntryResult {
  defaultPolicy: McpDefaultPolicy;
  transport?: McpTransport;
  env: Record<string, string>;
  headers: Record<string, string>;
  refused?: McpImportRefused;
  reconnect: McpImportReconnect[];
  notes: McpImportNote[];
  auth?: { clientId?: string; scopes?: string[] };
  clientSecret?: string;
  /** Names of fields blanked due to variables. Exclude originally empty values. */
  blank: string[];
}

type Obj = Record<string, unknown>;
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const scalar = (value: unknown): string | undefined => typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined;
const SECRET_FLAG = /^--?(?:[a-z0-9-]*(?:token|api-?key|password|passwd|secret)[a-z0-9-]*)$/i;

function scalarMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(value)) return out;
  for (const [name, item] of Object.entries(value)) {
    const plain = scalar(item);
    if (plain !== undefined) out[name] = plain;
  }
  return out;
}

function nonEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return value !== undefined && value !== null && value !== false && value !== '';
}

const POLICY_FIELDS = ['alwaysAllow', 'autoApprove', 'trust', 'tools', 'includeTools', 'excludeTools', 'disabledTools'] as const;

/** Replace env and header values containing variables with empty strings. */
function scrubValues(values: Record<string, string>, reconnect: Set<McpImportReconnect>, blank: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    const kinds = findVariables(value);
    if (!kinds.length) { out[name] = value; continue; }
    out[name] = '';
    blank.push(name);
    for (const kind of kinds) reconnect.add(kind);
  }
  return out;
}

/** Classify variables in command, args and cwd as command-variable while keeping input and file-ref distinct. */
function commandKinds(value: string): McpImportReconnect[] {
  return findVariables(value).map(kind => kind === 'variable' ? 'command-variable' : kind);
}

type Wire = 'stdio' | 'http' | 'sse' | 'unknown' | 'other';

/** Parse type by source. The returned hint determines transport when only url is present. */
function typeOf(kind: McpSourceKind, raw: Obj): { wire: Wire; guessed?: true } {
  const type = (text(raw.type) ?? text(raw.transportType) ?? '').toLowerCase();
  const hasUrl = text(raw.url) !== undefined || text(raw.serverUrl) !== undefined || text(raw.httpUrl) !== undefined;
  const command = text(raw.command) !== undefined;
  switch (kind) {
    case 'cursor-user': case 'cursor-project':
      if (type === 'sse') return { wire: 'sse' };
      if (type === 'http' || type === 'streamable-http' || type === 'streamablehttp') return { wire: 'http' };
      if (!command && hasUrl) return { wire: 'http', guessed: true };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'windsurf-user':
      if (type === 'sse') return { wire: 'sse' };
      if (!command && hasUrl) return { wire: 'http', guessed: true };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'devin-user': case 'devin-project': {
      const mode = (text(raw.transport) ?? type).toLowerCase();
      if (mode === 'sse') return { wire: 'sse' };
      if (mode === 'http' || mode === 'streamable-http') return { wire: 'http' };
      if (!command && hasUrl) return { wire: 'http', guessed: true };
      return { wire: command ? 'stdio' : 'unknown' };
    }
    case 'gemini-user': case 'gemini-project': case 'qwen-user': case 'qwen-project':
      if (text(raw.httpUrl)) return { wire: 'http' };
      if (text(raw.url)) return { wire: 'sse' };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'kiro-user': case 'kiro-project':
      // Infer HTTP from url because the official documentation lacks a type contract.
      if (text(raw.url)) return { wire: 'http', guessed: true };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'agy-user': case 'agy-project':
      // The official specification explicitly excludes SSE, so serverUrl and url both imply HTTP.
      if (text(raw.serverUrl) || text(raw.url)) return { wire: 'http' };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'copilot-user': case 'copilot-project': case 'vscode-user': case 'vscode-project':
      if (type === 'sse') return { wire: 'sse' };
      if (type === 'http') return { wire: 'http' };
      if (type === 'local' || type === 'stdio') return { wire: 'stdio' };
      if (!command && hasUrl) return { wire: 'http', guessed: true };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'cline-user':
      if (type === 'streamablehttp') return { wire: 'http' };
      if (hasUrl) return { wire: 'sse' };
      return { wire: command ? 'stdio' : 'unknown' };
    case 'roo-user': case 'roo-project':
      if (type === 'streamable-http') return { wire: 'http' };
      if (type === 'sse' || hasUrl) return { wire: 'sse' };
      return { wire: command ? 'stdio' : 'unknown' };
    default:
      if (type === 'sse') return { wire: 'sse' };
      if (type === 'http') return { wire: 'http' };
      if (type === 'stdio') return { wire: 'stdio' };
      if (type) return { wire: 'other' };
      return { wire: hasUrl && !command ? 'http' : command ? 'stdio' : 'unknown' };
  }
}

function urlOf(raw: Obj): string | undefined {
  return text(raw.httpUrl) ?? text(raw.url) ?? text(raw.serverUrl);
}

interface AuthRead { clientId?: string; clientSecret?: string; scopes?: string[]; found: boolean }

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 200 && !/\s/.test(item)).slice(0, 50);
  return list.length ? list : undefined;
}

function authOf(kind: McpSourceKind, raw: Obj): AuthRead {
  const out: AuthRead = { found: false };
  const fill = (id: unknown, secret: unknown, scopes: unknown) => {
    out.found = true;
    const clientId = text(id);
    if (clientId) out.clientId = clientId;
    const clientSecret = text(secret);
    if (clientSecret) out.clientSecret = clientSecret;
    const list = stringList(scopes);
    if (list) out.scopes = list;
  };
  if ((kind === 'cursor-user' || kind === 'cursor-project') && isObject(raw.auth)) fill(raw.auth.CLIENT_ID, raw.auth.CLIENT_SECRET, raw.auth.scopes);
  if ((kind === 'vscode-user' || kind === 'vscode-project') && isObject(raw.oauth)) fill(raw.oauth.clientId, undefined, raw.oauth.scopes);
  if (kind === 'gemini-user' || kind === 'gemini-project' || kind === 'qwen-user' || kind === 'qwen-project') {
    if (isObject(raw.oauth) && raw.oauth.enabled !== false) fill(raw.oauth.clientId, raw.oauth.clientSecret, raw.oauth.scopes);
    else if (text(raw.authProviderType)?.toLowerCase() === 'dynamic_discovery') out.found = true;
  }
  if ((kind === 'devin-user' || kind === 'devin-project') && (raw.oauthClientId !== undefined || raw.oauthClientSecret !== undefined)) fill(raw.oauthClientId, raw.oauthClientSecret, raw.oauthScopes);
  return out;
}

function secretLooking(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (redactProviderKeys(arg) !== arg) return true;
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (SECRET_FLAG.test(flag)) {
      if (eq > 0 && arg.length > eq + 1) return true;
      if (eq < 0 && index + 1 < args.length) return true;
    }
  }
  return false;
}

/** Read one entry into candidate data without generating user-facing text. */
export function readSourceEntry(kind: McpSourceKind, _name: string, raw: unknown, options: { base?: string } = {}): McpSourceEntryResult {
  const result: McpSourceEntryResult = { defaultPolicy: 'ask', env: {}, headers: {}, reconnect: [], notes: [], blank: [] };
  const blank: string[] = [];
  if (!isObject(raw)) { result.refused = 'shape'; return result; }
  result.defaultPolicy = readMcpDefaultPolicy(raw.defaultPolicy) === 'deny' ? 'deny' : 'ask';
  const reconnect = new Set<McpImportReconnect>();
  const notes = new Set<McpImportNote>();
  const verdict = typeOf(kind, raw);
  const url = urlOf(raw);
  const command = text(raw.command);
  const project = kind.endsWith('-project');
  let refused: McpImportRefused | undefined;
  let transport: McpTransport | undefined;

  if (verdict.wire === 'sse') refused = 'sse';
  else if (verdict.wire === 'other' || verdict.wire === 'unknown') refused = 'shape';
  if (verdict.guessed) notes.add('transport-unknown');

  const isHttp = verdict.wire === 'http' || verdict.wire === 'sse';
  if (isHttp || (!command && url)) {
    if (!url) refused = refused ?? 'shape';
    else {
      transport = { kind: 'http', url };
      // Recognize only braced variables in URLs because $ and % can be literal (/$metadata or percent encoding).
      if (/\$\{|\{(?:env|file):/.test(url)) refused = 'url';
    }
  } else if (command) {
    const args = Array.isArray(raw.args) ? raw.args.map(scalar).filter((item): item is string => item !== undefined) : [];
    for (const item of [command, ...args]) for (const found of commandKinds(item)) reconnect.add(found);
    let cwd: string | undefined;
    const rawCwd = text(raw.cwd);
    if (rawCwd) {
      const kinds = commandKinds(rawCwd);
      if (kinds.length) for (const found of kinds) reconnect.add(found);
      else if (isAbsolute(rawCwd)) cwd = rawCwd;
      else if (project && options.base) cwd = resolve(options.base, rawCwd);
    } else if (project && options.base) cwd = options.base;
    transport = { kind: 'stdio', command, args, ...(cwd ? { cwd } : {}) };
    if (secretLooking(args)) notes.add('arg-secret');
    if (project) notes.add('project-file');
  } else refused = refused ?? 'shape';
  if (!transport) refused = refused ?? 'shape';

  if (transport?.kind === 'stdio') result.env = scrubValues(scalarMap(raw.env), reconnect, blank);
  if (transport?.kind === 'http') result.headers = scrubValues(scalarMap(raw.headers), reconnect, blank);
  if (text(raw.envFile)) reconnect.add('env-file');
  if (isObject(raw.http_headers_helper) || text(raw.http_headers_helper)) reconnect.add('helper');

  const authRead = transport?.kind === 'http' ? authOf(kind, raw) : { found: false } as AuthRead;
  let auth: McpSourceEntryResult['auth'];
  if (authRead.found) {
    reconnect.add('oauth');
    auth = {};
    if (authRead.clientId) {
      if (findVariables(authRead.clientId).length) reconnect.add('variable');
      else {
        auth.clientId = authRead.clientId;
        if (authRead.clientSecret) result.clientSecret = authRead.clientSecret;
      }
    }
    if (authRead.scopes) auth.scopes = authRead.scopes;
    result.auth = auth;
    for (const name of Object.keys(result.headers)) if (name.toLowerCase() === 'authorization') delete result.headers[name];
  }
  if (result.clientSecret !== undefined && findVariables(result.clientSecret).length) delete result.clientSecret;

  if (transport?.kind === 'http' && !auth && !Object.keys(result.headers).some(name => name.toLowerCase() === 'authorization')) notes.add('login-unknown');
  if (raw.disabled === true || raw.enabled === false) notes.add('origin-off');
  if (POLICY_FIELDS.some(field => nonEmpty(raw[field]))) notes.add('policy-dropped');

  if (transport) result.transport = transport;
  if (refused) result.refused = refused;
  result.reconnect = [...reconnect];
  result.notes = [...notes];
  // Keep only remaining field names after removing fields such as Authorization.
  result.blank = blank.filter(name => Object.hasOwn(result.env, name) || Object.hasOwn(result.headers, name));
  return result;
}
