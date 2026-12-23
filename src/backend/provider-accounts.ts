// Validate connected accounts (API keys, custom endpoints and local models), normalize URLs, prepare engine environments and arguments, redact keys and fetch models.
// Keep keys sent by the main process only in this module's memory.
import { localLimits, linkContext, claudeToolOutputTokens, claudeDeclaredContext, lightBashOutputChars, engineCompactAt, compactPercentOf } from './local-context';
import { createHash } from 'node:crypto';
import type { EngineAccount, EngineId, ProviderConfig, ProviderKind } from '../shared/contracts';
import { LOCAL_PORT_PRODUCTS } from '../shared/local-model-ports';
import { SCREEN_CUT_MARK, SCREEN_EDGE_MARK } from '../shared/app-action-wire';
import { validAccountId } from './accounts';
import { modelProcesses } from './engine-model-cache';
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
const MODELS_MAX_BYTES = 1024 * 1024;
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
  if (typeof value !== 'string') return { error: '주소를 적어 줘.', errorI18n: wire('wireEngine.provider.addressRequired') };
  const raw = value.trim();
  if (!raw || raw.length > MAX_PROVIDER_URL || /[\u0000- \u007f-\u009f]/.test(raw)) return { error: '주소는 공백·제어 문자 없이 2048자 안으로 적어 줘.', errorI18n: wire('wireEngine.provider.addressChars') };
  if (raw.includes('?') || raw.includes('#')) return { error: PROVIDER_ADDRESS_MESSAGE, errorI18n: wire('wireEngine.provider.addressRejected') };
  let url: URL;
  try { url = new URL(raw); } catch { return { error: '주소 모양이 틀렸어. http:// 나 https:// 로 시작해 줘.', errorI18n: wire('wireEngine.provider.addressShape') }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: '주소는 http:// 나 https:// 로 시작해야 해.', errorI18n: wire('wireEngine.provider.addressScheme') };
  if (url.username || url.password || url.search || url.hash) return { error: PROVIDER_ADDRESS_MESSAGE, errorI18n: wire('wireEngine.provider.addressRejected') };
  if (!url.hostname) return { error: '주소에 호스트가 없어.', errorI18n: wire('wireEngine.provider.addressNoHost') };
  return { url: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}` };
}

/**
 * For user or AI local model URLs in connection and discovery, strip one trailing /v1 to store the server root and avoid /v1/v1/models.
 * Skip this function when reading saved accounts or creating accounts to preserve saved paths and prevent stripping twice.
 * The add-connection form passes the cleaned discovery URL directly to account creation.
 */
export function normalizeLocalUrl(value: unknown): { url: string } | ProviderRefusal {
  const parsed = normalizeProviderUrl(value);
  if ('error' in parsed) return parsed;
  const url = new URL(parsed.url);
  const path = url.pathname.replace(/\/+$/, '');
  // Normalize the stripped result again as in account creation so the checked and saved URLs match (/a//v1 to /a/ to /a).
  return normalizeProviderUrl(`${url.protocol}//${url.host}${path.endsWith('/v1') ? path.slice(0, -3) : path}`);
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
  if (kind !== 'api-key' && kind !== 'custom' && kind !== 'local') return { error: '연결 갈래를 골라 줘.', errorI18n: wire('wireEngine.provider.kindRequired') };
  const listed = normalizeProviderModels(input.models);
  if ('error' in listed) return listed;
  if (input.needsKey !== undefined && typeof input.needsKey !== 'boolean') return { error: '키 필요 여부 모양이 틀렸어.', errorI18n: wire('wireEngine.provider.needsKeyShape') };
  if (kind === 'api-key') {
    if (input.baseUrl !== undefined || input.auth !== undefined || input.api !== undefined || listed.models.length) return { error: 'API 키 계정은 주소·모델을 정하지 않아.', errorI18n: wire('wireEngine.provider.apiKeyNoAddress') };
    return { provider: { kind, models: listed.models, needsKey: true } };
  }
  let baseUrl = DEFAULT_LOCAL_URL;
  if (kind === 'custom' || input.baseUrl !== undefined) {
    const parsed = normalizeProviderUrl(input.baseUrl);
    if ('error' in parsed) return parsed;
    baseUrl = parsed.url;
  }
  const provider: ProviderConfig = { kind, baseUrl, models: listed.models, needsKey: kind === 'custom' && input.needsKey === true };
  if (input.auth !== undefined && !(engine === 'claude' && kind === 'custom' && (input.auth === 'bearer' || input.auth === 'x-api-key'))) return { error: '인증 방식은 Claude 사용자 지정 주소만 정해.', errorI18n: wire('wireEngine.provider.authOnlyClaude') };
  if (input.api !== undefined && !(engine === 'grok' && kind === 'custom' && (input.api === 'chat_completions' || input.api === 'responses' || input.api === 'messages'))) return { error: '통신 방식은 Grok 사용자 지정 주소만 정해.', errorI18n: wire('wireEngine.provider.apiOnlyGrok') };
  if (engine === 'claude' && kind === 'custom') provider.auth = input.auth === 'x-api-key' ? 'x-api-key' : 'bearer';
  if (engine === 'grok' && kind === 'custom') provider.api = (input.api as ProviderConfig['api']) ?? 'chat_completions';
  return { provider };
}

/**
 * Read provider from storage. Absence means a legacy account without a provider. Malformed data means invalid and prevents connected account use.
 * Saved values were canonicalized at creation and must remain identical after revalidation.
 */
export function readProviderConfig(engine: EngineId, raw: unknown): { provider?: ProviderConfig } | { invalid: true } {
  if (raw === undefined) return {};
  const built = buildProviderConfig(engine, raw);
  if ('error' in built) return { invalid: true };
  // Stored key requirement must be true for api-key and false for local. Preserve the custom value.
  if (built.provider.needsKey !== (raw as RecordValue).needsKey) return { invalid: true };
  return built;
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
/** Register the value and any distinct JSON-escaped form. Repeat for a distinct trimmed form of at least four characters to cover cases like terminal whitespace stripping. */
function rememberRedacted(value: string): void {
  if (everKeys.has(value)) return;
  addRedacted(value);
  const trimmed = value.trim();
  if (trimmed !== value && trimmed.length >= 4 && !everKeys.has(trimmed)) addRedacted(trimmed);
}
function addRedacted(value: string): void {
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
  const next = new Map<string, string>();
  for (const [id, key] of Object.entries(raw)) {
    if (!validAccountId(id) || typeof key !== 'string' || !key || key.length > MAX_PROVIDER_KEY || /[\r\n\u0000]/.test(key)) continue;
    next.set(id, key);
    if (key.length >= 8) rememberRedacted(key);
  }
  const first = !keysReceived;
  const changed = [...new Set([...keyMap.keys(), ...next.keys()])].filter(id => keyMap.get(id) !== next.get(id));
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
  if (value.length >= 4 && value.length <= MAX_REDACTED_VALUE && !/[\r\n\u0000]/.test(value)) rememberRedacted(value);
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
  return redactProviderKeys((buffer.length >= cap ? buffer.replace(/^[^\n]*\n?/, '') : buffer).trim()).slice(-max).replace(/^[\uDC00-\uDFFF]/, '');
}

/** Replace literal in-memory account keys of at least eight characters with "<redacted>" before pattern redaction. */
export function redactProviderKeys(text: string): string {
  if (!everKeys.size || !text) return text;
  let found: string[] | undefined;
  for (const key of everKeys) if (text.includes(key)) (found ??= []).push(key);
  for (const key of everKeysEscaped) if (text.includes(key)) (found ??= []).push(key);
  if (!found) return text;
  return redactFoundValues(text, found, REDACTED, form => tablesOf(form).fail);
}

/** Find all occurrences of one form in the original via KMP, including overlaps. Return merged intervals as a flat [start, end) array. */
function occurrenceRuns(text: string, form: string, failOf: (form: string) => Int32Array): number[] {
  const runs: number[] = [];
  let i = text.indexOf(form);
  if (i < 0) return runs;
  const fail = failOf(form);
  let q = 0;
  while (i < text.length) {
    // Without a matched prefix, the next occurrence starts at or after i.
    if (q === 0) {
      const next = text.indexOf(form, i);
      if (next < 0) break;
      i = next;
    }
    const c = text.charCodeAt(i);
    while (q > 0 && form.charCodeAt(q) !== c) q = fail[q - 1];
    if (form.charCodeAt(q) === c) q += 1;
    i += 1;
    if (q === form.length) {
      const start = i - form.length;
      if (runs.length && runs[runs.length - 1] >= start) runs[runs.length - 1] = i;
      else runs.push(start, i);
      q = fail[q - 1];
    }
  }
  return runs;
}

/** Merge two start-sorted interval lists in linear time, coalescing overlapping or touching ranges. */
function mergeRunLists(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let x = 0;
  let y = 0;
  while (x < a.length || y < b.length) {
    let start: number;
    let end: number;
    if (y >= b.length || (x < a.length && a[x] <= b[y])) { start = a[x]; end = a[x + 1]; x += 2; }
    else { start = b[y]; end = b[y + 1]; y += 2; }
    if (out.length && start <= out[out.length - 1]) {
      if (end > out[out.length - 1]) out[out.length - 1] = end;
    } else out.push(start, end);
  }
  return out;
}

/**
 * Find all occurrences of forms in found (only those passing includes) in the original text. Merge overlapping or adjacent intervals and replace each with one mark.
 * This avoids leaving fragments of overlapping values through sequential replacement. Return text unchanged without matches.
 */
export function redactFoundValues(text: string, found: readonly string[], mark: string, failOf: (form: string) => Int32Array): string {
  let runs: number[] | undefined;
  for (const form of found) {
    if (!form) continue;
    const next = occurrenceRuns(text, form, failOf);
    if (!next.length) continue;
    runs = runs ? mergeRunLists(runs, next) : next;
  }
  if (!runs) return text;
  return replaceRuns(text, runs, mark);
}

/** Replace each merged interval in the flat [start, end) array with one mark. Return text unchanged if empty. */
function replaceRuns(text: string, runs: readonly number[], mark: string): string {
  let result = '';
  let last = 0;
  for (let k = 0; k < runs.length; k += 2) {
    result += text.slice(last, runs[k]) + mark;
    last = runs[k + 1];
  }
  return result + text.slice(last);
}

/** KMP failure table. fail[i] is the length of the longest proper prefix of pattern[0..i] that is also a suffix. */
export function failureTable(pattern: string): Int32Array {
  const fail = new Int32Array(pattern.length);
  let k = 0;
  for (let i = 1; i < pattern.length; i += 1) {
    while (k > 0 && pattern.charCodeAt(i) !== pattern.charCodeAt(k)) k = fail[k - 1];
    if (pattern.charCodeAt(i) === pattern.charCodeAt(k)) k += 1;
    fail[i] = k;
  }
  return fail;
}

interface FormTables {
  fail: Int32Array;
  reversed: string;
  reversedFail: Int32Array;
}

/** Forward and reverse failure tables and reversed text per form. No eviction needed because the registry never shrinks. */
const formTables = new Map<string, FormTables>();

function tablesOf(form: string): FormTables {
  let tables = formTables.get(form);
  if (!tables) {
    const reversed = form.split('').reverse().join('');
    tables = { fail: failureTable(form), reversed, reversedFail: failureTable(reversed) };
    formTables.set(form, tables);
  }
  return tables;
}

/**
 * Scan text once with the forward failure table. At each ascending boundary p = positions[k], maximize tails[k] with the state after text[0..p), the longest form prefix ending at p.
 * Record full matches at full length before falling back via the failure table ahead of the next character. Read characters by index.
 */
function collectTails(text: string, form: string, positions: readonly number[], tails: Int32Array): void {
  const fail = tablesOf(form).fail;
  let q = 0;
  let k = 0;
  for (let i = 0; k < positions.length; i += 1) {
    while (k < positions.length && positions[k] === i) {
      if (q > tails[k]) tails[k] = q;
      k += 1;
    }
    if (i >= text.length) break;
    const c = text.charCodeAt(i);
    if (q === form.length) q = fail[q - 1];
    while (q > 0 && form.charCodeAt(q) !== c) q = fail[q - 1];
    if (form.charCodeAt(q) === c) q += 1;
  }
}

/**
 * Scan backward once with the reversed form table. At each p = positions[k], maximize heads[k] with the state after text[p..end), the longest form suffix starting at p.
 * Handle full matches as in collectTails.
 */
function collectHeads(text: string, form: string, positions: readonly number[], heads: Int32Array): void {
  const tables = tablesOf(form);
  const pattern = tables.reversed;
  const fail = tables.reversedFail;
  let q = 0;
  let k = positions.length - 1;
  for (let i = text.length; k >= 0; i -= 1) {
    while (k >= 0 && positions[k] === i) {
      if (q > heads[k]) heads[k] = q;
      k -= 1;
    }
    if (i <= 0) break;
    const c = text.charCodeAt(i - 1);
    if (q === pattern.length) q = fail[q - 1];
    while (q > 0 && pattern.charCodeAt(q) !== c) q = fail[q - 1];
    if (pattern.charCodeAt(q) === c) q += 1;
  }
}

/** Minimum overlap for fragment redaction next to markers is one character at cuts and four (minimum registered length) at extraction edges. */
const CUT_MIN_OVERLAP = 1;
const EDGE_MIN_OVERLAP = 4;
/**
 * Per-call work budget for substring checks between adjacent boundaries, limiting cumulative form lengths scanned across checks.
 * Hundreds of original markers combined with large registered values can force costly scans per distinct fragment. Redact remaining fragments unchecked once over budget.
 * This can increase redaction without leaking text.
 */
const SCREEN_PIECE_SCAN_BUDGET = 4_194_304;

/**
 * Redact screen command results and errors only. Without SCREEN_CUT_MARK or SCREEN_EDGE_MARK, behave like redactProviderKeys.
 * Otherwise remove markers to form joined and record positions and kinds, preferring cuts at coincident positions. Redact on joined.
 * (a) Find complete registered forms as in redactProviderKeys on joined, including values interrupted by markers.
 * (b) At each marker p, the tail is the longest form prefix ending at p in joined[0..p). The head is the longest form suffix starting at p in joined[p..end).
 * Redact matches meeting the marker threshold (one for cuts, four for extraction edges). Do not stop at earlier markers.
 * One forward and one backward scan of joined per form cover all boundaries regardless of marker count.
 * (c) Redact a whole fragment between adjacent markers if it is a substring of any form. Require at least four characters if either marker is an extraction edge.
 * Cache each distinct fragment check per call. Once cumulative scanned form lengths exceed SCREEN_PIECE_SCAN_BUDGET, redact subsequent unchecked fragments unconditionally.
 * Merge overlapping and adjacent intervals, replace each with one REDACTED and remove all markers.
 * Markers must never reduce the number of characters redacted compared with processing marker-free text.
 * Keep marker handling out of global redactProviderKeys to preserve U+E000 and U+E001 in unrelated text.
 */
export function redactScreenText(text: string): string {
  if (!text.includes(SCREEN_CUT_MARK) && !text.includes(SCREEN_EDGE_MARK)) return redactProviderKeys(text);
  let joined = '';
  const positions: number[] = [];
  const cuts: boolean[] = [];
  let segmentStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c !== SCREEN_CUT_MARK && c !== SCREEN_EDGE_MARK) continue;
    joined += text.slice(segmentStart, i);
    segmentStart = i + 1;
    const isCut = c === SCREEN_CUT_MARK;
    if (positions.length && positions[positions.length - 1] === joined.length) {
      if (isCut) cuts[cuts.length - 1] = true;
    } else { positions.push(joined.length); cuts.push(isCut); }
  }
  joined += text.slice(segmentStart);
  if (!everKeys.size || !joined) return joined;
  const forms = [...everKeys, ...everKeysEscaped].filter(form => form.length > 0);
  let runs: number[] = [];
  for (const form of forms) {
    if (!joined.includes(form)) continue;
    const next = occurrenceRuns(joined, form, f => tablesOf(f).fail);
    if (next.length) runs = runs.length ? mergeRunLists(runs, next) : next;
  }
  const edges: Array<[number, number]> = [];
  const tails = new Int32Array(positions.length);
  const heads = new Int32Array(positions.length);
  for (const form of forms) {
    collectTails(joined, form, positions, tails);
    collectHeads(joined, form, positions, heads);
  }
  const judged = new Map<string, boolean>();
  let scanned = 0;
  positions.forEach((p, index) => {
    const min = cuts[index] ? CUT_MIN_OVERLAP : EDGE_MIN_OVERLAP;
    if (tails[index] >= min) edges.push([p - tails[index], p]);
    if (heads[index] >= min) edges.push([p, p + heads[index]]);
    if (index === 0) return;
    const from = positions[index - 1];
    const length = p - from;
    // Require a minimum length at either extraction edge because short fragments often match by chance.
    if ((!cuts[index] || !cuts[index - 1]) && length < EDGE_MIN_OVERLAP) return;
    const piece = joined.slice(from, p);
    let inside = judged.get(piece);
    if (inside === undefined) {
      // Over budget, redact without checking. Extra redaction prevents leakage.
      if (scanned > SCREEN_PIECE_SCAN_BUDGET) inside = true;
      else {
        inside = false;
        for (const form of forms) {
          if (length > form.length) continue;
          scanned += form.length;
          if (form.includes(piece)) { inside = true; break; }
        }
      }
      judged.set(piece, inside);
    }
    if (inside) edges.push([from, p]);
  });
  if (edges.length) {
    edges.sort((a, b) => a[0] - b[0]);
    const flat: number[] = [];
    for (const [start, end] of edges) flat.push(start, end);
    runs = runs.length ? mergeRunLists(runs, flat) : mergeRunLists(flat, []);
  }
  return replaceRuns(joined, runs, REDACTED);
}

/** Redact keys in all string values of structured data such as engine events. Return unchanged if no keys exist. */
export function redactProviderKeysDeep<T>(value: T, depth = 0): T {
  if (!everKeys.size || depth > 8) return value;
  if (typeof value === 'string') return redactProviderKeys(value) as T;
  if (Array.isArray(value)) return value.map(item => redactProviderKeysDeep(item, depth + 1)) as T;
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactProviderKeysDeep(item, depth + 1)])) as T;
  return value;
}

/** Create a unique redacted property name selector per object. On collisions try suffixes #2, #3 and so on until unused. */
export function redactedKeyNamer(): (key: string) => string {
  const used = new Set<string>();
  const nextNumber = new Map<string, number>();
  return key => {
    let name = key;
    if (used.has(name)) {
      let n = nextNumber.get(key) ?? 2;
      name = `${key} #${n}`;
      while (used.has(name)) { n += 1; name = `${key} #${n}`; }
      nextNumber.set(key, n + 1);
    }
    used.add(name);
    return name;
  };
}

/**
 * Recursively redact strings before JSON serialization so escaping quotes or backslashes cannot hide secrets from redaction.
 * Replace content beyond depth six or 400 total entries with "…". Return an empty string on serialization failure.
 */
export function redactedJson(value: unknown): string {
  let budget = 400;
  const walk = (item: unknown, depth: number): unknown => {
    if (typeof item === 'string') return redactProviderKeys(item);
    if (item === null || typeof item === 'number' || typeof item === 'boolean') return item;
    if (budget-- <= 0 || depth > 6) return '…';
    if (Array.isArray(item)) return item.slice(0, 100).map(entry => walk(entry, depth + 1));
    if (typeof item === 'object') {
      // Without a prototype, even '__proto__' remains an own property.
      const out: Record<string, unknown> = Object.create(null);
      const entries = Object.entries(item as Record<string, unknown>).slice(0, 100);
      const names = entries.map(([name]) => redactProviderKeys(name));
      // Disambiguate property names only when redaction changed a key.
      const pick = names.some((name, index) => name !== entries[index][0]) ? redactedKeyNamer() : undefined;
      entries.forEach(([, entry], index) => { out[pick ? pick(names[index]) : names[index]] = walk(entry, depth + 1); });
      return out;
    }
    return undefined;
  };
  try { return JSON.stringify(walk(value, 0)) ?? ''; } catch { return ''; }
}

// ---- Engine-specific launch preparation ----

/** TOML basic string with quotes, backslashes and control characters escaped. */
export function tomlString(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '"') out += '\\"';
    else if (char === '\\') out += '\\\\';
    else if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += char;
  }
  return `${out}"`;
}

/** Claude connection environment overrides additional account settings. For custom and local connections use the chosen model for background tasks too. */
export function claudeProviderEnv(link: ProviderLink): Record<string, string> {
  const { config, key } = link;
  const env: Record<string, string> = {};
  if (config.kind === 'api-key') {
    if (key) env.ANTHROPIC_API_KEY = key;
    return env;
  }
  env.ANTHROPIC_BASE_URL = config.baseUrl ?? DEFAULT_LOCAL_URL;
  if (config.kind === 'local') { env.ANTHROPIC_AUTH_TOKEN = 'ollama'; env.ANTHROPIC_API_KEY = ''; }
  else if (key) env[config.auth === 'x-api-key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'] = key;
  if (link.model) {
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = link.model;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = link.model;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = link.model;
  }
  // Fit local compaction and output within the actual context length. Keep engine defaults if unknown.
  const context = config.kind === 'local' ? linkContext(link) : undefined;
  if (context) {
    // AUTO_COMPACT_WINDOW has a documented minimum of 100,000, making it ineffective for small contexts. Unknown models compact within the MAX_CONTEXT_TOKENS window.
    // Omit PCT_OVERRIDE. The default threshold (window minus output allowance minus 13000) already fits. Lowering it to 65% falls below baseline load and repeats compaction.
    // Lightweight runs declare a larger window for the common compaction target and cap shell output. Centralize decisions in local-context.
    const declared = claudeDeclaredContext(context);
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(declared ?? context);
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(localLimits(context).output);
    env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = env.MAX_MCP_OUTPUT_TOKENS = String(claudeToolOutputTokens(context));
    if (declared !== undefined) env.BASH_MAX_OUTPUT_LENGTH = String(lightBashOutputChars(context));
  }
  return env;
}

/** Codex connection arguments and environment. With apiKey, log in in memory via account/login/start immediately after app server initialization. */
export function codexProviderPrepare(link: ProviderLink): { args: string[]; env: Record<string, string>; apiKey?: string } {
  const { config, key } = link;
  if (config.kind === 'api-key') {
    return { args: ['-c', 'cli_auth_credentials_store="ephemeral"', '-c', 'forced_login_method="api"', '-c', 'model_provider="openai"'], env: {}, ...(key ? { apiKey: key } : {}) };
  }
  const base = config.baseUrl ?? DEFAULT_LOCAL_URL;
  const args = ['-c', 'model_provider="lair"', '-c', `model_providers.lair.name=${tomlString(link.name)}`,
    '-c', `model_providers.lair.base_url=${tomlString(config.kind === 'local' ? `${base}/v1` : base)}`, '-c', 'model_providers.lair.wire_api="responses"'];
  const context = config.kind === 'local' ? linkContext(link) : undefined;
  if (context) args.push('-c', `model_context_window=${context}`, '-c', `model_auto_compact_token_limit=${engineCompactAt('codex', context)}`);
  const env: Record<string, string> = {};
  if (config.kind === 'custom' && key) { args.push('-c', `model_providers.lair.env_key=${tomlString(PROVIDER_KEY_ENV)}`); env[PROVIDER_KEY_ENV] = key; }
  return { args, env };
}

/** Grok config.toml additions for custom and local connections and environment settings. Never write keys to config.toml. */
export function grokProviderPrepare(link: ProviderLink): { toml: string; session: string; env: Record<string, string> } {
  const { config, key } = link;
  if (config.kind === 'api-key') return { toml: '', session: '', env: key ? { XAI_API_KEY: key } : {} };
  const base = config.baseUrl ?? DEFAULT_LOCAL_URL;
  const url = config.kind === 'local' ? `${base}/v1` : base;
  const api = config.kind === 'local' ? 'chat_completions' : config.api ?? 'chat_completions';
  const known = config.kind === 'local' ? linkContext(link) : undefined;
  const contextModel = link.contextModel ?? config.models[0];
  let toml = '';
  for (const name of config.models) {
    // Context belongs to the selected model for this request. Never write it to other model tables.
    const context = name === contextModel ? known : undefined;
    toml += `\n[model.${tomlString(grokModelId(name))}]\nmodel = ${tomlString(name)}\nname = ${tomlString(name)}\nbase_url = ${tomlString(url)}\n`
      + `api_backend = ${tomlString(api)}\nenv_key = ${tomlString(PROVIDER_KEY_ENV)}\n`
      + (context ? `context_window = ${context}\nmax_completion_tokens = ${localLimits(context).output}\n` : '');
  }
  if (config.models.length) toml += `\n[models]\ndefault = ${tomlString(grokModelId(config.models[0]))}\n`;
  const session = known ? `auto_compact_threshold_percent = ${compactPercentOf(known)}\n` : '';
  return { toml, session, env: { [PROVIDER_KEY_ENV]: key ?? 'ollama' } };
}

// ---- Fetch model lists ----

/** Append /v1/models to server roots (Claude and local models) or /models to API bases (custom Codex and Grok). */
export function providerModelsUrl(engine: EngineId, config: ProviderConfig): string | undefined {
  if (config.kind === 'api-key' || !config.baseUrl) return undefined;
  const root = config.kind === 'local' || engine === 'claude';
  return `${config.baseUrl}${root ? '/v1/models' : '/models'}`;
}

// Share one buffer for response, result rows, hash table and nesting stack. Lend separate buffers to concurrent requests.
const MODEL_STRIDE = 132;
const MODEL_TABLE = MODEL_STRIDE * MODELS_MAX_COUNT + (MODELS_MAX_COUNT * 2 + 1) * 4;
let modelBytes: Buffer | undefined;

/** Fetch names with one GET without persisting them. Return short, key-redacted errors. Supply timeoutMs only for brief probes such as local port discovery. */
export async function fetchProviderModels(engine: EngineId, link: ProviderLink, timeoutMs = MODELS_TIMEOUT_MS): Promise<string[]> {
  const url = providerModelsUrl(engine, link.config);
  if (!url) throw new WireError(wire('wireEngine.provider.modelsFromApiKey'), 'API 키 계정은 주소에서 모델을 불러오지 않아. 엔진이 알려 주는 목록을 써.');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (link.key) {
    if (engine === 'claude' && link.config.kind === 'custom' && link.config.auth === 'x-api-key') { headers['x-api-key'] = link.key; headers['anthropic-version'] = '2023-06-01'; }
    else headers.Authorization = `Bearer ${link.key}`;
  }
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
    if (response.status >= 300 && response.status < 400) throw fail('주소가 다른 곳으로 넘기려 해서 따라가지 않았어. 주소를 확인해 줘.', wire('wireEngine.provider.fetchRedirect'));
    if (!response.ok) throw fail(`주소가 ${response.status} 로 답했어. 키·주소를 확인해 줘.`, wire('wireEngine.provider.fetchStatus', { status: response.status }));
    let total = 0;
    const reader = response.body?.getReader();
    if (!reader) throw fail('응답 본문이 없어.', wire('wireEngine.provider.fetchNoBody'));
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try { read = await reader.read(); }
      catch { throw controller.signal.aborted ? fail('10초 안에 응답하지 않았어. 주소를 확인해 줘.', wire('wireEngine.provider.fetchTimeout')) : fail('응답을 끝까지 받지 못했어.', wire('wireEngine.provider.fetchIncomplete')); }
      if (read.done) break;
      total += read.value.byteLength;
      if (total > MODELS_MAX_BYTES) { controller.abort(); throw fail('응답이 너무 커서(1 MiB 넘음) 받지 않았어.', wire('wireEngine.provider.fetchTooBig')); }
      if (MODEL_TABLE + total * 2 + 1 > bytes.length) {
        const capacity = Math.min(MODELS_MAX_BYTES, Math.max(total, bytes.length - MODEL_TABLE));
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
