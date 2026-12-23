// Pure lair:// parsing and validation without Node or Electron dependencies.
// Web pages can open links, so execute nothing. Return only action and result codes for the UI to prepare.
import { CLI_SESSION_ID_PATTERN } from '../shared/cli-door';
import { ENV_NAME, FORBIDDEN_HEADERS, HEADER_NAME } from '../shared/mcp-field-rules';

/** Maximum link length in characters after percent encoding. */
export const LAIR_LINK_MAX_CHARS = 8192;
/** Maximum prompt length in characters for new links. */
export const LAIR_LINK_PROMPT_MAX_CHARS = 20_000;
/** Maximum folder length in characters for new links. */
const FOLDER_MAX_CHARS = 4096;

/** Limits on names, URLs, commands, arguments and name lists in mcp-add links. */
const MCP_NAME_MAX_CHARS = 40;
const MCP_URL_MAX_CHARS = 2048;
const MCP_TEXT_MAX_CHARS = 1024;
const MCP_ARGS_MAX = 64;
const MCP_NAMES_MAX = 32;
const MCP_LOCAL_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

export type LairLinkAction =
  | { kind: 'open-session'; sessionId: string }
  | { kind: 'prefill-new'; folder?: string; prompt?: string; engine?: string }
  | {
    kind: 'mcp-add'; name: string;
    transport: { kind: 'http'; url: string } | { kind: 'stdio'; command: string; args: string[] };
    envNames: string[]; headerNames: string[]; droppedValues: boolean;
  };

export type LairLinkRejection =
  | 'too-long' | 'bad-url' | 'bad-scheme' | 'bad-host' | 'user-info' | 'port' | 'duplicate-param' | 'bad-path' | 'bad-session' | 'bad-engine' | 'bad-config';

export type LairLinkResult =
  | { ok: true; action: LairLinkAction; /** Normalized link for forwarding to another instance or logging. */ normalized: string }
  | { ok: false; reason: LairLinkRejection };

// C0 except tab, LF and CR, plus DEL, C1 and bidi controls (ALM, LRM, RLM, embeddings, overrides and isolates).
const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;

/** Strip control and bidi characters from human-readable text, preserving \t, \n and \r. */
export function stripUnsafeText(text: string): string {
  return text.replace(UNSAFE_TEXT, '');
}

type McpAddAction = Extract<LairLinkAction, { kind: 'mcp-add' }>;

const asObject = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null);

/** Decode base64 or base64url as UTF-8, including links where + became a space. Return null on any error. */
function decodeConfigText(text: string): string | null {
  const body = text.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(body) || body.length % 4 === 1) return null;
  try {
    const binary = atob(body.padEnd(body.length + ((4 - body.length % 4) % 4), '='));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { return null; }
}

function encodeConfigText(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Keep valid names, discard values and flag any nonempty values. Return null for invalid input, including case-insensitive duplicates because headers and Windows environment variables ignore case. */
function namesOf(value: unknown, rule: (name: string) => boolean): { names: string[]; hadValue: boolean } | null {
  if (value === undefined) return { names: [], hadValue: false };
  const record = asObject(value);
  if (!record) return null;
  const entries = Object.entries(record);
  if (entries.length > MCP_NAMES_MAX) return null;
  let hadValue = false;
  const folded = new Set<string>();
  for (const [name, item] of entries) {
    if (!rule(name) || typeof item !== 'string') return null;
    if (folded.has(name.toLowerCase())) return null;
    folded.add(name.toLowerCase());
    if (item !== '') hadValue = true;
  }
  return { names: entries.map(([name]) => name), hadValue };
}

/** Parse config JSON, keeping only env and header names. Set droppedValues if values were present or the link had dropped=1. */
function parseMcpConfig(json: unknown, name: string, dropped: boolean): McpAddAction | null {
  const config = asObject(json);
  if (!config) return null;
  const hasUrl = config.url !== undefined;
  const hasCommand = config.command !== undefined;
  if (hasUrl === hasCommand) return null;
  if (hasUrl) {
    const address = config.url;
    if (typeof address !== 'string' || address.length > MCP_URL_MAX_CHARS || config.args !== undefined || config.env !== undefined) return null;
    let target: URL;
    try { target = new URL(address); } catch { return null; }
    // Match MCP storage rules and keep secrets out of URLs by rejecting user info, queries and fragments.
    if (target.username || target.password || address.includes('?') || address.includes('#')) return null;
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && MCP_LOCAL_HOSTS.has(target.hostname))) return null;
    const headers = namesOf(config.headers, header => HEADER_NAME.test(header) && !FORBIDDEN_HEADERS.has(header.toLowerCase()));
    if (!headers) return null;
    return { kind: 'mcp-add', name, transport: { kind: 'http', url: address }, envNames: [], headerNames: headers.names, droppedValues: dropped || headers.hadValue };
  }
  const command = config.command;
  if (typeof command !== 'string' || command.length < 1 || command.length > MCP_TEXT_MAX_CHARS || CONTROL_CHARS.test(command) || config.headers !== undefined) return null;
  let args: string[] = [];
  if (config.args !== undefined) {
    if (!Array.isArray(config.args) || config.args.length > MCP_ARGS_MAX) return null;
    for (const item of config.args) {
      if (typeof item !== 'string' || item.length < 1 || item.length > MCP_TEXT_MAX_CHARS || /[\n\r]/.test(item)) return null;
    }
    args = config.args as string[];
  }
  const env = namesOf(config.env, variable => ENV_NAME.test(variable));
  if (!env) return null;
  return { kind: 'mcp-add', name, transport: { kind: 'stdio', command, args }, envNames: env.names, headerNames: [], droppedValues: dropped || env.hadValue };
}

/** Rebuild the link with values removed from the config. Parsing it again yields the same action. */
function normalizeMcpAdd(action: McpAddAction): string {
  const blank = (names: string[]): Record<string, string> => Object.fromEntries(names.map(item => [item, '']));
  const config = action.transport.kind === 'http'
    ? { url: action.transport.url, ...(action.headerNames.length ? { headers: blank(action.headerNames) } : {}) }
    : { command: action.transport.command, ...(action.transport.args.length ? { args: action.transport.args } : {}), ...(action.envNames.length ? { env: blank(action.envNames) } : {}) };
  const query = new URLSearchParams({ name: action.name, config: encodeConfigText(JSON.stringify(config)) });
  if (action.droppedValues) query.set('dropped', '1');
  return `lair://mcp/add?${query.toString()}`;
}

/**
 * Parse links using the caller's engine IDs. Require the lair: scheme and a supported host such as session or new.
 * Reject user info, ports and duplicate parameter names. Ignore unknown parameters.
 */
export function parseLairLink(raw: string, engines: readonly string[]): LairLinkResult {
  if (typeof raw !== 'string' || raw.length > LAIR_LINK_MAX_CHARS) return { ok: false, reason: 'too-long' };
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return { ok: false, reason: 'bad-url' }; }
  if (url.protocol !== 'lair:') return { ok: false, reason: 'bad-scheme' };
  if (url.username || url.password) return { ok: false, reason: 'user-info' };
  if (url.port) return { ok: false, reason: 'port' };
  const host = url.hostname.toLowerCase();
  if (host !== 'session' && host !== 'new' && host !== 'mcp') return { ok: false, reason: 'bad-host' };
  const params = new Map<string, string>();
  for (const [name, value] of url.searchParams) {
    if (params.has(name)) return { ok: false, reason: 'duplicate-param' };
    params.set(name, value);
  }
  if (host === 'mcp') {
    if (url.pathname !== '/add' && url.pathname !== '/add/') return { ok: false, reason: 'bad-path' };
    const name = stripUnsafeText(params.get('name') ?? '').trim();
    const encoded = params.get('config');
    if (name.length < 1 || name.length > MCP_NAME_MAX_CHARS || encoded === undefined) return { ok: false, reason: 'bad-config' };
    const text = decodeConfigText(encoded);
    let json: unknown;
    try { json = text === null ? null : JSON.parse(text); } catch { return { ok: false, reason: 'bad-config' }; }
    const action = parseMcpConfig(json, name, params.get('dropped') === '1');
    if (!action) return { ok: false, reason: 'bad-config' };
    // Reject oversized normalized links up front so every accepted link parses back to the same action.
    const normalized = normalizeMcpAdd(action);
    return normalized.length > LAIR_LINK_MAX_CHARS ? { ok: false, reason: 'too-long' } : { ok: true, action, normalized };
  }
  if (host === 'session') {
    const match = /^\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) return { ok: false, reason: 'bad-path' };
    let sessionId: string;
    try { sessionId = decodeURIComponent(match[1]!); } catch { return { ok: false, reason: 'bad-session' }; }
    if (!CLI_SESSION_ID_PATTERN.test(sessionId)) return { ok: false, reason: 'bad-session' };
    return { ok: true, action: { kind: 'open-session', sessionId }, normalized: `lair://session/${encodeURIComponent(sessionId)}` };
  }
  if (url.pathname !== '' && url.pathname !== '/') return { ok: false, reason: 'bad-path' };
  const action: Extract<LairLinkAction, { kind: 'prefill-new' }> = { kind: 'prefill-new' };
  const folder = params.get('folder');
  if (folder) action.folder = folder.slice(0, FOLDER_MAX_CHARS);
  const prompt = stripUnsafeText(params.get('prompt') ?? '').slice(0, LAIR_LINK_PROMPT_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  if (prompt.trim()) action.prompt = prompt;
  const engine = params.get('engine');
  if (engine !== undefined && engine !== '') {
    if (!engines.includes(engine)) return { ok: false, reason: 'bad-engine' };
    action.engine = engine;
  }
  const query = new URLSearchParams();
  if (action.folder) query.set('folder', action.folder);
  if (action.prompt) query.set('prompt', action.prompt);
  if (action.engine) query.set('engine', action.engine);
  const text = query.toString();
  return { ok: true, action, normalized: text ? `lair://new?${text}` : 'lair://new' };
}
