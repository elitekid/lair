// Sidebar list of open shell terminals: those in this set's panes and preview, in other sets, and parked with no pane.
import { t as sidebarText } from '../shared/i18n/sidebar.js';
import type { Project } from '../shared/contracts.js';
import { icon } from './icon-render.js';
import { releaseShell, setHoldingShell, stashedShells, switchTo } from './pane-sets.js';
import { deepestProject } from './project-paths.js';
import { parkedShells, rememberShells, shellEnded, takeParkedShell } from './shell-terminals.js';
import { app, closePane, closeTerminalNow, confirmCloseTerminals, focusPane, peekPane, reopenShell, scheduleRender, sessionPanes, type Pane } from './state.js';
import { disposeTerminal, type TerminalState } from './terminal.js';
import { basename, escapeHtml, node } from './util.js';

/** pane is set for a shell in this set's panes or preview. */
export interface OpenShell { terminal: TerminalState; pane?: Pane }

/** Rows keep the order in which shells were first listed, so switching sets does not reshuffle them. */
const order = new WeakMap<TerminalState, number>();
let listed = 0;

/** Running shells wherever they are. In a project view only those whose deepest registered project is that one. */
export function openShells(scope?: Project): OpenShell[] {
  const found = new Map<string, OpenShell>();
  const add = (terminal: TerminalState, pane?: Pane) => {
    if (terminal.sessionId || found.has(terminal.id)) return;
    if (!order.has(terminal)) order.set(terminal, ++listed);
    found.set(terminal.id, { terminal, ...(pane ? { pane } : {}) });
  };
  for (const pane of sessionPanes()) if (pane.terminal) add(pane.terminal, pane);
  for (const terminal of stashedShells()) add(terminal);
  for (const terminal of parkedShells()) {
    // A pane restored the same shell after a reload.
    if (found.has(terminal.id)) takeParkedShell(terminal.id);
    else add(terminal);
  }
  const projects = app.snapshot?.projects ?? [];
  return [...found.values()].filter(entry => !scope || deepestProject(entry.terminal.cwd, projects)?.id === scope.id)
    .sort((a, b) => order.get(a.terminal)! - order.get(b.terminal)!);
}

/** Store every listed shell before the window unloads, including those in sets that are not saved with an ID yet. */
export function rememberOpenShells() {
  rememberShells(openShells().map(entry => entry.terminal.id));
}

const find = (id: string) => openShells().find(entry => entry.terminal.id === id);

/** Focus the shell's pane, switch to the set that holds it, or open a parked one like a new terminal. */
export function showShell(id: string) {
  const entry = find(id);
  if (!entry) return;
  if (entry.pane) {
    if (entry.pane === peekPane) return;
    peekPane?.peek.close();
    focusPane(entry.pane);
    return;
  }
  const holder = setHoldingShell(id);
  if (holder && switchTo(holder.setId, 'human', holder.paneId)) return;
  releaseShell(id);
  reopenShell(entry.terminal);
}

/** Stop the shell. A set pane closes as usual; elsewhere ask first when a program is running. */
export async function closeShell(id: string) {
  const entry = find(id);
  if (!entry) return;
  const { terminal, pane } = entry;
  if (pane && pane !== peekPane) { closePane(pane); return; }
  if (!await confirmCloseTerminals([{ terminal }])) return;
  if (peekPane?.terminal === terminal) peekPane.peek.close();
  releaseShell(terminal.id);
  takeParkedShell(terminal.id);
  if (app.panes.some(other => other.terminal === terminal)) closeTerminalNow(terminal.id);
  else disposeTerminal(terminal);
  scheduleRender();
}

/** Include new shellRow inputs in this content key. The selection key covers focus. */
export function shellContent({ terminal, pane }: OpenShell, language: string) {
  return JSON.stringify([terminal.id, pane?.id, terminal.cwd, terminal.shellLabel, terminal.status, language]);
}

/** Reuse conversation row parts. A pane icon marks a shell in a set pane that is not focused. */
export function shellRow({ terminal, pane }: OpenShell, deps: { picked(): void; paneChip(): string }): HTMLElement {
  const inPane = pane && pane !== peekPane ? pane : undefined;
  const focused = inPane?.id === app.focusedId;
  const item = node('div', `session-item terminal-item is-single-line${focused ? ' active' : ''}`);
  // Rows are reused, so actions look the shell up by ID again.
  const id = terminal.id;
  item.dataset.shellId = id;
  if (inPane) item.dataset.terminalPane = inPane.id;
  const body = node('div', 'session-item-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  const label = `${terminal.shellLabel || sidebarText('sidebar.shell.label')} · ${basename(terminal.cwd)}`;
  body.setAttribute('aria-label', sidebarText(pane ? 'sidebar.shell.aria' : 'sidebar.shell.openAria', { label }));
  body.title = terminal.cwd;
  // Mark ended shells with the conversation activity indicator. The pane remains until closed.
  const state = shellEnded(terminal) ? `<span class="session-item-activity tone-queue"><span class="session-item-activity-text">${escapeHtml(sidebarText('sidebar.shell.ended'))}</span></span>` : '';
  body.innerHTML = `<div class="session-item-row session-item-row-primary"><div class="session-item-r1"><span class="terminal-item-icon" aria-hidden="true">${icon('terminal-window', 13, 'ic-inline')}</span>`
    + `<div class="session-item-title">${escapeHtml(label)}</div>${state}</div><span class="session-item-time-cell">`
    + `${inPane && !focused ? deps.paneChip() : ''}</span></div>`;
  const pick = () => { deps.picked(); showShell(id); };
  body.addEventListener('click', pick);
  body.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(); } });
  const actions = node('div', 'session-item-actions');
  const close = node('button', 'session-item-delete');
  close.type = 'button'; close.title = sidebarText('sidebar.shell.close'); close.setAttribute('aria-label', close.title);
  close.innerHTML = icon('x', undefined, 'ic-inline');
  close.addEventListener('click', event => { event.stopPropagation(); void closeShell(id); });
  actions.append(close);
  item.append(body, actions);
  return item;
}
