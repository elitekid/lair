// Command palette (Cmd+K or Ctrl+K), adapted from the production command palette
// for the new app header button.
import { uiLanguage } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t as libraryText } from '../shared/i18n/library.js';
import { COMMAND_INFO, COMMAND_TABLE, type CommandId, type MainCommandId, type ScreenCommandId } from '../shared/commands.js';
import { commandSlot, paletteGroup, PALETTE_GROUPS, type PaletteGroup } from './palette-items.js';
import { boardRecordingActive } from './board-commands.js';
import { libraryWorkspaceFolder } from './file-tree-bridge.js';
import { hasSplitFocus, paneNeighbors } from './pane-keys.js';
import { stopWebRecording, webRecordingStatus } from './board-recording.js';
import { canGotoMdChange } from './md-changes/view.js';
import { formatKey } from './accelerator.js';
import { MAC_KEYS } from './mac-keys.js';
import { nextTheme } from './theme-actions.js';
import { themeChoices } from './theme-custom.js';
import { focusComposer } from './composer.js';
import { HANDLERS, commandFolder, commandKey, commandUsableHere } from './command-handlers.js';
import { icon } from './icon-render.js';
import { MODALS } from './modals.js';
import { keyLabel, keysOf, onKeysChange } from './keybindings.js';
import { openListedSession } from './sidebar.js';
import { legacyLayouts, migratedFrom } from './pane-tree.js';
import { leaves } from '../logic/pane-layout-tree.js';
import { listSets, PANE_SETS_MAX, switchTo } from './pane-sets.js';
import { legacyPanelFiles } from './panel-memory.js';
import { matchScore, normalized, normalizedMatchScore, searchTokens } from '../logic/search-match.js';
import { app, focusedPane, openLegacyTerminal, listedSessions, noFolderChatAt, splitAvailability, temporaryChatBlock } from './state.js';
import { escapeHtml, node } from './util.js';
import { afterLeavingSettings, connectSettingsPage, leaveRemoteScreen, settingsActive, settingsDestinations, settingsOpen } from './settings-view.js';
import { startBlocked } from './start-gate.js';
import { endPaneGestures } from './pane-drag.js';
import { isContextMenuOpen } from './context-menu.js';
import { favoritePaletteEntries } from './file-favorites.js';

// Whether a palette field is recording. app.ts passes this via wirePalette to avoid a circular dictation.ts import.
let dictationIn: (root: Element) => boolean = () => false;

/** Display the primary active palette shortcut or empty text when unbound. */
const paletteKey = (): string => keyLabel('command-palette');
/** Remove empty parentheses from the localized input hint when unbound. There is no separate shortcut-free string. */
const placeholderText = (): string => {
  const text = composerText('composer.palette.placeholder', { key: paletteKey() });
  return paletteKey() ? text : text.replace(/\s*\(\s*\)\s*$/, '');
};
const VIEWER = '.image-viewer:not(.is-closing)';
/**
 * Block palette opening for these overlays using the global Esc check. Include the enlarged image viewer (.image-viewer)
 * to prevent F6, Ctrl+Tab, palette and app commands behind it. Exclude it during fade-out.
 * Exclude the palette dialog itself because shortcut dismissal and selected commands pass through this check (shortcuts.ts).
 */
export const OVERLAYS = `${MODALS}, ${VIEWER}`;
/** Detect dialogs opened while an image loads, including the palette, clear chat and quick open. */

// Build commands from metadata in src/shared/commands.ts and UI handlers in command-handlers.ts.
// Look up localized names, aliases and categories at use time to avoid freezing them at module initialization.
interface Entry { group: string; label: string; icon: string; checked: boolean; run: () => void; keepOpen?: boolean; command?: CommandId; target?: string; key?: string; count?: number; back?: boolean }

const groupOf = (id: CommandId) => paletteGroup(id, COMMAND_INFO[id].group);
const groupLabel = (group: PaletteGroup) => {
  if (group === 'pane' || group === 'project' || group === 'capture' || group === 'help') return commandsText(`commands.palette.${group}`);
  return commandsText(`commands.group.${group}`);
};

// Group empty queries by current, frequent, recent and category.
const COUNTS_KEY = 'lair.palette.counts';
const RECENT_KEY = 'lair.palette.recent';
const RECENT_MAX = 50;
const RECENT_SHOWN = 5;
const HIDDEN_IN_BROWSE = new Set<CommandId>([
  'workspace-1', 'workspace-2', 'workspace-3', 'workspace-4', 'workspace-5', 'workspace-6', 'workspace-7', 'workspace-8', 'workspace-9',
  'workspace-next', 'workspace-previous', 'next-tab', 'previous-tab', 'close-tab', 'close-window', 'find-next', 'find-previous',
  'pane-set-1', 'pane-set-2', 'pane-set-3', 'pane-set-4', 'pane-set-5', 'pane-set-6', 'pane-set-7', 'pane-set-8', 'pane-set-9',
]);
// Limit getting started to four and frequent plus recent to five combined so categories fit on the first screen.
const START_COMMANDS: readonly CommandId[] = ['new-chat', 'quick-open', 'attention', 'settings'];

/** Up to 50 recent command IDs, newest first. Discard unknown IDs. */
function readRecent(): CommandId[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
    return Array.isArray(value) ? value.filter((id): id is CommandId => typeof id === 'string' && Object.hasOwn(COMMAND_INFO, id)).slice(0, RECENT_MAX) : [];
  } catch { return []; }
}
/** Retain counts independently of the recent list cap, including hidden commands. */
function readCounts(): Partial<Record<CommandId, number>> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(COUNTS_KEY) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([id, count]) => Object.hasOwn(COMMAND_INFO, id)
      && typeof count === 'number' && Number.isInteger(count) && count > 0));
  } catch { return {}; }
}
function rememberRecent(id: CommandId) {
  const counts = readCounts();
  counts[id] = (counts[id] ?? 0) + 1;
  try { localStorage.setItem(COUNTS_KEY, JSON.stringify(counts)); } catch { /* Skip only this update if storage fails. */ }
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter(item => item !== id)].slice(0, RECENT_MAX))); } catch { /* Skip only this update if storage fails. */ }
}

let dialog: HTMLDialogElement | null = null;
let input: HTMLInputElement;
let list: HTMLUListElement;
let items: { li: HTMLLIElement; entry: Entry }[] = [];
let active = -1;

/** Show only commands usable in this window (commandUsableHere) that also meet any view visibility conditions. */
function commandVisible(id: CommandId, folder?: string): boolean {
  if (!commandUsableHere(id)) return false;
  if (COMMAND_INFO[id].runs === 'main') return true;
  return HANDLERS[id as ScreenCommandId]?.visible?.(folder) ?? true;
}

const commandLabel = (id: CommandId) => commandsText(`commands.${id}`);
const commandKeywords = (id: CommandId) => commandsText(`commands.kw.${id}`);

export type CloseTarget = 'closeSettings' | 'closePreview' | 'closePanel' | 'closeSidebar' | 'closePopover' | 'closeBrowser' | 'pane' | null;
type Targets = { close: CloseTarget; step: boolean; remote: boolean; projectsOpen: boolean; browser: boolean; tabId?: string };
let targets: (browser?: boolean) => Targets;
let dispatch: (id: ScreenCommandId, started: () => void, browserTab?: string) => void;
export function setPaletteActions(read: typeof targets, run: typeof dispatch) {
  targets = read;
  dispatch = run;
}

// Preserve focus and list from opening. Only search while typing and recheck only the chosen target on execution.
let openedOn: Targets;
let commands: ReturnType<typeof paletteCommands>;
let recordingAt: number | null = null;
let generation = 0;

/** Merge commands currently sharing a target only in the palette. Keep menus and shortcuts intact. */
function paletteCommands() {
  const folder = commandFolder();
  const destination = settingsDestinations();
  const pages = new Map<CommandId, { order: number; label: string }>();
  const visible = new Set<CommandId>();
  for (const { id, runs } of COMMAND_TABLE) {
    const page = runs === 'screen' ? HANDLERS[id]?.settingsPage : undefined;
    if (!page) {
      if (commandVisible(id, folder)) visible.add(id);
      continue;
    }
    const item = destination(page);
    if (!item || !commandUsableHere(id)) continue;
    pages.set(id, item);
    visible.add(id);
  }
  const connect = destination(connectSettingsPage());
  if (connect) pages.set('remote-connect', connect);
  const targetKeys = new Map<CommandId, string>();
  const aliases = new Map<CommandId, CommandId[]>();
  const labels = new Map<CommandId, string>();
  function merge(id: CommandId, other: CommandId) {
    if (id === other || !visible.has(id) || !visible.delete(other)) return;
    aliases.set(id, [...aliases.get(id) ?? [], other]);
  }
  visible.delete('command-palette');
  if (HANDLERS.board?.checked?.()) visible.delete('board');
  if (visible.has('temporary-chat') && temporaryChatBlock(focusedPane())) visible.delete('temporary-chat');
  merge('new-chat', 'go-home');
  if (app.creating) visible.delete('go-home');
  if (visible.has('go-home')) labels.set('go-home', commandLabel('new-chat'));
  merge('settings-mcp', 'settings-skills');
  for (const [id, page] of pages) labels.set(id, commandsText('commands.palette.settingsPage', { page: page.label }));
  const { close, step, remote, projectsOpen } = openedOn;
  if (close) targetKeys.set('close-tab', close);
  if (settingsActive()) {
    targetKeys.set('settings', 'close');
    labels.set('settings', commandsText('commands.palette.closeSettings'));
    labels.set('find-in-chat', commandsText('commands.palette.findSettings'));
  }
  if (settingsOpen() || remote) {
    visible.delete('find-next');
    visible.delete('find-previous');
  }
  if (remote) {
    visible.delete('find-in-chat');
    visible.delete('session-back');
    visible.delete('session-forward');
    visible.delete('focus-next-region');
    visible.delete('focus-previous-region');
  }
  if (!close) visible.delete('close-tab');
  else if (close === 'pane') merge('close-pane', 'close-tab');
  else if (close === 'closeSettings') merge('settings', 'close-tab');
  else labels.set('close-tab', commandsText(`commands.palette.${close}`));
  if (!step) { visible.delete('previous-tab'); visible.delete('next-tab'); }

  const libraryFolder = visible.has('file-library-workspace') ? libraryWorkspaceFolder() : '';
  if (!libraryFolder || noFolderChatAt(libraryFolder)) visible.delete('file-library-workspace');
  if (!folder || noFolderChatAt(folder)) {
    visible.delete('quick-open');
    visible.delete('search-files');
    visible.delete('project-search');
    visible.delete('project-files');
  } else {
    merge('search-files', 'project-search');
    if (folder === libraryFolder) merge('project-files', 'file-library-workspace');
  }
  const projects = app.snapshot?.projects ?? [];
  if (!app.snapshot?.attention.length) visible.delete('next-attention');
  if (visible.has('split') && splitAvailability(app.focusedId, 'h') !== 'ok') visible.delete('split');
  if (visible.has('split-down') && splitAvailability(app.focusedId, 'v') !== 'ok') visible.delete('split-down');
  if (visible.has('md-change-next') && !canGotoMdChange(1)) visible.delete('md-change-next');
  if (visible.has('md-change-previous') && !canGotoMdChange(-1)) visible.delete('md-change-previous');
  if (!projects.length) {
    visible.delete('project-view-menu');
    visible.delete('project-view-attention');
    visible.delete('workspace-next');
    visible.delete('workspace-previous');
  }
  const sets = listSets();
  if (sets.length >= PANE_SETS_MAX) visible.delete('pane-set-new');
  const at = sets.findIndex(set => set.current);
  if (at <= 0) visible.delete('pane-set-move-left');
  if (at < 0 || at === sets.length - 1) visible.delete('pane-set-move-right');
  const numbered = new Set<string>();
  for (let n = 1; n <= 9; n++) {
    const workspace = `workspace-${n}` as CommandId;
    const index = n === 9 ? projects.length : n - 1;
    const target = index ? projects[index - 1]?.id : '';
    if (!app.tree || target === undefined || (target === app.workspace && !projectsOpen)) visible.delete(workspace);
    else if (n === 9 && index < 8) merge(`workspace-${index + 1}` as CommandId, workspace);
    const id = `pane-set-${n}` as CommandId;
    const set = sets[n === 9 ? sets.length - 1 : n - 1];
    if (!set || set.current) visible.delete(id);
    else if (visible.has(id)) {
      targetKeys.set(id, set.id);
      labels.set(id, commandsText('commands.paneSet.goto', { name: set.name }));
      if (n === 9 && set.number <= 8) merge(`pane-set-${set.number}` as CommandId, id);
      numbered.add(set.id);
    }
  }
  if (app.previousFocusedId === app.focusedId) visible.delete('pane-last');
  if (hasSplitFocus() && app.tree) {
    const neighbor = paneNeighbors();
    for (const dir of ['left', 'right', 'up', 'down'] as const) {
      if (neighbor(dir)) continue;
      visible.delete(`pane-focus-${dir}`);
      visible.delete(`pane-swap-${dir}`);
    }
  }
  if (!themeChoices?.active) visible.delete('theme-custom-off');
  if (!themeChoices?.canUndo) visible.delete('theme-custom-undo');
  if (!themeChoices || !nextTheme(themeChoices)) visible.delete('theme-custom-next');
  const recording = recordingAt;
  if (recording === 0) {
    visible.delete('board-record-web');
    visible.delete('board-record-area');
    visible.delete('board-record-window');
    visible.delete('board-record-display');
  } else if (recording) {
    const stop = visible.has('board-record-web') ? 'board-record-web' : 'board-record-area';
    merge(stop, 'board-record-area');
    merge(stop, 'board-record-window');
    merge(stop, 'board-record-display');
    targetKeys.set(stop, 'stop');
    labels.set(stop, commandsText('commands.palette.stopRecording'));
  }
  const names = (id: CommandId) => [id, ...aliases.get(id) ?? []];
  const label = (id: CommandId) => labels.get(id) ?? commandLabel(id);
  function entry(id: CommandId, group: string): Entry {
    const info = COMMAND_INFO[id];
    const title = typeof paletteState === 'object' && paletteState.group === 'settings' ? pages.get(id)?.label ?? label(id) : label(id);
    return {
      group, label: title, icon: targetKeys.get(id) === 'stop' ? 'cmd-stop-recording' : commandSlot(id), command: id, target: targetKeys.get(id),
      key: names(id).map(commandKey).filter(Boolean).join(' / '),
      checked: info.runs === 'screen' && Boolean(HANDLERS[id as ScreenCommandId]?.checked?.()),
      run: () => {
        if (!commandVisible(id)) return;
        if (info.runs === 'main') { window.lair.runMenuCommand(id as MainCommandId); rememberRecent(id); }
        else if (id.startsWith('board-record-')) runRecording(id, recording);
        else dispatch(id as ScreenCommandId, () => rememberRecent(id), openedOn.tabId);
      },
    };
  }
  const searchText = new Map<CommandId, string[]>();
  function score(id: CommandId, tokens: readonly string[]) {
    if (!tokens.length) return 0;
    let texts = searchText.get(id);
    if (!texts) {
      const fields = new Set([label(id)]);
      for (const name of names(id)) {
        fields.add(commandLabel(name));
        fields.add(commandKeywords(name));
        for (const key of keysOf(name)) {
          fields.add(key);
          fields.add(formatKey(key, MAC_KEYS));
        }
      }
      texts = [...new Set([...fields].map(normalized))];
      searchText.set(id, texts);
    }
    let best = -1;
    for (const text of texts) best = Math.max(best, normalizedMatchScore(tokens, text));
    return best;
  }
  function match(ids: CommandId[], tokens: readonly string[], group?: string): Entry[] {
    return ids.map(id => ({ id, value: score(id, tokens) }))
      .filter(item => item.value >= 0)
      .sort((a, b) => b.value - a.value)
      .map(item => entry(item.id, group ?? groupLabel(groupOf(item.id))));
  }
  function inGroup(group: PaletteGroup, search = false) {
    const ids = [...visible].filter(id => groupOf(id) === group && (search || !HIDDEN_IN_BROWSE.has(id)));
    if (group === 'settings') {
      const order = (id: CommandId) => id === 'settings' ? -2 : id === 'settings-assistant' ? -1 : pages.get(id)?.order ?? Infinity;
      ids.sort((a, b) => order(a) - order(b));
    }
    return ids;
  }
  return { visible: [...visible], inGroup, entry, match, extraSets: sets.filter(set => !set.current && !numbered.has(set.id)) };
}

const SESSION_LIMIT = 8;
type Sessions = ReturnType<typeof listedSessions>;
// Reuse surviving lists across reopenings without retaining replaced lists.
const titleIndex = new WeakMap<Sessions, { sessions: Sessions; text: string[]; times: number[] }>();

/** Favorite files matching by name from the focused chat's render cache only. Show only on typed queries and open originals in the viewer. */
function favoriteEntries(tokens: readonly string[]): Entry[] {
  const group = libraryText('library.fav.title');
  return favoritePaletteEntries()
    .filter(item => normalizedMatchScore(tokens, normalized(`${item.name} ${item.path}`)) >= 0)
    .slice(0, SESSION_LIMIT)
    .map(item => ({ group, label: libraryText('library.fav.palette', { name: item.name }), icon: 'cmd-file-library-favorites', target: item.id, checked: false,
      run: () => item.open(document.getElementById('file-btn') ?? document.body) }));
}

/** Up to eight title-matched chats by score excluding the focused pane's chat. Prefer more recently changed chats on ties. */
function sessionEntries(tokens: readonly string[]): Entry[] {
  if (app.backendUnavailable || app.creating) return [];
  const pane = focusedPane();
  const current = pane && !pane.showingNew ? pane.sessionId : undefined;
  const source = app.snapshot?.sessions;
  if (!source) return [];
  let titles = titleIndex.get(source);
  if (!titles) {
    const sessions = listedSessions();
    titles = { sessions, text: sessions.map(row => normalized(row.title || '')), times: sessions.map(row => Date.parse(row.updatedAt)) };
    titleIndex.set(source, titles);
  }
  const { sessions, text, times } = titles;
  const top: { summary: Sessions[number]; value: number; time: number }[] = [];
  for (let i = 0; i < sessions.length; i++) {
    const summary = sessions[i];
    if (summary.id === current) continue;
    const value = normalizedMatchScore(tokens, text[i]);
    if (value < 0) continue;
    // Preserve encounter order for equal scores and timestamps.
    let at = top.length;
    if (at === SESSION_LIMIT && value < top[at - 1].value) continue;
    const time = times[i];
    while (at) {
      const prev = top[at - 1];
      if (!(value > prev.value || (value === prev.value && time > prev.time))) break;
      at--;
    }
    if (at === SESSION_LIMIT) continue;
    if (top.length === SESSION_LIMIT) top.pop();
    top.splice(at, 0, { summary, value, time });
  }
  return top
    .map(({ summary }) => ({ group: composerText('composer.palette.switchChat'), label: summary.title || composerText('composer.palette.untitled'), icon: 'cmd-switch-chat', target: summary.id, checked: false, run: () => switchSession(summary.id) }));
}

/** Go to set by name appears only on typed queries like chat navigation. Exclude the current set and read only set names. */
function setEntries(tokens: readonly string[], sets: ReturnType<typeof listSets>): Entry[] {
  if (app.backendUnavailable) return [];
  return sets
    .map(set => ({ set, value: matchScore(tokens, set.name) }))
    .filter(item => item.value >= 0)
    .sort((a, b) => b.value - a.value || a.set.number - b.set.number)
    .map(({ set }) => ({ group: groupLabel('pane'), label: commandsText('commands.paneSet.goto', { name: set.name }), icon: 'cmd-switch-set', target: set.id, checked: false, run: () => { switchTo(set.id, 'human'); } }));
}

// ---- Open from previous layouts ----
// After migration to one screen, unselected per-workspace layouts remain stored. Open individual chats, terminals and files from them.
// Follow normal opening rules. Reattach live terminal IDs and never create a new shell from a folder alone.
interface LegacyGroup { name: string; items: { label: string; run: () => void }[] }
type PaletteState = 'top' | { group: PaletteGroup } | 'legacy';
let paletteState: PaletteState = 'top';
/** Fetch live terminal IDs once per palette opening. Treat all shells as ended until received or on failure. */
let legacyAlive = new Set<string>();

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;

function legacyGroups(): LegacyGroup[] {
  const snapshot = app.snapshot;
  if (!snapshot) return [];
  const chosen = migratedFrom();
  const groups: LegacyGroup[] = [];
  for (const { workspace, layout } of legacyLayouts()) {
    if (workspace === chosen) continue;
    const items: LegacyGroup['items'] = [];
    for (const id of leaves(layout.tree)) {
      const entry = layout.panes[id];
      if (!entry) continue;
      const terminal = entry.terminal;
      if (terminal?.sessionId) {
        const summary = snapshot.sessions.find(item => item.id === terminal.sessionId);
        if (summary) items.push({ label: composerText('composer.palette.engineTerminal', { title: summary.title || composerText('composer.palette.untitled') }), run: () => { void openLegacyTerminal(terminal); } });
      } else if (terminal) {
        const alive = Boolean(terminal.id && legacyAlive.has(terminal.id));
        items.push({ label: composerText(alive ? 'composer.palette.terminal' : 'composer.palette.terminalEnded', { folder: folderName(terminal.cwd) }), run: () => { void openLegacyTerminal(terminal); } });
      } else if (entry.sessionId) {
        const sessionId = entry.sessionId;
        const summary = snapshot.sessions.find(item => item.id === sessionId);
        if (summary) items.push({ label: composerText('composer.palette.chat', { title: summary.title || composerText('composer.palette.untitled') }), run: () => switchSession(sessionId) });
      }
    }
    for (const file of legacyPanelFiles(workspace)) items.push({ label: composerText('composer.palette.file', { name: file.label }), run: file.open });
    if (!items.length) continue;
    const name = workspace ? snapshot.projects.find(project => project.id === workspace)?.name ?? composerText('composer.palette.removedProject') : composerText('composer.palette.chatScreen');
    groups.push({ name, items });
  }
  return groups;
}

/** Check old layout shells on opening. Rerender on response only if still viewing the previous layout list. */
function refreshLegacyAlive() {
  const wanted = legacyLayouts().some(({ layout }) => Object.values(layout.panes).some(entry => entry.terminal && !entry.terminal.sessionId && entry.terminal.id));
  legacyAlive = new Set();
  if (!wanted || !window.lair?.terminal) return;
  void window.lair.terminal.status().then(list => {
    legacyAlive = new Set(list.map(item => item.id));
    if (paletteState === 'legacy' && dialog?.open) render();
  }).catch(() => undefined);
}

function legacyEntries(tokens: readonly string[]): Entry[] {
  const back = backEntry(composerText('composer.palette.legacy'));
  const entries = legacyGroups().flatMap(group => group.items.map(item => ({ group: composerText('composer.palette.legacyGroup', { name: group.name }), label: item.label, icon: 'cmd-legacy', checked: false, run: item.run })))
    .filter(entry => !tokens.length || matchScore(tokens, `${entry.group} ${entry.label}`) >= 0);
  return [back, ...entries];
}

/**
 * Loading a chat disables the composer and loses focus restored by the palette.
 * Refocus the composer after loading only if nothing else has focus.
 */
function switchSession(sessionId: string) {
  openListedSession(sessionId);
  void focusedPane().refreshing?.then(() => { if (document.activeElement === document.body) focusComposer(); });
}

/** In-list navigation also updates input and hints. */
function changeState(state: PaletteState) {
  paletteState = state;
  input.value = '';
  render();
  // Refocus the input after clicking a category so typing can continue immediately.
  input.focus();
}

function backEntry(group: string): Entry {
  return { group, label: commonText('common.back'), icon: 'cmd-back', checked: false, keepOpen: true, back: true, run: () => changeState('top') };
}

let listLanguage: ReturnType<typeof uiLanguage> | undefined;

function render(selected?: Entry) {
  const query = input.value.trim();
  input.placeholder = typeof paletteState === 'object'
    ? commandsText('commands.palette.inGroup', { group: groupLabel(paletteState.group) })
    : placeholderText();
  const { visible, inGroup, entry: commandEntry, match: matchingCommands, extraSets } = commands;
  // Hide this entry when no previous layouts remain.
  const legacy: Entry[] = !app.backendUnavailable && legacyGroups().length
    ? [{ group: composerText('composer.palette.group.workspace'), label: composerText('composer.palette.legacyOpen'), icon: 'cmd-legacy', checked: false, keepOpen: true, run: () => changeState('legacy') }] : [];
  const tokens = searchTokens(query);
  const legacyMatch = legacy.filter(entry => !query || matchScore(tokens, `${entry.label} ${composerText('composer.palette.legacyKw')}`) >= 0);
  let entries: Entry[];
  if (paletteState === 'legacy') entries = legacyEntries(tokens);
  else if (typeof paletteState === 'object') {
    const group = paletteState.group;
    const label = groupLabel(group);
    entries = [backEntry(label), ...matchingCommands(inGroup(group, !!query), tokens, label)];
    if (group === 'go') entries.push(...legacyMatch.map(entry => ({ ...entry, group: label })));
  } else if (!query) {
    // Apply the cap after removing commands already in earlier groups.
    entries = [];
    const used = new Set<CommandId>();
    const add = (ids: readonly CommandId[], group: string, limit = ids.length) => {
      const chosen = ids.filter(id => visible.includes(id) && !used.has(id)).slice(0, limit);
      for (const id of chosen) { used.add(id); entries.push(commandEntry(id, group)); }
      return chosen.length;
    };
    add(['stop-reply', ...(app.snapshot?.attention.length ? ['next-attention' as const] : [])], commandsText('commands.group.now'));
    const recent = readRecent();
    const counts = readCounts();
    const frequent = visible.filter(id => (counts[id] ?? 0) >= 2)
      .sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0)
        || (recent.indexOf(a) < 0 ? RECENT_MAX : recent.indexOf(a)) - (recent.indexOf(b) < 0 ? RECENT_MAX : recent.indexOf(b)));
    const frequentShown = add(frequent, commandsText('commands.group.frequent'), 3);
    const recentShown = add(recent, commandsText('commands.group.recent'), RECENT_SHOWN - frequentShown);
    if (!frequentShown && !recentShown) add(START_COMMANDS, commandsText('commands.group.start'));
    for (const group of PALETTE_GROUPS) {
      const count = inGroup(group).length + (group === 'go' ? legacy.length : 0);
      if (!count) continue;
      entries.push({ group: commandsText('commands.group.browse'), label: groupLabel(group),
        icon: 'cmd-group-' + group, checked: false, count, keepOpen: true, run: () => changeState({ group }) });
    }
  } else {
    entries = [...matchingCommands(visible, tokens), ...favoriteEntries(tokens), ...setEntries(tokens, extraSets), ...legacyMatch, ...sessionEntries(tokens)];
  }
  // Identical titles can point to different chats or sets. Use current items for clicks too.
  const unchanged = listLanguage === uiLanguage() && items.length === entries.length && entries.every((entry, i) => {
    const old = items[i].entry;
    return old.group === entry.group && old.label === entry.label && old.icon === entry.icon
      && old.checked === entry.checked && old.key === entry.key && old.count === entry.count && old.back === entry.back;
  });
  if (unchanged) {
    entries.forEach((entry, i) => { items[i].entry = entry; });
  } else {
    listLanguage = uiLanguage();
    drawEntries(entries);
  }
  // After searching, Enter selects the first actionable item over Back. Also select the first command for an empty category query.
  const firstAction = items.findIndex(item => !item.entry.back);
  const first = items.length ? 0 : -1;
  const kept = selected ? entries.findIndex(entry => entry.icon === selected.icon && entry.command === selected.command && entry.target === selected.target) : -1;
  const next = kept >= 0 ? kept : query ? firstAction : paletteState !== 'top' && firstAction >= 0 ? firstAction : first;
  if (!unchanged || active !== next) select(next);
}

function drawEntries(entries: Entry[]) {
  list.replaceChildren();
  items = [];
  let group = '';
  for (const entry of entries) {
    if (entry.group !== group) {
      const head = node('li', 'cmd-group', entry.group);
      head.setAttribute('aria-hidden', 'true');
      list.append(head);
      group = entry.group;
    }
    const index = items.length;
    const li = node('li', 'cmd-item');
    li.id = `cmd-opt-${index}`;
    li.setAttribute('role', 'option');
    li.innerHTML = `<span class="cmd-ico">${icon(entry.icon, undefined, 'ic-inline')}</span><span class="cmd-label">${escapeHtml(entry.label)}</span>`
      + (entry.key ? `<span class="palette-key">${escapeHtml(entry.key)}</span>` : '')
      + (entry.count !== undefined ? `<span class="palette-count" aria-label="${escapeHtml(commandsText('commands.palette.groupCount', { count: entry.count }))}">${entry.count}</span><span class="pt-more" aria-hidden="true">${icon('cmd-more', undefined, 'ic-inline')}</span>` : '')
      + (entry.checked ? `<span class="cmd-check">${icon('cmd-check', undefined, 'ic-inline')}</span>` : '');
    li.addEventListener('click', () => run(index));
    li.addEventListener('mousemove', () => select(index));
    list.append(li);
    items.push({ li, entry });
  }
  // Report no results even if Back remains in a category search.
  if (!entries.some(entry => !entry.back)) list.append(node('li', 'cmd-empty', composerText('composer.palette.empty')));
}

function select(index: number) {
  active = index;
  items.forEach((item, i) => {
    item.li.classList.toggle('active', i === index);
    item.li.setAttribute('aria-selected', String(i === index));
  });
  if (index < 0) { input.removeAttribute('aria-activedescendant'); return; }
  input.setAttribute('aria-activedescendant', items[index].li.id);
  items[index].li.scrollIntoView({ block: 'nearest' });
}

/** Never turn Stop back into Start. After leaving settings, verify this is still the originally selected recording. */
function runRecording(id: CommandId, expected: number | null) {
  if (startBlocked()) return;
  leaveRemoteScreen();
  afterLeavingSettings(() => {
    if (expected) {
      if (id === 'board-record-web') {
        if (webRecordingStatus() !== expected) return;
        stopWebRecording(false);
        rememberRecent(id);
      } else {
        void window.lair.boardRecordStop?.(expected).then(stopped => {
          if (stopped) rememberRecent(id);
        }).catch(() => undefined);
      }
      return;
    }
    const start = () => {
      if (!boardRecordingActive() && webRecordingStatus() === null) dispatch(id as ScreenCommandId, () => rememberRecent(id));
    };
    if (window.lair.boardRecordStatus) {
      void window.lair.boardRecordStatus().then(status => { if (status === null) start(); }).catch(() => undefined);
    } else start();
  });
}

function stillAvailable(id: CommandId, target: string | undefined): boolean {
  if (id === 'settings') return settingsActive() === (target === 'close');
  if (id === 'close-tab' || id === 'next-tab' || id === 'previous-tab') {
    const now = targets(openedOn.browser);
    if (now.tabId !== openedOn.tabId) return false;
    return id === 'close-tab' ? now.close === target : now.step;
  }
  if (target && id.startsWith('pane-set-')) {
    const sets = listSets();
    const set = id === 'pane-set-9' ? sets.at(-1) : sets[Number(id.slice('pane-set-'.length)) - 1];
    return set?.id === target && !set.current;
  }
  return true;
}

function run(index: number) {
  const item = items[index];
  if (!item) return;
  // Keep the palette open for items that only change its list.
  if (item.entry.keepOpen) { item.entry.run(); return; }
  if (item.entry.command && !stillAvailable(item.entry.command, item.entry.target)) {
    openedOn = targets(openedOn.browser);
    commands = paletteCommands();
    render();
    return;
  }
  closePalette();
  // Use the menu executor (runAppCommand in shortcuts.ts) with startup, remote screen and settings exit guards. Record recent use.
  if (item.entry.command) { item.entry.run(); return; }
  // For chat switches and previous layouts, block non-settings items during startup before checking settings exit.
  if (startBlocked()) return;
  // Close the remote screen view first if in front.
  leaveRemoteScreen();
  // From settings, act on chat panes only after passing the exit check.
  if (settingsOpen()) { afterLeavingSettings(item.entry.run); return; }
  item.entry.run();
}

function build(): HTMLDialogElement {
  const created = node('dialog', 'cmd-palette');
  created.setAttribute('aria-label', composerText('composer.palette.aria'));
  const box = node('div', 'cmd-box');
  input = node('input', 'cmd-input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = placeholderText();
  for (const [name, value] of [['role', 'combobox'], ['aria-expanded', 'true'], ['aria-controls', 'cmd-list'], ['aria-autocomplete', 'list']]) input.setAttribute(name, value);
  list = node('ul', 'cmd-list');
  list.id = 'cmd-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', composerText('composer.palette.commandsAria'));
  box.append(input, list);
  created.append(box);
  document.body.append(created);
  input.addEventListener('input', () => render());
  created.addEventListener('keydown', event => {
    // Handle list navigation keys only from search input. Leave microphone, pill button and shared menu keys to their own handlers inside the dialog.
    if (event.target !== input) return;
    // Leave arrows and Enter to the Korean IME during composition as in the composer.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); if (items.length) select(Math.min(active + 1, items.length - 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); if (items.length) select(Math.max(active - 1, 0)); }
    else if (event.key === 'Backspace' && input.value === '' && paletteState !== 'top') { event.preventDefault(); changeState('top'); }
    else if (event.key === 'Enter') { event.preventDefault(); if (active >= 0) run(active); }
  });
  // Close only on press and release on the backdrop. Releasing outside after dragging to select input text keeps the dialog open, as in other app modals.
  let downOnBackdrop = false;
  created.addEventListener('pointerdown', event => { downOnBackdrop = event.target === created; });
  created.addEventListener('click', event => { if (downOnBackdrop && event.target === created) closePalette(); downOnBackdrop = false; });
  return created;
}

/** Apply only late state updates after opening. Preserve the query and selected target. */
export function refreshOpenPalette() {
  if (!dialog?.open) return;
  commands = paletteCommands();
  if (paletteState !== 'legacy') render(items[active]?.entry);
}

export function openPalette() {
  if (document.querySelector(OVERLAYS)) return;
  // Block the palette while the startup screen is visible.
  if (startBlocked()) return;
  dialog ??= build();
  if (dialog.open) return;
  // End active pane drags because the overlay takes pointer input when the palette opens.
  endPaneGestures(true);
  input.value = '';
  paletteState = 'top';
  const opened = ++generation;
  openedOn = targets();
  recordingAt = webRecordingStatus() ?? (boardRecordingActive() ? 0 : null);
  commands = paletteCommands();
  // Include recordings started by global shortcuts outside the app. Avoid IPC per keystroke.
  void window.lair.boardRecordStatus?.().then(status => {
    if (opened !== generation || !dialog?.open) return;
    const next = status ?? (boardRecordingActive() ? 0 : null);
    if (next === recordingAt) return;
    recordingAt = next;
    refreshOpenPalette();
  }).catch(() => undefined);
  refreshLegacyAlive();
  render();
  dialog.showModal();
  // Refresh only when Stop availability changes to avoid recomputing the list for every response token.
  const stop = document.getElementById('stop-btn');
  if (stop) {
    const observer = new MutationObserver(() => {
      if (dialog?.open && commands.visible.includes('stop-reply') !== commandVisible('stop-reply')) refreshOpenPalette();
    });
    observer.observe(stop, { attributes: true, attributeFilter: ['class', 'disabled', 'hidden'] });
    dialog.addEventListener('close', () => observer.disconnect(), { once: true });
  }
  input.focus();
}

function closePalette() { if (dialog?.open) dialog.close(); }

export const paletteOpen = () => Boolean(dialog?.open);

/** Close the palette and return true if open. */
export function closePaletteIfOpen(): boolean {
  if (!dialog?.open) return false;
  dialog.close();
  return true;
}

/** keybindings.ts handles the command-palette shortcut. Only synchronize button hints and shortcut labels here. */
export function wirePalette(deps: { dictationIn(root: Element): boolean }) {
  dictationIn = deps.dictationIn;
  const button = document.getElementById('palette-btn') as HTMLButtonElement | null;
  const keyHint = button?.querySelector('.palette-btn-kbd');
  const paintKey = () => {
    if (!button) return;
    const key = paletteKey();
    button.title = key ? shellText('shell.paletteBtn.titleKeyed', { key }) : shellText('shell.paletteBtn.title');
    if (keyHint) keyHint.textContent = key;
    // Also update the input hint in an existing palette.
    if (dialog) input.placeholder = placeholderText();
  };
  if (button) {
    paintKey();
    // Match the accessible name to the visible Find commands text. Include the shortcut only in the tooltip.
    button.setAttribute('aria-label', shellText('shell.paletteBtn.label'));
    button.addEventListener('click', openPalette);
  }
  const stopKeysChange = onKeysChange(paintKey);
  window.addEventListener('pagehide', stopKeysChange, { once: true });
  // Handle first across the window. Esc goes back in nested lists and closes at the top level. Block global Esc.
  window.addEventListener('keydown', event => {
    if (dialog?.open && event.key === 'Escape') {
      // Leave Esc to the IME during composition while preventing underlying global actions such as closing the file panel.
      if (event.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
      // Route Esc to dictation.ts to cancel palette field recording or to an open shared menu for dismissal. For recordings in other fields the palette handles Esc.
      if ((dialog && dictationIn(dialog)) || isContextMenuOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      if (paletteState === 'top') closePalette(); else changeState('top');
    }
  }, true);
}
