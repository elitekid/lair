// Engine toggle requests and rejection codes. See engine-release-data.ts for map types and logic/engines.ts for decisions.
import type { EngineId } from './core-types';

/** Enable or disable an engine. Disabled engines disappear from new selections while existing chats and schedules continue running. Keep at least one engine enabled. */
export interface SetEngineEnabledRequest {
  kind: 'set-engine-enabled';
  engine: EngineId;
  enabled: boolean;
}

/** Update only supplied engine auto-update settings. Supply either on for the global switch (default off) or engine and enabled together for one engine (default on). When enabled, check every six hours and automatically upgrade supported engines when idle. */
export interface SetEngineAutoUpdateRequest {
  kind: 'set-engine-auto-update';
  on?: boolean;
  engine?: EngineId;
  enabled?: boolean;
}

/** Read a summary of auto-update settings and each engine's pending work, progress, results, installed version and latest version without making changes. */
export interface EngineAutoUpdateStateRequest {
  kind: 'engine-auto-update-state';
}

/** The UI branches on codes. 'engine-off' rejects selecting a disabled engine, 'last-engine' rejects disabling the last active engine and 'engine-hidden' rejects new requests (even in existing chats) outside PUBLIC_ENGINE_IDS or using hidden local connections. */
export const ENGINE_SWITCH_REFUSALS = { off: 'engine-off', last: 'last-engine', hidden: 'engine-hidden' } as const;

/** Engine toggles and automatic update settings and status requests included in the app request union. */
export type EngineSwitchRequest =
  | SetEngineEnabledRequest
  | SetEngineAutoUpdateRequest
  | EngineAutoUpdateStateRequest;
