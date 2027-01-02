// Validate connected accounts (API keys, custom endpoints and local models), normalize URLs, prepare engine environments and arguments, redact keys and fetch models.
// Keep keys sent by the main process only in this module's memory.
import { localLimits, linkContext, claudeToolOutputTokens, claudeDeclaredContext, lightBashOutputChars, engineCompactAt, compactPercentOf } from './local-context';
import { createHash } from 'node:crypto';
import type { EngineAccount, EngineId, ProviderConfig, ProviderKind } from '../shared/contracts';
import { LOCAL_PORT_PRODUCTS } from '../shared/local-model-ports';
import { SCREEN_CUT_MARK, SCREEN_EDGE_MARK } from '../shared/app-action-wire';
import { validAccountId } from './accounts';
import type { ProviderMask } from './process-native';
import { modelProcesses } from './engine-model-cache';
import { managedServer } from './local-server-managed';
import { wire, WireError, type WireText } from '../shared/i18n/wire';

export const MAX_PROVIDER_MODELS = 32;
export const MAX_PROVIDER_KEY = 4096;
/** Allowed value lengths for the shared redaction registry (OAuth tokens and MCP secrets). */
const MAX_REDACTED_VALUE = 16 * 1024;
/** Default local endpoint (Ollama) when omitted. Local model connection requests and approval cards use it too. */
export const DEFAULT_LOCAL_URL = 'http://localhost:11434';
/** Ports tried in order for local connections without an endpoint. shared/local-model-ports.ts owns the port-to-product mapping. */
export const LOCAL_SCAN_PORTS: readonly number[] = LOCAL_PORT_PRODUCTS.map(([port]) => port);
/** Maximum endpoint length, also used for input validation. */
export const MAX_PROVIDER_URL = 2048;
const KEY_WAIT_MS = 15_000;
const MODELS_TIMEOUT_MS = 10_000;
const MODELS_MAX_COUNT = 200;
export const REDACTED = '<redacted>';
export const PROVIDER_KEY_ENV = 'LAIR_PROVIDER_KEY';
export const PROVIDER_KEY_WAIT_MESSAGE = '키를 아직 받지 못했어.';
export const PROVIDER_NEEDS_KEY_MESSAGE = '키를 넣어 줘.';
export const PROVIDER_NEEDS_MODEL_MESSAGE = '모델 이름을 넣어 줘.';
export const PROVIDER_SERVER_MESSAGE = '서버 버전은 연결 계정을 쓰지 않아.';
export const PROVIDER_TERMINAL_MESSAGE = '연결 계정은 터미널에서 열지 않아.';
export const PROVIDER_MISSING_MODEL_MESSAGE = '이 계정에 없는 모델이야.';
export const PROVIDER_ADDRESS_MESSAGE = '주소에 인증 값·물음표 뒤 값은 넣지 않아. 키는 키 칸에 넣어 줘.';
/** Localization keys and arguments for the messages above. The service includes them alongside the messages. */
export const PROVIDER_KEY_WAIT_WIRE: WireText = wire('wireEngine.provider.keyWait');
export const PROVIDER_KEY_WAIT_RESTART_WIRE: WireText = wire('wireEngine.provider.keyWaitRestart');
export const PROVIDER_NEEDS_KEY_WIRE: WireText = wire('wireEngine.provider.needsKey');
export const PROVIDER_NEEDS_MODEL_WIRE: WireText = wire('wireEngine.provider.needsModel');
export const PROVIDER_SERVER_WIRE: WireText = wire('wireEngine.provider.serverEdition');
export const PROVIDER_TERMINAL_WIRE: WireText = wire('wireEngine.provider.terminalNotOpen');
export const PROVIDER_MISSING_MODEL_WIRE: WireText = wire('wireEngine.provider.missingModel');
export const PROVIDER_MISSING_MODEL_PICK_WIRE: WireText = wire('wireEngine.provider.missingModelPick');

/** Validation rejection with message error and localization key and arguments in errorI18n. */
export interface ProviderRefusal { error: string; errorI18n: WireText }

/** Connection settings snapshot for one run. Keep keys only in memory. model identifies the model chosen for this run. */
export interface ProviderLink { name: string; config: ProviderConfig; key?: string; model?: string;
  /** Actual local context size in tokens read at request startup. Absent if unknown. */
  context?: number;
  /** Model selected by this request for which context was read. */
  contextModel?: string;
  /** Check only installation and version when no key is available. Do not launch the engine to fetch models. */
  versionOnly?: true }

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** Normalize the URL and strip all trailing slashes. Return a rejection message if unusable. */
export function normalizeProviderUrl(value: unknown): { url: string } | ProviderRefusal {
  return parsedProviderUrl(value, false);
}

function parsedProviderUrl(value: unknown, local: boolean): { url: string } | ProviderRefusal {
  if (typeof value !== 'string') return { error: '주소를 적어 줘.', errorI18n: wire('wireEngine.provider.addressRequired') };
  const raw = value.trim().slice(0, MAX_PROVIDER_URL + 1);
  let fields: string[] = [];
  try {
    const u = new URL(raw);
    fields = [u.protocol, u.username, u.password, u.search, u.hash, u.hostname, u.host, u.pathname];
  } catch { /* The native validator selects the first applicable error. */ }
  const url = modelProcesses().providerUrl(raw, MAX_PROVIDER_URL, fields, local);
  switch (url) {
    case 'chars': return { error: '주소는 공백·제어 문자 없이 2048자 안으로 적어 줘.', errorI18n: wire('wireEngine.provider.addressChars') };
    case 'rejected': return { error: PROVIDER_ADDRESS_MESSAGE, errorI18n: wire('wireEngine.provider.addressRejected') };
    case 'shape': return { error: '주소 모양이 틀렸어. http:// 나 https:// 로 시작해 줘.', errorI18n: wire('wireEngine.provider.addressShape') };
    case 'scheme': return { error: '주소는 http:// 나 https:// 로 시작해야 해.', errorI18n: wire('wireEngine.provider.addressScheme') };
    case 'host': return { error: '주소에 호스트가 없어.', errorI18n: wire('wireEngine.provider.addressNoHost') };
    default: return { url };
  }
}

/** Check the canonical URL again after stripping one local /v1 suffix. */
export function normalizeLocalUrl(value: unknown): { url: string } | ProviderRefusal {
  const parsed = parsedProviderUrl(value, true);
  return 'error' in parsed ? parsed : normalizeProviderUrl(parsed.url);
}

// Single-entry validation cache separate from the returned array. Access only after reading all potentially reentrant inputs.
const validatedNames = new Array<string>(MAX_PROVIDER_MODELS);
let validatedCount = -1;

function validateNames(models: string[]): number {
  if (models.length === validatedCount) {
    let i = 0;
    while (i < validatedCount && models[i] === validatedNames[i]) i++;
    if (i === validatedCount) return 0;
  }
  const result = modelProcesses().providerModelError(models);
  if (result === 0 && models.length <= MAX_PROVIDER_MODELS) {
    for (let i = 0; i < models.length; i++) validatedNames[i] = models[i];
    validatedCount = models.length;
  }
  return result;
}

/** Require 0–32 distinct model names satisfying validModel. */
export function normalizeProviderModels(value: unknown): { models: string[] } | ProviderRefusal {
  if (value === undefined) return { models: [] };
  if (!Array.isArray(value) || value.length > MAX_PROVIDER_MODELS) return { error: `모델 이름은 ${MAX_PROVIDER_MODELS}개까지 적을 수 있어.`, errorI18n: wire('wireEngine.provider.modelsMax', { max: MAX_PROVIDER_MODELS }) };
  const models = new Array<string>(value.length);
  for (let i = 0; i < models.length; i++) {
    const item = value[i];
    // Treat nonstring entries as format errors while preserving precedence of earlier duplicate errors.
    models[i] = typeof item === 'string' ? item : '';
  }
  const result = validateNames(models);
  if (result > 0) return { error: '모델 이름은 영문·숫자로 시작하고 영문·숫자와 . _ : / [ ] - 만 써서 128자 안으로 적어 줘.', errorI18n: wire('wireEngine.provider.modelNameShape') };
  if (result < 0) {
    const item = models[-result - 1];
    return { error: `모델 이름이 겹쳐: ${item}`, errorI18n: wire('wireEngine.provider.modelDuplicate', { name: item }) };
  }
  return { models };
}

/** Validate and canonicalize connection settings for creation requests and storage reads. */
export function buildProviderConfig(engine: EngineId, input: unknown): { provider: ProviderConfig } | ProviderRefusal {
  if (!record(input)) return { error: '연결 설정 모양이 틀렸어.', errorI18n: wire('wireEngine.provider.configShape') };
  const kind = input.kind;
  if (kind !== 'api-key' && kind !== 'custom' && kind !== 'local') return { error: '연결 종류를 골라 줘.', errorI18n: wire('wireEngine.provider.kindRequired') };
  const listed = normalizeProviderModels(input.models);
  if ('error' in listed) return listed;
  const needs = input.needsKey;
  const need = needs === undefined ? 0 : typeof needs === 'boolean' ? Number(needs) : -1;
  const option = (value: unknown) => value === undefined ? '' : typeof value === 'string' && value ? value : '!';
  let baseUrl = DEFAULT_LOCAL_URL;
  if (need >= 0 && (kind === 'custom' || (kind === 'local' && input.baseUrl !== undefined))) {
    const parsed = normalizeProviderUrl(input.baseUrl);
    if ('error' in parsed) return parsed;
    baseUrl = parsed.url;
  }
  const addressed = need >= 0 && kind === 'api-key' && input.baseUrl !== undefined;
  const auth = need < 0 || addressed ? '' : option(input.auth);
  const api = need < 0 || addressed || (kind === 'api-key' && auth) ? '' : option(input.api);
  const flags = modelProcesses().providerConfig(engine, kind, need, addressed, listed.models.length, auth, api);
  if (flags === -2) return { error: '키 필요 여부 모양이 틀렸어.', errorI18n: wire('wireEngine.provider.needsKeyShape') };
  if (flags === -3) return { error: 'API 키 계정은 주소·모델을 정하지 않아.', errorI18n: wire('wireEngine.provider.apiKeyNoAddress') };
  if (flags === -4) return { error: '인증 방식은 Claude 사용자 지정 주소만 정해.', errorI18n: wire('wireEngine.provider.authOnlyClaude') };
  if (flags === -5) return { error: '통신 방식은 Grok 사용자 지정 주소만 정해.', errorI18n: wire('wireEngine.provider.apiOnlyGrok') };
  const provider: ProviderConfig = { kind, ...(kind === 'api-key' ? {} : { baseUrl }), models: listed.models, needsKey: !!(flags & 1) };
  if (flags & 6) provider.auth = flags & 4 ? 'x-api-key' : 'bearer';
  if (flags & 24) provider.api = (flags & 24) === 24 ? 'messages' : flags & 16 ? 'responses' : 'chat_completions';
  return { provider };
}

/** Endpoint host for UI and status text. */
export function providerHost(config: ProviderConfig): string {
  try { return new URL(config.baseUrl ?? DEFAULT_LOCAL_URL).host; } catch { return config.baseUrl ?? ''; }
}

export function providerKindWire(config: ProviderConfig): WireText {
  if (config.kind === 'api-key') return wire('wireEngine.provider.apiKey');
  return wire(config.kind === 'custom' ? 'wireEngine.provider.custom' : 'wireEngine.provider.local', { host: providerHost(config) });
}

export function providerKindText(config: ProviderConfig): string {
  if (config.kind === 'api-key') return 'API 키';
  return `${config.kind === 'custom' ? '사용자 지정 주소' : '이 컴퓨터 모델'} · ${providerHost(config)}`;
}

/** Grok model ID uses the first 12 characters of the name's SHA-256 so it stays stable across list reordering. */
const grokIds = new Map<string, string>();
export function grokModelId(name: string): string {
  const cached = grokIds.get(name);
  if (cached !== undefined) return cached;
  const id = `lair-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
  if (name.length <= 128) {
    if (grokIds.size >= MAX_PROVIDER_MODELS) grokIds.clear();
    grokIds.set(name, id);
  }
  return id;
}

// Settings updates create new arrays. Run snapshots build the same table on first lookup.
const localCopies = new WeakMap<string[], Map<string, string>>();
let recentModels: string[] | undefined;
let recentChoices: Map<string, string>;

function refreshLocalChoices(models: string[]) {
  const ids = new Array<string>(models.length * 2);
  for (let i = 0; i < models.length; i++) {
    ids[i * 2] = models[i];
    ids[i * 2 + 1] = grokModelId(models[i]);
  }
  const slots = new Float64Array(ids.length);
  modelProcesses().localSlots(ids, slots);
  const choices = new Map<string, string>();
  for (let i = 0; i < ids.length; i++) choices.set(ids[i], models[slots[i]]);
  localCopies.set(models, choices);
  return choices;
}

/** Map the selected model ID (hashed for Grok) back to the stored model name. */
export function selectedLocalModel(link: { config: { models: string[] } } | undefined, model: string): string | undefined {
  if (!link) return undefined;
  const models = link.config.models;
  if (models !== recentModels) {
    recentChoices = localCopies.get(models) ?? refreshLocalChoices(models);
    recentModels = models;
  }
  return recentChoices.get(model);
}

/**
 * A custom address reports no reasoning efforts, so offer every level its CLI passes through to the server.
 * Grok has no effort selection in Lair. Nothing is sent unless one is picked.
 */
const CUSTOM_EFFORTS: Partial<Record<EngineId, readonly string[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
};
export function customEfforts(engine: EngineId, config: ProviderConfig): { value: string }[] | undefined {
  return config.kind === 'custom' ? CUSTOM_EFFORTS[engine]?.map(value => ({ value })) : undefined;
}

/** Selectable IDs use Grok IDs or literal names for other engines. Return an empty array for api-key because the engine supplies its list. */
export function providerModelIds(engine: EngineId, config: ProviderConfig): string[] {
  if (config.kind === 'api-key') return [];
  return engine === 'grok' ? config.models.map(grokModelId) : [...config.models];
}

// ---- In-memory keys and receipt promise ----

let keyMap = new Map<string, string>();
let keysReceived = false;
/** Redact every key of at least eight characters ever received by this process until app exit, even after replacement or removal. Never write to disk. */
const everKeys = new Set<string>();
/** Distinct JSON-escaped forms of everKeys. Compute once at registration to redact values embedded in JSON text. */
const everKeysEscaped = new Set<string>();
function receiveKeys(entries: [string, unknown][], extra: boolean): { next: Map<string, string>; changed: string[] } {
  const maximum = extra ? MAX_REDACTED_VALUE : MAX_PROVIDER_KEY;
  const old = extra ? [] : [...keyMap.keys()];
  const ids: string[] = [], values: string[] = [], trimmed: string[] = [];
  const cols = new Float64Array(entries.length * 3);
  for (const [id, value] of entries) {
    const key = typeof value === 'string' ? value.slice(0, maximum + 1) : '';
    const offset = ids.length * 3;
    ids.push(id);
    values.push(key);
    trimmed.push(key.trim());
    cols[offset] = Number(validAccountId(id));
    cols[offset + 1] = trimmed[trimmed.length - 1].length;
    cols[offset + 2] = Number(keyMap.get(id) === key);
  }
  const plan = modelProcesses().providerKeys(ids, old, values, cols, maximum, extra);
  const next = new Map<string, string>();
  const changed = old.filter((_, i) => plan[i] & 8);
  for (let i = 0; i < ids.length; i++) {
    const flags = plan[old.length + i];
    if (flags & 1) next.set(ids[i], values[i]);
    if (flags & 2) addRedacted(values[i]);
    if (flags & 4) addRedacted(trimmed[i]);
    if (flags & 8) changed.push(ids[i]);
  }
  return { next, changed };
}

function addRedacted(value: string): void {
  if (everKeys.has(value)) return;
  compiledMask = undefined;
  everKeys.add(value);
  const escaped = JSON.stringify(value).slice(1, -1);
  if (escaped !== value) everKeysEscaped.add(escaped);
}
/** Current redaction count. The registry only grows, so consumers reusing redacted text can infer no additions from an unchanged count. */
export function redactedValueCount(): number { return everKeys.size; }
/** All registered values for native redaction, including originals and JSON-escaped forms. */
export function providerRedactionForms(): string[] { return [...everKeys, ...everKeysEscaped]; }
let keyWaiters: Array<() => void> = [];
const keyListeners = new Set<(change: { first: boolean; changed: string[] }) => void>();

/** Replace in-memory keys with the complete set sent by the main process and resolve the promise. Reject malformed input. */
export function acceptProviderKeys(raw: unknown): boolean {
  if (!record(raw)) return false;
  const { next, changed } = receiveKeys(Object.entries(raw), false);
  const first = !keysReceived;
  keyMap = next;
  keysReceived = true;
  const waiters = keyWaiters;
  keyWaiters = [];
  for (const wake of waiters) wake();
  for (const listener of keyListeners) { try { listener({ first, changed }); } catch { /* Listener errors must not block key receipt. */ } }
  return true;
}

/**
 * Register additional literal values such as MCP secrets in the same redaction registry. Require at least four characters.
 * Keep removed values until process exit. Never write them to disk.
 */
export function registerRedactedValue(value: string): void {
  receiveKeys([['', value]], true);
}

/** Resolve with an empty set when running without a main process, as on the server. */
export function releaseProviderKeysEmpty(): void { if (!keysReceived) acceptProviderKeys({}); }

/** Called on key receipt to refresh connected account status. */
export function onProviderKeys(listener: (change: { first: boolean; changed: string[] }) => void): () => void { keyListeners.add(listener); return () => { keyListeners.delete(listener); }; }

/** Return true on key receipt or false after 15 seconds without keys. */
export function providerKeysReady(timeoutMs = KEY_WAIT_MS): Promise<boolean> {
  if (keysReceived) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => { keyWaiters = keyWaiters.filter(item => item !== wake); resolve(false); }, timeoutMs);
    const wake = () => { clearTimeout(timer); resolve(true); };
    keyWaiters.push(wake);
  });
}

export function providerKeysReceived(): boolean { return keysReceived; }
export function providerKeyOf(id: string): string | undefined { return keyMap.get(id); }
export function hasProviderKey(id: string): boolean { return keyMap.has(id); }

/**
 * Build a diagnostic tail from the capped stderr buffer. If it reached cap and lost its beginning, discard the first fragment because a partial key might evade redaction.
 * Redact before keeping the last max characters.
 */
export function stderrDiagnosticTail(buffer: string, cap: number, max = 500): string {
  return providerMask().tail(buffer, cap, max);
}

let compiledMask: ProviderMask | undefined;

export function providerMask(): ProviderMask {
  return compiledMask ??= new (modelProcesses().ProviderMask)(providerRedactionForms(), REDACTED);
}

export function redactProviderKeys(text: string): string {
  return everKeys.size && text ? providerMask().apply(text) : text;
}

export function failureTable(pattern: string): Int32Array {
  return modelProcesses().providerFailureTable(pattern);
}

// The external MCP and action callers own their table caches. Preserve cache callback order.
export function redactFoundValues(text: string, found: readonly string[], mark: string, failOf: (form: string) => Int32Array): string {
  const forms: string[] = [], tables: Int32Array[] = [];
  for (const form of found) {
    if (!form || !text.includes(form)) continue;
    tables.push(failOf(form));
    forms.push(form);
  }
  return forms.length ? modelProcesses().providerLiterals(text, forms, tables, mark) : text;
}

export function redactScreenText(text: string): string {
  return providerMask().apply(text, SCREEN_CUT_MARK.charCodeAt(0), SCREEN_EDGE_MARK.charCodeAt(0));
}

export function redactProviderKeysDeep<T>(value: T, depth = 0): T {
  if (!everKeys.size) return value;
  const plan = new (modelProcesses().ProviderWalk)();
  const levels = new Map<number, number>();
  function visit(item: unknown, level: number): unknown {
    let allowed = levels.get(level);
    if (allowed === undefined) levels.set(level, allowed = plan.enter(false, level));
    if (!allowed) return item;
    if (typeof item === 'string') return redactProviderKeys(item);
    if (Array.isArray(item)) return item.map(child => visit(child, level + 1));
    if (record(item)) return Object.fromEntries(Object.entries(item).map(([name, child]) => [name, visit(child, level + 1)]));
    return item;
  }
  return visit(value, depth) as T;
}

export function redactedKeyNamer(): (key: string) => string {
  const names = new (modelProcesses().PropertyNames)();
  return key => names.name(key);
}

/**
 * Recursively redact strings before JSON serialization so escaping quotes or backslashes cannot hide secrets from redaction.
 * Replace content beyond depth six or 400 total entries with "…". Return an empty string on serialization failure.
 */
export function redactedJson(value: unknown): string {
  const plan = new (modelProcesses().ProviderWalk)();
  const walk = (item: unknown, depth: number): unknown => {
    if (typeof item === 'string') return redactProviderKeys(item);
    if (item === null || typeof item === 'number' || typeof item === 'boolean') return item;
    const limit = plan.enter(true, depth);
    if (!limit) return '…';
    if (Array.isArray(item)) return item.slice(0, limit).map(entry => walk(entry, depth + 1));
    if (typeof item === 'object') {
      // Without a prototype, even '__proto__' remains an own property.
      const out: Record<string, unknown> = Object.create(null);
      const entries = Object.entries(item as Record<string, unknown>).slice(0, limit);
      const keys = entries.map(([name]) => name);
      const names = everKeys.size ? providerMask().properties(keys) : keys;
      entries.forEach(([, entry], index) => { out[names[index]] = walk(entry, depth + 1); });
      return out;
    }
    return undefined;
  };
  try { return JSON.stringify(walk(value, 0)) ?? ''; } catch { return ''; }
}

// ---- Engine-specific launch preparation ----

/** TOML basic string with quotes, backslashes and control characters escaped. */
export function tomlString(value: string): string {
  return modelProcesses().providerLaunch('toml', '', [value], false, false)[0];
}

function launch(engine: EngineId, link: ProviderLink, request = false) {
  const { config } = link;
  const key = link.key ?? (config.kind === 'local' ? managedServer(config.baseUrl)?.apiKey : undefined);
  const context = !request && config.kind === 'local' ? linkContext(link) : undefined;
  const declared = context ? claudeDeclaredContext(context) : undefined;
  const fields = [config.baseUrl ?? (request ? '' : DEFAULT_LOCAL_URL), key ?? '', link.model ?? '', link.name ?? '', config.auth ?? '',
    config.api ?? 'chat_completions', PROVIDER_KEY_ENV, context ? String(context) : '', context ? String(localLimits(context).output) : '',
    context ? String(declared ?? context) : '', context ? String(claudeToolOutputTokens(context)) : '',
    context && declared !== undefined ? String(lightBashOutputChars(context)) : '',
    context ? String(engine === 'grok' ? compactPercentOf(context) : engineCompactAt('codex', context)) : '', ''];
  if (!request && engine === 'grok' && config.kind !== 'api-key') {
    fields[13] = link.contextModel ?? config.models[0] ?? '';
    for (const name of config.models) fields.push(name, grokModelId(name));
  }
  const output = modelProcesses().providerLaunch(engine, config.kind, fields, request, key != null);
  const env: Record<string, string> = {};
  const args: string[] = [];
  let apiKey: string | undefined, url: string | undefined, toml = '', session = '';
  for (let i = 0; i < output.length; i += 2) {
    const name = output[i], value = output[i + 1];
    switch (name) {
      case '-c': args.push(name, value); break;
      case 'apiKey': apiKey = value; break;
      case 'toml': toml = value; break;
      case 'session': session = value; break;
      case 'url': url = value; break;
      default: env[name] = value;
    }
  }
  return { args, env, apiKey, url, toml, session };
}

export function claudeProviderEnv(link: ProviderLink): Record<string, string> {
  return launch('claude', link).env;
}

const OWN_SERVER_FEATURES_OFF = ['unified_exec', 'code_mode_host', 'multi_agent', 'apps', 'plugins', 'goals', 'image_generation', 'view_image', 'browser_use', 'computer_use', 'tool_suggest', 'skill_mcp_dependency_install'];

export function codexProviderPrepare(link: ProviderLink): { args: string[]; env: Record<string, string>; apiKey?: string } {
  const { args, env, apiKey } = launch('codex', link);
  const own = link.config.kind === 'local' ? managedServer(link.config.baseUrl) : undefined;
  if (own) {
    // The app's own server needs its key, and the settings the helper measured its model with (its README, 'Codex').
    env[PROVIDER_KEY_ENV] = own.apiKey;
    for (const setting of [`model_providers.lair.env_key="${PROVIDER_KEY_ENV}"`, `model_catalog_json=${tomlString(own.catalog)}`, 'web_search="disabled"', 'project_doc_max_bytes=0',
      ...OWN_SERVER_FEATURES_OFF.map(name => `features.${name}=false`)]) args.push('-c', setting);
  }
  return { args, env, ...(apiKey ? { apiKey } : {}) };
}

export function grokProviderPrepare(link: ProviderLink): { toml: string; session: string; env: Record<string, string> } {
  const { toml, session, env } = launch('grok', link);
  return { toml, session, env };
}

export function providerModelsUrl(engine: EngineId, config: ProviderConfig): string | undefined {
  return launch(engine, { name: '', config }, true).url;
}

// Share one buffer for response, result rows, hash table and nesting stack. Lend separate buffers to concurrent requests.
const MODEL_STRIDE = 132;
const MODEL_TABLE = MODEL_STRIDE * MODELS_MAX_COUNT + (MODELS_MAX_COUNT * 2 + 1) * 4;
let modelBytes: Buffer | undefined;

/** Fetch names with one GET without persisting them. Return short, key-redacted errors. Supply timeoutMs only for brief probes such as local port discovery. */
export async function fetchProviderModels(engine: EngineId, link: ProviderLink, timeoutMs = MODELS_TIMEOUT_MS): Promise<string[]> {
  const { url, env: headers } = launch(engine, link, true);
  if (!url) throw new WireError(wire('wireEngine.provider.modelsFromApiKey'), 'API 키 계정은 주소에서 모델을 불러오지 않아. 엔진이 알려 주는 목록을 써.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let consumed = false;
  let bytes = modelBytes ?? Buffer.alloc(MODEL_TABLE + 8193);
  modelBytes = undefined;
  const fail = (text: string, i18n: WireText): Error => new WireError(i18n, redactProviderKeys(text).slice(0, 300).replace(/[\uD800-\uDBFF]$/, ''));
  try {
    let response: Response;
    try { response = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: controller.signal }); }
    catch (error) { const reason = error instanceof Error ? error.message : String(error);
      throw controller.signal.aborted ? fail('10초 안에 응답하지 않았어. 주소를 확인해 줘.', wire('wireEngine.provider.fetchTimeout'))
        : fail(`주소에 연결하지 못했어. ${reason}`, wire('wireEngine.provider.fetchConnect', { reason: redactProviderKeys(reason).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') })); }
    const maximum = modelProcesses().responsePolicy(response.status, response.ok);
    if (maximum === -1) throw fail('주소가 다른 곳으로 넘기려 해서 따라가지 않았어. 주소를 확인해 줘.', wire('wireEngine.provider.fetchRedirect'));
    if (maximum === -2) throw fail(`주소가 ${response.status} 로 답했어. 키·주소를 확인해 줘.`, wire('wireEngine.provider.fetchStatus', { status: response.status }));
    let total = 0;
    const reader = response.body?.getReader();
    if (!reader) throw fail('응답 본문이 없어.', wire('wireEngine.provider.fetchNoBody'));
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try { read = await reader.read(); }
      catch { throw controller.signal.aborted ? fail('10초 안에 응답하지 않았어. 주소를 확인해 줘.', wire('wireEngine.provider.fetchTimeout')) : fail('응답을 끝까지 받지 못했어.', wire('wireEngine.provider.fetchIncomplete')); }
      if (read.done) break;
      total += read.value.byteLength;
      if (total > maximum) { controller.abort(); throw fail('응답이 너무 커서(1 MiB 넘음) 받지 않았어.', wire('wireEngine.provider.fetchTooBig')); }
      if (MODEL_TABLE + total * 2 + 1 > bytes.length) {
        const capacity = Math.min(maximum, Math.max(total, bytes.length - MODEL_TABLE));
        const larger = Buffer.alloc(MODEL_TABLE + capacity * 2 + 1);
        bytes.copy(larger, 0, 0, total - read.value.length);
        bytes = larger;
      }
      // Write the body from the beginning. Use remaining space for results and stack after reading completes.
      bytes.set(read.value, total - read.value.length);
    }
    consumed = true;
    const count = modelProcesses().providerResponse(bytes, total, MODELS_MAX_COUNT);
    if (count === -1) throw fail('응답이 JSON 이 아니야. 주소를 확인해 줘.', wire('wireEngine.provider.fetchNotJson'));
    if (count === -2) throw fail('응답에 모델 목록(data)이 없어. 주소를 확인해 줘.', wire('wireEngine.provider.fetchNoData'));
    const names = new Array<string>(count);
    for (let i = 0; i < count; i++) {
      const offset = total + i * MODEL_STRIDE;
      names[i] = bytes.toString('latin1', offset + 4, offset + 4 + bytes[offset]);
    }
    return names;
  } finally {
    clearTimeout(timer);
    if (bytes.length <= 65536) modelBytes = bytes;
    // Never send a cancellation event for a fully read body.
    if (!consumed) controller.abort();
  }
}

export type { ProviderKind };

/** Snapshot current connection settings and in-memory keys. Never persist keys. */
export function providerLinkOf(account: EngineAccount): ProviderLink {
  const key = providerKeyOf(account.id);
  const config = structuredClone(account.provider!);
  const choices = localCopies.get(account.provider!.models);
  if (choices) localCopies.set(config.models, choices);
  return { name: account.name, config, ...(key ? { key } : {}) };
}

export class FrozenProviders {
  private readonly links = new Map<string, ProviderLink>();

  get(id: string): ProviderLink | undefined { return this.links.get(id); }

  /** Accepted runs retain their snapshot even if account settings are replaced. */
  freeze(id: string, account: EngineAccount | undefined): void {
    if (!account?.provider || this.links.has(id)) return;
    const link = providerLinkOf(account);
    this.links.set(id, link);
  }

  release(id: string): void {
    this.links.delete(id);
  }
}
