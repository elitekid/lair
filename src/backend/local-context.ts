// Read actual local model context length and derive engine compaction and output limits.
// provider-accounts prepares linked runs synchronously, so warmLinkContext reads once at turn start and preparation uses the cache.
import { LOCAL_CONTEXT_WARN_TOKENS, type LocalModelWarn } from '../shared/engine-model';
import { managedServer } from './local-server-managed';
/** Structural subset of ProviderLink for context lookups to avoid circular imports with provider-accounts. */
export interface ProviderLink { config: { kind: string; baseUrl?: string; models: string[] }; model?: string; context?: number; contextModel?: string }

/** Compact small local contexts at this fraction before reaching capacity (Codex, Grok and app compaction). */
export const LOCAL_COMPACT_RATIO = 0.65;
/** Cap default engine output (32,000 for Claude) at one eighth of local context. Claude subtracts the output allowance from its compaction threshold. */
const OUTPUT_CAP = 32_000;
/** Approximate tokens for default instructions and tool descriptions. Context barely above this leaves no room to compact. */
export const ENGINE_BASE_LOAD_TOKENS = 16_000;
/** Minimum headroom above base overhead before compaction. Allow one large tool result (about 30,000 shell characters) to avoid immediate recompaction. */
const MIN_ROOM_TOKENS = 8_000;
/** Verified Claude Code 2.1 automatic threshold = context - min(output limit, 20000) - 13000. */
const CLAUDE_OUTPUT_RESERVE_CAP = 20_000;
const CLAUDE_COMPACT_BUFFER = 13_000;
const CACHE_MS = 60_000;
const READ_MS = 2_500;
/** Pre-send Ollama load timeout. Large models can take tens of seconds to load from disk. On timeout leave context unknown for the engine to handle. */
const LOAD_MS = 120_000;

export interface LocalLimits { /** Token threshold for compaction. */ compact: number; /** Maximum tokens per output. */ output: number; compactPercent: number }
export const localLimits = (context: number): LocalLimits => ({
  compact: Math.floor(context * LOCAL_COMPACT_RATIO), output: Math.min(OUTPUT_CAP, Math.max(256, Math.floor(context / 8))), compactPercent: Math.round(LOCAL_COMPACT_RATIO * 100) });
/** Full overhead including app and built-in tools and delegation rules for lightweight mode selection. Windows x64 measurement in tokens was 20,133 for Claude, 14,039 for Codex and 14,413 for Grok. */
const FULL_BASE_LOAD_TOKENS = 21_000;
/** Base overhead with reduced app and built-in tools in lightweight mode. */
const LIGHT_BASE_LOAD_TOKENS = 15_000;
/** App tool names such as delegate and prefixes such as browser_ omitted in lightweight mode. */
const LIGHT_DROPPED_APP_TOOLS = ['delegate', 'work_card', 'ai_targets', 'apply_delegation', 'computer'];
const LIGHT_DROPPED_APP_TOOL_PREFIX = 'browser_';
/** Claude built-ins disabled in lightweight mode. Keep ToolSearch for deferred tools. */
export const LIGHT_DISALLOWED_CLAUDE_TOOLS = ['Agent', 'Task', 'AskUserQuestion', 'NotebookEdit', 'WebFetch', 'WebSearch', 'TodoWrite'];
/** Would full overhead leave too little room at the 65% threshold, requiring lightweight mode? */
const lightContext = (context: number): boolean => Math.floor(context * LOCAL_COMPACT_RATIO) - FULL_BASE_LOAD_TOKENS < MIN_ROOM_TOKENS;
/** Token cap per tool output, one eighth of context clamped to 2,000–25,000. */
const toolBurst = (context: number): number => Math.max(2_000, Math.min(25_000, Math.floor(context / 8)));
/** Shared lightweight compaction target = context minus output and one tool result. */
const lightCompactAt = (context: number): number => context - localLimits(context).output - toolBurst(context);
/** Actual trigger in tokens. Use the common target in lightweight mode, otherwise Claude's native formula without a percentage override or 65% for other engines. */
export const engineCompactAt = (engine: string, context: number): number => lightContext(context) ? lightCompactAt(context) : engine === 'claude'
  ? context - Math.min(localLimits(context).output, CLAUDE_OUTPUT_RESERVE_CAP) - CLAUDE_COMPACT_BUFFER : localLimits(context).compact;
/** Base overhead for this context, reduced in lightweight mode. */
export const baseLoadTokens = (context: number): number => lightContext(context) ? LIGHT_BASE_LOAD_TOKENS : ENGINE_BASE_LOAD_TOKENS;
/** Threshold minus overhead. Negative means the first turn already exceeds the threshold. */
export const contextRoom = (engine: string, context: number): number => engineCompactAt(engine, context) - baseLoadTokens(context);
/** Grok compaction percentage aligned to the shared target in lightweight mode. */
export const compactPercentOf = (context: number): number => lightContext(context) ? Math.round(lightCompactAt(context) / context * 100) : localLimits(context).compactPercent;
/** Back-calculate Claude's declared lightweight context so Claude Code's formula yields the common target. Return undefined otherwise. */
export const claudeDeclaredContext = (context: number): number | undefined => lightContext(context)
  ? lightCompactAt(context) + Math.min(localLimits(context).output, CLAUDE_OUTPUT_RESERVE_CAP) + CLAUDE_COMPACT_BUFFER : undefined;
/** Lightweight shell character limit of three times the token allowance per tool output. */
export const lightBashOutputChars = (context: number): number => toolBurst(context) * 3;
/** Can this engine run in this context without repeated compaction? */
export const contextFits = (engine: string, context: number): boolean => contextRoom(engine, context) >= MIN_ROOM_TOKENS;
/** Recommend the smallest power of two providing enough headroom, following common server settings such as Ollama's. */
export function recommendedContext(engine: string): number {
  let context = 4096;
  while (!contextFits(engine, context) && context < 1 << 20) context *= 2;
  return context;
}
/** True if any engine lacks compaction room in the measured context. Used for list warnings when engine is unknown. */
export const contextTooTight = (context: number): boolean => !contextFits('claude', context) || !contextFits('codex', context);
/** Pre-send warning for measured context (undefined if unknown). Check the linked account engine for model lists. For local providers without a known engine mark tight if any engine lacks room. */
export const contextWarnOf = (context: number | undefined, engine?: string): LocalModelWarn | undefined =>
  context === undefined ? 'context-unknown' : (engine ? !contextFits(engine, context) : contextTooTight(context)) ? 'context-tight' : context < LOCAL_CONTEXT_WARN_TOKENS ? 'context-small' : undefined;
/** Limit local Claude file reads and MCP output (default 25,000) to half the headroom so one result cannot exceed the threshold. */
export const claudeToolOutputTokens = (context: number): number => lightContext(context) ? toolBurst(context)
  : Math.max(2_000, Math.min(25_000, Math.floor(contextRoom('claude', context) / 2)));

/** Cache model load failures just long enough to avoid a second 120-second wait during preparation and send checks for one turn. */
const FAILED_LOAD_CACHE_MS = 15_000;
/** Reuse recent values across consecutive preparation and pre-send checks. */
const FRESH_MS = 5_000;
const cache = new Map<string, { at: number; ttl: number; context?: number; loaded?: boolean }>();
const key = (baseUrl: string, model: string) => `${baseUrl}\n${model}`;
const positive = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const obj = (v: unknown): Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {};

async function getJson(url: string, data?: unknown, signal?: AbortSignal, ms = READ_MS): Promise<Record<string, any>> {
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms), redirect: 'manual',
    ...(data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }) });
  if (!response.ok) { await response.body?.cancel(); throw new Error(String(response.status)); }
  return obj(await response.json());
}

/** Parse Ollama /api/show for model maximum (model_info <architecture>.context_length) and configured context (parameters num_ctx). Shared with local-providers. */
export function ollamaShowContexts(show: Record<string, any>): { max?: number; set?: number } {
  const info = obj(show.model_info);
  const found = Object.keys(info).find(name => name.endsWith('.context_length'));
  const num = typeof show.parameters === 'string' ? /^\s*num_ctx\s+(\d+)\s*$/m.exec(show.parameters) : null;
  return { max: found ? positive(info[found]) : undefined, set: num ? positive(Number(num[1])) : undefined };
}

/** Measured context. loadFailed indicates an Ollama load failure such as timeout. Cache it briefly. */
interface ContextRead { context?: number; loadFailed?: boolean }

/**
 * Probe unknown server roots in order via Ollama (active context_length and num_ctx), LM Studio (loaded instance), then llama.cpp (n_ctx).
 * With load, start unloaded Ollama models to measure effective length. Model and server caps make configured num_ctx unreliable before sending.
 */
async function readContext(baseUrl: string, model: string, signal: AbortSignal | undefined, load: boolean): Promise<ContextRead> {
  const base = baseUrl.replace(/\/+$/, '');
  const attempt = async (read: () => Promise<number | undefined>) => { try { return await read(); } catch { return undefined; } };
  let loadFailed = false;
  const ollama = await attempt(async () => {
    const { set } = ollamaShowContexts(await getJson(`${base}/api/show`, { model }, signal));
    // Use configured context if only /api/ps fails.
    const ps = await getJson(`${base}/api/ps`, undefined, signal).catch(() => ({} as Record<string, any>));
    // Prefer active length for the next turn, then model settings, then the unknown server default.
    const running = runningContext(ps, model);
    if (running || !load || signal?.aborted) return running ?? set;
    const loaded = await loadOllamaContext(base, model, signal);
    loadFailed = loaded === undefined;
    return loaded ?? set;
  });
  if (ollama || loadFailed) return { context: ollama, loadFailed };
  const lmstudio = await readOtherContext(base, model, signal, attempt);
  return { context: lmstudio };
}

/** Probe actual context at an unknown server root without loading a model. Return undefined on failure. */
export async function readLocalContext(baseUrl: string, model: string, signal?: AbortSignal): Promise<number | undefined> {
  return (await readContext(baseUrl, model, signal, false)).context;
}

/** Try loaded LM Studio instances before llama.cpp n_ctx. */
async function readOtherContext(base: string, model: string, signal: AbortSignal | undefined, attempt: (read: () => Promise<number | undefined>) => Promise<number | undefined>): Promise<number | undefined> {
  const lmstudio = await attempt(async () => {
    const response = await getJson(`${base}/api/v1/models`, undefined, signal);
    const list: Record<string, any>[] = (Array.isArray(response.models) ? response.models : []).map(obj);
    const item = list.find(entry => (entry.key ?? entry.id) === model);
    const contexts = (Array.isArray(item?.loaded_instances) ? item!.loaded_instances : []).map((instance: unknown) => positive(obj(obj(instance).config).context_length));
    return contexts.length && contexts.every((n: number | undefined) => n !== undefined && n === contexts[0]) ? contexts[0] : undefined;
  });
  if (lmstudio) return lmstudio;
  return attempt(async () => positive(obj((await getJson(`${base}/props`, undefined, signal)).default_generation_settings).n_ctx));
}

/** Actual loaded model context length from Ollama /api/ps. */
function runningContext(ps: Record<string, any>, model: string): number | undefined {
  const running = Array.isArray(ps.models) ? ps.models.map(obj).find((item: Record<string, any>) => item.name === model || item.model === model) : undefined;
  return positive(running?.context_length);
}

/**
 * Ollama hides its server context (OLLAMA_CONTEXT_LENGTH or default) until model load. Sending will load the model anyway,
 * so issue an empty generation request to load without generating and measure actual length. Non-Ollama servers lack this endpoint and return undefined here.
 */
async function loadOllamaContext(base: string, model: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    await getJson(`${base}/api/generate`, { model, prompt: '' }, signal, LOAD_MS);
    return runningContext(await getJson(`${base}/api/ps`, undefined, signal), model);
  } catch { return undefined; }
}

/** Ollama model maximum regardless of increased server settings. Return undefined for other servers or read failures. Call only when stopping for insufficient context. */
export async function readModelMaxContext(baseUrl: string, model: string, signal?: AbortSignal): Promise<number | undefined> {
  try { return ollamaShowContexts(await getJson(`${baseUrl.replace(/\/+$/, '')}/api/show`, { model }, signal)).max; } catch { return undefined; }
}

/** Synchronous cached context for link preparation. */
export function cachedLocalContext(link: Pick<ProviderLink, 'config' | 'model' | 'contextModel'>): number | undefined {
  const { config } = link;
  const model = link.contextModel ?? link.model ?? config.models[0];
  if (config.kind !== 'local' || !config.baseUrl || !model) return undefined;
  const hit = cache.get(key(config.baseUrl, model));
  return hit && Date.now() - hit.at <= CACHE_MS * 5 ? hit.context : undefined;
}

/**
 * Cache for one minute across at most a few dozen server/model pairs. On read failure leave context unknown without refreshing stale values since the server may have changed.
 * Set load only before sending to load an unknown Ollama model first. Passive reads such as list display never load models.
 */
export async function readCachedContext(baseUrl: string, model: string, signal?: AbortSignal, load = false): Promise<number | undefined> {
  return (await readCachedEntry(baseUrl, model, signal, load)).context;
}

async function readCachedEntry(baseUrl: string, model: string, signal: AbortSignal | undefined, load: boolean): Promise<{ context?: number; cached: boolean }> {
  // The app's own server reports its context when it starts. Its other endpoints need the key.
  const own = managedServer(baseUrl);
  if (own) cache.set(key(baseUrl, model), { at: Date.now(), context: own.context, loaded: true, ttl: CACHE_MS });
  const id = key(baseUrl, model);
  const hit = cache.get(id);
  // Ignore passive list values (unknown or configured num_ctx) before sending with load. Trust measured loads to avoid loading twice per turn.
  // Treat values just read during preparation for this turn as fresh.
  if (hit && Date.now() - hit.at <= hit.ttl && (!load || hit.loaded)) return { context: hit.context, cached: Date.now() - hit.at > FRESH_MS };
  const { context, loadFailed } = await readContext(baseUrl, model, signal, load);
  if (signal?.aborted) return { context, cached: false };
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  // Cache load failures such as timeouts only to prevent the same turn's second check. Retry next turn.
  cache.set(id, { at: Date.now(), context, loaded: load, ttl: loadFailed ? FAILED_LOAD_CACHE_MS : CACHE_MS });
  return { context, cached: false };
}

/** Clear the cache. */
const forgetCachedContext = (baseUrl: string, model: string): void => { cache.delete(key(baseUrl, model)); };

/** At turn start set link.context for the selected local model using a one-minute cache. Leave unknown on failure and skip nonlocal links. Return true for cache hits. */
async function warmLinkContext(link: ProviderLink | undefined, selected: string | undefined, signal?: AbortSignal): Promise<boolean> {
  if (!link || link.config.kind !== 'local' || !link.config.baseUrl) return false;
  const model = selected ?? link.model ?? link.config.models[0];
  if (!model) return false;
  link.contextModel = model;
  const { context, cached } = await readCachedEntry(link.config.baseUrl, model, signal, true);
  if (context) link.context = context; else delete link.context;
  return cached;
}

/**
 * Before sending (session preparation, send check or worker), evict a cached value insufficient for this engine and reread once.
 * Avoid stale blocks or run limits after users increase server context and retry immediately. Never reread fresh values.
 */
export async function warmLinkContextFor(engine: string, link: ProviderLink | undefined, selected: string | undefined, signal?: AbortSignal): Promise<void> {
  const cached = await warmLinkContext(link, selected, signal);
  if (!cached || !link?.context || contextFits(engine, link.context)) return;
  forgetCachedContext(link.config.baseUrl!, link.contextModel!);
  await warmLinkContext(link, selected, signal);
}

/** Preparation uses the supplied context first and otherwise reads the cache synchronously. */
export const linkContext = (link: ProviderLink): number | undefined => link.context ?? cachedLocalContext(link);

/** For known local contexts use the lower of the user threshold and 65% of context. */
export function localCompactTokens(user: number, link: ProviderLink | undefined): number {
  const context = link && link.config.kind === 'local' ? linkContext(link) : undefined;
  return context ? Math.min(user, lightContext(context) ? lightCompactAt(context) : localLimits(context).compact) : user;
}

/** Lightweight mode requires known local context with less than minimum headroom after full overhead at 65% (true at 32,768, false at 65,536). Reduce shared memory instructions, app tools and Claude built-ins. */
export function localLightRun(link: ProviderLink | undefined): boolean {
  if (!link || link.config.kind !== 'local') return false;
  const ctx = linkContext(link);
  return ctx !== undefined && lightContext(ctx);
}

/**
 * Filter app tools only in lightweight mode.
 * keepBrowser preserves browser tools when resuming sessions started with them. Codex loads dynamic tools only at startup and would reject later calls if removed.
 */
export function lightAppTools<T extends { name: string }>(link: ProviderLink | undefined, tools: T[] | undefined, keepBrowser = false): T[] | undefined {
  return tools && localLightRun(link) ? tools.filter(tool => !LIGHT_DROPPED_APP_TOOLS.includes(tool.name) && (keepBrowser || !tool.name.startsWith(LIGHT_DROPPED_APP_TOOL_PREFIX))) : tools;
}
