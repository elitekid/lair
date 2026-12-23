/** Native limit window parsing and merging functions. */
export interface LimitsNative {
  /** With ids, determine request-only status by ID and write the next expiration time to out[2].
   * Allocate maxWindows + 3 slots for out with ids or the original maxWindows + 2 without. Return the number of slots used.
   * For full queries with clearMode = -1 - usageLimit - 2 * hasReset, out[0] indicates a transition to ready.
   * When copying only new windows, out[1] is -1 for length-only comparison or -2 for ID comparison. Otherwise it is 0.
   * Return 0 on length or count errors or overlapping buffers. Ignore values beyond the returned length. */
  limitWindowPlanInto(
    keys: readonly string[], evidence: Float64Array, incoming: number, full: boolean,
    nowMs: number, maxWindows: number, out: Float64Array, ids?: readonly string[], clearMode?: number,
  ): number;
  limitResetTime(text: string, now: number, wall: (zone: string, phase: number, at: number,
    year: number, month: number, day: number, hour: number, minute: number) => number[]): number;
  /** out[0] holds the window count, followed by seven numbers per window. Return scope and display text concatenated in order. */
  limitUsageWindowsInto(text: string, maximum: number, now: number, wall: Parameters<LimitsNative['limitResetTime']>[2], out: Float64Array): string;
  limitEventWindowsInto(keys: string, rows: Float64Array, inputLength: number): string;
  limitCodexUpdateInto(rows: Float64Array, length: number, fields: string): string | null;
  limitGrokTextInto(text: string, out: Float64Array): boolean;
  limitGrokPeriodInto(used: number, period: string, end: number, out: Float64Array): string;
  limitAgyWindowsInto(fields: string, rows: Float64Array, length: number, used: number): string;
  /** When rows[2] is -1 during readiness checks, only the id input field affects the decision. */
  limitInspectWindowsInto(ids: string, rows: Float64Array, length: number, now: number, mode: number): number;
}

/** Export names used to verify module configuration. */
export const LIMITS_NATIVE: readonly (keyof LimitsNative)[] = [
  'limitWindowPlanInto', 'limitResetTime', 'limitUsageWindowsInto', 'limitEventWindowsInto', 'limitCodexUpdateInto',
  'limitGrokTextInto', 'limitGrokPeriodInto', 'limitAgyWindowsInto', 'limitInspectWindowsInto',
];
