// Renderer entry point. Connect the header actions for list, logo/home, settings, split and new chat to the new backend requests.
import { clipPopEscape } from './attachment-clips.js';
import { setUiLanguage } from '../shared/i18n/core.js';
import { armBootVeil, bootVeilReady, hideRestartVeil, noteBootVeil, releaseBootVeil, showRestartVeil } from './boot-veil.js';
import { holdUpdatedNotice, startReleaseNotesCard } from './release-notes-view.js';
import { armStartup, endStartup, setStartupStep, startupPhase, startupStep } from './startup.js';
import { applyStaticText, finishLanguageBoot } from './i18n-dom.js';
import { startPseudoLocale } from './pseudo-locale.js';
import { wireWindowControls } from './window-controls.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as convoText } from '../shared/i18n/convo.js';
import { t as miscText } from '../shared/i18n/work-misc.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { goTo, markVisibleSeen, renderAttention, wireAttention } from './attention.js';
import { openSchedulePanel, renderSchedulePanel, schedulesChanged, wireSchedulePanel } from './schedule-panel.js';
import { act as actOnSchedule } from './schedule-list.js';
import { setRequestSourceScheduleActions } from './request-source.js';
import { flushNotes, renderNotepadPanel, wireNotepadPanel } from './notepad-panel.js';
import { renderBoardPanel, wireBoardPanel } from './board-panel.js';
import { closeFrontRightPanel, composingKey, frontRightPanel, syncRightPanels } from './right-panels.js';
import { t as noteText } from '../shared/i18n/notepad.js';
import { inputBlockReason, inputOpen, remoteGuestWindow } from './view-only.js';
import { restoreReloadSnapshot, saveReloadSnapshot } from './reload-snapshot.js';
import { bindMcpComposer } from './mcp-view.js';
import { composerEscape, prepareClose, promptRaw, renderComposer, requestCancellable, stopFocusedRequest, syncComposer, unwireComposer, wireComposer, focusComposer } from './composer.js';
import { runFind } from './find.js';
import { startLinkPrefill } from './link-prefill.js';
import { showDiagnostics } from './diagnostics.js';
import { askChatFolderProjects } from './chat-folder-projects.js';
import { openImportedFolders } from './imported-folders.js';
import { dictationBusy, fieldDictationState, wireDictation } from './dictation.js';
import { wireDateRollover } from './date-rollover.js';
import { readAloudEscape, readingState, syncReadAloud, wireReadAloud } from './read-aloud.js';
import { syncVoiceChat, voiceChatActive, voiceChatEscape, wireVoiceChat } from './voice-chat.js';
import { hydrateIcons } from './icon-render.js';
import { renderMarkdown, wireCodeCopy } from './markdown.js';
import { setArchiveMarkdown } from './migrate-archive.js';
import { wireMdTables } from './md-table.js';
import { MODALS, toast } from './modals.js';
import { onFocusPaneChanged, onSessionDeleted, toggleFileLibrary, wireFileLibrary } from './file-library.js';
import { onTrashRestored } from './trash-settings.js';
import { wireWorkMaterials } from './work-materials.js';
import { closePanels, closePreview, previewOpen, renderPanels, unsavedRuleFiles, wirePanels } from './panels.js';
import { wireBrowserSettings } from './settings-browser.js';
import { revealCaptureShortcuts } from './capture-shortcut.js';
import { focusSettingsSearch, leaveRemoteScreen, onSettingsClose, onSettingsOpen, onSettingsShown, openSettings, revealSetting, settingsActive, settingsDraftNames, settingsEscape, settingsOpen, settingsPageNow, toggleSettings, wireSettingsView } from './settings-view.js';
import { rememberPanel, restorePanel, wirePanelMemory } from './panel-memory.js';
import { syncInstructions } from './common-rules.js';
import { forgetCommonMemoryStamp, syncCommonMemoryStamp } from './common-memory.js';
import { syncRulesStamp } from './rules-stamp.js';
import { warningNames as reviewNames, warningTexts as reviewTexts } from './review-comments.js';
import { closePaletteIfOpen, refreshOpenPalette, wirePalette } from './palette.js';
import { KEYS } from './keys.js';
import { runAppCommand, wireShortcuts } from './shortcuts.js';
import { wireKeybindingsView } from './keybindings-view.js';
import { wireScreenCommands, type CatchUpResult } from './screen-commands.js';
import { closeProgress, noteChildProgress } from './work-delegation-line.js';
import { focusCurrentPane, forgetPaneView, holdPaneViews, renderPanes, renderSessionPanes, restorePaneView, setPaneOpenMore, setPaneSolo, toggleSoloPane } from './panes.js';
import { flushPaneSets, initPaneSets, renameHeldShell, startLayout } from './pane-sets.js';
import { restoreShells } from './shell-terminals.js';
import { rememberOpenShells } from './sidebar-terminals.js';
import { wirePaneSetsSidebar } from './pane-sets-sidebar.js';
import { cancelLeader, wirePaneKeys } from './pane-keys.js';
import { startDraftNames } from './remote-settings.js';
import { startBlocked, startGateClosed } from './start-gate.js';
import { onStartShown, renderStartView, startBoardEscape, wireStartView } from './start-view.js';
import { setOptionalSettingsHooks } from './start-optional.js';
import { APPROVAL_NAMES, modelLabel } from './model-picker.js';
import { commitUiLanguage, uiLanguageSettingNow } from './panels/settings.js';
import { fileFocused, toggleFileFocus } from './panels/viewer.js';
import { previewDockSize, renderPaneDock, renderSidebar, setSidebar, sidebarDocks, wireSidebar } from './sidebar.js';
import { bindDockGesture, bindSizeCommitted, bindSizePreview } from './pane-drag.js';
import { cancelDockGesture, dockGestureActive } from './pane-dock-interactions.js';
import { followThemeMotionSettings, wireThemePicker } from './theme-picker.js';
import { setThemeSceneDoneSource } from './theme-motion.js';
import { watchVisibleDone } from './theme-scene-done.js';
import { themeIconsReady, wireThemeCustom } from './theme-custom.js';
import { pruneGoneTargets } from './theme-targets.js';
import { wireThemeList } from './settings-theme-list.js';
import { wireFrame } from './frame.js';
import { openProjectPicker, startInProjectList, syncProjectScope, wireProjects } from './projects.js';
import { setProjectPicker } from './app-action-approval.js';
import { syncEngineTerminals, wireEngineTerminals } from './engine-terminals.js';
import { syncChanges, wireChanges } from './changes.js';
import { editorFind, unsavedEditFiles } from './edit-drafts.js';
import { abandonFilesPanel, closeQuickOpen, filesPanelMemo, syncFiles, terminalFileHandler } from './files-panel.js';
import { paintHeaderTools, wireHeaderTools } from './git-panel.js';
import { renderStatusBar, wireStatusBar } from './status-bar.js';
import { watchExperiments } from './experiments.js';
import { startUiZoom } from './ui-zoom.js';
import {
  dropPaneReplies, app, peekPane, isFocusedPane, drafts, flushLayoutSave, focusedPane, isSplit, refreshAll, refreshAllAndWait, refreshFailureCount, refreshSession, rememberDraft, setWorkspaceAttention, switchWorkspace,
  newPaneNoFolder, paneSession, restorePanes, scheduleLayoutSave, scheduleRender, setBackendState, setBusy, setLastChatId, setRenderHooks, openNewChat, toggleSplit, unsavedTexts, type Pane,
} from './state.js';
import { openTerminalSearch, setTerminalFileHandler, wireTerminals } from './terminal.js';
import { closeContextMenu, wireContextMenu } from './context-menu.js';
import { toggleNewOpenMenu } from './new-open-menu.js';
import { wireChatContextMenus } from './context-menu-surfaces.js';
import { closePopover } from './popover.js';
import { onRemoteScreenOpened } from './remote-screen.js';
import { wireSidebarContextMenus } from './context-menu-sidebar.js';
import { wireListContextMenus } from './context-menu-lists.js';
import { wireFileContextMenus } from './context-menu-files.js';
import { wirePanelContextMenus } from './context-menu-panels.js';
import { wireGitContextMenus } from './context-menu-git.js';
import { wireQuoteContextMenu } from './context-menu-quote.js';
import { wireGitPanelContextMenus } from './context-menu-git-panel.js';
import { wireTerminalContextMenus } from './context-menu-terminal.js';
import { messageOf, node } from './util.js';
import { setAnswerDetail } from './answer-detail.js';
import { syncMdChangesEnabled } from './md-changes/view.js';
import { repaintResultFolds } from './delegation-result.js';
import { repaintQuestionFolds } from './question.js';
import { repaintBundleFolds } from './delegation.js';
import { repaintActivityLogs } from './activity.js';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let lastFocusKey = '';

function renderHeader() {
  const pane = focusedPane();
  // Pane headers render chat titles and engine indicators.
  const split = el('pane-split-btn');
  // Avoid redundant writes on every pane render while replies stream.
  const setAttrIf = (name: string, value: string) => { if (split.getAttribute(name) !== value) split.setAttribute(name, value); };
  setAttrIf('aria-pressed', String(isSplit()));
  split.classList.toggle('active', isSplit());
  // Disable the header split button while limited width reduces the visible pane count.
  split.toggleAttribute('disabled', app.display.narrow);
  const splitTitle = app.display.narrow ? shellText('shell.paneSplitBtn.narrow') : isSplit() ? shellText('shell.paneSplitBtn.titleOn') : KEYS.split ? shellText('shell.paneSplitBtn.titleKeyed', { key: KEYS.split }) : shellText('shell.paneSplitBtn.title');
  if (split.title !== splitTitle) split.title = splitTitle;
  setAttrIf('aria-label', splitTitle);
  el<HTMLButtonElement>('new-chat-btn').disabled = app.creating || app.backendUnavailable;
  // Follow the focused chat in the file list when focus moves or a pane switches chats.
  // Include a new chat's switch to no folder in the key to prevent stale file lists.
  const focusKey = `${app.focusedId}:${pane.showingNew ? (newPaneNoFolder(pane) ? 'no-folder' : '') : pane.sessionId ?? ''}`;
  const focusChanged = focusKey !== lastFocusKey;
  if (focusChanged) {
    lastFocusKey = focusKey;
    onFocusPaneChanged();
  }
  paintHeaderTools(focusChanged);
}

/** Shared restart button for errors and long waits. In remote windows restart the host, naming the target before the verb. */
function restartButton(): HTMLButtonElement {
  const restart = node('button', 'lair-banner-action', app.restarting ? miscText('workMisc.app.restarting') : window.lair.remote.mode === 'remote' ? miscText('workMisc.app.restartHost') : miscText('workMisc.app.restartApp'));
  restart.type = 'button';
  restart.disabled = app.restarting;
  restart.addEventListener('click', async () => {
    // Allow recovery from long waits even without backendUnavailable.
    if (app.restarting) return;
    rememberDraft(promptRaw());
    setBusy('restarting', true); scheduleRender();
    try { await window.lair.restart(); }
    catch (reason) { toast(miscText('workMisc.app.restartFailed', { reason: messageOf(reason) }), 5000); }
    finally { setBusy('restarting', false); scheduleRender(); }
  });
  return restart;
}

let bannerKey = '';
function renderBanner() {
  const banner = el('connection-banner');
  const storage = app.snapshot?.storage;
  const slow = startupPhase() === 'slow' && !app.backendUnavailable;
  const key = JSON.stringify([app.backendUnavailable, app.backendFailure, app.restarting, drafts.hasUnsaved(), storage, app.retryingSave, slow, slow && startupStep()]);
  if (key === bannerKey) return;
  bannerKey = key;
  banner.replaceChildren();
  if (app.backendUnavailable) {
    banner.className = 'connection-banner error lair-banner';
    banner.setAttribute('role', 'alert');
    banner.append(node('span', '', miscText('workMisc.app.backendDown')));
    if (app.backendFailure) banner.append(node('span', 'lair-banner-detail', app.backendFailure));
    if (drafts.hasUnsaved()) banner.append(node('span', 'lair-banner-detail', miscText('workMisc.app.unsavedInput')));
    banner.append(restartButton());
    banner.append(node('span', 'lair-banner-detail', miscText('workMisc.app.noAutoRerun')));
    return;
  }
  if (slow) {
    // Indicate waiting without signaling an error and offer restart in case of a stall.
    banner.className = 'connection-banner lair-banner';
    banner.setAttribute('role', 'status');
    const step = startupStep();
    const upgrading = step === 'backup' || step === 'convert';
    banner.append(node('span', '', miscText(upgrading ? 'workMisc.app.startupUpgrading' : 'workMisc.app.startupSlow')));
    if (step) banner.append(node('span', 'lair-banner-detail', shellText(`shell.upgrade.${step}`)));
    banner.append(restartButton());
    // Warn beside the button that restarting during conversion starts conversion over.
    if (upgrading) banner.append(node('span', 'lair-banner-detail', miscText('workMisc.app.startupUpgradingRestart')));
    return;
  }
  if (storage && (storage.error || storage.pendingResults)) {
    banner.className = 'connection-banner warning lair-banner';
    banner.setAttribute('role', 'alert');
    banner.append(node('span', '', [wireLocal(storage.errorI18n, storage.error), storage.pendingResults ? miscText('workMisc.app.pendingResults', { n: storage.pendingResults }) : ''].filter(Boolean).join(' ')));
    const retry = node('button', 'lair-banner-action', app.retryingSave ? miscText('workMisc.app.saving') : miscText('workMisc.app.retrySave'));
    retry.type = 'button';
    retry.disabled = app.retryingSave;
    retry.title = miscText('workMisc.app.retrySaveTitle');
    retry.addEventListener('click', async () => {
      if (app.backendUnavailable || app.retryingSave) return;
      setBusy('retryingSave', true); scheduleRender();
      try { await window.lair.request({ kind: 'retry-save' }); }
      catch (reason) { toast(miscText('workMisc.app.saveFailed', { reason: messageOf(reason) }), 6000); }
      finally { await refreshAllAndWait(); setBusy('retryingSave', false); scheduleRender(); }
    });
    banner.append(retry);
    return;
  }
  banner.className = 'connection-banner hidden';
  banner.removeAttribute('role');
}

let sidebarAt = 0;
function render() {
  // Only when reply display depth changes, sync the HTML attribute and existing disclosures without rerendering messages.
  if (setAnswerDetail(app.snapshot?.answerDetail)) { repaintResultFolds(); repaintActivityLogs(); repaintQuestionFolds(); repaintBundleFolds(); }
  // When document change indicators change, clear disabled tab state, timers and caches and sync buttons here without another subscription.
  syncMdChangesEnabled();
  // With a terminal selected, open chats in the last selected chat pane (state.ts chatPaneFor).
  if (!peekPane && !focusedPane().terminal) setLastChatId(app.focusedId);
  // Set the remembered project folder as the new-chat default before rendering panes.
  syncProjectScope();
  syncChanges();
  syncFiles();
  // Compare rules and shared memory revision numbers once per render regardless of pane contents so open panels receive external saves even with only new chats.
  syncCommonMemoryStamp();
  syncInstructions();
  syncRulesStamp();
  // Evaluate and render startup before panes because the home hint reads gate state.
  renderStartView();
  // Render panes first to determine width constraints, then update the header split button.
  renderBanner();
  // Pane rendering also finishes by syncing set and chat backgrounds (panes.ts renderPanes to theme-targets.ts syncTargetBackgrounds).
  renderPanes();
  // Report terminal visibility, close engine panes for deleted chats and resume idle panes when visible.
  // Wait for the current narrow or single-pane layout. Using previous visibility would delay resumption until the next render.
  syncEngineTerminals();
  renderHeader();
  if (app.sidebarOpen) { renderSidebar(); sidebarAt = performance.now(); }
  renderComposer();
  renderPanels();
  renderAttention();
  renderSchedulePanel();
  renderNotepadPanel();
  renderBoardPanel();
  // Sync shared resize handles, pressed states and focus restoration once after rendering all eight right panels.
  syncRightPanels();
  renderStatusBar();
  // Stop reading if the target pane disappeared or changed chats and reposition captions at the new pane location.
  syncReadAloud();
  // Check voice chat termination conditions and follow the associated request while waiting.
  syncVoiceChat();
  // Mark unread results in visible panes as read only while the window is in front.
  markVisibleSeen();
}

/**
 * Render panes receiving a single chat update. Outside panes, chat state appears only in
 * the focused header, composer, file panel and sidebar response timer. Update the sidebar at most once per second,
 * changing only elapsed and relative times when list structure is unchanged.
 */
function renderSession(panes: Pane[]) {
  // Same as render().
  syncCommonMemoryStamp();
  syncInstructions();
  syncRulesStamp();
  renderSessionPanes(panes);
  if (panes.some(isFocusedPane)) { renderHeader(); renderComposer(); renderPanels(); }
  renderStatusBar();
  if (app.sidebarOpen && performance.now() - sidebarAt >= 1000) { renderSidebar(); sidebarAt = performance.now(); }
  // Reading and voice chat also track chat changes during partial updates.
  syncReadAloud();
  syncVoiceChat();
}

/** Render only draft failure, conflict and unsaved indicators in composer hints and the disconnection banner. */
function renderDraftState() {
  renderBanner();
  renderComposer();
}

function goHome() {
  if (app.backendUnavailable) return;
  openNewChat();
  focusComposer();
}

function wireHeader() {
  const logo = document.querySelector<HTMLElement>('.logo')!;
  logo.title = convoText('convo.logo.home');
  logo.setAttribute('role', 'button');
  logo.tabIndex = 0;
  logo.addEventListener('click', goHome);
  logo.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); goHome(); } });
  // The plus button opens a chooser. Command-N and the palette open new chats directly.
  el('new-chat-btn').addEventListener('click', event => {
    if (app.backendUnavailable || app.creating) return;
    event.stopPropagation();
    toggleNewOpenMenu(el('new-chat-btn'), focusedPane());
  });
  el('pane-split-btn').addEventListener('click', () => { if (!app.creating) toggleSplit(); focusComposer(); });
  wireHeaderTools();
  el('file-btn').addEventListener('click', () => { if (!app.backendUnavailable) toggleFileLibrary(); });
  el('settings-btn').addEventListener('click', toggleSettings);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (document.querySelector(MODALS)) return;
    // The foreground remote screen owns Esc as host input. Even with header focus, leave underlying settings and chats open.
    if (document.querySelector('.lair-screen')) return;
    // Foreground settings get first priority.
    if (settingsOpen()) {
      // During Korean composition Esc cancels composition. Never clear search, return to the list or close.
      if (event.isComposing || event.keyCode === 229) return;
      if (!settingsActive()) return;
      event.preventDefault();
      settingsEscape();
      return;
    }
    // Startup shields the underlying workspace from Esc. Close the setup board except in dropdowns or during Korean composition.
    if (startGateClosed()) {
      if (!event.isComposing && event.keyCode !== 229 && !(event.target instanceof HTMLSelectElement) && startBoardEscape()) event.preventDefault();
      return;
    }
    // Exit enlarged view before considering request cancellation. Keep the panel open. Composition is handled below.
    if (previewOpen() && fileFocused() && !composingKey(event)) {
      event.preventDefault();
      toggleFileFocus();
      return;
    }
    // Close only the video scene board before considering request cancellation.
    if (!composingKey(event) && !escapeOwnedByPanel(event) && clipPopEscape()) { event.preventDefault(); return; }
    if (!composingKey(event) && !escapeOwnedByPanel(event) && closeProgress(focusedPane())) {
      event.preventDefault();
      return;
    }
    // Skip repeats and Korean composition for request cancellation. Right panels, previews, terminals and resend editors handle their own Esc.
    // End voice chat first. Otherwise stop a running or sending focused chat and return.
    // With nothing to cancel, preserve the existing order and close an overlay sidebar first.
    if (!event.repeat && !composingKey(event) && !escapeOwnedByPanel(event) && !(app.sidebarOpen && !sidebarDocks()) && requestCancellable(focusedPane())) {
      event.preventDefault();
      if (!voiceChatEscape()) void stopFocusedRequest();
      return;
    }
    // During Korean composition Esc cancels composition. Keep right panels including file views open.
    if (composingKey(event) && (previewOpen() || frontRightPanel())) return;
    // A nonempty composer uses Esc for the clear hint or clearing. Leave right panels and previews open.
    // End voice chat, pending automatic voice sending or reading first. Suppress the clear hint if the callback returns true.
    if (composerEscape(event, () => voiceChatEscape() || readAloudEscape())) { event.preventDefault(); return; }
    if (previewOpen()) {
      event.preventDefault();
      closePreview(true, 'back');
      return;
    }
    if (closeFrontRightPanel(true)) { event.preventDefault(); return; }
    // Leave a docked sidebar open on Esc.
    if (app.sidebarOpen && !sidebarDocks()) { event.preventDefault(); setSidebar(false); return; }
    // Stop reading only if existing Esc handlers declined the event.
    // End active voice chat and stop any reading.
    // During Korean composition Esc cancels composition. Keep reading and voice chat active.
    if (event.isComposing || event.keyCode === 229) return;
    if (voiceChatEscape()) { event.preventDefault(); return; }
    if (readAloudEscape()) { event.preventDefault(); return; }
  });
}

/** Right panels, file previews, terminals and message resend editors own Esc within them. Never cancel requests there. */
function escapeOwnedByPanel(event: KeyboardEvent): boolean {
  const front = frontRightPanel();
  const panel = front ? document.getElementById(front.id) : null;
  for (const source of [event.target, document.activeElement]) {
    if (!(source instanceof Element)) continue;
    if (panel?.contains(source)) return true;
    if (source.closest('#file-preview-content, .file-info-pop, .is-terminal, .xterm, .lair-edit-box')) return true;
  }
  return false;
}

function start() {
  // Apply custom theme variables before first paint and subscribe to broadcasts. theme-custom.ts removes subscriptions and brightness monitoring on teardown.
  wireThemeCustom(refreshOpenPalette);
  // Set a timeout and hint for the initial HTML veil. Remove it immediately without window.lair.
  armBootVeil();
  // Set the language before rendering any text. Apply settings description attributes before wireSettingsView reads them.
  setUiLanguage(window.lair.uiLanguage);
  applyStaticText();
  finishLanguageBoot();
  startPseudoLocale();
  hydrateIcons();
  wireCodeCopy();
  setArchiveMarkdown(text => renderMarkdown(text));
  wireMdTables();
  setRenderHooks(render, syncComposer, renderSession, renderDraftState, () => {
    // Prevent commands selected in the previous pane from targeting another when AI opens or closes a preview.
    closePaletteIfOpen();
    cancelLeader();
  });
  bindMcpComposer(syncComposer, focusComposer, () => dictationBusy() === 'dictation');
  setOptionalSettingsHooks({ commitUiLanguage, uiLanguageSettingNow, openDelegationSettings: () => openSettings({ page: 'delegation', row: 'row-delegation' }), openApprovalSettings: () => openSettings({ page: 'conversation', row: 'row-new-chat-approval' }), modelLabel, approvalNames: APPROVAL_NAMES });
  // On pane resize redraw only the pane map if the sidebar is open.
  bindSizeCommitted(() => { if (app.sidebarOpen) renderPaneDock(); });
  bindSizePreview(previewDockSize);
  // During map drags block pane header drags, divider drags and single-pane toggles. End map drags on grid rebuild.
  bindDockGesture({ active: dockGestureActive, cancel: cancelDockGesture });
  setPaneOpenMore(toggleNewOpenMenu);
  wireHeader();
  wireSidebar();
  wireThemePicker();
  setThemeSceneDoneSource(watchVisibleDone);
  const motionRowStops = [onSettingsShown(() => followThemeMotionSettings(settingsPageNow() === 'general')), onSettingsClose(() => followThemeMotionSettings(false))];
  window.addEventListener('pagehide', event => { if (event.persisted) return; followThemeMotionSettings(false); for (const stop of motionRowStops) stop(); });
  // General settings custom themes (settings-theme-list.ts). Register context menus and broadcasts together. The module cleans up on final pagehide outside bfcache.
  wireThemeList();
  wireFrame();
  wireSettingsView();
  // Attach browser settings here to avoid circular imports between settings and browser components.
  wireBrowserSettings();
  // Wire startup screen and gate notifications before reading hosts for remote settings.
  wireStartView();
  // Close transient menus and dialogs targeting underlying panes when settings open. Otherwise they could change panes above settings without leave checks,
  // or hidden window-level handlers could intercept Esc before settings.
  // Also close them when startup appears so menus opened before initial state cannot cover it.
  // Shared menus use onClose. Popovers also use generations to invalidate pending opens. Close Quick Open separately and dismiss the native palette dialog so its microphone menu can open voice settings in front.
  const closeFloating = () => { closeQuickOpen(); closeContextMenu(); closePopover(); closePaletteIfOpen(); };
  onSettingsOpen(closeFloating);
  onStartShown(closeFloating);
  // Opening the remote overlay by keyboard produces no outside click, so dismiss floating windows too.
  onRemoteScreenOpened(closeFloating);
  // Remove the veil immediately when startup or settings need user attention.
  onStartShown(releaseBootVeil);
  onSettingsOpen(releaseBootVeil);
  // Open workspace settings when the folder needs attention. Keep the remote screen open because this was automatic.
  setWorkspaceAttention(() => revealSetting({ page: 'workspace', row: 'row-workspace', auto: true }));
  wireProjects();
  wireEngineTerminals();
  wireChanges();
  wirePanelMemory();
  setTerminalFileHandler(terminalFileHandler);
  wireComposer();
  wireDictation();
  wireReadAloud();
  // Redraw date separators when the date changes while running.
  const removeDateRollover = wireDateRollover(scheduleRender);
  wireVoiceChat();
  wirePanels();
  wireFileLibrary();
  onTrashRestored(onSessionDeleted);
  wireWorkMaterials();
  wireAttention(setPaneSolo);
  wireSchedulePanel();
  setRequestSourceScheduleActions({ open: openSchedulePanel, pause: id => { void actOnSchedule(id, 'pause'); } });
  wireNotepadPanel();
  const removeBoardCaptureThumbs = wireBoardPanel();
  // Bottom status bar. wireViewOnly subscribes to remote connection state first.
  // Initialize zoom before the status bar needs availability and scale. Remove subscriptions and Ctrl-wheel handlers on teardown.
  window.addEventListener('pagehide', startUiZoom(renderStatusBar), { once: true });
  wireStatusBar();
  wireContextMenu();
  wireChatContextMenus();
  wireSidebarContextMenus();
  wireListContextMenus();
  wireFileContextMenus();
  wirePanelContextMenus();
  wireGitContextMenus();
  wireQuoteContextMenu();
  wireGitPanelContextMenus();
  wireTerminalContextMenus();
  // Let palette Esc defer to recording cancellation within a palette field. fieldDictationState returns a field only during field recording.
  wirePalette({ dictationIn: root => { const field = fieldDictationState()?.field; return Boolean(field && root.contains(field)); } });
  wireShortcuts();
  wirePaneKeys({ focusCurrentPane, setPaneSolo, toggleSoloPane });
  wireKeybindingsView();
  // Subscribe once to AI screen commands in local windows only.
  wireScreenCommands(hurry => catchUpHidden(hurry));
  setProjectPicker(openProjectPicker);
  // Redraw pane headers, composer and map on terminal open, exit, foreground program or title changes.
  // Persist assigned or changed terminal IDs on open or engine CLI resume so reloads reconnect to the same terminal.
  if (window.lair) wireTerminals(terminal => {
    scheduleRender();
    if (terminal !== peekPane?.terminal) scheduleLayoutSave();
  }, renameHeldShell);
  restorePanes(startLayout);
  // Load pane sets with the restored layout as current, creating the first set if needed. Remove handlers on teardown.
  window.addEventListener('pagehide', initPaneSets({ focusCurrentPane, holdPaneViews, forgetPaneView, restorePaneView }), { once: true });
  // Shells no pane shows survive a reload in the terminal process. List them again.
  if (window.lair) void restoreShells(id => app.panes.some(pane => pane.terminal?.id === id), scheduleRender);
  window.addEventListener('pagehide', rememberOpenShells, { once: true });
  // Attach the sidebar set name after loading sets. Remove subscriptions and menu registration on teardown.
  window.addEventListener('pagehide', wirePaneSetsSidebar(), { once: true });
  if (!window.lair) {
    toast(miscText('workMisc.app.noBridge'), 60_000);
    render();
    return;
  }
  // Leave room for native window controls when the header occupies the title bar.
  document.documentElement.dataset.platform = window.lair.platform;
  const removeWindowState = window.lair.onWindowState(state => document.documentElement.classList.toggle('window-fullscreen', state.fullscreen));
  const removeWindowControls = wireWindowControls();
  const removeUpdateRestarting = window.lair.onUpdateRestarting?.(on => { if (on) showRestartVeil(shellText('shell.restart.updating')); else hideRestartVeil(); }) ?? (() => undefined);
  const removePrepareClose = window.lair.onPrepareClose(async () => {
    // Close the remote screen before quitting, restarting or returning to this computer. Menu return and quit also pass here,
    // keeping settings visible when prompting about drafts below.
    leaveRemoteScreen();
    setBusy('preparingClose', true); scheduleRender();
    flushLayoutSave();
    flushPaneSets();
    // Restore this workspace's right panel, open file and line on restart.
    rememberPanel();
    try {
      // For language changes save one-time recovery data before checking unsaved work. Exclude preserved new-chat and terminal input from the list below,
      // but still ask about file edits, settings and connected chat drafts. Without the flag (quit or remote switch), skip recovery data.
      saveReloadSnapshot();
      // Continue collecting all unsaved items even if saving chat drafts fails. Block separately only when proceeding is impossible,
      // such as while awaiting send acknowledgment.
      let draftFailure = '';
      // For remote guests unable to save with input disabled, the main dialog offers copy, discard or return. Keep copyable text on the window.
      let copyable = false;
      (window as unknown as { __lairUnsavedCopy?: string }).__lairUnsavedCopy = undefined;
      // Let the main process copy current unsaved text even after preparation times out.
      (window as unknown as { __lairUnsavedNow?: () => string }).__lairUnsavedNow = () => (remoteGuestWindow() ? [...unsavedTexts(), ...reviewTexts()].join('\n\n---\n\n') : '');
      try { await prepareClose(); }
      catch (error) {
        const message = messageOf(error);
        if (message.startsWith('LAIR_SEND_PENDING:') || message.startsWith('LAIR_CLOSE_UNCONFIRMED:')) throw error;
        draftFailure = message;
      }
      // Wait for active and queued notepad saves. Prompt below only with tab titles still unsaved after conflicts, failures or deletion.
      const notes = await flushNotes();
      // For remote guests confirm any text remaining after saving regardless of permissions, including new chats, terminal input and deleted chats.
      // Keep local host window closing behavior unchanged.
      if (!draftFailure && remoteGuestWindow() && unsavedTexts().length) {
        draftFailure = inputOpen() ? miscText('workMisc.app.unsavedGuest') : inputBlockReason();
      }
      // Users decide whether to save rule edits. Pause exit and prompt for remaining edits as for composer drafts.
      // Handle changes-view edits likewise. Include them on the first line for the remote restart list.
      // Include settings awaiting an explicit save (item type setting).
      const rules = unsavedRuleFiles();
      const edits = unsavedEditFiles();
      const settings = settingsDraftNames();
      // Prompt for connection input on the startup connection screen as for settings drafts.
      const start = startDraftNames();
      // Unresolved review comments and unconfirmed text in the changes view disappear unless added to the composer.
      const reviews = reviewNames();
      if (draftFailure || notes.length || rules.length || edits.length || settings.length || start.length || reviews.length) {
        if (draftFailure && remoteGuestWindow()) {
          const texts = unsavedTexts();
          if (texts.length) {
            (window as unknown as { __lairUnsavedCopy?: string }).__lairUnsavedCopy = texts.join('\n\n---\n\n');
            copyable = true;
          }
        }
        const items = [...(draftFailure ? [{ kind: 'draft', name: draftFailure.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), ...(copyable ? { copyable: true } : {}) }] : []),
          ...notes.map(name => ({ kind: 'draft', name: name.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '') })),
          ...rules.map(name => ({ kind: 'rule-file', name })), ...edits.map(name => ({ kind: 'edit-file', name })), ...reviews.map(name => ({ kind: 'edit-file', name })),
          ...settings.map(name => ({ kind: 'setting', name: miscText('workMisc.app.settingItem', { name }) })), ...start.map(name => ({ kind: 'setting', name }))];
        const text = [...(draftFailure ? [miscText('workMisc.app.draftFailed', { reason: draftFailure })] : []),
          ...(notes.length ? [noteText('notepad.unsaved.close', { names: notes.join(', ') })] : []),
          ...(rules.length ? [miscText('workMisc.app.rulesUnsaved', { names: rules.join(', ') })] : []),
          ...(edits.length ? [miscText('workMisc.app.editsUnsaved', { names: edits.join(', ') })] : []),
          ...(reviews.length ? [miscText('workMisc.app.reviewsLeft', { names: reviews.join(', ') })] : []),
          ...(settings.length ? [miscText('workMisc.app.settingsUnsaved', { names: settings.join(', ') })] : []),
          ...(start.length ? [miscText('workMisc.app.startUnsaved', { names: start.join(', ') })] : [])].join(' ');
        throw new Error(`LAIR_UNSAVED:${JSON.stringify(items)}\n${text}`);
      }
    }
    finally { setBusy('preparingClose', false); scheduleRender(); }
  });
  // Deliver notifications with chat IDs only to panes showing those chats.
  // Hidden windows and tabs defer fetching and flag missed updates unless voice chat or reading is active. Check flags on return.
  let skippedWhileHidden = false;
  // Track skipped global changes without chat IDs, such as deletion. Check only this flag before AI commands to avoid full fetches for unrelated reply streams.
  let skippedGlobalWhileHidden = false;
  // Use the change sequence to skip updates already reflected in the view. Always fetch for older peers without it.
  const removeChanged = window.lair.onChanged((sessionId, change, scope) => {
    // Only pane-sets.ts handles set-list-only notifications. Skip full refresh and hidden flags.
    if (scope === 'pane-sets') return;
    // For local run history alone refresh only the scheduler list and open log. Just mark stale when closed or hidden.
    if (scope === 'schedules') return schedulesChanged();
    if (document.hidden && !voiceChatActive() && readingState() === null) { skippedWhileHidden = true; if (!sessionId) skippedGlobalWhileHidden = true; return; }
    // Retry initialization if initial state is missing because the runtime or remote read port became ready late.
    // Coalesce notifications during initialization into one follow-up read. Missing engine results can leave settings AI instructions without targets.
    if (startupPhase() !== 'ready' && startupPhase() !== 'failed') {
      if (firstScreen) missedWhileStarting = true;
      return openFirstScreen();
    }
    noteChildProgress(sessionId);
    return sessionId ? refreshSession(sessionId, change) : refreshAll(change, scope);
  });
  // Web registration may precede connection and reject the first fetch. Retry on connection without waiting for changes and retry once if an ongoing initial attempt fails.
  let connectionPhase = '';
  const removeConnection = window.lair.remote.onConnection(state => { connectionPhase = state.phase; if (state.phase === 'connected' && startupPhase() !== 'ready' && startupPhase() !== 'failed') void openFirstScreen().then(() => { if (connectionPhase === 'connected' && startupPhase() !== 'ready' && startupPhase() !== 'failed') void openFirstScreen(); }); });
  // AI screen commands also run in hidden windows. Fetch missed changes first to close deleted chat panes and answer from current state.
  // Successive commands await ongoing catch-up and fetch once more for intervening global changes. Restore the flag on failure for retry.
  // Keep catchingUp until the actual fetch finishes so commands arriving after timeout also wait for it.
  let catchingUp: Promise<CatchUpResult> | null = null;
  const catchUp = (): Promise<CatchUpResult> => {
    if (catchingUp) return catchingUp.then(catchUp);
    if (!skippedGlobalWhileHidden) return Promise.resolve('fresh');
    // If fetching is unavailable, retain the missed flag and report stale state.
    if (app.backendUnavailable || app.restarting || startupPhase() !== 'ready') return Promise.resolve('failed');
    catchingUp = fetchSkipped(true).finally(() => { catchingUp = null; });
    return catchingUp;
  };
  // Fetch once more for global changes during the read. If more arrive, report stale state and retain the flag.
  const fetchSkipped = (again: boolean): Promise<CatchUpResult> => {
    skippedGlobalWhileHidden = false;
    const failures = refreshFailureCount();
    // Wait for pane reads and any subsequent full refresh to close deleted chat panes.
    return refreshAllAndWait()
      .then(
        (): CatchUpResult => (refreshFailureCount() === failures && !app.backendUnavailable ? 'fresh' : 'failed'),
        (): CatchUpResult => 'failed',
      )
      .then(result => {
        if (result !== 'fresh') { skippedGlobalWhileHidden = true; return result; }
        if (!skippedGlobalWhileHidden) return result;
        return again ? fetchSkipped(false) : 'late';
      });
  };
  // Limit waits to three seconds of the ten-second command deadline. Hidden timers lag, so return immediately on hurry from the main process.
  const catchUpHidden = (hurry?: Promise<void>): Promise<CatchUpResult> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<CatchUpResult>(resolve => { timer = setTimeout(() => resolve('late'), 3000); });
    const hurried = hurry ? [hurry.then((): CatchUpResult => 'late')] : [];
    return Promise.race([catchUp(), limit, ...hurried]).finally(() => clearTimeout(timer));
  };
  const flushDrafts = () => { void drafts.flushAll().catch(() => {}); };
  const removeFlushDrafts = window.lair.onFlushDrafts?.(flushDrafts);
  const onVisibleAgain = () => {
    if (document.hidden) { flushDrafts(); return; }
    if (!skippedWhileHidden || app.backendUnavailable || app.restarting) return;
    skippedWhileHidden = false;
    skippedGlobalWhileHidden = false;
    // Retry unfinished initialization in full. After completion with a snapshot, onReturn in projects.ts already calls refreshAll.
    if (startupPhase() !== 'ready' && startupPhase() !== 'failed') { if (firstScreen) missedWhileStarting = true; void openFirstScreen(); }
    else if (!app.snapshot) void refreshAll();
  };
  document.addEventListener('visibilitychange', onVisibleAgain);
  const removeVisibleAgain = () => document.removeEventListener('visibilitychange', onVisibleAgain);
  // For drafts saved on another device, replace silently when idle or show a conflict banner while typing.
  const removeDraftChanged = window.lair.onDraftChanged((sessionId, draft) => {
    drafts.receive(sessionId, draft);
    // Sync the composer for visible chats. While typing preserve text and signal incoming drafts only via the conflict banner.
    if (paneSession(focusedPane())?.id === sessionId) syncComposer();
    scheduleRender();
  });
  const removeError = window.lair.onBackendError((message, unavailable, kind) => {
    if (!unavailable) {
      // Hold update success notifications by type until the changes card decision. Show them only if the card stays hidden.
      if (kind === 'update-updated') void holdUpdatedNotice().then(hidden => { if (!hidden) toast(messageOf(message), 6000); });
      else toast(messageOf(message), 6000);
      return;
    }
    rememberDraft(promptRaw());
    endStartup('failed');
    releaseBootVeil();
    setBackendState(true, messageOf(message));
    dropPaneReplies();
    const preview = document.getElementById('file-preview-content');
    if (preview && app.panel === 'file') preview.append(node('p', 'lair-preview-notice', miscText('workMisc.app.previewDown')));
    scheduleRender();
  });
  // Name the step of a startup that updates the records. Skip web workspaces without this channel.
  const removeFormatUpgrade = window.lair.onFormatUpgrade?.(step => {
    if (!setStartupStep(step)) return;
    const moving = step === 'backup' || step === 'convert';
    noteBootVeil([moving ? shellText('shell.upgrade.moving') : '', shellText(step ? `shell.upgrade.${step}` : 'shell.boot.wait')].filter(Boolean).join('\n'));
    scheduleRender();
  }) ?? (() => undefined);
  // Guest window reconnecting after a host runtime restart clears disconnection and reloads.
  // If the host is still down, the next rejected read signals it again.
  const removeHostHello = window.lair.remote.mode === 'remote' ? window.lair.remote.onEvent(channel => {
    if (channel === 'remote:restarting') { toast(shellText('shell.remote.hostRestarting'), 8000); return; }
    if (channel === 'remote:hello') forgetCommonMemoryStamp();
    if (channel !== 'remote:hello' || !app.backendUnavailable) return;
    setBackendState(false, '');
    void refreshAll();
    scheduleRender();
  }) : () => undefined;
  // Search inside the selected terminal pane.
  const removeFind = window.lair.onFind(runFind);
  // The diagnostics menu opens the report issue row in About settings, expands diagnostics below and generates them immediately.
  // Ignore like other app commands during confirmation, rename or folder selection.
  const removeDiagnostics = window.lair.onShowDiagnostics(() => {
    if (document.querySelector(MODALS)) return;
    revealSetting({ page: 'data-about', row: 'row-report' }); scheduleRender(); showDiagnostics();
  });
  // Ignore path matching from the old Lair import results while another dialog is open.
  const removeImportedFolders = window.lair.onShowImportedFolders(() => {
    if (document.querySelector(MODALS)) return;
    void openImportedFolders();
  });
  // Tab and app commands from the app menu.
  const removeCommand = window.lair.onCommand((command, notKey, destination) => {
    if (destination === 'capture-shortcut') {
      if (!document.querySelector(MODALS)) void revealCaptureShortcuts();
    } else runAppCommand(command, notKey);
  });
  // Receive composer input from CLI and links. Signal readiness after subscribing. Skip web workspaces without this function.
  const removePrefill = startLinkPrefill();
  const stopExperiments = watchExperiments();
  // Only save before leaving. Unsubscribe on final pagehide outside bfcache because beforeunload can be canceled by blocked navigation,
  // dropped links or files, or choosing to stay. Early removal would strand the live page waiting for change notifications.
  window.addEventListener('beforeunload', () => {
    flushLayoutSave();
    rememberPanel();
    flushDrafts();
  });
  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) return;
    window.removeEventListener('pagehide', onPageHide);
    stopExperiments();
    removeFlushDrafts?.();
    endStartup(startupPhase() === 'ready' ? 'ready' : 'failed'); removePrefill(); removeChanged(); removeConnection(); removeVisibleAgain(); removeDraftChanged(); removeError(); removeFormatUpgrade(); removeHostHello(); removePrepareClose(); removeFind(); removeDiagnostics(); removeImportedFolders(); removeWindowState(); removeWindowControls(); removeUpdateRestarting(); removeCommand(); removeBoardCaptureThumbs(); removeDateRollover();
    // Remove composer subscriptions only on final exit too. Return above for persisted bfcache pages to retain upload indicators on return.
    unwireComposer();
  };
  window.addEventListener('pagehide', onPageHide);
  render();
  // Restore the last workspace's right panel after initial state because project view detection uses registered projects.
  // Signal readiness only after fetching and rendering the first snapshot successfully. Otherwise let the update test fail its health timeout.
  // Retry failed initial reads on change notifications and coalesce concurrent attempts.
  armStartup(scheduleRender);
  void openFirstScreen();
}

let firstScreen: Promise<void> | null = null;
/** Changes arrived during initialization. */
let missedWhileStarting = false;
function openFirstScreen(): Promise<void> {
  const phase = startupPhase();
  if (phase === 'ready' || phase === 'failed') return Promise.resolve();
  firstScreen ??= (async () => {
    const failuresBefore = refreshFailureCount();
    missedWhileStarting = false;
    try {
      // Wait for the imported theme icons before first paint too (300 ms maximum, released on failure by theme-custom.ts themeIconsReady).
      await Promise.all([refreshAllAndWait(), themeIconsReady()]);
      if (startupPhase() === 'failed') return;
      // If initial or per-pane state fails, waiting behind the veil cannot help. Reveal error toasts and disconnection banners.
      if (refreshFailureCount() !== failuresBefore || !app.snapshot || app.backendUnavailable) { releaseBootVeil(); return; }
      endStartup('ready');
      if (missedWhileStarting) void refreshAll();
      restorePanel();
      restoreReloadSnapshot();
      render();
      // Receive notification targets held by preload after restoring the initial list and panes.
      window.addEventListener('pagehide', window.lair.onOpenTarget(goTo), { once: true });
      // After the first render following initial and per-pane chat state settlement (refreshAllAndWait success or failure) and right panel restoration.
      bootVeilReady();
      // Reconcile once with live lists to remove backgrounds for previously deleted sets and chats.
      pruneGoneTargets();
      // Decide once whether to show changes after updating, after veil removal in local desktop windows only.
      startReleaseNotesCard(() => openSettings({ page: 'data-about', row: 'rn-row-history' }));
      void askChatFolderProjects();
      window.lair?.rendererReady?.();
    } catch (reason) { releaseBootVeil(); console.error('첫 화면 준비에 실패했어', reason); }
    finally { firstScreen = null; }
  })();
  return firstScreen;
}

start();
