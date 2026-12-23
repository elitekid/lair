// Reason to block address input only while AI operates this tab, or empty if allowed. Use the same agentWork as the bar and border.
// Address submission, suggestion selection and readOnly all share this check.
import { t } from '../shared/i18n/browser.js';
import type { PreviewTab } from '../shared/contracts.js';
import { agentWork, sessionInfo } from './browser-agent-bar.js';

export function addressAiLock(tab: PreviewTab | undefined): string {
  const work = agentWork(tab);
  return work ? t('browser.panel.agentUsing', { title: sessionInfo(work.sessionId).title }) : '';
}

/**
 * Route a user-entered address nowhere (null) if lock is nonempty.
 * Leave idle AI-owned tabs (ownerSessionId) intact and open a new user tab ('open'). Navigate user tabs in place ('move').
 * The caller computes addressAiLock once and passes it as lock.
 */
export function addressSubmitMode(tab: PreviewTab | undefined, lock: string): 'move' | 'open' | null {
  if (lock) return null;
  // Navigate a tab held by the user after takeover like a user tab.
  return tab && (!tab.ownerSessionId || tab.takeover?.state === 'held') ? 'move' : 'open';
}
