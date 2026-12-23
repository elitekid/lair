// Share Codex reset pass and credit status, eligibility, wording and reset actions across limit popovers, account menus and settings.
// Pass use is irreversible. Confirm first and send exactly once without automatic retries.
// A thrown request means interrupted delivery and unknown outcome. Refresh limits without assuming whether the pass was used.
import type { EngineId, EngineInfo, EngineAccountView, EngineLimits, ResetCreditOutcome } from '../shared/contracts.js';
import { creditsAvailable, resetIsNear } from '../logic/limit-now.js';
import { t as mt } from '../shared/i18n/work-misc.js';
import { creditsLabel, passed, percentLabel, refreshLimits, sortedWindows, topWindow, whenLabel, windowLabel } from './limits-view.js';
import { confirmDialog, toast } from './modals.js';
import { app, scheduleRender } from './state.js';
import { node } from './util.js';

const validTime = (iso: string | undefined): iso is string => Boolean(iso) && Number.isFinite(Date.parse(iso!));

/** Pass summary, empty when unknown (distinct from zero). Append earliest known expiration. */
export function resetCreditsLabel(limits: EngineLimits | undefined): string {
  const credits = limits?.resetCredits;
  if (!credits) return '';
  const count = mt('workMisc.reset.count', { n: credits.available });
  return validTime(credits.earliestExpiresAt) ? `${count} · ${mt('workMisc.reset.earliest', { when: whenLabel(credits.earliestExpiresAt) })}` : count;
}

export { resetCreditOffered } from '../logic/reset-credit.js';

/** Accounts with confirmation or submission in progress here, keyed by engine:account. */
const pending = new Set<string>();
const keyOf = (engine: EngineId, id: string) => `${engine}:${id}`;
export const resetCreditBusy = (engine: EngineId, id: string): boolean => pending.has(keyOf(engine, id));

/** Show post-limit credit usage in account menus and settings when enabled or credits are reported. */
export const creditUseOffered = (limits: EngineLimits | undefined, on: boolean): boolean => on || creditsAvailable(limits);

/** Settings credit status is unknown without data, none if absent and limited, otherwise the existing credit label. */
export function creditStatusLabel(limits: EngineLimits | undefined): string {
  const credits = limits?.credits;
  if (!credits) return mt('workMisc.reset.creditUnknown');
  if (!credits.hasCredits && !credits.unlimited) return mt('workMisc.reset.creditNone');
  return creditsLabel(limits);
}

/** Adapt additional accounts to default engine information for limit eligibility checks. */
export const accountProbe = (info: EngineInfo, view: EngineAccountView): EngineInfo =>
  ({ ...info, available: view.available, state: view.state, limits: view.limits, account: { kind: view.state === 'login-required' ? 'none' : 'other' } });

/** Refresh using the current snapshot instead of confirmation-time state. Fall back to supplied data. */
function latestInfo(engine: EngineId, id: string, fallback: EngineInfo): EngineInfo {
  const current = app.snapshot?.engines?.[engine];
  if (!current) return fallback;
  if (id === 'default') return current;
  const view = current.accounts?.find(item => item.id === id);
  return view ? accountProbe(current, view) : fallback;
}

/** Build confirmation rows with textContent throughout so no escaping is needed. */
function confirmContent(name: string, limits: EngineLimits | undefined, resetsAt: string | undefined): HTMLElement {
  const box = node('div', 'reset-credit-confirm');
  const line = (text: string, className = '') => box.append(node('p', `reset-credit-line${className ? ` ${className}` : ''}`, text));
  if (resetIsNear(resetsAt)) {
    const hours = Math.max(1, Math.ceil((Date.parse(resetsAt!) - Date.now()) / 3_600_000));
    const warn = node('p', 'reset-credit-line reset-credit-warn', mt('workMisc.reset.near', { n: hours }));
    warn.setAttribute('role', 'alert');
    box.append(warn);
  }
  line(mt('workMisc.reset.lineAccount', { name }));
  if (limits) for (const window of sortedWindows(limits)) {
    if (window.scope || passed(window)) continue;
    line(mt('workMisc.reset.lineUsed', { label: windowLabel(window), pct: percentLabel(window.usedPercent) }));
  }
  if (validTime(resetsAt)) line(mt('workMisc.reset.lineResets', { when: whenLabel(resetsAt) }));
  const credits = limits?.resetCredits;
  if (credits) line(mt('workMisc.reset.lineRemaining', { n: credits.available }));
  if (validTime(credits?.earliestExpiresAt)) line(mt('workMisc.reset.lineEarliest', { when: whenLabel(credits!.earliestExpiresAt!) }));
  if (validTime(limits?.checkedAt)) line(mt('workMisc.reset.lineChecked', { when: whenLabel(limits!.checkedAt!) }));
  return box;
}

/** Map outcome codes alone to notices. Use unknown for unrecognized codes. */
const DONE_TEXT = {
  reset: 'workMisc.reset.done.reset',
  nothingToReset: 'workMisc.reset.done.nothingToReset',
  noCredit: 'workMisc.reset.done.noCredit',
  alreadyRedeemed: 'workMisc.reset.done.alreadyRedeemed',
  unsupported: 'workMisc.reset.done.unsupported',
  busy: 'workMisc.reset.done.busy',
  unavailable: 'workMisc.reset.done.unavailable',
  unknown: 'workMisc.reset.done.unknown',
} as const satisfies Record<ResetCreditOutcome, string>;
/** Refresh potentially stale limits once alongside notification. The execution service refreshes reset outcomes. */
const REREAD: ReadonlySet<string> = new Set<ResetCreditOutcome>(['unknown', 'nothingToReset', 'noCredit', 'alreadyRedeemed']);

/**
 * Ignore Reset now during confirmation or submission for this account. Cancellation sends nothing.
 * info contains current engine data (accountProbe for extra accounts). limitResetsAt is the original scheduled reset.
 */
export async function useResetCredit(engine: EngineId, id: string, name: string, info: EngineInfo, limitResetsAt?: string): Promise<void> {
  const key = keyOf(engine, id);
  if (pending.has(key)) return;
  pending.add(key);
  scheduleRender();
  try {
    let confirmed = false;
    try {
      confirmed = await confirmDialog({
        title: mt('workMisc.reset.title'),
        body: mt('workMisc.reset.body'),
        confirmLabel: mt('workMisc.reset.button'),
        defaultCancel: true,
        content: confirmContent(name, info.limits, limitResetsAt ?? topWindow(info.limits)?.resetsAt),
      });
    } catch { confirmed = false; }
    if (!confirmed) return;
    scheduleRender();
    const account = id === 'default' ? undefined : id;
    let outcome: ResetCreditOutcome = 'unknown';
    let sent = true;
    let limitsRead = false;
    try {
      const response = await window.lair.request({ kind: 'account-reset-credit', engine, account: id === 'default' ? 'default' : id });
      const received: string = response.outcome;
      limitsRead = response.limitsRead === true;
      // Treat unfamiliar codes from newer services as unknown outcomes.
      if (received in DONE_TEXT) outcome = received as ResetCreditOutcome;
    } catch {
      sent = false;
    }
    // If refresh after use failed, avoid claiming success and fetch limits once more. Branch only on outcome and limitsRead.
    const notRead = outcome === 'reset' && !limitsRead;
    toast(mt(notRead ? 'workMisc.reset.done.resetNotRead' : DONE_TEXT[outcome]), outcome === 'reset' ? 4000 : 7000);
    if (!sent || notRead || REREAD.has(outcome)) refreshLimits(engine, latestInfo(engine, id, info), account, true);
  } finally {
    pending.delete(key);
    scheduleRender();
  }
}
