import type { EngineId } from './core-types';

// Engines visible in releases. Hide unlisted engines from selection, settings, delegation, AI tools and phones and treat them as disabled regardless of saved settings.
// History remains readable but new requests fail with engine-hidden. Adding a tested engine here restores access throughout. See logic/engines.ts.
export const PUBLIC_ENGINE_IDS: readonly EngineId[] = ['codex', 'claude', 'agy', 'grok'];
// Release visibility of local connections (Ollama, LM Studio, llama.cpp, local-model-connect and local-model-scan). When false, hide UI and AI tools and reject requests.
export const LOCAL_MODELS_PUBLIC = false;
/** Exclude these AI app actions when LOCAL_MODELS_PUBLIC is off, including OpenCode local provider checks and saves. */
export const LOCAL_MODEL_ACTIONS: readonly string[] = ['request.local-model-connect', 'request.local-model-scan', 'request.local-model-unload', 'request.local-server-state', 'request.local-server-run', 'request.local-server-find',
  'request.check-local-providers', 'request.set-local-providers', 'request.local-handoff-draft'];

// Engines disabled until explicitly enabled. Use these defaults only where engineEnabled has no user override.
export const DEFAULT_OFF_ENGINE_IDS: readonly EngineId[] = ['opencode', 'kiro', 'qwen', 'gemini', 'copilot', 'cursor'];

/** Resolved booleans for every engine from engineEnabledMap in logic/engines.ts. */
export type EngineEnabled = Record<EngineId, boolean>;
/** Persist only engines changed by the user. */
export type EngineEnabledSaved = Partial<Record<EngineId, boolean>>;
