// Header pill and menu that count conversations with browser work, moved unchanged from browser-panel.ts.
import type { PreviewTab } from '../shared/contracts.js';
import { t } from '../shared/i18n/browser.js';
import { folderLabel, opLabelFor, sessionInfo } from './browser-agent-bar.js';
import { openContextMenu, type MenuItem } from './context-menu.js';
import { paneSession, sessionPanes, type Pane } from './state.js';

export interface BrowserSummaryDeps {
  tabs(): PreviewTab[];
  available(): boolean;
  ownersOf(tab: PreviewTab): string[];
  observe(tab: PreviewTab, pane?: Pane): void;
}

/** Returns the function that repaints the pill. */
export function createBrowserSummary(deps: BrowserSummaryDeps): () => void {
  /** Header summary and list include tabs under agent control, awaiting user action or taken over, along with their conversations. */
  function summaryTabs(): { tab: PreviewTab; sessionId: string; handoff: boolean }[] {
    const found: { tab: PreviewTab; sessionId: string; handoff: boolean }[] = [];
    for (const tab of deps.tabs()) {
      if (!tab.handoff && !tab.takeover && !tab.agentActive) continue;
      const sessionId = tab.handoff ? tab.handoff.sessionId : tab.takeover ? tab.takeover.sessionId : tab.ownerSessionId ?? tab.sharedSessionId;
      if (sessionId) found.push({ tab, sessionId, handoff: Boolean(tab.handoff) });
    }
    return found;
  }

  function summaryButton(): HTMLButtonElement | null {
    const element = document.getElementById('browser-summary') as HTMLButtonElement | null;
    if (element && !element.dataset.bound) {
      element.dataset.bound = '1';
      element.addEventListener('click', event => { event.stopPropagation(); openSummary(element); });
    }
    return element;
  }

  /** Header pill counts conversations for browser work, user turns and manual control. Hide for all zeros or no browser. Preserve open menus. */
  function paintSummary() {
    const element = summaryButton();
    if (!element) return;
    const list = summaryTabs();
    const working = new Set<string>();
    const waiting = new Set<string>();
    const taken = new Set<string>();
    for (const { tab } of list) {
      if (tab.agentActive) { const id = tab.ownerSessionId ?? tab.sharedSessionId ?? tab.handoff?.sessionId; if (id) working.add(id); }
      if (tab.handoff) waiting.add(tab.handoff.sessionId);
      if (tab.takeover) taken.add(tab.takeover.sessionId);
    }
    const show = deps.available() && (working.size > 0 || waiting.size > 0 || taken.size > 0);
    element.hidden = !show;
    if (!show) return;
    // Omit zero categories, showing only user turns if that is the only activity.
    const text = [...(working.size ? [t('browser.panel.summaryWork', { n: working.size })] : []), ...(waiting.size ? [t('browser.panel.summaryHandoff', { m: waiting.size })] : []), ...(taken.size ? [t('browser.panel.summaryTakeover', { k: taken.size })] : [])].join(' · ');
    if (element.textContent !== text) element.textContent = text;
  }

  function openSummary(anchorButton: HTMLButtonElement) {
    const list = summaryTabs();
    if (!list.length) return;
    const items: MenuItem[] = list.map(item => {
      const state = item.handoff ? t('browser.panel.stateHandoff') : item.tab.takeover ? t('browser.panel.stateTakeover') : t('browser.panel.summaryAgent');
      const op = opLabelFor(item.tab, item.sessionId);
      const label = `${sessionInfo(item.sessionId).title} · ${folderLabel(item.tab.folder)} · ${state}${op ? ` · ${op}` : ''}`;
      const pane = deps.ownersOf(item.tab).map(id => sessionPanes().find(other => !other.terminal && paneSession(other)?.id === id)).find(found => found);
      return { label, run: () => deps.observe(item.tab, pane) };
    });
    openContextMenu([items], anchorButton);
  }

  return paintSummary;
}
