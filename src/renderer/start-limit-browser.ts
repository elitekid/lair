import type { startLimit } from '../logic/start-pick.js';
import { evidenceAlive, isLimitedNow, isRequestOnly, LIMIT_STALE_MS } from '../logic/limit-now.js';
import { windowAppliesToModel } from '../logic/limit-scope.js';
import { engineListedModel } from './listed-model-browser.js';

// Regardless of credit use, show only the selected model's blocking reason on the recovery screen.
export const browserStartLimit: typeof startLimit = (engine, info, id, now) => {
  const entry = info.models && engineListedModel(engine, info.models, id);
  const model = { id, label: entry?.label, labelI18n: entry?.labelI18n };
  const accountBlocked = isLimitedNow(info, now);
  const reset = accountBlocked && info.state === 'usage-limit' && info.limitResetsAt ? Date.parse(info.limitResetsAt) : NaN;
  let accountTimed = Number.isFinite(reset) && reset > now;
  let latest = accountTimed ? reset : -Infinity;
  let undated = false;
  let full = false;
  let scope: string | undefined;
  const windows = info.limits?.windows;
  if (windows) {
    for (let i = 0; i < windows.length; i++) {
      const window = windows[i];
      if (isRequestOnly(window)) {
        if (accountBlocked && window.usedPercent >= 100 && evidenceAlive(window, now)) {
          accountTimed = true;
          latest = Math.max(latest, Date.parse(window.checkedAt) + (window.minutes as number) * 60_000);
        }
        continue;
      }
      if (!windowAppliesToModel(window, model)) continue;
      const at = Date.parse(window.resetsAt || window.checkedAt);
      if (!Number.isFinite(at) || !(window.resetsAt ? at > now : now - at <= LIMIT_STALE_MS)) continue;
      if (window.usedPercent >= 100) {
        // Retain the first window's scope only if all are model-specific.
        if (!full || !window.scope) scope = window.scope;
        full = true;
        if (window.resetsAt) latest = Math.max(latest, at);
        else undated = true;
      }
    }
  }
  if (!accountBlocked && !full) return undefined;
  const modelScope = !accountBlocked && scope ? scope : undefined;
  return {
    reason: modelScope ? 'model-limit' : 'limit',
    scope: modelScope,
    resetAt: undated || (accountBlocked && !accountTimed) ? undefined : latest,
  };
};
