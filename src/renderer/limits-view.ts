// Share usage limit display helpers between the model picker and bottom status bar
// to keep wording, colors and window names consistent.
import { ENGINE_LABELS, type EngineId, type EngineInfo, type EngineLimits, type EngineState, type LimitWindow } from '../shared/contracts.js';
import { creditsAvailable, LIMIT_REFRESH_MS, LIMIT_STALE_MS } from '../logic/limit-now.js';
import { t as common } from '../shared/i18n/common.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as mt } from '../shared/i18n/work-misc.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { acceptSnapshot, scheduleRender } from './state.js';

export { LIMIT_REFRESH_MS, LIMIT_STALE_MS as STALE_MS };
/** Suppress repeated queries for the same engine and account in this view when events overlap before a response. */
const SENT_GUARD_MS = 30_000;
const WINDOW_ORDER = ['five_hour', 'seven_day', 'primary', 'secondary'];

/** Name windows under 60 minutes by minute count. Indicate unknown duration when unavailable. */
export function windowLabel(window: LimitWindow): string {
  const minutes = window.minutes;
  const base = window.label ? mt('workMisc.limits.labeled', { label: wireLocal(window.labelI18n, window.label) }) : minutes === 300 ? mt('workMisc.limits.fiveHour') : minutes === 10080 ? mt('workMisc.limits.weekly') : minutes === 1440 ? mt('workMisc.limits.daily')
    : minutes && minutes % 1440 === 0 ? mt('workMisc.limits.days', { n: minutes / 1440 }) : minutes && minutes % 60 === 0 ? mt('workMisc.limits.hours', { n: minutes / 60 })
    : minutes ? mt('workMisc.limits.minutes', { n: minutes }) : window.id === 'secondary' ? mt('workMisc.limits.secondary') : mt('workMisc.limits.primary');
  return window.scope ? mt('workMisc.limits.scoped', { base, scope: window.scope }) : base;
}

const pad = (value: number) => String(value).padStart(2, '0');
const clock = (iso: string) => { const date = new Date(iso); return `${pad(date.getHours())}:${pad(date.getMinutes())}`; };

/** Format times for today, tomorrow or a specific month, day and weekday. */
export function whenLabel(iso: string): string {
  const date = new Date(iso);
  const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(date) - start(new Date())) / 86_400_000);
  const day = days === 0 ? common('common.time.today') : days === 1 ? mt('workMisc.limits.tomorrow') : days === -1 ? common('common.time.yesterday')
    : mt('workMisc.limits.dayWithWeekday', { month: date.getMonth() + 1, day: date.getDate(), weekday: date.getDay() });
  return `${day} ${clock(iso)}`;
}

/** Warn at 80% and mark danger at 100% or higher. */
export function limitLevel(percent: number): 'ok' | 'warn' | 'danger' { return percent >= 100 ? 'danger' : percent >= 80 ? 'warn' : 'ok'; }
export const percentLabel = (percent: number) => `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;
export const passed = (window: LimitWindow) => Boolean(window.resetsAt && Date.parse(window.resetsAt) <= Date.now());
/** Check whether this window's data is over 30 minutes old independently of engine-wide receipt time. */
export const windowStale = (window: LimitWindow) => Date.now() - Date.parse(window.checkedAt) > LIMIT_STALE_MS;

/** Never show a window's old percentage as current after its reset time. */
export function windowText(window: LimitWindow, engine: string): string {
  const label = windowLabel(window);
  // If rechecking after reset still returns the old window, the engine has yet to report a new one. Claude reports after the next request.
  if (passed(window)) {
    const stale = Date.parse(window.checkedAt) > Date.parse(window.resetsAt!);
    return stale ? mt('workMisc.limits.passedStale', { label, when: whenLabel(window.resetsAt!), engine }) : mt('workMisc.limits.passedUnchecked', { label, when: whenLabel(window.resetsAt!) });
  }
  const reset = window.resetsAt ? mt('workMisc.limits.resetAt', { when: whenLabel(window.resetsAt) }) : window.resetsText ? mt('workMisc.limits.resetText', { text: window.resetsText }) : '';
  return mt('workMisc.limits.used', { label, pct: percentLabel(window.usedPercent), reset });
}

export function sortedWindows(limits: EngineLimits): LimitWindow[] {
  const rank = (window: LimitWindow) => ((WINDOW_ORDER.indexOf(window.id) + 1) || 9) * 2 + (window.scope ? 1 : 0);
  return [...limits.windows].sort((a, b) => rank(a) - rank(b) || (a.scope ?? '').localeCompare(b.scope ?? ''));
}

/** Omit subscription limits for API key and Bedrock accounts. */
export const subscription = (info: EngineInfo) => info.account?.kind !== 'api-key' && info.account?.kind !== 'bedrock';

/** Choose the most used reported window for the account badge and status chip. Leave absent when unreported without inventing 0%.
 * When all windows are model-group specific, as with agy, choose among them. */
export function topWindow(limits: EngineLimits | undefined): LimitWindow | undefined {
  const live = (limits?.windows ?? []).filter(window => !passed(window));
  const pool = live.some(window => !window.scope) ? live.filter(window => !window.scope) : live;
  return pool.sort((a, b) => b.usedPercent - a.usedPercent)[0];
}

/** First line includes usage limits, reporting engine and last check. Status details have a separate title and omit the prefix. */
// When withTitle is false, omit the usage limits prefix directly without regex trimming localized text.
export function limitsHead(engine: EngineId, limits: EngineLimits | undefined, windows: LimitWindow[], withTitle = true): string {
  const label = ENGINE_LABELS[engine];
  const parts = limits?.checkedAt && windows.length
    ? [mt('workMisc.limits.head.reported', { engine: label }), mt('workMisc.limits.head.lastChecked', { when: whenLabel(limits.checkedAt) }), limits.checking ? mt('workMisc.limits.head.rechecking') : '']
    : [limits?.checking ? mt('workMisc.limits.head.checking') : ''];
  return [withTitle ? mt('workMisc.limits.head.title') : '', ...parts].filter(Boolean).join(' · ');
}

/** If request events refreshed only some windows, show separate receipt times for the others. Otherwise return empty text. */
export function olderNote(limits: EngineLimits, window: LimitWindow): string {
  return limits.checkedAt && Date.parse(limits.checkedAt) - Date.parse(window.checkedAt) > 60_000 ? mt('workMisc.limits.olderNote', { when: whenLabel(window.checkedAt) }) : '';
}

/** Share notices for reached limits, failed rechecks and missing reports between model picker and status details. */
export function limitNotes(engine: EngineId, info: EngineInfo, windows: LimitWindow[]): string[] {
  const label = ENGINE_LABELS[engine];
  const limits = info.limits;
  const notes: string[] = [];
  if (info.state === 'usage-limit') {
    // Codex falls back to available credits. Suppress the possible failure warning in that case.
    notes.push(mt(creditsAvailable(limits) ? 'workMisc.limits.limitedWithCredits' : 'workMisc.limits.limited', { until: info.limitResetsAt ? mt('workMisc.limits.limitedUntil', { when: whenLabel(info.limitResetsAt), engine: label }) : '' }));
  }
  if (limits?.error) {
    const error = wireLocal(limits.errorI18n, limits.error);
    notes.push(windows.length ? mt('workMisc.limits.recheckFailed', { error }) : mt('workMisc.limits.checkFailed', { error }));
  } else if (!windows.length && !limits?.checking) notes.push(mt('workMisc.limits.notReported', { engine: label }));
  notes.push(...creditNotes(info.limits, info.state));
  return notes;
}

/** Return empty text for missing credit data or neither credits nor unlimited access. Avoid empty rows or fabricated zeros. */
export function creditsLabel(limits: EngineLimits | undefined): string {
  const credits = limits?.credits;
  if (!credits || (!credits.unlimited && !credits.hasCredits)) return '';
  if (credits.unlimited) return mt('workMisc.limits.creditsUnlimited');
  const raw = credits.balance;
  const amount = raw === undefined || raw === null || String(raw).trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(amount)) return mt('workMisc.limits.creditsNoBalance');
  return mt('workMisc.limits.credits', { balance: amount.toLocaleString(uiLocale(), { maximumFractionDigits: Math.abs(amount) >= 100 ? 0 : 2 }) });
}

/** When a limited account has credits, add a notice that sending may consume them. */
export function creditNotes(limits: EngineLimits | undefined, state: EngineState | undefined): string[] {
  const label = creditsLabel(limits);
  if (!label) return [];
  return state === 'usage-limit' && creditsAvailable(limits) ? [label, mt('workMisc.limits.creditsAfterLimit')] : [label];
}

/** Last query sent per engine and account to prevent duplicates in this view. */
const sentAt = new Map<string, number>();
/** Track pending responses by engine and account until receipt to prevent overlaps even with force. */
const inFlight = new Map<string, Promise<void>>();
const limitKey = (engine: EngineId, account?: string) => `${engine}:${account ?? ''}`;
/** Check whether this view awaits a response. Track actual limit check completion separately via info.limits.checking. */
export const limitsRequesting = (engine: EngineId, account?: string): boolean => inFlight.has(limitKey(engine, account));
/** Pending response promise resolves after snapshot application or rejects on request failure. Undefined if absent. */
export const limitsPending = (engine: EngineId, account?: string): Promise<void> | undefined => inFlight.get(limitKey(engine, account));

/**
 * Query if values are missing or the last attempt was over five minutes ago. Skip unready engines. For additional accounts,
 * query the selected account's limits using engine info switched to that account.
 * Manual force bypasses the five-minute rule. Skip active checks or queries sent within 30 seconds in this view. Even force cannot duplicate a pending response.
 * Return true if sent. The immediate backend snapshot signals startup only. Apply manual snapshots directly and redraw automatic results on backend change events.
 */
export function refreshLimits(engine: EngineId, info: EngineInfo | undefined, account?: string, force = false): boolean {
  if (!info?.available || info.state === 'checking' || info.limits?.checking || !subscription(info)) return false;
  const key = limitKey(engine, account);
  if (inFlight.has(key)) return false;
  const last = Date.parse(info.limits?.attemptedAt ?? info.limits?.checkedAt ?? '');
  if (!force && Number.isFinite(last) && Date.now() - last < LIMIT_REFRESH_MS) return false;
  if (!force && Date.now() - (sentAt.get(key) ?? 0) < SENT_GUARD_MS) return false;
  sentAt.set(key, Date.now());
  const pending = window.lair.request({ kind: 'check-limits', engine, ...(account ? { account } : {}) }).then(
    snapshot => {
      inFlight.delete(key);
      if (force) acceptSnapshot(snapshot);
      // Redraw once after releasing the pending request button lock.
      scheduleRender();
    },
    (reason: unknown) => {
      inFlight.delete(key);
      sentAt.delete(key);
      scheduleRender();
      throw reason;
    },
  );
  inFlight.set(key, pending);
  // Handle rejection even when nobody is waiting.
  pending.catch(() => undefined);
  return true;
}
