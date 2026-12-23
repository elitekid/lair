// Help users decide whether to conserve reset credits or usage credits on approval cards.
// Accept only account summaries without importing the service. Select Korean or English via language as for other cards.
import type { EngineInfo, LimitWindow } from '../shared/contracts';
import type { EngineLanguage } from '../shared/engine-text';
import { resetIsNear } from '../logic/limit-now';

export interface ResetCreditFacts {
  name: string;
  limits: EngineInfo['limits'];
  limitResetsAt: string | undefined;
}

const HOUR = 3600_000;

/** Name windows by duration when possible, otherwise use the engine ID. */
function windowName(window: LimitWindow, ko: boolean): string {
  if (window.minutes === 10080) return ko ? /* i18n-keep: paired approval card translations */ '주간' : 'weekly';
  if (window.minutes === 300) return ko ? /* i18n-keep: paired approval card translations */ '5시간' : '5-hour';
  if (window.minutes === 1440) return ko ? /* i18n-keep: paired approval card translations */ '하루' : 'daily';
  return window.label ?? window.id;
}

/**
 * Show account name, usage per window excluding model-specific windows, original reset time, remaining reset credits, earliest expiry and balance with withBalance.
 * Suggest waiting when the original reset is near. Mark missing values unknown without estimating.
 */
export function resetCreditFactsText(facts: ResetCreditFacts, language: EngineLanguage, withBalance: boolean, now = Date.now()): string {
  const ko = language === 'ko';
  const locale = ko ? 'ko-KR' : 'en-US';
  const unknown = ko ? /* i18n-keep: paired approval card translations */ '모름' : 'unknown';
  const time = (iso: string | undefined): string => {
    const at = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(at) ? new Date(at).toLocaleString(locale) : unknown;
  };
  const windows = (facts.limits?.windows ?? []).filter(window => !window.scope);
  const used = windows.length ? windows.map(window => `${windowName(window, ko)} ${window.usedPercent}%`).join(' · ') : unknown;
  const fullest = windows.reduce<LimitWindow | undefined>((best, window) => !best || window.usedPercent > best.usedPercent ? window : best, undefined);
  const originalReset = facts.limitResetsAt ?? fullest?.resetsAt;
  const resetCredits = facts.limits?.resetCredits;
  const lines = [
    ko ? /* i18n-keep: paired approval card translations */ `계정: ${facts.name}` : `Account: ${facts.name}`,
    ko ? /* i18n-keep: paired approval card translations */ `쓴 비율: ${used}` : `Used: ${used}`,
    ko ? /* i18n-keep: paired approval card translations */ `원래 초기화 시각: ${time(originalReset)}` : `Original reset time: ${time(originalReset)}`,
    ko ? /* i18n-keep: paired approval card translations */ `남은 초기화권: ${resetCredits ? /* i18n-keep: paired approval card translations */ `${resetCredits.available}개` : unknown}` : `Reset credits left: ${resetCredits ? resetCredits.available : unknown}`,
    ko ? /* i18n-keep: paired approval card translations */ `가장 빠른 만료: ${time(resetCredits?.earliestExpiresAt)}` : `Earliest expiry: ${time(resetCredits?.earliestExpiresAt)}`,
  ];
  if (withBalance) {
    const credits = facts.limits?.credits;
    const balance = credits?.balance !== undefined && Number.isFinite(Number(credits.balance)) ? Number(credits.balance).toLocaleString(locale, { maximumFractionDigits: 0 }) : undefined;
    const shown = !credits ? unknown : credits.unlimited ? (ko ? /* i18n-keep: paired approval card translations */ '무제한' : 'unlimited') : balance ?? (credits.hasCredits ? (ko ? /* i18n-keep: paired approval card translations */ '있음(잔액 모름)' : 'available (balance unknown)') : unknown);
    lines.push(ko ? /* i18n-keep: paired approval card translations */ `크레딧 잔액: ${shown}` : `Credit balance: ${shown}`);
  }
  if (resetIsNear(originalReset, now)) {
    const hours = Math.max(1, Math.round((Date.parse(originalReset!) - now) / HOUR));
    // The withBalance card concerns conserving usage credits instead of reset credits. Put the advice first because cards collapse long text.
    lines.unshift(ko ? /* i18n-keep: paired approval card translations */ `원래 초기화가 ${hours}시간 뒤입니다. 기다리면 ${withBalance ? /* i18n-keep: paired approval card translations */ '크레딧을' : /* i18n-keep: paired approval card translations */ '초기화권을'} 아낄 수 있습니다.`
      : `The original reset is in ${hours} hour(s). Waiting can save ${withBalance ? 'credits' : 'a reset credit'}.`);
  }
  // End reset credit cards with a warning that manual resets may shift the next scheduled reset. Keep the imminent reset notice first.
  if (!withBalance) lines.push(ko ? /* i18n-keep: paired approval card translations */ '다음 초기화 일정이 바뀔 수 있습니다.' : 'The next scheduled reset may change.');
  return lines.join('\n');
}
