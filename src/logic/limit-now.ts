import type { EngineInfo, EngineLimits, LimitWindow } from '../shared/contracts';

export const LIMIT_STALE_MS = 30 * 60_000;
export const LIMIT_REFRESH_MS = 5 * 60_000;

/**
 * IDs of windows reported only by request errors, outside normal limit queries.
 * Preserve these across full query merges until the evidence expires at checkedAt plus minutes.
 */
export const REQUEST_ONLY_WINDOW_IDS: readonly string[] = ['grok-free'];

export const isRequestOnly = (window: LimitWindow) => REQUEST_ONLY_WINDOW_IDS.includes(window.id);

function evidenceEnd(window: LimitWindow): number {
  if (typeof window.minutes !== 'number') return NaN;
  return Date.parse(window.checkedAt) + window.minutes * 60_000;
}

/** Request-only evidence is valid only if both duration and receipt time are known and it has yet to expire. */
export function evidenceAlive(window: LimitWindow, now: number): boolean {
  return evidenceEnd(window) > now;
}

export function exhaustedAndAlive(window: LimitWindow, now: number): boolean {
  return window.usedPercent >= 100 && evidenceAlive(window, now);
}

/** Does any request-only window still have valid error evidence of usage at or above 100%? */
export function hasLiveLimitEvidence(limits: EngineLimits | undefined, now = Date.now()): boolean {
  if (!limits) return false;
  const { windows } = limits;
  for (let i = 0; i < windows.length; i++) {
    const window = windows[i];
    if (isRequestOnly(window) && exhaustedAndAlive(window, now)) return true;
  }
  return false;
}

/**
 * Next future timestamp in ms when isLimitedNow could change, or undefined if none.
 * Consider limitResetsAt when it determines the current limit and active request-only evidence expiry (checkedAt plus minutes).
 */
export function nextLimitChangeAt(info: Pick<EngineInfo, 'state' | 'limitResetsAt' | 'limits'>, now = Date.now()): number | undefined {
  let next: number | undefined;
  if (info.state === 'usage-limit' && info.limitResetsAt) {
    const resets = Date.parse(info.limitResetsAt);
    if (Number.isFinite(resets) && resets > now) next = resets;
  }
  if (!info.limits) return next;
  for (const window of info.limits.windows) {
    if (!isRequestOnly(window)) continue;
    const end = evidenceEnd(window);
    if (end > now && (next === undefined || end < next)) next = end;
  }
  return next;
}

/**
 * Current limit check for the account menu. The backend uses rating.pruv.
 * Active limit evidence blocks in any state. With a reset time, usage-limit also blocks until that time.
 * Without a reset time, usage-limit clears only once all request-only windows expire. It stays blocked if none exist.
 */
export function isLimitedNow(info: Pick<EngineInfo, 'state' | 'limitResetsAt' | 'limits'>, now = Date.now()): boolean {
  if (info.state !== 'usage-limit') return hasLiveLimitEvidence(info.limits, now);
  const resets = info.limitResetsAt ? Date.parse(info.limitResetsAt) : NaN;
  if (Number.isFinite(resets)) return resets > now || hasLiveLimitEvidence(info.limits, now);
  // Without a reset time, any active request-only window blocks regardless of usage percentage.
  if (!info.limits) return true;
  let found = false;
  for (const window of info.limits.windows) {
    if (!isRequestOnly(window)) continue;
    if (evidenceAlive(window, now)) return true;
    found = true;
  }
  return !found;
}

/** True only when Codex reports unlimited credits or a remaining balance. Unknown credit status returns false. */
export function creditsAvailable(limits: EngineLimits | undefined): boolean {
  const credits = limits?.credits;
  return !!credits && (credits.unlimited || credits.hasCredits);
}

/** Highlight the option to save a reset credit when the scheduled reset falls within this interval. */
const RESET_NEAR_MS = 48 * 60 * 60 * 1000;

/** Check for an upcoming reset for display only. Unknown or past times return false. This does not affect limit checks. */
export function resetIsNear(resetsAt: string | undefined, now = Date.now()): boolean {
  const at = resetsAt ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(at) && at > now && at - now <= RESET_NEAR_MS;
}
