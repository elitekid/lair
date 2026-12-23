// Project panel navigation covers files, search, scripts, browser previews and document understanding in one panel,
// reopening on the last tab. The Git tab (git-panel.ts) handles changes.
import { browserAvailable, openBrowser } from './browser-panel.js';
import { browserHasNews } from './browser-news.js';
import { openFiles, openSearch } from './files-panel.js';
import { openGit } from './git-panel.js';
import { projectOf } from './projects.js';
import { openScripts } from './scripts-panel.js';
import { openSources } from './sources.js';
import { setBrowserOpener } from './browser-area.js';
import { focusedPane, onLeaveFilePanel, paneFolder, type Pane } from './state.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { escapeHtml, node } from './util.js';
import { icon } from './icon-render.js';
import { closeContextMenu, openContextMenu, type MenuItem } from './context-menu.js';
import { t as mt } from '../shared/i18n/work-misc.js';

export type ProjectTab = 'files' | 'search' | 'scripts' | 'browser' | 'sources';
/** File panel tool tabs include project tools and Git. */
export type ToolKind = ProjectTab | 'git';
// The browser has a separate panel reached by a trailing navigation button outside the tab list.
const TABS = ['files', 'search', 'scripts', 'sources'] as const;
const label = (tab: ProjectTab) => panesText(`panes.projectTab.${tab}` as const);
let last: ProjectTab = 'files';

export function rememberTab(tab: ProjectTab) {
  last = tab;
}

/** Use the registered project folder containing the pane working folder, otherwise the pane folder. */
export function projectFolder(pane: Pane): string {
  const folder = paneFolder(pane);
  return projectOf(folder)?.path ?? folder;
}

// Register browser opening for board capture using the focused pane. A direct board-panel import would create a cycle.
setBrowserOpener(() => {
  const pane = focusedPane();
  const folder = pane ? projectFolder(pane) : '';
  if (folder) openProjectPanel(folder, document.body, 'browser');
});

/** Route legacy 'changes' calls to the Git Changes subtab. */
export function openProjectPanel(folder: string, opener: HTMLElement, tab: ProjectTab | 'changes' = last) {
  if (!folder) return;
  if (tab === 'changes') openGit(folder, opener, 'changes');
  else if (tab === 'search') void openSearch(folder, opener);
  else if (tab === 'scripts') void openScripts(folder, opener);
  else if (tab === 'sources') void openSources(folder, opener);
  else if (tab === 'browser' && browserAvailable()) openBrowser(folder, opener);
  else void openFiles(folder, opener);
}

let closeMoreMenu: (() => void) | null = null;
let disposeBar: (() => void) | null = null;
// When closing the file panel without retaining state, detach toolbar observers and the More menu. Rebuild on reopen.
onLeaveFilePanel((_next, memory) => {
  if (memory !== 'forget') return;
  disposeBar?.();
  // Clear the header too so stale controls cannot flash on reopen or target the old folder.
  document.getElementById('file-tool-tabs')?.replaceChildren();
});

/** Keep tool tabs in the single file panel header row. Move overflow into the trailing More menu and keep the selected tab visible. */
export function projectTabs(active: ProjectTab, folder: string): HTMLElement {
  const items = TABS.map(tab => ({ id: tab as string, label: label(tab) }));
  // Pin Browser at the end outside More and add a dot once an agent starts using it.
  const tail: HTMLElement[] = [];
  if (browserAvailable()) {
    const go = node('button', 'project-tab project-tab-go', label('browser'));
    go.type = 'button';
    go.dataset.tab = 'browser';
    go.title = panesText('panes.projectTab.browserHint');
    if (browserHasNews()) { go.classList.add('has-news'); go.title = mt('workMisc.project.agentBrowsing'); }
    go.addEventListener('click', () => openBrowser(folder, go));
    const sep = node('span', 'project-tab-sep');
    sep.setAttribute('aria-hidden', 'true');
    tail.push(sep, go);
  }
  const bar = tabsRow(items, active, (id, from) => openProjectPanel(folder, from, id as ProjectTab), tail);
  const host = document.getElementById('file-tool-tabs');
  if (host) {
    host.replaceChildren(bar);
    host.hidden = false;
    // Since the toolbar mounts after renderTabs, also clear the same-named tab here if the tool tab is the only tab.
    const strip = document.getElementById('file-tabs');
    document.getElementById('file-panel')?.classList.toggle('has-tool-tabs', strip?.childElementCount === 1 && !!strip.querySelector('.file-tab.is-tool'));
  }
  return bar;
}

/** Shared text tab list for project tools and Git subtabs. Show a dot for news and use its text as the description. */
export function tabsRow(items: Array<{ id: string; label: string; news?: string }>, active: string, open: (id: string, from: HTMLElement) => void, tail: HTMLElement[] = []): HTMLElement {
  closeMoreMenu?.();
  disposeBar?.();
  const bar = node('div', 'project-tabs');
  bar.setAttribute('role', 'tablist');
  const buttons: Array<{ tab: string; button: HTMLButtonElement }> = [];
  for (const { id: tab, label: text, news } of items) {
    const button = node('button', `project-tab${tab === active ? ' active' : ''}`, text);
    button.type = 'button';
    button.dataset.tab = tab;
    if (news) { button.classList.add('has-news'); button.title = news; }
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(tab === active));
    // Check selection at click time since Git subtabs can update in place.
    button.addEventListener('click', () => { if (!button.classList.contains('active')) open(tab, button); });
    bar.append(button);
    buttons.push({ tab, button });
  }
  const more = node('button', 'project-tab-more');
  more.innerHTML = `${escapeHtml(panesText('panes.projectTab.more'))} ${icon('caret-down', 10)}`;
  more.type = 'button';
  more.hidden = true;
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  bar.append(more);
  // Place fixed trailing buttons such as Browser after More.
  if (tail.length) bar.append(...tail);

  let overflow: Array<{ tab: string; button: HTMLButtonElement }> = [];
  let tailFolded = false;
  const dispose = () => {
    resizeObserver.disconnect();
    newsObserver.disconnect();
    closeMoreMenu?.();
    if (disposeBar === dispose) disposeBar = null;
  };
  // Reflect hidden tab notification dots on More. Resolve menu item dots when opening.
  const syncNews = () => {
    const folded = tailFolded && tail.some(item => item.classList.contains('has-news'));
    more.classList.toggle('has-news', !more.hidden && (folded || overflow.some(item => item.button.classList.contains('has-news'))));
  };
  // Hidden buttons measure zero until revealed. Cache measured widths so simple resizes only toggle visibility.
  type Measure = { key: string; gap: number; pad: number; widths: number[]; more: number; tail: number };
  let measured: Measure | null = null;
  // Invalidate for button text or count, More or navigation labels, fonts, data-ui-style, spacing or notification changes that could affect hidden widths.
  const measureKey = (style: CSSStyleDeclaration) => [
    document.documentElement.dataset.uiStyle ?? '', document.body?.dataset.uiStyle ?? '',
    style.fontFamily, style.fontSize, style.fontWeight, style.columnGap,
    more.textContent, buttons.length, ...buttons.map(item => item.button.textContent), ...tail.map(item => item.textContent),
  ].join('\u0001');
  const place = (measure: Measure, width: number) => {
    const { gap } = measure;
    // Reserve trailing navigation width first. If even the selected tab and More cannot fit alongside it, move navigation into More too.
    const total = measure.widths.reduce((sum, w, index) => sum + w + (index ? gap : 0), 0);
    const activeWidth = measure.widths[buttons.findIndex(item => item.tab === active)] ?? 0;
    tailFolded = total > width - measure.tail && activeWidth + gap + measure.more > width - measure.tail;
    for (const item of tail) if (item.hidden !== tailFolded) item.hidden = tailFolded;
    const avail = tailFolded ? width : width - measure.tail;
    const room = avail - measure.more;
    const keep = new Set<string>();
    const moreHidden = total <= avail && !tailFolded;
    if (moreHidden) for (const item of buttons) keep.add(item.tab);
    else {
      // Reserve the selected tab first and fill remaining space from the start.
      let used = (measure.widths[buttons.findIndex(item => item.tab === active)] ?? 0) + gap;
      keep.add(active);
      for (let index = 0; index < buttons.length; index += 1) {
        const { tab } = buttons[index];
        if (keep.has(tab)) continue;
        const w = measure.widths[index] + gap;
        if (used + w > room) break;
        used += w;
        keep.add(tab);
      }
    }
    const overflowNow = buttons.filter(item => !keep.has(item.tab));
    for (const item of buttons) { const hide = !keep.has(item.tab); if (item.button.hidden !== hide) item.button.hidden = hide; }
    if (more.hidden !== moreHidden) more.hidden = moreHidden;
    overflow = overflowNow;
    if (moreHidden) closeMoreMenu?.();
    syncNews();
  };
  const fit = (entry?: ResizeObserverEntry) => {
    if (!bar.isConnected) { dispose(); return; }
    const style = getComputedStyle(bar);
    const key = measureKey(style);
    if (measured && measured.key === key && entry) {
      place(measured, entry.contentRect.width + measured.pad);
      return;
    }
    measured = null;
    for (const item of buttons) item.button.hidden = false;
    for (const item of tail) item.hidden = false;
    more.hidden = false;
    const gap = parseFloat(style.columnGap) || 0;
    const width = bar.clientWidth;
    const measure: Measure = {
      key, gap,
      pad: entry ? width - entry.contentRect.width : 0,
      widths: buttons.map(item => item.button.offsetWidth),
      more: more.offsetWidth,
      tail: tail.reduce((sum, item) => sum + item.offsetWidth + gap, 0),
    };
    // Never cache zero widths measured in hidden panels or similar contexts.
    if (entry && measure.widths.some(w => w > 0)) measured = measure;
    place(measure, width);
  };
  const resizeObserver = new ResizeObserver(entries => fit(entries[entries.length - 1]));
  resizeObserver.observe(bar);
  const newsObserver = new MutationObserver(() => {
    // Recalculate visible tabs after in-place selection changes.
    const now = buttons.find(item => item.button.classList.contains('active'))?.tab;
    if (now && now !== active) { active = now; fit(); return; }
    measured = null;
    syncNews();
  });
  for (const item of buttons) newsObserver.observe(item.button, { attributes: true, attributeFilter: ['class'] });
  for (const item of tail) newsObserver.observe(item, { attributes: true, attributeFilter: ['class'] });
  disposeBar = dispose;

  more.addEventListener('click', () => {
    if (closeMoreMenu) { closeContextMenu(); return; }
    const group: MenuItem[] = overflow.map(item => ({
      label: item.button.textContent ?? '',
      dot: item.button.classList.contains('has-news') || undefined,
      run: () => open(item.tab, more),
    }));
    if (tailFolded) for (const item of tail) if (item instanceof HTMLButtonElement) group.push({ label: item.textContent ?? '', dot: item.classList.contains('has-news') || undefined, run: () => item.click() });
    // Other rows can invoke module-scoped closeMoreMenu. Clear it only if it still holds this row's function.
    const closeSelf = () => closeContextMenu();
    const opened = openContextMenu([group], more, {
      onClose: () => {
        more.setAttribute('aria-expanded', 'false');
        if (closeMoreMenu === closeSelf) closeMoreMenu = null;
      },
    });
    if (!opened) return;
    more.setAttribute('aria-expanded', 'true');
    closeMoreMenu = closeSelf;
  });
  return bar;
}
