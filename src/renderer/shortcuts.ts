// Viewer tab shortcuts and app menu commands.
// The app menu alone receives Cmd+W and primary menu shortcuts and forwards command names for dispatch here. Other bindings including Ctrl+Tab, palette, reference copying and next attention item
// are resolved by keybindings.ts and sent to the same runAppCommand. Only F6 and Shift+F6 are handled directly below.
import { t as composerText } from '../shared/i18n/composer.js';
import { t as shellText } from '../shared/i18n/shell.js';
import type { AppCommand, RecordsPhase } from '../shared/contracts.js';
import { COMMAND_INFO, type CommandId, type MainCommandId, type ScreenCommandId } from '../shared/commands.js';
import { frontRightPanel } from './right-panels.js';
import { closeContextMenu } from './context-menu.js';
import { isRecording, keyLabel, onKeysChange, wireKeybindings } from './keybindings.js';
import { HANDLERS, commandTitle, needsWorkspace, remoteCommandBlock, setCommandRunner } from './command-handlers.js';
import { createBusy, type BusyStep } from './busy.js';
import { onHostFeaturesChange } from './host-features.js';
import { onInputOpenChange } from './view-only.js';
import { chooseFolder } from './host-folder.js';
import { runFind } from './find.js';
import { toast } from './modals.js';
import { closeViewerTab, previewOpen, shownViewerInfo, viewerTabCount, stepViewerTab } from './panels.js';
import { type CloseTarget, setPaletteActions, OVERLAYS, closePaletteIfOpen, paletteOpen } from './palette.js';
import { projectListShowing, stepWorkspace } from './projects.js';
import { setSidebar, sidebarDocks } from './sidebar.js';
import { app, closePane, focusedPane } from './state.js';
import { closePopover, isPopoverOpen } from './popover.js';
import { afterLeavingSettings, connectSettingsPage, leaveRemoteScreen, leaveSettings, onSettingsShown, revealSetting, settingsActive, settingsOpen } from './settings-view.js';
import { remoteScreenOpen, screenTakesKey } from './remote-screen.js';
import { startBlocked, startCanConnect, startGateClosed, startMenuConnect } from './start-gate.js';
import { messageOf } from './util.js';
import { currentTab } from './browser-panel.js';
import { browserPanelActive, runBrowserCommand, runBrowserKeyAction } from './browser-shortcuts.js';

type WorkspaceCommand = Extract<AppCommand, `workspace-${string}`>;
const isWorkspaceCommand = (command: AppCommand): command is WorkspaceCommand => command.startsWith('workspace-');
type RemoteRecordCommand = 'remote-backup' | 'remote-restore' | 'remote-import';

/** Actual Cmd+W target after the palette closes. The shortcut and list share priority order. */
function frontTarget(): CloseTarget {
  if (settingsOpen()) return 'closeSettings';
  if (previewOpen()) return shownViewerInfo() ? 'closePreview' : 'closePanel';
  if (isPopoverOpen()) return 'closePopover';
  if (frontRightPanel()) return 'closePanel';
  if (app.sidebarOpen && !sidebarDocks()) return 'closeSidebar';
  return null;
}

function closeFront(): boolean {
  switch (frontTarget()) {
    case 'closeSettings': if (settingsActive()) void leaveSettings(); break;
    case 'closePreview': closeViewerTab(); break;
    case 'closePanel':
      if (previewOpen()) closeViewerTab();
      else frontRightPanel()?.close();
      break;
    case 'closePopover': closePopover('escape'); break;
    case 'closeSidebar': setSidebar(false); break;
    default: return false;
  }
  return true;
}

function paletteTargets(browser = browserPanelActive()) {
  const remote = remoteScreenOpen();
  const tab = browser ? currentTab() : undefined;
  const close = tab ? (tab.pinned ? null : 'closeBrowser' as const)
    : remote ? null : frontTarget() ?? (app.panes.length > 1 ? 'pane' as const : null);
  const step = browser ? Boolean(tab && document.querySelector('.browser-tab.active[data-tab-id]') && document.querySelectorAll('.browser-tab[data-tab-id]').length > 1)
    : !remote && previewOpen() && viewerTabCount() > 1 && Boolean(shownViewerInfo());
  return { remote, close, step, projectsOpen: projectListShowing(), browser, tabId: tab?.id };
}

// F6 and Shift+F6 cycle through list, conversation body, composer and right panel. Settings cycles between menu and content.
interface Region {
  key: string;
  /** Region element checked for focus containment */
  el: HTMLElement;
  /** Focus target on entry only when distinct from the region, such as the composer */
  target?: HTMLElement;
}
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
/** Last focused element per region. Conversation panes share one slot. Recheck containment on entry. */
const regionMemory = new Map<string, HTMLElement>();
const REGION_SELECTORS: readonly (readonly [string, string])[] = [
  ['sidebar', '#sidebar'], ['messages', '[data-role="messages"]'], ['panel', '.right-split-panel'], ['nav', '.sv-nav'], ['body', '#settings-panel-body'],
];
/** Test visibility. Sidebar and right panel slide away via the hidden class without changing display. Others use display. */
const shown = (el: Element | null): el is HTMLElement => Boolean(el && !el.closest('.hidden, [hidden]') && el.getClientRects().length > 0);

function focusRegions(): Region[] {
  const found: Region[] = [];
  const add = (key: string, el: Element | null, target?: HTMLElement | null) => {
    if (shown(el)) found.push({ key, el, ...(target && shown(target) ? { target } : {}) });
  };
  if (settingsOpen()) {
    // Skip cycling when an overlay blocks settings.
    if (!settingsActive()) return found;
    add('nav', document.querySelector('.sv-nav'));
    add('body', document.getElementById('settings-panel-body'));
    return found;
  }
  add('sidebar', document.getElementById('sidebar'));
  // Use the focused pane's body or the last used pane if none has focus. Use the terminal area for terminal panes.
  const active = document.activeElement;
  const host = active?.closest('[data-role="messages"]')?.closest<HTMLElement>('.pane-host') ?? focusedPane().host;
  const messages = host?.querySelector('[data-role="messages"]') ?? null;
  add('messages', shown(messages) ? messages : host?.querySelector('[data-role="terminal-body"]') ?? null);
  // Skip disabled composers that cannot receive focus, including disabled terminal input or before launch.
  const prompt = document.getElementById('prompt-input') as HTMLTextAreaElement | null;
  if (prompt && !prompt.disabled) add('input', document.getElementById('input-area'), prompt);
  // Use the first open right-split-panel among preview, library, settings, attention and schedules.
  add('panel', Array.from(document.querySelectorAll<HTMLElement>('.right-split-panel')).find(shown) ?? null);
  return found;
}

function enterRegion(region: Region): void {
  const remembered = regionMemory.get(region.key);
  // Skip panel resize handles (role=separator) and go to the first content target.
  const first = Array.from(region.el.querySelectorAll<HTMLElement>(FOCUSABLE)).find(item => shown(item) && item.getAttribute('role') !== 'separator');
  const target = region.target
    ?? (remembered && remembered.isConnected && region.el.contains(remembered) && shown(remembered) ? remembered : first);
  if (target) { target.focus(); return; }
  // Focus the region itself if it contains no focusable elements.
  region.el.tabIndex = -1;
  region.el.focus();
}

function cycleRegion(step: 1 | -1): void {
  const regions = focusRegions();
  if (!regions.length) return;
  const at = regions.findIndex(region => region.el.contains(document.activeElement));
  const next = at < 0 ? (step > 0 ? 0 : regions.length - 1) : (at + step + regions.length) % regions.length;
  const region = regions[next];
  if (region) enterRegion(region);
}

/** needsWorkspace in command-handlers.ts identifies conversation and project commands from the registry. In settings run them only after passing the leave check. */

export function runAppCommand(command: AppCommand, notKey = false, forAi = false, started?: () => void) {
  const handler = HANDLERS[command];
  if (!handler) return;
  // User shortcuts and menu actions wait for confirmations, rename dialogs and folder pickers to close.
  if (!forAi && document.querySelector(OVERLAYS)) return;
  // With the browser panel active, redirect menu composer focus and conversation back/forward to the address bar and tab navigation.
  const paletteTab = started && (command === 'close-tab' || command === 'next-tab' || command === 'previous-tab');
  if (!forAi && !paletteTab && runBrowserCommand(command)) { started?.(); return; }
  // Cycle only visible regions without checking settings exit. Ignore when the remote screen or startup is in front.
  if (command === 'focus-next-region' || command === 'focus-previous-region') {
    if (remoteScreenOpen() || startGateClosed()) return;
    closePaletteIfOpen();
    cycleRegion(command === 'focus-next-region' ? 1 : -1);
    started?.();
    return;
  }
  // Accept computer list and local return actions from the header pill even over settings, startup and remote screens. Registry visibility excludes views without the pill.
  // Repeating while the list is open moves to the next row.
  if (command === 'open-computer-list' || command === 'switch-to-local') {
    if (handler.visible && !handler.visible()) return;
    closePaletteIfOpen();
    handler.run();
    started?.();
    return;
  }
  // Route all three find commands together before branching for remote screen, settings or startup.
  if (command === 'find-in-chat' || command === 'find-next' || command === 'find-previous') {
    closePaletteIfOpen();
    runFind(command === 'find-in-chat' ? 'open' : command === 'find-next' ? 'next' : 'previous');
    started?.();
    return;
  }
  // When the host screen is in front it owns close, next and previous tab commands. Never apply them to underlying conversations
  // or settings. Close only the palette if visible. The settings button closes screen viewing before showing settings. Other commands close screen viewing first.
  if (!forAi && remoteScreenOpen()) {
    // Ignore conversation back and forward over remote viewing without closing it for keyboard, menu and mouse alike.
    if (command === 'session-back' || command === 'session-forward') return;
    if (command === 'close-tab') { closePaletteIfOpen(); return; }
    if (command === 'next-tab' || command === 'previous-tab') return;
    // Open the palette directly over remote viewing.
    if (command !== 'settings' && command !== 'command-palette') leaveRemoteScreen();
  }
  // Even during startup, leave settings before opening the onboarding board and navigating to its title.
  if (command === 'open-start-guide') {
    if (forAi) { handler.run(); return; }
    closePaletteIfOpen();
    const go = () => { if (!handler.visible || handler.visible()) { handler.run(); started?.(); } };
    if (settingsOpen()) { if (settingsActive()) void leaveSettings().then(ok => { if (ok) go(); }); return; }
    go();
    return;
  }
  // While startup is visible, open settings normally. The connect to another computer menu goes to startup connection
  // after checking settings exit if settings are on top. Restrict Cmd+W to closing the palette or settings. Block remaining workspace commands
  // before settings exit checks and show one line in the foreground view.
  if (!forAi && startGateClosed() && command !== 'settings') {
    if (command === 'remote-connect') {
      closePaletteIfOpen();
      // If connection is unavailable during preparation, block before exiting settings and preserve settings and drafts.
      if (!startCanConnect()) { startBlocked(); return; }
      const go = () => { if (!startMenuConnect()) startBlocked(); };
      if (settingsOpen()) { if (settingsActive()) void leaveSettings().then(ok => { if (ok) go(); }); return; }
      go();
      return;
    }
    if (command === 'close-tab') {
      if (closePaletteIfOpen()) return;
      if (settingsOpen()) { if (settingsActive()) void leaveSettings(); return; }
      return;
    } else closePaletteIfOpen();
    startBlocked();
    return;
  }
  if (!forAi && settingsOpen() && needsWorkspace(command)) {
    closePaletteIfOpen();
    afterLeavingSettings(() => runAppCommand(command, notKey, false, started));
    return;
  }
  if (command === 'close-tab') {
    // Close just one in order of palette, settings, preview tab, right panel and overlaid sidebar. If none apply and multiple panes exist, close the focused pane.
    // Do nothing with a single pane. Only close-window (Cmd+Shift+W) closes the window.
    if (closePaletteIfOpen()) return;
    if (closeFront()) { started?.(); return; }
    if (app.panes.length > 1) { closePane(focusedPane()); started?.(); }
    return;
  }
  if (command === 'next-tab' || command === 'previous-tab') {
    if ((forAi || !paletteOpen()) && stepViewerTab(command === 'next-tab' ? 1 : -1)) started?.();
    return;
  }
  // Switch workspaces with Ctrl+Cmd+] or Ctrl+Cmd+[ or optional number bindings configured in settings. Ignore while the palette is open as for tab commands.
  if (isWorkspaceCommand(command)) {
    if ((!forAi && paletteOpen()) || app.backendUnavailable) return;
    const which = command.slice('workspace-'.length);
    if (stepWorkspace(which === 'next' || which === 'previous' ? which : Number(which))) started?.();
    return;
  }
  // The open palette handler toggles it closed when already open.
  if (!forAi && command !== 'command-palette') closePaletteIfOpen();
  // The connect to another computer menu opens settings at the new host form.
  if (command === 'remote-connect') {
    // Local windows use Remote then Connect to another computer. Remote windows use Add host under device remote settings.
    const page = connectSettingsPage();
    revealSetting({ ...(page === 'remote-device' ? { target: 'device' as const } : {}), page, row: 'remote-connect-card' });
    started?.();
    return;
  }
  // For remote menu host history backup, restore and import, select the host folder before the client main process confirms and proceeds.
  // Explain unavailable actions such as read-only access or missing host capabilities. Do the same for restart.
  const blocked = remoteCommandBlock(command);
  if (blocked) { toast(blocked, 4000); return; }
  if (command === 'remote-backup' || command === 'remote-restore' || command === 'remote-import') { void remoteRecords(command, started); return; }
  // Dispatch remaining commands through UI handlers. Do nothing if visibility conditions fail, such as an unavailable button.
  if (handler.visible && !handler.visible()) return;
  // A Promise indicates only initiation. The screen command runner uses this to distinguish done from started.
  if (started && command === 'settings' && settingsActive()) {
    void leaveSettings().then(ok => { if (ok) started(); });
    return;
  }
  if (started && command === 'next-attention' && !app.snapshot?.attention.length) return;
  const result: unknown = handler.run();
  lastRunAsync = result instanceof Promise;
  // Exclude explicit execution failures such as rejected pane or set switches from recent and frequent commands.
  if (result !== false) started?.();
}

let lastRunAsync = false;
/** Read and clear whether the last runAppCommand registry dispatch was asynchronous. Only the screen command runner uses this and clears it once before calling. */
export function takeRunWasAsync(): boolean {
  const value = lastRunAsync;
  lastRunAsync = false;
  return value;
}

/**
 * Backup and restore settings buttons follow app menu behavior. Local windows use main process history actions and confirmation dialogs.
 * Remote windows follow the remote flow with host folder selection.
 */
function wireRecordButtons(): void {
  const remote = window.lair.remote.mode === 'remote';
  const buttons = [['records-backup', 'backup', 'remote-backup'], ['records-restore', 'restore', 'remote-restore'], ['records-import', 'import', 'remote-import']] as const;
  for (const [id, kind, command] of buttons) {
    document.getElementById(id)?.addEventListener('click', () => {
      if (remote) {
        const blocked = remoteCommandBlock(command);
        if (blocked) { toast(blocked, 4000); return; }
        void remoteRecords(command);
        return;
      }
      // Lock immediately on press. runRecords reports errors.
      void runRecords(command, () => window.lair.records(kind));
    });
  }
  // Disable unavailable remote history buttons and explain why in tooltips. Resync on capability or input availability changes.
  // Lock other history buttons during operations without touching the active tooltip. runRecords resyncs once on completion.
  // Local windows sync only locking without computing availability reasons.
  const render = () => {
    for (const [id, , command] of buttons) {
      const button = document.getElementById(id) as HTMLButtonElement | null;
      if (!button) continue;
      if (!remote) { button.disabled = recordsBusy.running; continue; }
      const reason = remoteCommandBlock(command);
      button.disabled = Boolean(reason) || recordsBusy.running;
      if (!recordsBusy.running) button.title = reason;
    }
  };
  renderRecordButtons = render;
  render();
  if (remote) {
    onHostFeaturesChange(render);
    onInputOpenChange(render);
  }
  onSettingsShown(render);
  // Dialog-free execution phase reported by the flow owner (main app or client). Receive current state once on registration.
  window.lair.onRecordsPhase(onRecordsPhase);
}

const RECORD_BUTTON_IDS: Record<RemoteRecordCommand, string> = { 'remote-backup': 'records-backup', 'remote-restore': 'records-restore', 'remote-import': 'records-import' };
/** Active history operation button. Apply the same lock for button and menu invocations. */
let recordsCommand: RemoteRecordCommand | null = null;
/** History button lock calculation specific to remote mode (wireRecordButtons) */
let renderRecordButtons: (() => void) | null = null;
const recordsButton = (): HTMLElement | null => (recordsCommand ? document.getElementById(RECORD_BUTTON_IDS[recordsCommand]) : null);
// Lock from press through the result dialog. Show spinner and progress only during owner-reported execution waits without dialogs.
// Place progress text below the description in the button's settings row.
const recordsBusy = createBusy(recordsButton, { status: () => recordsButton()?.closest('.sp-row')?.querySelector<HTMLElement>('.sp-label') ?? null });
const RECORD_COMMANDS: Record<RecordsPhase['kind'], RemoteRecordCommand> = { backup: 'remote-backup', restore: 'remote-restore', import: 'remote-import' };
/** Function opening an active history operation phase or null when idle. */
let recordsStep: BusyStep | null = null;
/** Function ending the open execution phase */
let phaseRelease: (() => void) | null = null;
/** Wait for the previous phase's minimum display time cleanup before opening another because busy ignores new phases while one is open. */
let phaseClosing: Promise<unknown> = Promise.resolve();
let phaseSeq = 0;
/** Function ending a notification-initiated flow from the app menu or a reloaded view */
let outsideRelease: (() => void) | null = null;

function closePhase(): void {
  phaseSeq += 1;
  const release = phaseRelease;
  phaseRelease = null;
  release?.();
}

function onRecordsPhase(phase: RecordsPhase): void {
  closePhase();
  if (!phase.active) {
    const release = outsideRelease;
    outsideRelease = null;
    release?.();
    return;
  }
  // For externally started flows lock through the end notification. Avoid awaiting so recordsStep is set immediately.
  if (!recordsBusy.running) void runRecords(RECORD_COMMANDS[phase.kind], () => new Promise<void>(done => { outsideRelease = done; }));
  const step = recordsStep;
  if (!phase.step || !step) return;
  const seq = phaseSeq;
  const text = phase.step === 'inspect' ? composerText('composer.shortcut.inspectBusy')
    : phase.kind === 'backup' ? composerText('composer.shortcut.backupBusy')
      : phase.kind === 'restore' ? composerText('composer.shortcut.restoreBusy')
        : composerText('composer.shortcut.importBusy');
  void phaseClosing.then(() => {
    if (seq !== phaseSeq || recordsStep !== step) return;
    const released = new Promise<void>(done => { phaseRelease = done; });
    phaseClosing = step(text, released);
  });
}

/** Lock and run one history operation. Do nothing if busy and never await before calling busy.run. */
async function runRecords(command: RemoteRecordCommand, work: () => Promise<unknown>): Promise<void> {
  if (recordsBusy.running) return;
  recordsCommand = command;
  // Lock from folder selection through the result dialog to prevent duplicate button or menu runs.
  const running = recordsBusy.run(async step => {
    recordsStep = step;
    try { await work(); }
    catch (reason) { toast(messageOf(reason), 8000); }
    finally {
      recordsStep = null;
      closePhase();
      outsideRelease = null;
      // Release the outer lock after the final phase's minimum display time cleanup.
      await phaseClosing.catch(() => undefined);
    }
  }, { manual: true });
  // Lock other history buttons immediately and resync once on completion.
  renderRecordButtons?.();
  await running;
  recordsCommand = null;
  renderRecordButtons?.();
}

async function remoteRecords(command: RemoteRecordCommand, started?: () => void): Promise<void> {
  if (window.lair.remote.mode !== 'remote' || app.backendUnavailable) return;
  if (recordsBusy.running) return;
  await runRecords(command, async () => {
    started?.();
    if (command === 'remote-backup') {
      const path = await chooseFolder('backup', composerText('composer.shortcut.backupTitle'), composerText('composer.shortcut.backupDesc'));
      if (path) await window.lair.remote.guest({ kind: 'backup', path });
      return;
    }
    if (command === 'remote-restore') {
      const path = await chooseFolder('restore', composerText('composer.shortcut.restoreTitle'), composerText('composer.shortcut.restoreDesc'));
      if (path) await window.lair.remote.guest({ kind: 'restore', path });
      return;
    }
    const folder = await chooseFolder('import', composerText('composer.shortcut.importTitle'), composerText('composer.shortcut.importDesc'));
    if (!folder) return;
    // If the actual attachment folder is needed the client main process asks and requests selection.
    const first = await window.lair.remote.guest({ kind: 'import', folder }) as { needUploads?: boolean } | null;
    if (!first?.needUploads) return;
    const uploads = await chooseFolder('import', composerText('composer.shortcut.uploadsTitle'), composerText('composer.shortcut.uploadsDesc'));
    await window.lair.remote.guest({ kind: 'import', folder, uploads: uploads ?? null });
  });
}

/** Text input targets include fields, terminals and code editors. Leave unmodified keys such as copy and reference copying unintercepted here. */
const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, .cm-editor';

/** Use data-command to supply header button tooltips and accessible names from registry names and keys. Preserve each button's click handler. */
function labelCommandButtons(): void {
  document.querySelectorAll<HTMLElement>('[data-command]').forEach(el => {
    const id = el.dataset.command as CommandId | undefined;
    if (!id || !(id in COMMAND_INFO)) return;
    el.title = commandTitle(id);
    el.setAttribute('aria-label', el.title);
  });
}

/** New conversation tooltip. The plus button opens a menu for choosing what to open. The new chat shortcut opens chat directly. */
function labelNewChatButton(): void {
  const newChat = document.getElementById('new-chat-btn');
  if (!newChat) return;
  const newChatKey = keyLabel('new-chat');
  newChat.title = newChatKey ? shellText('shell.btnWithKey', { label: shellText('shell.newChatBtn.title'), key: shellText('shell.newChatKey', { key: newChatKey }) }) : shellText('shell.newChatBtn.title');
  newChat.setAttribute('aria-label', newChat.title);
}

/** Execute resolved shortcuts through the palette path. Use menu click handlers for main process actions and the app command runner with foreground checks for UI actions. */
function runKeyCommand(id: CommandId): void {
  if (COMMAND_INFO[id].runs === 'main') window.lair.runMenuCommand(id as MainCommandId);
  else runAppCommand(id as ScreenCommandId);
}

export function wireShortcuts() {
  wireRecordButtons();
  // The General settings onboarding row invokes the matching command to leave settings before opening the board.
  document.getElementById('open-start-guide')?.addEventListener('click', () => runAppCommand('open-start-guide'));
  setCommandRunner(runAppCommand);
  setPaletteActions(paletteTargets, (id, started, browserTab) => {
    // Target only the browser tab selected before opening the palette even after focus moves to it.
    if (browserTab && (id === 'close-tab' || id === 'next-tab' || id === 'previous-tab')) {
      if (currentTab()?.id === browserTab && runBrowserKeyAction(id)) started();
      return;
    }
    runAppCommand(id, false, false, started);
  });
  // Append shortcuts to button tooltips and update on binding changes. Split view and attention actions rebuild tooltips each render so append there.
  labelNewChatButton();
  labelCommandButtons();
  const stopKeysChange = onKeysChange(() => { labelNewChatButton(); labelCommandButtons(); });
  window.addEventListener('pagehide', stopKeysChange, { once: true });
  // Handle command keys for palette, tab switching, reference copying, next attention item and more. Skip during recording or when local handlers block them.
  wireKeybindings({
    overlayOpen: () => Boolean(document.querySelector(OVERLAYS)),
    paletteOpen,
    remoteScreenOpen,
    remoteTakesKey: screenTakesKey,
    startGateClosed,
    isTyping: target => Boolean(target?.closest(TYPING)),
    run: runKeyCommand,
  });
  // Remember each region's last focused element for reentry.
  document.addEventListener('focusin', event => {
    if (!(event.target instanceof HTMLElement)) return;
    for (const [key, selector] of REGION_SELECTORS) if (event.target.closest(selector)) regionMemory.set(key, event.target);
  });
  // F6 and Shift+F6 move focus to the next and previous major regions. Ignore during shortcut recording, overlays, palette display or Korean composition.
  window.addEventListener('keydown', event => {
    if (isRecording()) return;
    if (event.key !== 'F6' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.keyCode === 229) return;
    if (document.querySelector(OVERLAYS) || paletteOpen() || remoteScreenOpen()) return;
    // Also stop propagation so xterm cannot send the same key to the program.
    event.preventDefault();
    event.stopPropagation();
    // Close open context menus first. Once focus leaves the menu, subsequent keyboard scrolling cannot dismiss it.
    closeContextMenu();
    runAppCommand(event.shiftKey ? 'focus-previous-region' : 'focus-next-region');
  }, true);
}
