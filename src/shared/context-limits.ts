/** Auto-compaction threshold in tokens, any whole number within AUTO_COMPACT_MIN_TOKENS and AUTO_COMPACT_MAX_TOKENS. Without one, the engine compacts at its own point. */
export type AutoCompactTokens = number;
/** Suggested thresholds shown as shortcuts next to free entry. */
export const AUTO_COMPACT_TOKENS: readonly AutoCompactTokens[] = [150000, 200000, 300000];
/** Lowest accepted threshold. Engine instructions and tool descriptions alone take tens of thousands of tokens, so lower values would compact on every request. */
export const AUTO_COMPACT_MIN_TOKENS = 50000;
/** Highest storable threshold. The limit that applies to a model comes from EngineModel.compact. */
export const AUTO_COMPACT_MAX_TOKENS = 2000000;

/**
 * Shared mapping between legacy percentages (50 and 70) and token thresholds for phones, older hosts and older clients.
 * Unmapped thresholds such as 200,000 appear as 50 via the autoCompactToPhone fallback in context-cap.ts. Current peers exchange exact tokens.
 */
export const AUTO_COMPACT_LEGACY = [[50, 150000], [70, 250000]] as const;
export type AutoCompactLegacyPercent = 50 | 70;

/** Thresholds one model accepts, derived from what the engine reports. default is the engine's own compaction point when known. */
export interface ModelCompactRange { min: number; max: number; default?: number }

/** Snapshot includes both autoCompactTokens and legacy autoCompact for compatibility. */
export interface AutoCompactFields {
  /** Global auto-compaction token threshold. null uses the engine default. Older hosts may omit it. */
  autoCompactTokens: AutoCompactTokens | null;
  /** Legacy mapping (50 = 150,000 and 70 = 250,000). Older clients read this directly. Current clients use it only with older hosts. */
  autoCompact: 50 | 70 | null;
}

/** set-auto-compact payload uses tokens for current peers and percent for legacy connections. */
export type SetAutoCompactBody = { tokens: AutoCompactTokens | null } | { percent: 50 | 70 | null };
