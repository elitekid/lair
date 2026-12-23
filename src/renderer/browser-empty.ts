// Render guidance and candidate development servers in the browser placeholder when there are no tabs.
import { t } from '../shared/i18n/browser.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import type { MenuGroup } from './context-menu.js';
import { icon } from './icon-render.js';
import { node } from './util.js';

/** Context menu for .browser-empty .browser-candidate. Open clicks the candidate button directly. Its title's second line explains why it is disabled. */
export function candidateMenuGroups(item: Element): MenuGroup[] | null {
  const open = item as HTMLButtonElement;
  const why = open.title.split('\n')[1] || contextText('contextMenu.blocked.busy');
  return [[{ label: commonText('common.open'), disabled: open.disabled ? why : undefined, run: () => open.click() }]];
}

export interface EmptyDeps {
  stage: HTMLElement;
  /** True when the focused chat has no visible tabs. Never substitute another chat's tabs. */
  noSessionTab: boolean;
  closed: boolean;
  groups: [string, string[]][];
  /** Reason opening is blocked, absent if allowed. */
  block: () => string | undefined;
  submit: (url: string) => void;
}

export function renderEmpty(deps: EmptyDeps): void {
  const empty = node('div', 'browser-empty');
  const mark = node('div', 'browser-empty-mark');
  mark.innerHTML = icon('globe', 22);
  empty.append(mark, node('p', 'browser-empty-title', t('browser.panel.emptyTitle')));
  if (deps.noSessionTab) empty.append(node('p', 'lair-preview-notice', t('browser.panel.noSessionTab')));
  else if (deps.closed) empty.append(node('p', 'lair-preview-notice browser-empty-closed', t('browser.panel.tabClosedNotice')));
  empty.append(node('p', 'lair-preview-notice browser-empty-hint', t('browser.panel.emptyHint')));
  const block = deps.block();
  for (const [label, urls] of deps.groups) {
    const section = node('div', 'browser-candidates');
    section.append(node('div', 'browser-candidates-title', label));
    for (const url of urls) {
      const item = node('button', 'browser-candidate', url);
      item.type = 'button';
      item.title = url;
      if (block) { item.disabled = true; item.title = `${url}\n${block}`; }
      item.addEventListener('click', () => { if (!deps.block()) deps.submit(url); });
      section.append(item);
    }
    empty.append(section);
  }
  deps.stage.replaceChildren(empty);
}
