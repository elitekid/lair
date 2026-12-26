import { checkLocalProviders } from './acp-engines-view.js';
import { remoteToolsOpen } from './engine-install-view.js';
import { openSettingsAssistant } from './quick-setup.js';
import { selectSessionRolePolicy } from './role-policy-view.js';
// Key the UI handler table by all ScreenCommandId values so missing commands fail type checking.
// Handlers reuse existing functions and header buttons. Each button keeps its own click handler and the table clicks it
// to avoid a button-to-command-to-button loop. i18n/commands.ts supplies command names and notifications.
import { COMMAND_INFO, COMMAND_TABLE, menuCommandIds, type CommandId, type ScreenCommandId } from '../shared/commands.js';
import { chatRefText } from '../shared/chat-ref.js';
import { type ApprovalMode, type EngineId, type SessionSummary } from '../shared/contracts.js';
import { GUEST_FEATURE_SESSION_APPROVAL } from '../remote/shared.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { setSessionApproval } from './session-approval.js';
import { t as composerText } from '../shared/i18n/composer.js';
import { t, type RemovedCommand } from '../shared/i18n/commands.js';
import { goToNext } from './attention.js';
import { openInstructions, openCommonMemory } from './common-memory.js';
import { dictateAtFocus } from './dictation-anywhere.js';
import { openLogs } from './diagnostics.js';
import { directDelegationBlock, openDirectDelegation } from './direct-delegation.js';
import { focusComposer, openAddMenu } from './composer.js';
import { runFind } from './find.js';
import { summarizeFromShortcut } from './reply-summary.js';
import { focusLibrarySearch, openLibraryTab } from './file-tree-bridge.js';
import { favoritesHidden } from './file-favorite-cache.js';
import { mdChangesOn, gotoMdChange, mdChangesAvailable, toggleMdChanges } from './md-changes/view.js';
import { packageViewOn, setPackageView } from './files-panel.js';
import { issuesAvailable, openIssuePicker } from './github-issues.js';
import { browserAvailable } from './browser-panel.js';
import { runBoardCommand, setBoardSettingsGate } from './board-commands.js';
import { webRecordingAvailable } from './board-recording.js';
import { relayBoardAvailable } from './browser-board.js';
import { keyLabel, setUsableCheck } from './keybindings.js';
import { toast } from './modals.js';
import type { MenuItem } from './context-menu.js';
import { narrowHint } from './pane-tree.js';
import { focusDirection, focusLastPane, hasLayoutFocus, hasSplitFocus, soloOn, startLeader, swapDirection, zoomFocusedPane, type PaneDir } from './pane-keys.js';
import { openKeyboardCheatsheet } from './keyboard-cheatsheet.js';
import { createAndSwitch, currentSetId, hasLastSet, lastSet, moveSet, nextSet, prevSet, setCount, switchToLastInOrder, switchToNumber } from './pane-sets.js';
import { overviewOpen, toggleOverview } from './pane-sets-overview.js';
import { closePaletteIfOpen, openPalette } from './palette.js';
import { openProjectPanel, projectFolder, type ProjectTab } from './project-panel.js';
import { openGit } from './git-panel.js';
import { paneFolder } from './state.js';
import { isEngineOn } from '../logic/engines.js';
import { canNav, requestNav } from './session-history.js';
import { revealProjectList, stepWorkspace } from './projects.js';
import { currentProjectView, openProjectViewMenu, setProjectView } from './project-view.js';
import { schedulePanelOpen } from './schedule-panel.js';
import { notepadPanelOpen } from './notepad-panel.js';
import { afterLeavingSettings, settingsHasPage, settingsOpen, revealSetting, type SettingsPage } from './settings-view.js';
import { openQuickOpen } from './files-panel.js';
import { openSettingsCompare, settingsCompareBridge } from './settings-compare.js';
import { remoteTempOpen } from './remote-secrets.js';
import { sessionCommands, setSidebar } from './sidebar.js';
import { openStartBoard } from './start-view.js';
import { computerSwitchAvailable, openComputerList, requestConnectionInfo, switchToLocal } from './remote-switcher.js';
import { app, closePane, collapseToOne, equalizePanes, focusedPane, isSplit, openEngineTerminal, openingDest, openShellTerminal, paneSession, refreshAllAndWait, scheduleRender, setBusy, openNewChat, splitPane, splitVertically, temporaryChatBlock, type Pane } from './state.js';
import { messageOf } from './util.js';
import { hostSupports } from './host-features.js';
import { inputBlockReason, inputOpen, } from './view-only.js';
import { isWebClient, setWebNotify, webNotifyOn, webNotifyPermission } from './web-notify.js';
import { t as settingsPanelsText } from '../shared/i18n/settings-panels.js';
import { t as themeText } from '../shared/i18n/settings.js';
import { switchTheme, switchToNextTheme, themeApi, undoTheme, type ThemeOutcome } from './theme-actions.js';

export interface Handler {
  settingsPage?: SettingsPage;
  run(): void;
  /** Whether the command can be shown and run now. Defaults to true. */
  visible?(folder?: string): boolean;
  /** Current state for commands with an on indicator. */
  checked?(): boolean;
}

const WEB_ONLY_BOARD_COMMANDS: ReadonlySet<CommandId> = new Set<CommandId>(['board-capture-lair-area', 'board-capture-lair-screen', 'board-record-web']);

/** Primary effective shortcut using Mac menu symbol order or Windows Ctrl notation. Empty if unbound. Web shows its effective bindings too. */
export function commandKey(id: CommandId): string {
  return keyLabel(id);
}

/** Tooltip and accessible name in the form "Name (shortcut)" or just the name if unbound. */
export function commandTitle(id: CommandId): string {
  const key = commandKey(id);
  return key ? `${t(`commands.${id}`)} (${key})` : t(`commands.${id}`);
}

/**
 * Shared window eligibility for the palette, shortcut settings and key handling. Web uses COMMAND_INFO.web. Main process commands require a current mode menu entry.
 * UI commands must appear in the current mode menu or in no mode menu. Exclude commands exclusive to another mode.
 * Ignore dynamic HANDLERS.visible conditions such as showing stop only during a reply.
 */
const menus = { local: menuCommandIds('local'), remote: menuCommandIds('remote') };
export function commandUsableHere(id: CommandId): boolean {
  const info = COMMAND_INFO[id];
  if (info.runs === 'screen' && !HANDLERS[id as ScreenCommandId]) return false;
  if (isWebClient() && !info.web) return false;
  // Exclude web-only capture board commands from desktop settings and the palette because handler visibility does not filter this table.
  if (!isWebClient() && WEB_ONLY_BOARD_COMMANDS.has(id)) return false;
  const mode = window.lair?.remote?.mode === 'remote' ? 'remote' : 'local';
  // Use the same guestHidden flag as the app menu.
  if (mode === 'remote' && info.guestHidden === true) return false;
  const here = menus[mode];
  if (info.runs === 'main') return here.has(id);
  return here.has(id) || !menus[mode === 'remote' ? 'local' : 'remote'].has(id);
}
// Register this check to avoid a circular import from keybindings.ts.
setUsableCheck(commandUsableHere);
setBoardSettingsGate({ open: settingsOpen, leave: afterLeavingSettings });

/** Conversation and project pane commands must pass the settings leave check while settings are open. Handle tab close separately. */
// Screen capture takes the current screen without leaving settings. Window capture leaves settings to use the panel picker.
export function needsWorkspace(id: CommandId): boolean {
  // Toggle the palette over settings without leaving.
  // The unified microphone acts directly on the focused field without leaving settings.
  if (id === 'close-tab' || id === 'command-palette' || id === 'dictation') return false;
  const group = COMMAND_INFO[id].group;
  if (group === 'go' || group === 'chat' || group === 'project' || group === 'pane') return true;
  return id === 'split' || id === 'split-down' || id === 'close-pane' || id === 'collapse-panes' || id === 'equalize-panes' || id === 'file-library' || id === 'file-library-workspace' || id === 'file-library-session' || id === 'file-library-all' || id === 'file-library-filter' || id === 'file-library-favorites' || id === 'attention' || id === 'schedule' || id === 'notepad' || id === 'board' || id === 'board-capture-window' || id === 'board-record-web' || id === 'board-capture-browser' || id === 'board-capture-browser-area' || id === 'board-record-area' || id === 'board-record-window' || id === 'board-record-display' || id === 'board-new' || id === 'board-add-text' || id === 'files-folder-view' || id === 'files-package-view';
}

// shortcuts.ts registers the app command runner to avoid circular imports. The palette uses the same guards as menu clicks.
let runner: ((id: ScreenCommandId) => void) | null = null;
export function setCommandRunner(next: (id: ScreenCommandId) => void): void { runner = next; }
export function runCommand(id: ScreenCommandId): void { runner?.(id); }

// Shared helpers
const button = (id: string) => document.getElementById(id) as HTMLButtonElement | null;
const usable = (id: string) => { const found = button(id); return Boolean(found && !found.disabled && !found.hidden && !found.classList.contains('hidden')); };
const press = (id: string) => () => button(id)?.click();
const pressed = (id: string) => () => Boolean(button(id)?.classList.contains('active'));
const live = () => !app.backendUnavailable;
/** The open-resources command clicks the status bar resource button, which exists only while visible. */
const resourcesCell = () => document.querySelector<HTMLButtonElement>('#status-bar [data-cell="resources"]');
/** File library tabs and name filtering require an available library button, matching file-library. */
const libraryTabVisible = () => live() && usable('file-btn');
/** Check in-memory state only. Equal sizing requires multiple panes outside narrow layouts with reduced panes and single-pane view. */
export const equalizeAvailable = () => live() && app.panes.length >= 2 && !app.display.narrow && !app.soloId;
/** Show a one-based set navigation command only if that set exists. */
const setNumber = (number: number): Handler => ({ run: () => switchToNumber(number), visible: () => live() && setCount() >= number });

/** Conversation in the focused pane, excluding terminals and new chats. */
function chatTarget(): { pane: Pane; summary: SessionSummary } | null {
  const pane = focusedPane();
  if (!pane || pane.showingNew || pane.terminal || !pane.sessionId) return null;
  const summary = app.snapshot?.sessions.find(item => item.id === pane.sessionId);
  return summary ? { pane, summary } : null;
}
const hasChat = () => live() && chatTarget() !== null;
/** Temporary conversations allow only copying the name. Hide persistent actions such as references and renaming. */
const hasSavedChat = () => hasChat() && !chatTarget()!.summary.temporary;
const ifChat = (run: (summary: SessionSummary, pane: Pane) => void) => () => {
  const target = chatTarget();
  if (!target) { toast(t('commands.toast.noChat'), 3000); return; }
  run(target.summary, target.pane);
};

/** Match the approval mode submenu in context-menu-surfaces.ts. Exclude settings assistant conversations and older execution hosts. */
const approvalMenuShown = () => hasChat() && inputOpen()
  && !chatTarget()!.summary.settingsAssistant && hostSupports(GUEST_FEATURE_SESSION_APPROVAL);
function approvalHandler(mode: ApprovalMode): Handler {
  return {
    run: ifChat(summary => {
      void setSessionApproval(summary.id, mode).then(changed => {
        if (changed) toast(t('commands.toast.approvalSet', { name: modelsText(`models.approval.${mode}`) }), 4000);
      });
    }),
    visible: approvalMenuShown,
    checked: () => chatTarget()?.summary.approvalOverride === mode,
  };
}

/** Send the same save request directly to avoid a circular import of panels/settings.ts. */
function settingFailed(reason: unknown): void { toast(t('commands.toast.settingFailed', { reason: messageOf(reason) }), 5000); }

/** Check OS notifications as settings does (this browser's notifications on web). */
const notifyOsOn = () => isWebClient() ? webNotifyOn() && webNotifyPermission() === 'granted' : Boolean(app.snapshot?.notifications.os);
function notifyOsHandler(os: boolean): Handler {
  return {
    run: () => {
      if (app.backendUnavailable || notifyOsOn() === os) return;
      void (async () => {
        try {
          if (isWebClient()) {
            // Redraw the notification row in open settings as on a settings save.
            const result = await setWebNotify(os).finally(() => scheduleRender());
            if (os && !result.on) { toast(settingsPanelsText('settingsPanels.notify.osOnProblem', { problem: result.problem ?? '' }), 9000); return; }
          } else {
            if (app.notificationsSaving) return;
            setBusy('notificationsSaving', true);
            try {
              const value = await window.lair.request({ kind: 'set-notifications', os });
              await refreshAllAndWait();
              const problem = os ? value.notifications.problem ?? '' : '';
              if (problem) { toast(settingsPanelsText('settingsPanels.notify.osOnProblem', { problem }), 9000); return; }
            } finally { setBusy('notificationsSaving', false); scheduleRender(); }
          }
          toast(t(os ? 'commands.toast.notifyOn' : 'commands.toast.notifyOff'), 4000);
        } catch (reason) { settingFailed(reason); }
      })();
    },
    visible: () => !app.backendUnavailable && notifyOsOn() !== os,
  };
}

async function copy(text: string, done: string): Promise<void> {
  try { await window.lair.copyText(text); toast(done, 2500); }
  catch (reason) { toast(t('commands.toast.copyFailed', { reason: messageOf(reason) }), 5000); }
}

/** Copy the exact title with an untitled fallback. Shared by the sidebar, pane header More menu and command. */
export async function copyChatName(sessionId: string): Promise<void> {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  if (!summary) { toast(t('commands.toast.noChat'), 3000); return; }
  await copy(summary.title || t('commands.untitled'), t('commands.toast.nameCopied'));
}

/** Copy a reference using the shared syntax `@[title](chat:full-id)`. Temporary conversations cannot be referenced. */
export async function copyChatRef(sessionId: string): Promise<void> {
  const summary = app.snapshot?.sessions.find(item => item.id === sessionId);
  if (!summary || summary.temporary) { toast(t('commands.toast.noTarget'), 3000); return; }
  await copy(chatRefText(summary.title || t('commands.untitled'), summary.id), t('commands.toast.refCopied'));
}

/** Copy the focused conversation reference (Cmd+Shift+C). Only notify if there is no target. */
export function copyFocusedChatRef(): void {
  const target = chatTarget();
  if (!target) { toast(t('commands.toast.noChat'), 3000); return; }
  void copyChatRef(target.summary.id);
}

export const commandFolder = () => live() ? projectFolder(focusedPane()) : '';

function projectTab(tab: ProjectTab): Handler {
  return {
    run: () => {
      const found = commandFolder();
      if (!found) { toast(t('commands.toast.needProject'), 4000); return; }
      openProjectPanel(found, document.getElementById('file-panel') ?? document.body, tab);
    },
    visible: (folder = commandFolder()) => Boolean(folder) && (tab !== 'browser' || browserAvailable()),
  };
}

/** Open the Git tab from the palette in the focused conversation's working folder, including its worktree when applicable. */
function gitTab(): Handler {
  const folder = () => (live() ? paneFolder(focusedPane()) : '');
  return {
    run: () => {
      const found = folder();
      if (!found) { toast(t('commands.toast.needProject'), 4000); return; }
      openGit(found, document.getElementById('file-panel') ?? document.body, 'status');
    },
    visible: () => Boolean(folder()),
  };
}

const settingsHandler = (page: SettingsPage): Handler => ({ settingsPage: page, run: () => revealSetting({ page }), visible: () => settingsHasPage(page) });

const themeHandler = (value: 'system' | 'light' | 'dark'): Handler => ({
  run: () => { void window.lair.theme.set(value).catch(() => undefined); },
  checked: () => Boolean(document.querySelector(`[data-ui-theme="${value}"].active`)),
});
/**
 * Remove, cycle or restore custom themes using the same theme-actions.ts functions as settings. Notify the user of the result.
 * Hide where customization is unavailable (web). src/shared/commands.ts and the dictionary define IDs and names.
 */
const themeCustomHandler = (act: () => Promise<ThemeOutcome>, doneText: (name: string | null) => string): Handler => ({
  run: () => { void act().then(outcome => toast(outcome.ok ? doneText(outcome.name) : outcome.message, 4000)); },
  visible: () => themeApi() !== undefined,
});
const themeCustomHandlers: Record<'theme-custom-off' | 'theme-custom-next' | 'theme-custom-undo', Handler> = {
  'theme-custom-off': themeCustomHandler(() => switchTheme(null), () => themeText('settings.themeList.toast.none')),
  'theme-custom-next': themeCustomHandler(switchToNextTheme, name => themeText('settings.themeList.toast.switched', { name: name ?? '' })),
  'theme-custom-undo': themeCustomHandler(undoTheme, name => themeText('settings.themeList.toast.undone', { name: name ?? '' })),
};
const styleHandler = (value: 'main' | 'line'): Handler => ({
  run: () => { void window.lair.theme.setStyle(value).catch(() => undefined); },
  checked: () => Boolean(document.querySelector(`[data-ui-style-choice="${value}"].active`)),
});

const engineTerminal = (engine: EngineId): Handler => ({
  run: () => { if (!inputOpen()) { toast(inputBlockReason(), 4000); return; } void openEngineTerminal(engine, undefined, undefined, { peek: true }); },
  visible: () => {
    const state = app.snapshot?.engines[engine]?.state;
    return live() && isEngineOn(engine, app.snapshot?.engineEnabled) && Boolean(state) && state !== 'missing' && state !== 'login-required' && state !== 'checking' && state !== 'unsupported-version';
  },
});

/** Supported engines and handlers for terminal-claude, terminal-codex and terminal-grok. AI terminal-create also uses this table for eligibility and visibility. */
const ENGINE_TERMINAL_HANDLERS: Partial<Record<EngineId, Handler>> = {
  claude: engineTerminal('claude'),
  codex: engineTerminal('codex'),
  grok: engineTerminal('grok'),
};

/** Whether the engine supports its terminal UI command. */
export const engineTerminalSupported = (engine: string): engine is EngineId => Object.prototype.hasOwnProperty.call(ENGINE_TERMINAL_HANDLERS, engine);

/** Whether a supported engine can open a terminal now, matching command visibility. */
export const engineTerminalVisible = (engine: EngineId): boolean => ENGINE_TERMINAL_HANDLERS[engine]?.visible?.() ?? false;

/** Route palette selections requiring menu or shortcut guards back to runAppCommand in shortcuts.ts. */
const viaApp = (id: ScreenCommandId, visible?: () => boolean): Handler => ({ run: () => runCommand(id), ...(visible ? { visible } : {}) });
/** Show remote host changes only in remote mode (including web) with the advertised capability and input enabled. Exclude read-only devices. */
const remoteChange = (feature: string) => () => window.lair.remote.mode === 'remote' && hostSupports(feature) && inputOpen() && live();
/** Remote diagnostics (Report a problem under About) require remote mode including web and an About settings page. */
const remoteDiagnosticsVisible = () => window.lair.remote.mode === 'remote' && settingsHasPage('data-about');
const REMOTE_COMMAND_FEATURE: Record<string, string> = { 'remote-backup': 'backup', 'remote-restore': 'restore', 'remote-import': 'backup', 'remote-restart': 'restart' };

/**
 * Reason remote backup, restore, import or restart is unavailable. Empty when allowed or in a local window.
 * Reuse the read-only reason or suggest updating if the remote capability is missing. Stay silent when the connected app itself is blocked (live).
 */
export function remoteCommandBlock(command: string): string {
  const feature = REMOTE_COMMAND_FEATURE[command];
  if (!feature || window.lair.remote.mode !== 'remote') return '';
  if (!inputOpen()) return inputBlockReason();
  if (!hostSupports(feature)) return composerText('composer.shortcut.hostNotOffered');
  return '';
}

/**
 * Shared equal sizing menu item for the pane header, pane map and collapse menu. Return null for one pane or single-pane view.
 * Check eligibility synchronously without side effects. Execution uses the palette handler.
 */
export function equalizeMenuItem(): MenuItem | null {
  if (!(app.panes.length > 1 && !app.soloId)) return null;
  return { label: t('commands.equalize-panes'), disabled: app.display.narrow ? narrowHint() : undefined, run: () => HANDLERS['equalize-panes'].run() };
}

/** Directional movement and swaps require a focused pane in the layout. */
const paneFocus = (dir: PaneDir): Handler => ({ run: () => focusDirection(dir), visible: hasSplitFocus });
const paneSwap = (dir: PaneDir): Handler => ({ run: () => swapDirection(dir), visible: () => hasSplitFocus() && !soloOn() });

/** Open the sidebar and show the project list. */
function showProjectList(): void {
  if (!app.sidebarOpen) setSidebar(true, true);
  revealProjectList();
}

/** Pending frame ID while waiting for the view button. Cancel earlier requests to avoid overlapping frame loops. */
let projectViewButtonFrame = 0;
/** Show the project list and pass along the rendered view button. Give up after a few frames. */
function withProjectViewButton(use: (button: HTMLElement) => void): void {
  cancelAnimationFrame(projectViewButtonFrame);
  projectViewButtonFrame = 0;
  showProjectList();
  let tries = 0;
  const look = () => {
    projectViewButtonFrame = 0;
    const found = document.querySelector<HTMLElement>('.project-view-button');
    if (found) { use(found); return; }
    if (++tries < 20) projectViewButtonFrame = requestAnimationFrame(look);
  };
  projectViewButtonFrame = requestAnimationFrame(look);
}
const projectViewIsAttention = () => { const view = currentProjectView(); return view.kind === 'default' && view.id === 'attention'; };

// Filter removed commands from older shared tables when no handler exists.
export const HANDLERS: Record<Exclude<ScreenCommandId, RemovedCommand>, Handler> & Partial<Record<Extract<ScreenCommandId, RemovedCommand>, Handler>> = {
  // Project views (sidebar project list filters)
  'project-view-attention': {
    run: () => {
      const toAll = projectViewIsAttention();
      showProjectList();
      setProjectView({ kind: 'default', id: toAll ? 'all' : 'attention' });
    },
    visible: () => live() && Boolean(app.snapshot),
    checked: projectViewIsAttention,
  },
  'project-view-menu': {
    run: () => { withProjectViewButton(button => { openProjectViewMenu(button); }); },
    visible: () => live() && Boolean(app.snapshot),
  },
  // Navigation
  // Close if already open so Cmd+K toggles the palette.
  'command-palette': { run: () => { if (!closePaletteIfOpen()) openPalette(); } },
  'focus-composer': { run: focusComposer, visible: live },
  'go-home': { run: () => document.querySelector<HTMLElement>('.logo')?.click(), visible: live },
  'toggle-sidebar': { run: press('sidebar-toggle'), checked: () => app.sidebarOpen },
  'workspace-1': viaApp('workspace-1', live), 'workspace-2': viaApp('workspace-2', live), 'workspace-3': viaApp('workspace-3', live),
  'workspace-4': viaApp('workspace-4', live), 'workspace-5': viaApp('workspace-5', live), 'workspace-6': viaApp('workspace-6', live),
  'workspace-7': viaApp('workspace-7', live), 'workspace-8': viaApp('workspace-8', live), 'workspace-9': viaApp('workspace-9', live),
  'workspace-next': viaApp('workspace-next', live), 'workspace-previous': viaApp('workspace-previous', live),
  'focus-next-region': viaApp('focus-next-region'),
  'focus-previous-region': viaApp('focus-previous-region'),
  'next-attention': { run: () => goToNext(), visible: live },
  'md-change-next': { run: () => gotoMdChange(1), visible: mdChangesOn },
  'md-change-previous': { run: () => gotoMdChange(-1), visible: mdChangesOn },
  'md-change-marks': { run: () => toggleMdChanges(), visible: () => mdChangesAvailable() },
  'session-back': { run: () => requestNav('back', 'command'), visible: () => canNav('back') },
  'session-forward': { run: () => requestNav('forward', 'command'), visible: () => canNav('forward') },
  'quick-open': {
    run: () => {
      if (!live()) return;
      const folder = projectFolder(focusedPane());
      if (!folder) { toast(t('commands.toast.needFolder'), 4000); return; }
      openQuickOpen(folder);
    },
    visible: live,
  },
  'search-files': {
    run: () => {
      if (!live()) return;
      const folder = projectFolder(focusedPane());
      if (!folder) { toast(t('commands.toast.needFolder'), 4000); return; }
      openProjectPanel(folder, document.getElementById('file-panel') ?? document.body, 'search');
    },
    visible: live,
  },
  'next-tab': viaApp('next-tab'),
  'previous-tab': viaApp('previous-tab'),
  'close-tab': viaApp('close-tab'),
  // Conversation
  'role-policy-session': { run: () => {
    const chat = chatTarget(); if (!chat) return;
    selectSessionRolePolicy(chat.summary.id);
    revealSetting({ page: 'delegation', row: 'row-role-policy' });
  }, visible: hasChat },
  // Show direct delegation for writable conversations. directDelegationBlock applies equally to local, connected and web windows.
  'delegate-direct': { run: ifChat(summary => openDirectDelegation(summary.id)), visible: () => hasChat() && !directDelegationBlock(chatTarget()!.summary.id) },
  'new-chat': { run: () => { openNewChat(); focusComposer(); }, visible: () => usable('new-chat-btn') },
  'temporary-chat': {
    run: () => {
      const block = temporaryChatBlock();
      if (block) { toast(block, 4000); return false; }
      openNewChat(true);
      focusComposer();
    },
    visible: () => usable('new-chat-btn') && remoteTempOpen(),
  },
  'stop-reply': { run: press('stop-btn'), visible: () => usable('stop-btn') },
  'rename-chat': { run: ifChat(summary => { void sessionCommands.rename(summary); }), visible: hasSavedChat },
  'copy-chat-name': { run: ifChat(summary => { void copyChatName(summary.id); }), visible: hasChat },
  'copy-chat-ref': { run: copyFocusedChatRef, visible: hasSavedChat },
  'favorite-chat': { run: ifChat(summary => { void sessionCommands.togglePinned(summary); }), visible: hasSavedChat, checked: () => Boolean(chatTarget()?.summary.pinned) },
  'move-chat-folder': { run: ifChat(summary => sessionCommands.moveToFolder(summary)), visible: hasSavedChat },
  'export-chat': { run: ifChat(summary => { void sessionCommands.exportChat(summary); }), visible: hasSavedChat },
  // Click the start-over button in the reply action row. Hide if absent because only the latest completed reply offers it.
  'restart-here': {
    run: ifChat((_summary, pane) => {
      const found = pane.host?.querySelector<HTMLButtonElement>('[data-act="restart"]');
      if (found) found.click(); else toast(t('commands.toast.noTarget'), 3000);
    }),
    visible: () => hasSavedChat() && Boolean(chatTarget()!.pane.host?.querySelector('[data-act="restart"]')),
  },
  'chat-approval-ask': approvalHandler('ask'),
  'chat-approval-workspace': approvalHandler('workspace'),
  'chat-approval-full': approvalHandler('full'),
  'open-model-picker': { run: press('model-btn'), visible: () => live() && usable('model-btn') },
  'open-add-menu': { run: () => openAddMenu(), visible: () => live() && usable('attach-btn') },
  'copy-last-reply': {
    run: () => {
      const reply = lastReply();
      if (!reply) { toast(t('commands.toast.noReply'), 3000); return; }
      void copy(reply, t('commands.toast.replyCopied'));
    },
    visible: () => hasChat() && Boolean(lastReply()),
  },
  // Summarize a selection within one AI reply or the focused pane's last reply. reply-summary.ts skips replies still being written.
  'reply.summarize': { run: () => { closePaletteIfOpen(); summarizeFromShortcut(); }, visible: hasChat },
  'find-in-chat': { run: () => { closePaletteIfOpen(); runFind('open'); }, visible: hasChat },
  'find-next': { run: () => { closePaletteIfOpen(); runFind('next'); }, visible: hasChat },
  'find-previous': { run: () => { closePaletteIfOpen(); runFind('previous'); }, visible: hasChat },
  // Click the hidden voice chat button since it appears only when active. Check data-usable to avoid a circular import of voice-chat.ts.
  'voice-chat': { run: press('voice-btn'), visible: () => button('voice-btn')?.dataset.usable === '1', checked: pressed('voice-btn') },
  // Toggle the unified microphone in the focused field without clicking the chat microphone. Only notify if no field has focus.
  'dictation': { run: dictateAtFocus },
  'chat-instructions': { run: () => openInstructions(button('file-btn') ?? document.body), visible: live },
  'common-memory': {
    run: () => {
      const pane = focusedPane();
      void openCommonMemory(button('file-btn') ?? document.body, !pane.showingNew && !pane.terminal ? pane.sessionId ?? undefined : undefined);
    },
    visible: live,
  },
  // View
  // Split the focused pane left and right only. Leave collapsing to the header split button.
  split: { run: () => splitPane(focusedPane().id, 'h') === 'ok', visible: () => hasLayoutFocus() && usable('pane-split-btn') },
  'split-down': {
    run: () => splitVertically(focusedPane()),
    visible: () => {
      if (!hasLayoutFocus()) return false;
      const found = button('pane-split-btn');
      return Boolean(found && !found.hidden && !found.classList.contains('hidden'));
    },
  },
  // In peek view close only the drawer. closePane prompts for terminal panes.
  'close-pane': { run: () => { closePane(focusedPane()); }, visible: isSplit },
  // Collapse all but the focused pane. collapseToOne shows the undo notice.
  'collapse-panes': { run: () => collapseToOne(false, focusedPane()), visible: hasSplitFocus },
  'file-library': { run: press('file-btn'), visible: () => live() && usable('file-btn'), checked: pressed('file-btn') },
  // Open the library if needed and select one of three tabs. Name filtering opens it if closed and focuses search.
  'file-library-workspace': { run: () => openLibraryTab('workspace', undefined, undefined, true), visible: libraryTabVisible },
  'file-library-session': { run: () => openLibraryTab('session', undefined, undefined, true), visible: libraryTabVisible },
  'file-library-all': { run: () => openLibraryTab('all', undefined, undefined, true), visible: libraryTabVisible },
  'file-library-filter': { run: focusLibrarySearch, visible: libraryTabVisible },
  'file-library-favorites': { run: () => openLibraryTab('favorites', undefined, undefined, true), visible: () => libraryTabVisible() && !favoritesHidden() },
  // Show only for multiple panes outside narrow and single-pane views. The AI activity row adds undo. Menu execution only notifies.
  'equalize-panes': {
    run: () => { if (equalizePanes().ok) toast(t('commands.toast.equalized'), 2500); },
    visible: equalizeAvailable,
  },
  // Pane keys (pane-keys.ts) cover directional movement, swaps, maximize, previous pane and pane leader.
  'pane-focus-left': paneFocus('left'), 'pane-focus-right': paneFocus('right'), 'pane-focus-up': paneFocus('up'), 'pane-focus-down': paneFocus('down'),
  'pane-swap-left': paneSwap('left'), 'pane-swap-right': paneSwap('right'), 'pane-swap-up': paneSwap('up'), 'pane-swap-down': paneSwap('down'),
  'pane-zoom': { run: () => zoomFocusedPane(), visible: hasSplitFocus, checked: () => Boolean(app.soloId) },
  'pane-last': { run: () => focusLastPane(), visible: () => isSplit() && app.panes.some(pane => pane.id === app.previousFocusedId) },
  'pane-leader': { run: () => startLeader(runCommand) },
  // Pane sets (pane-sets.ts and pane-sets-overview.ts). Allow the overview even with one set to create another. Show navigation only for existing targets.
  'pane-sets': { run: () => toggleOverview(), visible: live, checked: overviewOpen },
  'pane-set-next': { run: () => nextSet(), visible: () => live() && setCount() > 1 },
  'pane-set-prev': { run: () => prevSet(), visible: () => live() && setCount() > 1 },
  'pane-set-last': { run: () => lastSet(), visible: () => live() && hasLastSet() },
  'pane-set-new': { run: () => createAndSwitch(), visible: live },
  // At the boundary moveSet returns false without changing anything.
  'pane-set-move-left': { run: () => moveSet(currentSetId(), -1), visible: () => live() && setCount() > 1 },
  'pane-set-move-right': { run: () => moveSet(currentSetId(), 1), visible: () => live() && setCount() > 1 },
  'pane-set-1': setNumber(1), 'pane-set-2': setNumber(2), 'pane-set-3': setNumber(3), 'pane-set-4': setNumber(4), 'pane-set-5': setNumber(5),
  'pane-set-6': setNumber(6), 'pane-set-7': setNumber(7), 'pane-set-8': setNumber(8),
  // Like browser tab 9, select the last set regardless of index. Show whenever at least one set exists.
  'pane-set-9': { run: () => switchToLastInOrder(), visible: () => live() && setCount() >= 1 },
  attention: { run: press('attention-btn'), visible: () => usable('attention-btn'), checked: pressed('attention-btn') },
  schedule: { run: press('schedule-btn'), visible: () => usable('schedule-btn'), checked: schedulePanelOpen },
  notepad: { run: press('notepad-btn'), visible: () => usable('notepad-btn'), checked: notepadPanelOpen },
  // Leave an open board open on AI open requests. Click the button to avoid a circular board UI import.
  board: { run: () => { if (pressed('board-btn')()) return false; press('board-btn')(); }, visible: () => usable('board-btn'), checked: pressed('board-btn') },
  // board-panel.ts registers the runner via board-commands.ts. Match board capture menu conditions (shotItems and browserItems).
  'board-capture-area': { run: () => runBoardCommand('capture-area'), visible: () => usable('board-btn') && Boolean(window.lair.boardCaptureScreen) },
  'board-capture-window': { run: () => runBoardCommand('capture-window'), visible: () => usable('board-btn') && Boolean(window.lair.boardCaptureScreen && window.lair.boardListWindows) },
  'board-capture-display': { run: () => runBoardCommand('capture-display'), visible: () => usable('board-btn') && Boolean(window.lair.boardCaptureScreen) },
  // Web only. Capture the Lair UI or record via shortcuts even with the panel closed. Match capture menu eligibility.
  'board-capture-lair-area': { run: () => runBoardCommand('lair-area'), visible: () => usable('board-btn') && window.lair?.appInfo?.version === 'web' },
  'board-capture-lair-screen': { run: () => runBoardCommand('lair-screen'), visible: () => usable('board-btn') && window.lair?.appInfo?.version === 'web' },
  'board-record-web': { run: () => runBoardCommand('record-web'), visible: () => usable('board-btn') && window.lair?.appInfo?.version === 'web' && webRecordingAvailable() },
  // Lair browser capture uses boardCaptureBrowser on desktop and the remote host relay on web.
  'board-capture-browser': { run: () => runBoardCommand('browser'), visible: () => usable('board-btn') && Boolean(window.lair.boardCaptureBrowser || relayBoardAvailable()) },
  'board-capture-browser-area': { run: () => runBoardCommand('browser-area'), visible: () => usable('board-btn') && Boolean(window.lair.boardPickBrowserArea || relayBoardAvailable()) },
  // Show video recording only with local desktop boardRecord. Web recording is in the capture menu.
  'board-record-area': { run: () => runBoardCommand('record-area'), visible: () => usable('board-btn') && Boolean(window.lair.boardRecord) },
  'board-record-window': { run: () => runBoardCommand('record-window'), visible: () => usable('board-btn') && Boolean(window.lair.boardRecord && window.lair.boardListWindows) },
  'board-record-display': { run: () => runBoardCommand('record-display'), visible: () => usable('board-btn') && Boolean(window.lair.boardRecord) },
  'board-new': { run: () => runBoardCommand('new'), visible: () => usable('board-btn') },
  'board-add-text': { run: () => runBoardCommand('add-text'), visible: () => usable('board-btn') },
  'theme-light': themeHandler('light'),
  'theme-dark': themeHandler('dark'),
  'theme-system': themeHandler('system'),
  ...themeCustomHandlers,
  'style-main': styleHandler('main'),
  'style-line': styleHandler('line'),
  'files-folder-view': { run: () => setPackageView(false), checked: () => !packageViewOn() },
  'files-package-view': { run: () => setPackageView(true), checked: packageViewOn },
  // Toggle resources via the visible status bar button to avoid importing the status bar, as with the status bar toggle. Hide the command if the cell is hidden or the bar disabled.
  'open-resources': {
    run: () => resourcesCell()?.click(),
    visible: () => document.documentElement.dataset.statusBar !== 'off' && resourcesCell() !== null,
  },
  'status-bar': {
    run: () => document.getElementById('status-bar-toggle')?.click(),
    visible: () => Boolean(document.getElementById('status-bar-toggle')),
    checked: () => document.documentElement.dataset.statusBar !== 'off',
  },
  // Project
  'project-changes': gitTab(),
  'project-files': projectTab('files'),
  'project-search': projectTab('search'),
  'project-scripts': projectTab('scripts'),
  'project-browser': projectTab('browser'),
  'project-sources': projectTab('sources'),
  'issue-start': {
    run: () => {
      const dest = openingDest();
      const github = issuesAvailable() && Boolean(dest?.projectId);
      if (!dest?.path || !github) { toast(t('commands.toast.needProject'), 4000); return; }
      openIssuePicker(dest.path, button('new-chat-btn') ?? document.body, github);
    },
    visible: () => { const dest = openingDest(); return live() && issuesAvailable() && Boolean(dest?.projectId) && Boolean(dest?.path); },
  },
  terminal: { run: () => { if (!inputOpen()) { toast(inputBlockReason(), 4000); return; } if (live()) openShellTerminal(); }, visible: live },
  'terminal-claude': ENGINE_TERMINAL_HANDLERS.claude!,
  'terminal-codex': ENGINE_TERMINAL_HANDLERS.codex!,
  'terminal-grok': ENGINE_TERMINAL_HANDLERS.grok!,
  // Settings
  settings: { run: press('settings-btn'), visible: () => usable('settings-btn'), checked: settingsOpen },
  // Until shortcuts appear in the settings contents, settingsHasPage returns false and the palette omits the command.
  'keyboard-shortcuts': settingsHandler('keyboard'),
  // Always allow the shortcut overview toggle. Close it if already open.
  'keyboard-cheatsheet': { run: () => openKeyboardCheatsheet(COMMAND_TABLE.filter(item => commandUsableHere(item.id)).map(item => item.id), runCommand) },
  // Exclude temporary conversations.
  'settings-assistant': {
    run: () => { const chat = chatTarget(); if (!chat?.summary.temporary) void openSettingsAssistant(chat?.summary.id); },
    visible: () => live() && !chatTarget()?.summary.temporary,
  },
  'settings-general': settingsHandler('general'),
  'check-local-providers': { run: () => { void checkLocalProviders(); }, visible: () => live() && remoteToolsOpen() && isEngineOn('opencode', app.snapshot?.engineEnabled) && Boolean(app.snapshot?.engines.opencode?.available) },
  'settings-engines': settingsHandler('engines'),
  'settings-mcp': settingsHandler('mcp'),
  'settings-skills': settingsHandler('skills'),
  'settings-conversation': settingsHandler('conversation'),
  'settings-delegation': settingsHandler('delegation'),
  'settings-workspace': settingsHandler('workspace'),
  'settings-terminal': settingsHandler('terminal'),
  'settings-speech': settingsHandler('speech'),
  'settings-remote': settingsHandler('remote'),
  'settings-notify': settingsHandler('notify'),
  'notify-os-on': notifyOsHandler(true),
  'notify-os-off': notifyOsHandler(false),
  'settings-data': settingsHandler('data-backup'),
  'settings-compare': { run: openSettingsCompare, visible: () => settingsCompareBridge() !== null },
  'ui-language': { run: () => revealSetting({ page: 'general', row: 'row-ui-language' }), visible: () => settingsHasPage('general') },
  // Show in every non-web window because shortcuts.ts opens connection settings in both local and connected windows.
  'remote-connect': viaApp('remote-connect', () => window.lair.remote.mode === 'local' || !isWebClient()),
  // A desktop pill click opens the computer list, so use a pill event for the connection info popover (remote-switcher.ts).
  'remote-popover': { run: requestConnectionInfo, visible: () => usable('remote-pill') && window.lair.remote.mode === 'remote' && !isWebClient() },
  // Switch computers via the desktop header pill. Repeat while open to advance a row. Show switch-to-local only in connected windows, matching the remote menu.
  'open-computer-list': { run: openComputerList, visible: () => computerSwitchAvailable() && usable('remote-pill') },
  'switch-to-local': { run: switchToLocal, visible: () => computerSwitchAvailable() && window.lair.remote.mode === 'remote' },
  // Help actions in remote windows and web include remote history backup, restore, import (uses backup capability) and Lair restart.
  'remote-backup': viaApp('remote-backup', remoteChange('backup')),
  'remote-restore': viaApp('remote-restore', remoteChange('restore')),
  'remote-import': viaApp('remote-import', remoteChange('backup')),
  'remote-restart': { run: () => { void window.lair.restart().catch(reason => toast(messageOf(reason), 8000)); }, visible: remoteChange('restart') },
  // Open remote problem reporting and download logs. Show downloads only with input enabled because read-only devices are denied.
  'remote-diagnostics': { run: () => revealSetting({ page: 'data-about', row: 'row-report' }), visible: remoteDiagnosticsVisible },
  'remote-logs': { run: () => { void openLogs(); }, visible: () => remoteDiagnosticsVisible() && inputOpen() && live() },
  // Reopen the setup board even after completion. Hide in read-only remote windows.
  'open-start-guide': { run: () => openStartBoard(), visible: () => Boolean(app.snapshot) && inputOpen() },
};

/** Latest reply text in the focused conversation, from the last request with a reply. */
function lastReply(): string {
  const session = paneSession(focusedPane());
  for (let i = (session?.turns.length ?? 0) - 1; i >= 0; i--) {
    const reply = session!.turns[i].reply?.trim();
    if (reply) return reply;
  }
  return '';
}
