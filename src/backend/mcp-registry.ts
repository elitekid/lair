// Rules for the app's MCP connection registry.
// Handle stored data, validation, summaries, tool policy, conflicts and import candidates here. service.ts manages live relays and approvals.
// Configuration here never contains secret values. Secret fields have secret:true without value.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type {
  McpAuthRecord, McpAuthSummary, McpEngineSet, McpField, McpOAuthConfig, McpImportCandidate, McpImportCandidates, McpPolicy, McpScope, McpServerConfig, McpServerInput, McpServerSummary,
  McpSource, McpToolInfo, McpToolRule, McpTransport,
} from '../shared/contracts';
import { MCP_SOURCES, type McpImportReconnect } from '../shared/mcp-types';
import { MCP_ENGINE_IDS } from '../shared/mcp-engines';
import { isPublicEngine } from '../logic/engines';
import type { McpDefaultPolicy } from '../shared/mcp-types';
import { readMcpDefaultPolicy } from './mcp-default-policy';
import { readMcpSourceFiles, readSourceEntry, type McpSourceEntryResult } from './mcp-import-sources';
import { locateCodex } from './engine-locate';
import { withEngineFolders } from './engine-path';
import { MCP_PRESETS } from '../shared/mcp-presets';
import { ENV_NAME, FORBIDDEN_HEADERS, HEADER_NAME, MAX_MCP_SERVERS } from '../shared/mcp-field-rules';
import { toolFingerprint } from './mcp-client';
import { isWireText, wire, WireError, wireLocal, type WireText } from '../shared/i18n/wire';

export { MAX_MCP_SERVERS } from '../shared/mcp-field-rules';
const MAX_LABEL = 40;
const MAX_SLUG = 24;
const MAX_LINES = 32;
const MAX_PLAIN_VALUE = 8 * 1024;
const MAX_TOOL_RULES = 500;
const MAX_TOOL_NAME = 128;
const SLUG = /^[a-z0-9_]{1,24}$/;
const POLICIES: readonly McpPolicy[] = ['allow', 'ask', 'deny'];
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const DUPLICATE_NOTE = '원래 설정에도 있어 두 번 붙을 수 있어.';

/** User-facing validation messages, including legacy connection and log fallbacks and wire text. */
export interface McpProblem { text: string; i18n: WireText }
const bad = (text: string, i18n: WireText): McpProblem => ({ text, i18n });

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function text(value: unknown): string | undefined { return typeof value === 'string' ? value : undefined; }
function policy(value: unknown): McpPolicy | undefined { return POLICIES.includes(value as McpPolicy) ? value as McpPolicy : undefined; }

/** Secret key names match the main process secure store. */
export function mcpSecretKey(serverId: string, kind: 'env' | 'header', name: string): string { return `${serverId}/${kind}/${name}`; }

/** OAuth secret keys match the main process secure store. token and client use single-line JSON and client-secret uses the user value. */
export type McpOAuthSecretPart = 'token' | 'client' | 'client-secret';
export function mcpOAuthSecretKey(serverId: string, part: McpOAuthSecretPart): string { return `${serverId}/oauth/${part}`; }

/** All secret field keys for a server. */
export function mcpSecretKeysOf(server: Pick<McpServerConfig, 'id' | 'env' | 'headers'>): string[] {
  return [
    ...server.env.filter(item => item.secret).map(item => mcpSecretKey(server.id, 'env', item.name)),
    ...server.headers.filter(item => item.secret).map(item => mcpSecretKey(server.id, 'header', item.name)),
  ];
}

// ---- Reading stored data ----

/** Missing keys default to false without migration so new engines stay off for existing servers. With kept, preserve omitted values for engines hidden in release builds on save. */
function readEngines(value: unknown, kept?: McpEngineSet): McpEngineSet {
  const item = record(value) ? value : {};
  const engines = {} as McpEngineSet;
  for (const key of MCP_ENGINE_IDS) engines[key] = kept && !isPublicEngine(key) && !(key in item) ? kept[key] : item[key] === true;
  return engines;
}

function readScope(value: unknown): McpScope | undefined {
  if (!record(value)) return undefined;
  if (value.kind === 'all') return { kind: 'all' };
  return value.kind === 'project' && typeof value.projectId === 'string' && value.projectId.length > 0 && value.projectId.length <= 128
    ? { kind: 'project', projectId: value.projectId } : undefined;
}

function readTransport(value: unknown): McpTransport | undefined {
  if (!record(value)) return undefined;
  if (value.kind === 'http') return typeof value.url === 'string' && !urlProblem(value.url) ? { kind: 'http', url: value.url } : undefined;
  if (value.kind !== 'stdio' || typeof value.command !== 'string' || !value.command || value.command.length > 1024 || CONTROL.test(value.command)) return undefined;
  const args = Array.isArray(value.args) ? value.args : [];
  if (args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\u0000'))) return undefined;
  const cwd = typeof value.cwd === 'string' && value.cwd && value.cwd.length <= 4096 && !CONTROL.test(value.cwd) ? value.cwd : undefined;
  return { kind: 'stdio', command: value.command, args: args as string[], ...(cwd ? { cwd } : {}) };
}

function readFields(value: unknown, header: boolean): McpField[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LINES) return undefined;
  const seen = new Set<string>();
  const out: McpField[] = [];
  for (const item of value) {
    if (!record(item) || typeof item.name !== 'string' || typeof item.secret !== 'boolean') return undefined;
    if (fieldNameProblem(item.name, header)) return undefined;
    const key = header ? item.name.toLowerCase() : item.name;
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (item.secret) { out.push({ name: item.name, secret: true }); continue; }
    const plain = typeof item.value === 'string' ? item.value : '';
    if (plain.length > MAX_PLAIN_VALUE || plain.includes('\u0000') || (header && /[\r\n]/.test(plain))) return undefined;
    out.push({ name: item.name, value: plain, secret: false });
  }
  return out;
}

function readToolInfo(value: unknown): McpToolInfo | undefined {
  if (!record(value) || typeof value.name !== 'string' || !value.name || value.name.length > MAX_TOOL_NAME || typeof value.fingerprint !== 'string') return undefined;
  return { name: value.name, fingerprint: value.fingerprint.slice(0, 64),
    ...(typeof value.title === 'string' ? { title: value.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    ...(typeof value.description === 'string' ? { description: value.description.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    ...(typeof value.readOnly === 'boolean' ? { readOnly: value.readOnly } : {}),
    ...(typeof value.destructive === 'boolean' ? { destructive: value.destructive } : {}) };
}

function readCheck(value: unknown): McpServerConfig['lastCheck'] {
  if (!record(value) || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at)) || typeof value.ok !== 'boolean') return undefined;
  if (value.stage !== 'start' && value.stage !== 'connect' && value.stage !== 'list') return undefined;
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) return undefined;
  const tools: McpToolInfo[] = [];
  if (Array.isArray(value.tools)) {
    const end = Math.min(value.tools.length, 500);
    for (let i = 0; i < end; i++) {
      const tool = readToolInfo(value.tools[i]);
      if (tool) tools.push(tool);
    }
  }
  return { at: value.at, ok: value.ok, stage: value.stage, revision: value.revision, tools,
    ...(typeof value.message === 'string' ? { message: value.message.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    ...(typeof value.message === 'string' && isWireText(value.messageI18n) ? { messageI18n: value.messageI18n } : {}) };
}

const RECONNECT_VALUES: readonly McpImportReconnect[] = ['oauth', 'input', 'env-file', 'variable', 'command-variable', 'file-ref', 'helper'];

function readSource(value: unknown): McpSource | undefined {
  if (!record(value) || typeof value.name !== 'string' || !value.name || value.name.length > 200) return undefined;
  if (typeof value.kind !== 'string' || !Object.hasOwn(MCP_SOURCES, value.kind)) return undefined;
  const reconnect = Array.isArray(value.reconnect) ? RECONNECT_VALUES.filter(item => (value.reconnect as unknown[]).includes(item)) : [];
  return { kind: value.kind as McpSource['kind'], name: value.name, ...(typeof value.path === 'string' && value.path.length <= 4096 ? { path: value.path } : {}),
    ...(reconnect.length ? { reconnect } : {}) };
}

function readRules(value: unknown): Record<string, McpToolRule> {
  if (!record(value)) return {};
  const out: Record<string, McpToolRule> = {};
  const names = Object.keys(value);
  const end = Math.min(names.length, MAX_TOOL_RULES);
  for (let i = 0; i < end; i++) {
    const name = names[i]!;
    const rule = value[name];
    if (!name || name.length > MAX_TOOL_NAME || !record(rule)) continue;
    const chosen = policy(rule.policy);
    if (!chosen) continue;
    out[name] = { policy: chosen, ...(typeof rule.fingerprint === 'string' && rule.fingerprint.length <= 64 ? { fingerprint: rule.fingerprint } : {}) };
  }
  return out;
}

const PRINTABLE = /^[\x21-\x7e]+$/;

/** Validate one auth field. Reject secret fields (hasClientSecret) and throw a user-facing Error on invalid input. */
function authOf(value: unknown): McpOAuthConfig {
  if (!record(value)) throw new WireError(wire('wireMcp.oauth.badShape'), 'OAuth 설정 모양이 올바르지 않아.');
  const out: McpOAuthConfig = {};
  if (value.clientId !== undefined) {
    if (typeof value.clientId !== 'string' || value.clientId.length < 1 || value.clientId.length > 256 || !PRINTABLE.test(value.clientId)) throw new WireError(wire('wireMcp.oauth.clientId'), '클라이언트 ID 는 공백 없는 1~256자여야 해.');
    out.clientId = value.clientId;
  }
  if (value.scopes !== undefined) {
    if (!Array.isArray(value.scopes) || value.scopes.length > 50 || value.scopes.some(item => typeof item !== 'string' || !item || item.length > 200 || /\s/.test(item) || CONTROL.test(item))) throw new WireError(wire('wireMcp.oauth.scopes'), 'scope 는 공백 없는 200자 이하 글 50개까지야.');
    out.scopes = value.scopes as string[];
  }
  if (value.redirectHost !== undefined) {
    if (value.redirectHost !== '127.0.0.1' && value.redirectHost !== 'localhost') throw new WireError(wire('wireMcp.oauth.redirectHost'), '리다이렉트 호스트는 127.0.0.1 이나 localhost 여야 해.');
    out.redirectHost = value.redirectHost;
  }
  if (value.preset !== undefined) {
    const preset = MCP_PRESETS.find(item => item.id === value.preset);
    if (!preset) throw new WireError(wire('wireMcp.oauth.preset'), '알 수 없는 앱 연결 프리셋이야.');
    out.preset = preset.id;
  }
  if (value.authServer !== undefined) {
    let ok = false;
    try { ok = typeof value.authServer === 'string' && value.authServer.length <= 2048 && !CONTROL.test(value.authServer) && new URL(value.authServer).protocol === 'https:'; } catch { ok = false; }
    if (!ok) throw new WireError(wire('wireMcp.oauth.authServer'), '인가 서버 주소는 https 주소여야 해.');
    out.authServer = value.authServer as string;
  }
  return out;
}

function readAuth(value: unknown): McpOAuthConfig | undefined {
  try { return authOf(value); } catch { return undefined; }
}

/** For fixed messages saved before messageI18n, attach localized text only on exact matches at read time. Leave storage unchanged. */
const LEGACY_AUTH_MESSAGES: Record<string, WireText> = {
  '로그인이 풀렸어. 다시 로그인해 줘': wire('wireWork.mcp.auth.loginLost'),
  '로그인이 풀렸어. 설정 MCP 연결에서 다시 로그인해 줘': wire('wireWork.mcp.auth.loginLost'),
  '권한이 더 필요해. 다시 로그인해 줘': wire('wireWork.mcp.auth.scopeNeeded'),
  '로그아웃했어': wire('wireWork.mcp.auth.loggedOut'),
};

function readAuthRecord(value: unknown): McpAuthRecord | undefined {
  if (!record(value) || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at)) || typeof value.ok !== 'boolean') return undefined;
  const list = (items: unknown): string[] | undefined => Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 200).slice(0, 50) : undefined;
  const scopes = list(value.scopes);
  const needScopes = list(value.needScopes);
  return { at: value.at, ok: value.ok,
    ...(typeof value.message === 'string' ? { message: value.message.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}),
    ...(typeof value.message === 'string' ? (isWireText(value.messageI18n) ? { messageI18n: value.messageI18n }
      : Object.hasOwn(LEGACY_AUTH_MESSAGES, value.message) ? { messageI18n: { ...LEGACY_AUTH_MESSAGES[value.message] } } : {}) : {}),
    ...(typeof value.issuer === 'string' ? { issuer: value.issuer.slice(0, 2048) } : {}),
    ...(scopes?.length ? { scopes } : {}),
    ...(typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) ? { expiresAt: value.expiresAt } : {}),
    ...(needScopes?.length ? { needScopes } : {}) };
}

/** Load up to 32 entries, dropping invalid entries and later duplicate names or slugs. */
export function readMcpServers(value: unknown): McpServerConfig[] {
  if (!Array.isArray(value)) return [];
  const out: McpServerConfig[] = [];
  for (const item of value) {
    if (out.length >= MAX_MCP_SERVERS) break;
    if (!record(item) || typeof item.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(item.id)) continue;
    if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > MAX_LABEL || CONTROL.test(item.label)) continue;
    if (typeof item.slug !== 'string' || slugProblem(item.slug)) continue;
    const transport = readTransport(item.transport);
    const env = readFields(item.env, false);
    const headers = readFields(item.headers, true);
    const scope = readScope(item.scope);
    if (!transport || !env || !headers || !scope) continue;
    if (out.some(other => other.id === item.id || other.slug === item.slug || other.label === item.label)) continue;
    const revision = typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1 ? item.revision : 1;
    const check = readCheck(item.lastCheck);
    const source = readSource(item.source);
    const auth = transport.kind === 'http' ? readAuth(item.auth) : undefined;
    const lastAuth = auth ? readAuthRecord(item.lastAuth) : undefined;
    const authGen = typeof item.authGen === 'number' && Number.isSafeInteger(item.authGen) && item.authGen > 0 ? item.authGen : undefined;
    out.push({ id: item.id, label: item.label, slug: item.slug, enabled: item.enabled === true, revision, transport, env, headers, scope,
      engines: readEngines(item.engines), defaultPolicy: readMcpDefaultPolicy(item.defaultPolicy) ?? 'ask', tools: readRules(item.tools),
      ...(check ? { lastCheck: check } : {}), ...(source ? { source } : {}),
      ...(auth ? { auth } : {}), ...(authGen ? { authGen } : {}), ...(lastAuth ? { lastAuth } : {}), ...(item.confirmWrites === true ? { confirmWrites: true as const } : {}),
      ...(item.engineApplied === true ? { engineApplied: true as const } : {}) });
  }
  return out;
}

// ---- Input validation ----

function slugProblem(slug: string): McpProblem | undefined {
  if (!SLUG.test(slug)) return bad('엔진에 보이는 이름은 영문 소문자·숫자·밑줄 24자까지야.', wire('wireMcp.slug.format'));
  if (slug.includes('__')) return bad('엔진에 보이는 이름에는 밑줄 두 개를 쓸 수 없어.', wire('wireMcp.slug.doubleUnderscore'));
  // The engine parses lair_<slug>__<tool> with /^lair_([a-z0-9_]+?)__/. Leading or trailing underscores can shift the boundary.
  if (slug.startsWith('_') || slug.endsWith('_')) return bad('엔진에 보이는 이름은 밑줄로 시작하거나 끝날 수 없어.', wire('wireMcp.slug.edgeUnderscore'));
  if (slug === 'app') return bad("엔진에 보이는 이름 'app' 은 앱이 쓰고 있어.", wire('wireMcp.slug.reserved'));
  return undefined;
}

function fieldNameProblem(name: string, header: boolean): McpProblem | undefined {
  if (header) {
    if (!HEADER_NAME.test(name)) return bad(`헤더 이름 "${name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')}" 을 쓸 수 없어.`, wire('wireMcp.field.badHeaderName', { name: name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') }));
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) return bad(`헤더 ${name} 은 앱이 직접 정해서 넣을 수 없어.`, wire('wireMcp.field.forbiddenHeader', { name }));
    return undefined;
  }
  return ENV_NAME.test(name) ? undefined : bad(`환경 변수 이름 "${name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '')}" 을 쓸 수 없어.`, wire('wireMcp.field.badEnvName', { name: name.slice(0, 40).replace(/[\uD800-\uDBFF]$/, '') }));
}

function urlProblem(raw: string): McpProblem | undefined {
  if (!raw || raw.length > 2048 || CONTROL.test(raw)) return bad('주소는 2048자 안의 http 또는 https 주소여야 해.', wire('wireMcp.url.length'));
  let url: URL;
  try { url = new URL(raw); } catch { return bad('주소 모양이 올바르지 않아.', wire('wireMcp.url.shape')); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return bad('주소는 http 또는 https 로 시작해야 해.', wire('wireMcp.url.scheme'));
  if (url.username || url.password || raw.includes('?') || raw.includes('#')) return bad('주소에 인증 값·물음표 뒤 값은 넣지 않아. 헤더 칸에 넣어 줘.', wire('wireMcp.url.credentials'));
  return undefined;
}

export interface McpInputContext {
  /** Currently stored list. */
  servers: readonly McpServerConfig[];
  /** Whether the project has an ID. */
  projectExists(projectId: string): boolean;
}

export interface PreparedServer { server: McpServerConfig; created: boolean }

function labelSlug(label: string): string {
  const base = label.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, MAX_SLUG).replace(/_+$/g, '');
  return base && !slugProblem(base) ? base : `s${randomBytes(4).toString('hex')}`;
}

/** Derive the slug from label on creation, adding a random suffix on collision. */
export function makeSlug(label: string, taken: ReadonlySet<string>): string {
  let slug = labelSlug(label);
  while (taken.has(slug)) slug = `${slug.slice(0, MAX_SLUG - 7)}_${randomBytes(3).toString('hex')}`.replace(/^_+/, 's');
  return slug;
}

function fieldsOf(items: McpServerInput['env'], header: boolean): McpField[] {
  if (!Array.isArray(items)) throw new WireError(wire('wireMcp.save.fieldShape'), '입력 칸 모양이 올바르지 않아.');
  if (items.length > MAX_LINES) throw new WireError(header ? wire('wireMcp.save.tooManyHeaders', { max: MAX_LINES }) : wire('wireMcp.save.tooManyEnv', { max: MAX_LINES }),`${header ? '헤더' : '환경 변수'}는 ${MAX_LINES}줄까지야.`);
  const seen = new Set<string>();
  return items.map(item => {
    if (!record(item) || typeof item.name !== 'string' || typeof item.secret !== 'boolean') throw new WireError(wire('wireMcp.save.fieldShape'), '입력 칸 모양이 올바르지 않아.');
    const name = item.name.trim();
    const problem = fieldNameProblem(name, header);
    if (problem) throw new WireError(problem.i18n, problem.text);
    const key = header ? name.toLowerCase() : name;
    if (seen.has(key)) throw new WireError(header ? wire('wireMcp.save.dupHeader', { name }) : wire('wireMcp.save.dupEnv', { name }),`${header ? '헤더' : '환경 변수'} 이름 ${name} 이 겹쳐.`);
    seen.add(key);
    if (item.secret) return { name, secret: true };
    const value = typeof item.value === 'string' ? item.value : '';
    if (value.length > MAX_PLAIN_VALUE) throw new WireError(wire('wireMcp.save.valueTooLong', { name }), `${name} 값은 비밀이 아닐 때 8KB 까지야.`);
    if (value.includes('\u0000') || (header && /[\r\n]/.test(value))) throw new WireError(wire('wireMcp.save.valueBadChar', { name }), `${name} 값에 쓸 수 없는 글자가 있어.`);
    return { name, value, secret: false };
  });
}

function transportOf(value: McpServerInput['transport']): McpTransport {
  if (!record(value)) throw new WireError(wire('wireMcp.save.transportKind'), '연결 종류가 올바르지 않아.');
  if (value.kind === 'http') {
    const url = typeof value.url === 'string' ? value.url.trim() : '';
    const problem = urlProblem(url);
    if (problem) throw new WireError(problem.i18n, problem.text);
    return { kind: 'http', url };
  }
  if (value.kind !== 'stdio') throw new WireError(wire('wireMcp.save.transportKind'), '연결 종류가 올바르지 않아.');
  const command = typeof value.command === 'string' ? value.command.trim() : '';
  if (!command || command.length > 1024 || CONTROL.test(command)) throw new WireError(wire('wireMcp.save.commandLength'), '명령은 1~1024자여야 해.');
  const args = Array.isArray(value.args) ? value.args : [];
  if (args.length > 64) throw new WireError(wire('wireMcp.save.argCount'), '명령 인자는 64개까지야.');
  if (args.some(arg => typeof arg !== 'string' || arg.length > 4096 || arg.includes('\u0000'))) throw new WireError(wire('wireMcp.save.argLength'), '명령 인자는 각각 4096자까지야.');
  const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : '';
  if (cwd) {
    let folder = false;
    try { folder = isAbsolute(cwd) && statSync(cwd).isDirectory(); } catch { folder = false; }
    if (!folder) throw new WireError(wire('wireMcp.save.cwdNotFolder'), '작업 폴더는 이 컴퓨터에 있는 절대 경로 폴더여야 해.');
  }
  return { kind: 'stdio', command, args: args as string[], ...(cwd ? { cwd } : {}) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Validate and normalize a save request for storage. Throw a user-facing Error on invalid input. Callers check conflicts separately. */
export function prepareMcpServer(input: McpServerInput, context: McpInputContext, newId: () => string): PreparedServer {
  if (!record(input)) throw new WireError(wire('wireMcp.save.invalid'), '저장할 값이 올바르지 않아.');
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label || label.length > MAX_LABEL || CONTROL.test(label)) throw new WireError(wire('wireMcp.save.labelLength', { max: MAX_LABEL }), `이름은 1~${MAX_LABEL}자여야 해.`);
  const existing = typeof input.id === 'string' ? context.servers.find(item => item.id === input.id) : undefined;
  // An unknown id identifies a UI-created server (UUID only). Saving that id again updates the same server.
  if (input.id !== undefined && !existing && !(typeof input.id === 'string' && UUID.test(input.id))) throw new WireError(wire('wireMcp.save.serverNotFound'), '이 MCP 서버를 찾지 못했어.');
  if (!existing && context.servers.length >= MAX_MCP_SERVERS) throw new WireError(wire('wireMcp.save.serverLimit', { max: MAX_MCP_SERVERS }), `MCP 서버는 ${MAX_MCP_SERVERS}개까지 둘 수 있어.`);
  if (context.servers.some(item => item.label === label && item.id !== existing?.id)) throw new WireError(wire('wireMcp.save.labelTaken'), '같은 이름의 MCP 서버가 이미 있어.');
  const transport = transportOf(input.transport);
  const env = fieldsOf(input.env, false);
  const headers = fieldsOf(input.headers, true);
  if (transport.kind === 'http' && env.length) throw new WireError(wire('wireMcp.save.envOnHttp'), '주소로 연결하는 서버에는 환경 변수를 쓰지 않아.');
  if (transport.kind === 'stdio' && headers.length) throw new WireError(wire('wireMcp.save.headersOnStdio'), '명령으로 띄우는 서버에는 헤더를 쓰지 않아.');
  const scope = readScope(input.scope);
  if (!scope) throw new WireError(wire('wireMcp.save.scopeInvalid'), '범위가 올바르지 않아.');
  if (scope.kind === 'project' && !context.projectExists(scope.projectId)) throw new WireError(wire('wireMcp.save.projectMissing'), '범위로 고른 프로젝트를 찾지 못했어.');
  const defaultPolicy = readMcpDefaultPolicy(input.defaultPolicy);
  if (!defaultPolicy) throw new WireError(wire('wireMcp.save.policyInvalid'), '기본 정책이 올바르지 않아.');
  const engines = readEngines(input.engines, existing?.engines);
  let slug = existing?.slug;
  if (!slug) {
    const wanted = typeof input.slug === 'string' && input.slug ? input.slug : undefined;
    if (wanted) {
      const problem = slugProblem(wanted);
      if (problem) throw new WireError(problem.i18n, problem.text);
      if (context.servers.some(item => item.slug === wanted)) throw new WireError(wire('wireMcp.save.slugTaken'), '같은 엔진 이름의 MCP 서버가 이미 있어.');
      slug = wanted;
    } else slug = makeSlug(label, new Set(context.servers.map(item => item.slug)));
  }
  let auth: McpOAuthConfig | undefined = existing?.auth;
  if (input.auth === null) auth = undefined;
  else if (input.auth !== undefined) {
    if (transport.kind !== 'http') throw new WireError(wire('wireMcp.save.oauthHttpOnly'), 'OAuth 로그인은 주소로 연결하는 서버에서만 쓸 수 있어.');
    auth = authOf(input.auth);
  }
  if (auth && transport.kind !== 'http') auth = undefined;
  if (auth && headers.some(item => item.name.toLowerCase() === 'authorization')) throw new WireError(wire('wireMcp.save.oauthAuthHeader'), 'OAuth 로그인을 쓰는 서버는 Authorization 헤더를 따로 넣지 않아.');
  const confirmWrites = input.confirmWrites === undefined ? existing?.confirmWrites === true : input.confirmWrites === true;
  const urlOf = (item: McpTransport | undefined) => item?.kind === 'http' ? item.url : undefined;
  const authKey = (item: McpOAuthConfig | undefined) => JSON.stringify(item ? [item.clientId ?? null, item.redirectHost ?? null, item.authServer ?? null] : null);
  const bumped = !!existing && (urlOf(existing.transport) !== urlOf(transport) || authKey(existing.auth) !== authKey(auth));
  const authGen = (existing?.authGen ?? 0) + (bumped ? 1 : 0);
  const keepLast = existing?.lastAuth && auth && !bumped ? existing.lastAuth : undefined;
  const server: McpServerConfig = { id: existing?.id ?? (typeof input.id === 'string' ? input.id : newId()), label, slug, enabled: input.enabled === true, revision: 1, transport, env, headers, scope, engines, defaultPolicy,
    tools: existing?.tools ?? {}, ...(existing?.lastCheck ? { lastCheck: existing.lastCheck } : {}), ...(existing?.source ? { source: existing.source } : {}),
    ...(auth ? { auth } : {}), ...(authGen ? { authGen } : {}), ...(keepLast ? { lastAuth: keepLast } : {}), ...(confirmWrites ? { confirmWrites: true as const } : {}),
    ...(existing?.engineApplied || MCP_ENGINE_IDS.some(key => engines[key]) ? { engineApplied: true as const } : {}) };
  if (existing) server.revision = existing.revision + (launchSignature(existing) === launchSignature(server) ? 0 : 1);
  return { server, created: !existing };
}

/** Changes to this execution signature increment revision. For secrets include only names and secret flags because values are unavailable. Exclude auth, confirmWrites, lastAuth and authGen. */
function launchSignature(server: McpServerConfig): string {
  const fields = (items: McpField[]) => items.map(item => [item.name, item.secret, item.secret ? null : item.value ?? '']);
  return JSON.stringify([server.transport, fields(server.env), fields(server.headers)]);
}

// ---- Summaries ----

export interface McpSummaryContext {
  projectName(projectId: string): string | undefined;
  hasSecret(key: string): boolean;
  claudeUserMcp: boolean;
  codexUserMcp: boolean;
  /** Whether the OAuth server has a token matching the current authGen and URL. */
  hasValidToken?(server: McpServerConfig): boolean;
  /** Whether sign-in is in progress. */
  signingIn?(serverId: string): boolean;
}

function authSummary(server: McpServerConfig, context: McpSummaryContext): McpAuthSummary | undefined {
  if (!server.auth) return undefined;
  const last = server.lastAuth;
  const valid = context.hasValidToken?.(server) === true;
  const needs: McpAuthSummary['state'] = context.signingIn?.(server.id) ? 'signing-in' : valid ? (last && !last.ok ? 'needs-login' : 'signed-in') : 'signed-out';
  let issuerHost: string | undefined;
  try { issuerHost = last?.issuer ? new URL(last.issuer).host : undefined; } catch { issuerHost = undefined; }
  return { state: needs, ...(issuerHost ? { issuerHost } : {}), ...(last?.expiresAt && needs === 'signed-in' ? { expiresAt: last.expiresAt } : {}),
    ...(last?.message ? { message: last.message } : {}), ...(last?.message && last.messageI18n ? { messageI18n: last.messageI18n } : {}), ...(last?.needScopes?.length ? { needScopes: last.needScopes } : {}), ...(last ? { at: last.at } : {}) };
}

export function summarizeMcpServer(server: McpServerConfig, context: McpSummaryContext): McpServerSummary {
  const needsSecret = server.env.some(item => item.secret && !context.hasSecret(mcpSecretKey(server.id, 'env', item.name)))
    || server.headers.some(item => item.secret && !context.hasSecret(mcpSecretKey(server.id, 'header', item.name)));
  const source = server.source;
  let twice = false;
  if (source?.kind === 'codex-user') twice = server.engines.codex && context.codexUserMcp;
  else if (source?.kind === 'claude-user') twice = server.engines.claude && context.claudeUserMcp;
  else if (source?.kind === 'claude-project') twice = server.engines.claude;
  const scopeLabel = server.scope.kind === 'project' ? context.projectName(server.scope.projectId) : undefined;
  const auth = authSummary(server, context);
  // For HTTP entries saved without auth, include a matching app connection preset ID so the UI can offer sign-in setup. Match here because summaries omit URLs.
  const transport = server.transport;
  const urlPreset = !server.auth && transport.kind === 'http' ? MCP_PRESETS.find(item => item.url === transport.url)?.id : undefined;
  return { id: server.id, label: server.label, slug: server.slug, enabled: server.enabled, revision: server.revision,
    transportKind: server.transport.kind, scope: server.scope, ...(scopeLabel ? { scopeLabel } : {}), engines: server.engines,
    defaultPolicy: server.defaultPolicy, tools: server.tools, ...(server.lastCheck ? { lastCheck: server.lastCheck } : {}), needsSecret,
    ...(source ? { source } : {}), ...(twice ? { duplicateNote: DUPLICATE_NOTE, duplicateNoteI18n: wire('wireMcp.note.duplicate') } : {}),
    ...(auth ? { auth } : {}), ...(server.auth?.preset ? { preset: server.auth.preset } : urlPreset ? { preset: urlPreset } : {}), ...(server.confirmWrites ? { confirmWrites: true as const } : {}) };
}

/** 'mcp-get' response. Report only whether secret fields are stored, omitting values. */
export function mcpConfigView(server: McpServerConfig, hasSecret: (key: string) => boolean): McpServerConfig {
  return { ...server, ...(server.auth ? { auth: { ...server.auth, hasClientSecret: hasSecret(mcpOAuthSecretKey(server.id, 'client-secret')) } } : {}), env: server.env.map(item => item.secret ? { ...item, hasSecret: hasSecret(mcpSecretKey(server.id, 'env', item.name)) } : item),
    headers: server.headers.map(item => item.secret ? { ...item, hasSecret: hasSecret(mcpSecretKey(server.id, 'header', item.name)) } : item) };
}

// ---- Tool policy ----

export type McpVerdict = 'allow' | 'ask' | 'deny' | 'hidden';
export interface McpJudgement { verdict: McpVerdict; /** Tool definition changed since approval. */ changed?: true; /** confirmWrites requires a prompt even in allow-all conversations. */ writeConfirm?: true; fingerprint: string; name: string }

/**
 * Evaluate each original tool in order of denial or hiding, fingerprint-matched individual approval, write confirmation, then server defaults and tool rules.
 * A deny default hides tools without individual rules. Request write confirmation for tools lacking both readOnly and an allow rule.
 */
export function judgeMcpTool(server: Pick<McpServerConfig, 'tools' | 'defaultPolicy'> & { confirmWrites?: true }, toolRaw: RecordValue): McpJudgement {
  const name = typeof toolRaw.name === 'string' ? toolRaw.name : '';
  const fingerprint = toolFingerprint(toolRaw);
  const rule = Object.prototype.hasOwnProperty.call(server.tools, name) ? server.tools[name] : undefined;
  const base = { name, fingerprint };
  if (!name) return { ...base, verdict: 'hidden' };
  if (!rule && server.defaultPolicy === 'deny') return { ...base, verdict: 'hidden' };
  if (rule?.policy === 'deny') return { ...base, verdict: 'deny' };
  if (rule?.policy === 'allow' && rule.fingerprint === fingerprint) return { ...base, verdict: 'allow' };
  const changed = rule?.policy === 'allow' ? { changed: true as const } : {};
  const annotations = record(toolRaw.annotations) ? toolRaw.annotations : undefined;
  if (server.confirmWrites === true && annotations?.readOnlyHint !== true) return { ...base, verdict: 'ask', writeConfirm: true, ...changed };
  if (rule?.policy === 'allow') return { ...base, verdict: 'ask', ...changed };
  if (rule) return { ...base, verdict: 'ask' };
  return { ...base, verdict: server.defaultPolicy };
}

// ---- Conflict checks ----

export function claudeUserFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

function readJson(path: string): unknown {
  try {
    if (!existsSync(path) || statSync(path).size > 16 * 1024 * 1024) return undefined;
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch { return undefined; }
}

function serverTable(value: unknown): RecordValue {
  return record(value) && record(value.mcpServers) ? value.mcpServers : {};
}

/** Claude user mcpServers and project entries. */
function claudeEntries(projectPath: string | undefined): Array<{ kind: 'claude-user' | 'claude-project'; name: string; entry: unknown; path: string }> {
  const file = claudeUserFile();
  const json = readJson(file);
  const out: Array<{ kind: 'claude-user' | 'claude-project'; name: string; entry: unknown; path: string }> = [];
  for (const [name, entry] of Object.entries(serverTable(json))) out.push({ kind: 'claude-user', name, entry, path: file });
  const projects = record(json) && record(json.projects) ? json.projects : {};
  // Check both Windows path separators (\ and /) as in work-checkup because files may differ.
  const slashed = projectPath?.replace(/\\/g, '/');
  const project = projectPath ? (Object.hasOwn(projects, projectPath) ? projects[projectPath] : slashed && Object.hasOwn(projects, slashed) ? projects[slashed] : undefined) : undefined;
  for (const [name, entry] of Object.entries(serverTable(project))) out.push({ kind: 'claude-project', name, entry, path: file });
  return out;
}

function projectMcpEntries(projectPath: string | undefined): Array<{ name: string; entry: unknown; path: string }> {
  if (!projectPath || !isAbsolute(projectPath)) return [];
  const file = join(projectPath, '.mcp.json');
  return Object.entries(serverTable(readJson(file))).map(([name, entry]) => ({ name, entry, path: file }));
}

export function codexHome(): string { return process.env.CODEX_HOME || join(homedir(), '.codex'); }

/** Extract only names from [mcp_servers.<name>] headers in config.toml without reading values. */
export function codexTableNames(text: string): string[] {
  const names = new Set<string>();
  // Isolate header lines and check them with the existing single-line grammar.
  let end = -1;
  for (let at = text.indexOf('[mcp_servers.'); at >= 0; at = text.indexOf('[mcp_servers.', end + 1)) {
    const start = text.lastIndexOf('\n', at) + 1;
    end = text.indexOf('\n', at);
    if (end < 0) end = text.length;
    const line = text.slice(start, end < text.length && text[end - 1] === '\r' ? end - 1 : end);
    const match = /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.[^\]]*)?\]\s*(?:#.*)?$/.exec(line);
    const name = match?.[1] ?? match?.[2] ?? match?.[3];
    if (name) names.add(name);
  }
  return [...names];
}

/** Codex user settings names from config.toml [mcp_servers.<name>] headers only. Never read values. */
function codexConfigNames(): string[] {
  try {
    const file = join(codexHome(), 'config.toml');
    if (!existsSync(file) || statSync(file).size > 4 * 1024 * 1024) return [];
    return codexTableNames(readFileSync(file, 'utf8'));
  } catch { return []; }
}

/** Potential engine-visible name conflicts from Claude user and project settings, project .mcp.json and Codex user settings. */
export function mcpOverlapNames(projectPath: string | undefined): Set<string> {
  return overlapNames(projectPath, claudeEntries(projectPath));
}

function overlapNames(projectPath: string | undefined, claude: readonly { name: string }[]): Set<string> {
  const names = new Set<string>();
  for (const item of claude) names.add(item.name);
  for (const item of projectMcpEntries(projectPath)) names.add(item.name);
  for (const name of codexConfigNames()) names.add(name);
  return names;
}

/** User-facing notice on conflict, otherwise undefined. */
export function mcpOverlapProblem(slug: string, projectPath: string | undefined): McpProblem | undefined {
  const name = `lair_${slug}`;
  return mcpOverlapNames(projectPath).has(name)
    ? bad(`엔진 이름 ${name} 이 다른 MCP 설정에 이미 있어. 그 설정의 이름을 바꾸거나 다른 이름으로 만들어 줘.`, wire('wireMcp.overlap.engineName', { name })) : undefined;
}

// ---- Import candidates ----

export interface McpImportEntry {
  candidate: McpImportCandidate;
  defaultPolicy: McpDefaultPolicy;
  /** Original values excluded from candidate UI. Use empty strings for untransferred fields containing variables or known only by name. */
  env: Record<string, string>;
  headers: Record<string, string>;
  /** Names of fields blanked due to variables, excluding originally empty values. */
  blank: string[];
  auth?: { clientId?: string; scopes?: string[] };
  /** Literal client secret only when clientId exists. Never return it in responses. */
  clientSecret?: string;
}

/** Mix a per-process salt into candidate content fingerprints to prevent key precomputation. */
const STAMP_SALT = randomBytes(16);

const AUTH_STATUS_OAUTH = new Set(['oauth', 'notloggedin']);

/**
 * One `codex mcp list --json` entry. Preserve transport parsing for type, url, command, http_headers, env_http_headers, bearer_token_env_var, env and env_vars.
 * Delegate value variables, login-unknown and origin-off to readSourceEntry. Leave unknown auth_status values unclassified.
 */
function codexListEntry(entry: unknown, name: string): McpSourceEntryResult {
  if (!record(entry) || !record(entry.transport)) return readSourceEntry('codex-user', name, undefined);
  const transport = entry.transport;
  const flags = { defaultPolicy: entry.defaultPolicy, ...(entry.enabled === false ? { enabled: false } : {}) };
  let result: McpSourceEntryResult;
  const emptied: string[] = [];
  if (transport.type === 'streamable_http') {
    const headers: Record<string, unknown> = record(transport.http_headers) ? { ...transport.http_headers } : {};
    if (record(transport.env_http_headers)) for (const header of Object.keys(transport.env_http_headers)) { headers[header] = ''; emptied.push(header); }
    if (text(transport.bearer_token_env_var)) { headers.Authorization = ''; emptied.push('Authorization'); }
    result = readSourceEntry('codex-user', name, { type: 'http', url: transport.url, headers, ...flags });
  } else if (transport.type === 'stdio') {
    const env: Record<string, unknown> = record(transport.env) ? { ...transport.env } : {};
    for (const variable of Array.isArray(transport.env_vars) ? transport.env_vars : []) if (typeof variable === 'string') { env[variable] = ''; emptied.push(variable); }
    result = readSourceEntry('codex-user', name, { type: 'stdio', command: transport.command, args: transport.args, env, cwd: transport.cwd, ...flags });
  } else result = readSourceEntry('codex-user', name, { type: String(transport.type), ...flags });
  const reconnect = new Set(result.reconnect);
  if (text(transport.http_headers_helper) || record(transport.http_headers_helper) || text(entry.http_headers_helper)) reconnect.add('helper');
  const status = text(entry.auth_status)?.toLowerCase().replace(/[^a-z]/g, '');
  if (result.transport?.kind === 'http' && status && AUTH_STATUS_OAUTH.has(status)) {
    reconnect.add('oauth');
    result.auth = result.auth ?? {};
    for (const header of Object.keys(result.headers)) if (header.toLowerCase() === 'authorization') delete result.headers[header];
    result.notes = result.notes.filter(note => note !== 'login-unknown');
  }
  result.reconnect = [...reconnect];
  // Include fields blanked during transfer in blank, excluding removed Authorization.
  result.blank = [...new Set([...result.blank, ...emptied])].filter(item => Object.hasOwn(result.env, item) || Object.hasOwn(result.headers, item));
  return result;
}

function runCodexList(binary: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(binary, ['mcp', 'list', '--json'], { env, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: false }, (error, stdout) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(stdout) as unknown); } catch { reject(new WireError(wire('wireMcp.import.codexListUnreadable'), 'Codex 가 낸 목록을 읽지 못했어.')); }
    });
  });
}

export interface McpImportScanContext {
  servers: readonly McpServerConfig[];
  /** Project folder to scan. Without one, scan only user sources. */
  projectPath?: string;
  /** App data directory for detecting links to sensitive locations. */
  dataDir?: string;
}

/** Use user-provided field values only for candidate fingerprints. Exclude them from responses. */
function stampOf(parts: unknown): string {
  return createHash('sha256').update(STAMP_SALT).update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/** For unavailable imports strip queries, fragments and credentials. On URL parse failure strip through the last @ to cover passwords containing @. */
function shownUrl(raw: string): string {
  const cut = raw.replace(/[?#].*$/s, '');
  try { const url = new URL(cut); return `${url.origin}${url.pathname}`; } catch { /* URL containing variables, for example. */ }
  const at = cut.lastIndexOf('@');
  if (at < 0) return cut;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(cut)?.[0] ?? '';
  return `${scheme}${cut.slice(at + 1)}`;
}

const NO_TRANSPORT: McpTransport = { kind: 'stdio', command: '', args: [] };

/** Keep values only in entries outside the candidates. Read Codex via `codex mcp list --json` with a ten-second timeout. Add one problems line on failure. */
export async function scanMcpImport(context: McpImportScanContext): Promise<{ result: McpImportCandidates; entries: Map<string, McpImportEntry> }> {
  const entries = new Map<string, McpImportEntry>();
  const problems: string[] = [];
  const problemsI18n: WireText[] = [];
  const addProblem = (item: McpProblem) => { problems.push(item.text); problemsI18n.push(item.i18n); };
  const claude = claudeEntries(context.projectPath);
  const overlap = overlapNames(context.projectPath, claude);
  let byTransport: Map<string, McpServerConfig[]> | undefined;
  function matchingServers(transport: McpTransport): McpServerConfig[] | undefined {
    if (!context.servers.length) return undefined;
    if (!byTransport) {
      byTransport = new Map();
      for (const server of context.servers) {
        const signature = JSON.stringify(server.transport);
        const group = byTransport.get(signature);
        if (group) group.push(server);
        else byTransport.set(signature, [server]);
      }
    }
    return byTransport.get(JSON.stringify(transport));
  }
  const add = (source: McpSource, parsed: McpSourceEntryResult) => {
    const transport = parsed.transport ?? NO_TRANSPORT;
    let refused = parsed.refused;
    if (!refused && transport.kind === 'http' && urlProblem(transport.url)) refused = 'url';
    // Show only one reason per unavailable entry. Exclude URL queries and credentials from UI and responses. Fingerprint the original.
    const notes = new Set(refused ? [] : parsed.notes);
    const shown: McpTransport = refused && transport.kind === 'http' ? { kind: 'http', url: shownUrl(transport.url) } : transport;
    const own = (item: McpServerConfig) => item.source?.kind === source.kind && item.source.name === source.name && (item.source.path ?? '') === (source.path ?? '');
    if (parsed.transport && matchingServers(parsed.transport)?.some(item => !own(item))) notes.add('same-server');
    const key = `${source.kind}:${source.path ?? ''}:${source.name}:${stampOf([transport, parsed.env, parsed.headers, parsed.auth ?? null, parsed.clientSecret ?? null, parsed.reconnect, parsed.blank, parsed.defaultPolicy])}`;
    if (entries.has(key)) return;
    const conflicts: McpProblem[] = [];
    const taken = context.servers.some(own);
    const wanted = `lair_${labelSlug(source.name)}`;
    if (overlap.has(wanted)) conflicts.push(bad(`엔진 이름 ${wanted} 이 다른 설정에 있어 가져오면 거절돼.`, wire('wireMcp.import.overlapRefused', { wanted })));
    if (!taken && context.servers.some(item => item.label === source.name.slice(0, MAX_LABEL).replace(/[\uD800-\uDBFF]$/, ''))) conflicts.push(bad('같은 이름이 있어 이름 뒤에 번호를 붙여.', wire('wireMcp.import.labelTaken')));
    const blankNames = parsed.blank;
    entries.set(key, { candidate: { key, source, transport: shown, envNames: Object.keys(parsed.env), headerNames: Object.keys(parsed.headers),
      ...(conflicts.length ? { conflict: conflicts.map(item => item.text).join(' '), conflictI18n: conflicts.map(item => item.i18n) } : {}),
      ...(refused ? { refused } : {}), ...(blankNames.length ? { blankNames } : {}),
      ...(parsed.reconnect.length ? { reconnect: parsed.reconnect } : {}), ...(notes.size ? { notes: [...notes] } : {}), ...(taken ? { imported: true as const } : {}) },
    defaultPolicy: parsed.defaultPolicy, env: parsed.env, headers: parsed.headers, blank: parsed.blank, ...(parsed.auth ? { auth: parsed.auth } : {}), ...(parsed.clientSecret ? { clientSecret: parsed.clientSecret } : {}) });
  };
  for (const item of claude) {
    const source: McpSource = { kind: item.kind, name: item.name, path: item.path };
    add(source, readSourceEntry(item.kind, item.name, item.entry, context.projectPath ? { base: context.projectPath } : {}));
  }
  for (const file of await readMcpSourceFiles({ ...(context.projectPath ? { folder: context.projectPath } : {}), env: process.env, home: homedir(), platform: process.platform,
    ...(context.dataDir ? { dataDir: context.dataDir } : {}) })) {
    if (file.problem === 'sensitive') addProblem(bad(`${file.path}: 민감한 위치를 가리키는 링크라 읽지 않았어.`, wire('wireMcp.import.sourceSensitive', { path: file.path })));
    else if (file.problem) addProblem(bad(`${file.path}: 파일을 읽지 못했어. 너무 크거나 모양이 틀렸거나 권한이 없을 수 있어.`, wire('wireMcp.import.sourceUnreadable', { path: file.path })));
    for (const item of file.entries) {
      add({ kind: file.kind, name: item.name, path: file.path }, readSourceEntry(file.kind, item.name, item.raw, file.base ? { base: file.base } : {}));
    }
  }
  try {
    const choice = await locateCodex();
    if (!choice.binary) addProblem(bad('Codex 를 찾지 못해 Codex 설정은 읽지 못했어.', wire('wireMcp.import.codexMissing')));
    else {
      const list = await runCodexList(choice.binary, withEngineFolders({ ...process.env }, choice.shellFolders ?? []));
      if (!Array.isArray(list)) addProblem(bad('Codex 가 낸 목록 모양이 달라 읽지 못했어.', wire('wireMcp.import.codexListShape')));
      else for (const item of list) {
        const name = record(item) ? text(item.name) : undefined;
        if (!name) continue;
        const source: McpSource = { kind: 'codex-user', name };
        add(source, codexListEntry(item, name));
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0].slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') : 'unknown';
    // Render WireError reasons in both languages and preserve raw system errors.
    const inner = error instanceof WireError ? error.i18n : undefined;
    const args = { reason: wireLocal(inner, reason, 'ko'), reasonEn: wireLocal(inner, reason, 'en') };
    addProblem(bad(`Codex 설정을 읽지 못했어: ${reason}`, wire('wireMcp.import.codexReadFailed', args)));
  }
  return { result: { candidates: [...entries.values()].map(item => item.candidate), problems, problemsI18n }, entries };
}

export function projectOfScope(scope: McpScope): string | undefined { return scope.kind === 'project' ? scope.projectId : undefined; }
