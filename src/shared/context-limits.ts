/** Auto-compaction thresholds include 150,000 tokens (default) and 200,000. The fresh start limit stays fixed at 250,000. */
export type AutoCompactTokens = 150000 | 200000 | 250000;
export const AUTO_COMPACT_TOKENS: readonly AutoCompactTokens[] = [150000, 200000, 250000];
export const CONTEXT_CAP_TOKENS = 250000;

/**
 * Shared mapping between legacy percentages (50 and 70) and token thresholds for phones, older hosts and older clients.
 * Unmapped thresholds such as 200,000 appear as 50 via the autoCompactToPhone fallback in context-cap.ts. Current peers exchange exact tokens.
 */
export const AUTO_COMPACT_LEGACY = [[50, 150000], [70, 250000]] as const;
export type AutoCompactLegacyPercent = 50 | 70;

/** Snapshot includes both autoCompactTokens and legacy autoCompact for compatibility. */
export interface AutoCompactFields {
  /** Auto-compaction token threshold. null disables it. Older hosts may omit it. */
  autoCompactTokens: AutoCompactTokens | null;
  /** Legacy mapping (50 = 150,000 and 70 = 250,000). Older clients read this directly. Current clients use it only with older hosts. */
  autoCompact: 50 | 70 | null;
}

/** set-auto-compact payload uses tokens for current peers and percent for legacy connections. */
export type SetAutoCompactBody = { tokens: AutoCompactTokens | null } | { percent: 50 | 70 | null };
