// Engine model entries and local provider types re-exported by contracts.ts.
import type { ModelCompactRange } from './context-limits';
import type { WireText } from './i18n/wire';

/** Default engine login display name and removal flag in Lair. Leave authentication and user HOME untouched. */
export interface EngineLoginSetting {
  name?: string; removed?: true;
  /** Allow credit spending after the limit. */
  creditUse?: true;
}

/**
 * Engine-reported speed tier (Codex serviceTiers). Preserve label and description verbatim.
 * Pass id to the engine. The Claude adapter normalizes initialize supportsFastMode and execution fastMode to 'fast'.
 * The UI prefers descriptionI18n over description when available.
 */
export interface EngineSpeed { id: string; label: string; description?: string; descriptionI18n?: WireText }

/** Selectable model. Send id to the engine. label and note are the engine's display name and description. */
export interface EngineModel { id: string; label: string; note?: string;
  /** Full model ID resolved from an alias (Claude initialize resolvedModel). */
  resolvedModel?: string;
  /** Localization keys and arguments for label and note rendered via wireLocal. */
  labelI18n?: WireText; noteI18n?: WireText;
  /** Reasoning effort levels in reported order. Hide the effort field when absent. */
  efforts?: { value: string; description?: string }[];
  /** Engine-reported default effort for this model. */
  defaultEffort?: string;
  /** Speed tiers in engine account order. If absent, hide the speed row and omit it from requests. */
  speeds?: EngineSpeed[];
  /** Auto-compaction thresholds this model accepts. Absent when the engine does not report its context window. */
  compact?: ModelCompactRange;
  /** Local model provider and context populated by the runtime from provider checks. */
  local?: { providerId: string; kind?: LocalProviderKind; context?: number; warn?: LocalModelWarn } }

/**
 * Fixed IDs previously injected into model lists may remain in settings, chats or delegation policies. If missing from the engine list,
 * preserve the stored ID and consult the mapped entry for capabilities such as effort.
 */
export const STORED_MODEL_FALLBACKS: Readonly<Record<string, string>> = { 'claude-sonnet-5-5': 'sonnet' };

/**
 * Local model providers called by OpenCode, separate from engines.
 * Without a saved list, check the three local addresses in LOCAL_PROVIDER_DEFAULTS. Offline providers quietly report no response.
 */
export type LocalProviderKind = 'ollama' | 'lmstudio' | 'llamacpp';
export const LOCAL_PROVIDER_KINDS: readonly LocalProviderKind[] = ['ollama', 'lmstudio', 'llamacpp'];
export const LOCAL_PROVIDER_DEFAULTS: readonly LocalProviderSetting[] = [
  { id: 'ollama', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', enabled: true },
  { id: 'lmstudio', kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234', enabled: true },
  { id: 'llamacpp', kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', enabled: true },
];
/** Warn below this context size. */
export const LOCAL_CONTEXT_WARN_TOKENS = 32768;
/** Stored provider. id uses 1–24 lowercase ASCII letters, digits or hyphens. OpenCode uses `lair-${id}`. baseUrl is HTTP(S) without path or trailing slash. */
export interface LocalProviderSetting { id: string; kind: LocalProviderKind; baseUrl: string; enabled: boolean }
/** context-tight cannot fit engine instructions, tool descriptions and compaction reserve, causing pre-run failure. context-small is below LOCAL_CONTEXT_WARN_TOKENS. context-unknown means unverified next-request context (e.g. Ollama server defaults). */
export type LocalModelWarn = 'context-tight' | 'context-small' | 'context-unknown';
export interface LocalModelView {
  /** Provider-reported model name such as an Ollama tag. */
  name: string;
  /** Model name sent to OpenCode as `lair-<provider id>/<name>`. */
  engineModel: string;
  /**
   * Verified next-request context in tokens. model uses Ollama num_ctx, server uses llama.cpp n_ctx from /props
   * and loaded uses LM Studio instance context_length. Omit unverified values and set contextSource to unknown. Only this value feeds OpenCode limit.context.
   */
  context?: number;
  contextSource: 'model' | 'server' | 'loaded' | 'unknown';
  /** Observed loaded context (Ollama /api/ps) may reflect another request. Informational only. */
  observedContext?: number;
  /** Maximum supported context, if known. */
  maxContext?: number;
  /** Provider-reported tool calling support, omitted if unknown. */
  tools?: boolean;
  warn?: LocalModelWarn;
}
export interface LocalProviderView extends LocalProviderSetting {
  /** ok means responsive, unreachable means offline, error indicates an unreadable response and checking a pending probe. */
  state: 'ok' | 'unreachable' | 'error' | 'checking';
  /** One-line formal error or connection failure message. */
  detail?: string;
  detailI18n?: WireText;
  version?: string;
  models: LocalModelView[];
  checkedAt?: string;
}
