// Render target and follow rows below tabs and the viewport border. Moved paintTarget, paintFollow and paintAgentFrame from browser-panel.ts.
// Accept only elements and resolved values, independent of panel state.
import type { PreviewTab } from '../shared/contracts.js';
import { engineMarkColor } from './brand.js';
import { agentWork, folderLabel, sessionInfo } from './browser-agent-bar.js';
import { button } from './browser-buttons.js';
import { ownersOf, tabName } from './browser-tab-strip.js';
import { node } from './util.js';
import { t } from '../shared/i18n/browser.js';

/** Below tabs show assigned chat and working folder or a no-shared-chat message. Prefix remote tabs and hide when no tab exists. pinned marks pinned tabs and relay marks connected computer tabs. */
export function paintTargetLine(line: HTMLElement, tab: PreviewTab | undefined, state: { pinned: boolean; relay: boolean }) {
  line.hidden = !tab;
  if (!tab) { line.textContent = ''; return; }
  const owner = ownersOf(tab)[0];
  const text = state.pinned
    ? t('browser.panel.pinnedLine', { title: owner ? sessionInfo(owner).title : tabName(tab) })
    : [...(state.relay ? [t('browser.panel.targetRelay')] : []), owner ? sessionInfo(owner).title : t('browser.panel.targetNone'), folderLabel(tab.folder)].join(' · ');
  if (line.textContent !== text) { line.textContent = text; line.title = text; }
}

/** While editing the address, report when the focused chat starts work in another tab. Hide if target is absent, gone or already visible. Go calls go with its tab ID. */
export function paintFollowLine(line: HTMLElement, tab: PreviewTab | undefined, target: PreviewTab | undefined, go: (tabId: string) => void) {
  const show = Boolean(target && target.id !== tab?.id);
  line.hidden = !show;
  if (!show || !target) { line.replaceChildren(); return; }
  if (line.dataset.tab === target.id && line.childElementCount) return;
  line.dataset.tab = target.id;
  const goButton = button(t('browser.panel.followGo'), 'browser-agent-stop');
  goButton.addEventListener('mousedown', event => event.preventDefault());
  goButton.addEventListener('click', () => go(target.id));
  line.replaceChildren(node('span', '', t('browser.panel.followNotice')), goButton);
}

/** While working, outline the viewport in the assigned chat's engine color (end of app.css). */
export function paintAgentFrameOf(stage: HTMLElement, tab: PreviewTab | undefined) {
  const work = agentWork(tab);
  stage.classList.toggle('browser-stage-agent', Boolean(work));
  if (!work) { stage.style.removeProperty('--browser-agent-color'); return; }
  stage.style.setProperty('--browser-agent-color', engineMarkColor(sessionInfo(work.sessionId).engine));
}
