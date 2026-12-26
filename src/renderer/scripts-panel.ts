// List package.json scripts and Makefile targets directly under the project folder in the Scripts tab.
// Run opens an adjacent shell terminal and enters the command in that folder. Read the list only on tab open.
import type { ProjectScript, ProjectScripts } from '../shared/contracts.js';
import { panelRow } from './panel-kit.js';
import { closeContextMenuIn, type MenuGroup } from './context-menu.js';
import { t as commonText } from '../shared/i18n/common.js';
import { beginToolTab, toolPanelCurrent } from './panels.js';
import { projectTabs, rememberTab } from './project-panel.js';
import { app, focusedPane, openShellTerminal, peekPane, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';
import { t as mt } from '../shared/i18n/work-misc.js';
import { wireLocal } from '../shared/i18n/wire.js';

interface PanelState { folder: string; ticket: number }
let current: PanelState | null = null;

const content = () => document.getElementById('file-preview-content')!;
const alive = (state: PanelState) => current === state && toolPanelCurrent(state.ticket);

function button(label: string, className = 'lair-handoff-open'): HTMLButtonElement {
  const element = node('button', className, label);
  element.type = 'button';
  return element;
}

export async function openScripts(folder: string, opener: HTMLElement) {
  if (app.backendUnavailable || app.restarting || !folder) return;
  rememberTab('scripts');
  const ticket = beginToolTab('scripts', folder, opener, mt('workMisc.scripts.loading'));
  current = { folder, ticket };
  await load(current);
}

/** Block late script tool responses when the file drawer or another view covers the viewer. */
export function abandonScriptsPanel() { current = null; }

/** Remember the Scripts tab per workspace. Return null when this panel is hidden. */
export function scriptsPanelMemo(): { folder: string } | null {
  return current && alive(current) ? { folder: current.folder } : null;
}

async function load(state: PanelState, status?: string) {
  try {
    const { scripts } = await window.lair.projectFiles({ kind: 'scripts', folder: state.folder });
    if (alive(state)) render(state, scripts ?? { items: [], problems: [] }, status);
  } catch (reason) {
    if (alive(state)) {
      // Close menus from old rows first and move existing focus to a surviving tab.
      const box = content();
      closeContextMenuIn(box);
      const hadFocus = box.contains(document.activeElement);
      const tabs = projectTabs('scripts', state.folder);
      box.replaceChildren(node('p', 'lair-inline-error', mt('workMisc.scripts.loadFailed', { reason: messageOf(reason) })));
      if (hadFocus) tabs.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    }
  } finally { scheduleRender(); }
}

function render(state: PanelState, scripts: ProjectScripts, status?: string) {
  const box = content();
  closeContextMenuIn(box);
  const hadFocus = box.contains(document.activeElement);
  const head = node('div', 'changes-head');
  const where = node('span', 'changes-folder', `‎${state.folder}`);
  where.title = state.folder;
  const refresh = button(mt('workMisc.scripts.refresh'));
  refresh.addEventListener('click', () => { void load(state); });
  head.append(where, refresh);
  projectTabs('scripts', state.folder);
  const nodes: HTMLElement[] = [head];
  const statusLine = node('p', 'lair-rule-status');
  statusLine.textContent = status ?? '';
  statusLine.hidden = !status;
  nodes.push(statusLine);
  scripts.problems.forEach((problem, index) => nodes.push(node('p', 'lair-inline-error', wireLocal(scripts.problemsI18n?.[index], problem))));
  const groups: [string, ProjectScript[]][] = [
    [`package.json · ${scripts.packageManager ?? 'npm'}`, scripts.items.filter(item => item.source === 'package')],
    ['Makefile', scripts.items.filter(item => item.source === 'make')],
  ];
  for (const [label, items] of groups) {
    if (!items.length) continue;
    const section = node('section', 'changes-group');
    const title = node('div', 'changes-group-title');
    title.append(node('span', 'changes-group-name', label), node('span', 'changes-count', String(items.length)));
    const list = node('ul', 'pk-rows');
    for (const item of items) list.append(scriptRow(state, item, statusLine));
    section.append(title, list);
    nodes.push(section);
  }
  if (!scripts.items.length && !scripts.problems.length) nodes.push(node('p', 'lair-preview-notice', mt('workMisc.scripts.none')));
  else nodes.push(node('p', 'changes-help', mt('workMisc.scripts.help')));
  box.replaceChildren(...nodes);
  if (hadFocus) refresh.focus({ preventScroll: true });
}

/** Disable Run and explain why for read-only remote access. Leave unsafe-name buttons without command untouched. */
function syncRun(run: HTMLButtonElement) {
  const command = run.dataset.command;
  if (!command) return;
  run.disabled = !inputOpen();
  run.title = inputOpen() ? mt('workMisc.scripts.runTitle', { command }) : inputBlockReason();
}

// On access changes update only visible buttons without rereading the list.
onInputOpenChange(() => {
  document.getElementById('file-preview-content')?.querySelectorAll<HTMLButtonElement>('.scripts-row button[data-command]').forEach(syncRun);
});

const scriptMenus = new WeakMap<Element, (copy: (text: string) => void) => MenuGroup[]>();
/** Shared menu provider reads only cached row values. */
export function scriptMenuGroups(el: Element, copy: (text: string) => void): MenuGroup[] | null { return scriptMenus.get(el)?.(copy) ?? null; }

function scriptRow(state: PanelState, item: ProjectScript, statusLine: HTMLElement): HTMLElement {
  const command = item.command;
  const runIt = () => {
    if (!command || !inputOpen()) return;
    const before = app.panes.length;
    openShellTerminal(focusedPane(), { cwd: state.folder, command });
    // openShellTerminal reports split failures due to width or pane count.
    if (app.panes.length !== before || [focusedPane(), peekPane].some(pane => pane?.terminal?.pendingCommand === command)) {
      statusLine.textContent = mt('workMisc.scripts.ran', { command });
      statusLine.hidden = false;
    }
  };
  const row = panelRow({ tag: 'li', cls: 'scripts-row is-static', key: `${item.source}:${item.name}`, title: item.name,
    sub: node('span', 'scripts-detail', item.source === 'package' ? item.detail : `make ${item.name}`),
    primary: { icon: 'play', label: mt('workMisc.scripts.run'), run: runIt }, more: { label: commonText('common.more') } });
  row.dataset.scriptKey = `${item.source}:${item.name}`;
  row.querySelector<HTMLElement>('.pk-main')!.title = item.source === 'package' ? `${item.name}: ${item.detail}` : mt('workMisc.scripts.makeOf', { detail: item.detail, name: item.name });
  const run = row.querySelector<HTMLButtonElement>('[data-act="primary"]')!;
  if (!command) { run.disabled = true; run.title = mt('workMisc.scripts.unsafeName'); }
  else { run.dataset.command = command; syncRun(run); }
  scriptMenus.set(row, copy => [[
    { label: mt('workMisc.scripts.run'), icon: 'play', disabled: !command ? mt('workMisc.scripts.unsafeName') : inputOpen() ? undefined : inputBlockReason(), run: runIt },
    { label: mt('workMisc.scripts.copyCommand'), icon: 'copy', disabled: command ? undefined : mt('workMisc.scripts.unsafeName'), run: () => { if (command) copy(command); } },
  ]]);
  return row;
}
