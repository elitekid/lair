// Handlers for AI-only screen commands. Define the registry in src/shared/screen-ai-commands.ts and map IDs to handlers here.
// screen-commands.ts first checks overlays, startup and unsaved settings, finds the target pane and moves focus. Handlers validate values against their module lists.
// Return { ok:false, code:'failed' } for failed or partial execution. Never embed failures in successful data. Keep data within SCREEN_COMMAND_DATA_MAX_BYTES.
import { SCREEN_COMMAND_DATA_MAX_BYTES } from '../shared/app-action-wire.js';
import { CONVERSATION_COLOR_STRENGTHS, CONVERSATION_COLOR_STYLES, type ConversationColorStrength, type ConversationColorStyle } from '../shared/conversation-color.js';
import { COMMAND_INFO, type CommandId } from '../shared/commands.js';
import { t as commandsText } from '../shared/i18n/commands.js';
import { t as keyboardText } from '../shared/i18n/keyboard.js';
import { isUiLanguageSetting, UI_LANGUAGE_SETTINGS } from '../shared/i18n/core.js';
import type { SpeechLanguage, SpeechRunnerChoice } from '../shared/contracts.js';
import { DICTATION_RUNNER_VALUES, SCREEN_AI_COMMANDS, type ScreenAiCommandId } from '../shared/screen-ai-commands.js';
import { defaultKeys, normalizeKey } from '../logic/keybindings.js';
import { TERMINAL_FONT_SIZE_MAX, TERMINAL_FONT_SIZE_MIN, validTerminalFontSize } from '../logic/terminal-settings.js';
import { formatKey } from './accelerator.js';
import { findInChatPane, moveInChatFind } from './find.js';
import { LEADER_SET_DEFAULTS, type LeaderSetCommand } from '../shared/keybindings.js';
import { keysOf, leaderKeyOf, overrides, saveOverrides } from './keybindings.js';
import { listedCommandIds } from './keybindings-view.js';
import { MAC_KEYS } from './mac-keys.js';
import { commitUiLanguage, uiLanguageSettingNow } from './panels/settings.js';
import { anywhereSettings, setAnywhereSettings } from './dictation-anywhere.js';
import { chooseDictationMicrophone, dictationMicrophoneSnapshot } from './dictation-microphone.js';
import { readAloudSnapshot, readingState, readTurn, saveReadAloudSettings } from './read-aloud.js';
import { VOICE_COMMAND_HANDLERS } from './screen-ai-voice.js';
import { saveVoiceChatSettings, VOICE_SEND_DELAYS, voiceChatSettings } from './voice-chat.js';
import { liveChosen, saveLive } from './voice-live-settings.js';
import { enterWorkspace } from './projects.js';
import { refreshVisibleTrees } from './files-panel.js';
import { progressViews } from './work-delegation-line.js';
import { dockPaneTitle } from './pane-dock-interactions.js';
import { paneGestureActive } from './pane-drag.js';
import { closeInSetOf } from './pane-place.js';
import { currentSetId, heldInOtherSet, listSets, paneKeysOfSet, removeNumberedFromSet, revealInOtherSet } from './pane-sets.js';
import { leaves, type DockEdge } from '../logic/pane-layout-tree.js';
import { app, peekPane, closePane, livePane, paneSession, paneTargetSession, paneVisible, refreshFailureCount, movePanes, refreshPane, restorePaneSizes, splitPane, swapPanes, undoPaneMoveById, type Pane } from './state.js';
import { isDockCollapsed, isHistoryCollapsed, isWorkingExpanded, setDockCollapsed, setHistoryCollapsed, setWorkingExpanded } from './sidebar-fold.js';
import { saveTerminalSettings, TERMINAL_THEME_IDS, terminalSettings, terminalShells } from './terminal.js';
import { browserClearData, browserClose, browserNavHistory, browserNavigate, browserOpen, browserTabs } from './screen-ai-browser.js';
import { browserDuplicate, browserFind, browserFindResult, browserKeep, browserMove, browserMute, browserPin, browserReopen, browserSitePermissionForget, browserSitePermissions, browserVaultForget, browserZoom } from './screen-ai-browser-tabs.js';
import { browserDownloadControl, browserDownloads } from './screen-ai-browser-downloads.js';
import { browserBookmarkControl, browserBookmarks, browserHistory, browserHistoryDelete } from './screen-ai-browser-history.js';
import { terminalClose, terminalCreate, terminalInput, terminalList, terminalRead } from './screen-ai-terminal.js';
import { paneOpenSession, paneResize, paneSolo, terminalPaneSplit } from './screen-ai-panes.js';
import { hiddenPaneNotice, settlePaneMove } from './pane-hidden-notice.js';
import { confirmedOutcome, keyedSet, moveInSet, paneSetArrange, swapInSet } from './screen-ai-pane-layout.js';
import { paneSetCreate, paneSetDelete, paneSetDuplicate, paneSetList, paneSetMove, paneSetRename, paneSetResetAutoLayout, paneSetSwitch } from './screen-ai-pane-sets.js';
import { noteTabOpen, noteTabs, noteTabsClose, viewerTabs, viewerTabsClose, workMaterialJump, workMaterials, workMaterialsScope, workMaterialsState } from './screen-ai-tabs.js';
import { browserFollow, browserGroup, browserLayoutCommand, browserTabShow, browserViewState, browserWindow } from './screen-ai-browser-view.js';
import { editorFind, editorMode, editorSave, editorState, openFile, viewerTabPin } from './screen-ai-editor.js';
import { sidebarFolderCollapsed, sidebarHistoryScope, sidebarLayout, sidebarState } from './screen-ai-sidebar.js';
import { externalEditorDefault, savedEditorId, setPeekSetting, suggestionsSetting, terminalComposer } from './screen-ai-display.js';
import { composerHeight } from './composer-resize.js';
import { libraryHideBroken, libraryNotice, libraryState } from './screen-ai-library.js';
import { selectLibraryTabForAi } from './file-library.js';
import { isLibraryTab } from './file-library-tabs.js';
import { accountNoticeDismiss } from './screen-ai-accounts.js';
import { engineDetail } from './screen-ai-engines.js';
import { scanRemoteQr, disconnectComputer, openComputerWindow, openLocalWindow, switchComputer } from './screen-ai-computers.js';
import { boardPanelState } from './screen-ai-board.js';
import { boardIdPending } from './board-panel.js';
import { HANDLERS } from './command-handlers.js';
import { engineDetailNow, onSettingsClose, settingsDraftNames, settingsOpen, settingsPageNow, settingsPageVisible } from './settings-view.js';
import { imageViewerControl, imageViewerOpen, imageViewerState } from './screen-ai-image.js';
import { preferSetOnClick } from './experiments.js';
import { tryPeek } from './panes.js';
import { suggestionsEnabled } from './result-card.js';
import { statusBarCells, statusBarOn, toggleCell } from './status-bar.js';
import { isLocalWindow } from './local-bridge.js';
import { uiZoomPercent, uiZoomPercents, uiZoomStepOf, uiZoomUsable } from './ui-zoom.js';
import { bytes, done, fail, invalid, isFailure, noTarget, num, pageOffset, pagedData, shown, reasonArgs, str, type Failure, type Handler, st, sk } from './screen-ai-result.js';
import { isWebClient } from './web-notify.js';
import { THEME_COMMAND_HANDLERS } from './theme-commands.js';
import { THEME_MOTION_MODES, type ThemeMotionMode } from '../shared/theme-catalog.js';
import { themeMotionSettings, themeMotionState } from './theme-motion.js';
import { changeThemeMotion } from './theme-picker.js';
import { VIEW_COMMAND_HANDLERS } from './screen-ai-views.js';
import { CHAT_CARD_HANDLERS } from './screen-ai-chat-cards.js';
import { reviveTurns } from './turn-park.js';
import { freshenHiddenPane } from './screen-ai-fresh-pane.js';


/** Precheck for conversation-only handlers. Report an invisible conversation for a missing pane and failure for terminals. */
function chatPane(pane: Pane | undefined): Pane | Failure {
  if (!pane) return noTarget();
  if (pane.terminal) return fail('failed', st('appActions.screen.noChatPane'));
  return pane;
}

/** library-tab opens the library at the selected tab via openFileLibraryAt just like tab buttons and shortcuts. */
const libraryTab: Handler = async args => {
  const tab = str(args, 'tab');
  if (tab === undefined || !isLibraryTab(tab)) return invalid('tab');
  const picked = selectLibraryTabForAi(tab);
  return done({ tab: picked.tab, changed: picked.changed });
};

const findText: Handler = async (args, pane) => {
  const target = chatPane(pane);
  if (isFailure(target)) return target;
  const query = str(args, 'query');
  if (query === undefined || !query.trim()) return invalid('query');
  const found = findInChatPane(target, query);
  if (!found.ok) return fail('failed', st('appActions.screen.findFailed'));
  return done({ matches: found.matches, ...(found.capped ? { capped: true } : {}) });
};

const FIND_MOVE_DIRECTIONS = SCREEN_AI_COMMANDS['find-move'].args.direction.values;
const PANE_SPLIT_DIRECTIONS: readonly string[] = SCREEN_AI_COMMANDS['pane-split'].args.direction.values;

const findMove: Handler = async (args, pane) => {
  const target = chatPane(pane);
  if (isFailure(target)) return target;
  const asked = str(args, 'direction');
  const direction = FIND_MOVE_DIRECTIONS.find(value => value === asked);
  if (direction === undefined) return invalid('direction');
  const moved = moveInChatFind(target, direction);
  if (!moved.ok) return fail('failed', st('appActions.screen.findClosed'));
  // While earlier history loads, report only that navigation started without confirming a position.
  if ('pending' in moved) return { ok: true, status: 'started' };
  return done({ index: moved.index, matches: moved.matches });
};

const paneSplit: Handler = async (args, pane, context) => {
  const target = chatPane(pane);
  if (isFailure(target)) return target;
  const direction = str(args, 'direction');
  if (direction !== undefined && !PANE_SPLIT_DIRECTIONS.includes(direction)) return invalid('direction');
  // Create the pane while leaving focus where the user was working. Avoid prefocusing the calling pane too (NO_PANE_FOCUS in screen-commands.ts).
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = splitPane(target.id, direction === 'down' ? 'v' : 'h', { keepFocus: true });
  if (result === 'max') return fail('failed', st('appActions.screen.splitMax'));
  if (result === 'narrow') return fail('failed', st('appActions.screen.splitNarrow'));
  if (result === 'short') return fail('failed', st('appActions.screen.splitShort'));
  if (result === 'missing') return fail('failed', st('appActions.screen.paneGone'));
  notice?.();
  return done({ panes: app.panes.length });
};

/**
 * Close a numbered pane including empty new conversations. set comes from pane-set-list. Use pane-list numbering for the current or omitted set. pane is one-based within its set.
 * With setKey and paneKey from pane-set-list, find the set by key and close only if the pane at that position still matches the key.
 * Reject stale targets after set reordering or pane additions or removals to avoid closing a different pane.
 */
function closeNumbered(setNumber: number | undefined, number: number | undefined, setKey: string | undefined, paneKey: string | undefined, windowHidden: boolean): Awaited<ReturnType<Handler>> {
  // Explain where to find numbers and keys on target lookup failure.
  const lookup = { lookupAction: 'screen.pane-set-list' };
  const gone = (): Failure => fail('failed', st('appActions.screen.closePaneGone'), lookup);
  const mismatch = (): Failure => fail('failed', st('appActions.screen.paneMismatch'), lookup);
  if (number === undefined || !Number.isInteger(number) || number < 1) return fail('failed', st('appActions.screen.closePaneNumber'), lookup);
  let listedId = currentSetId();
  if (setKey !== undefined) {
    const found = listSets().find(set => set.id === setKey.trim());
    if (!found || (setNumber !== undefined && found.number !== setNumber)) return mismatch();
    listedId = found.id;
  } else if (setNumber !== undefined) {
    const found = Number.isInteger(setNumber) ? listSets()[setNumber - 1] : undefined;
    if (!found) return fail('failed', st('appActions.screen.closeSetNumber'), lookup);
    listedId = found.id;
  }
  if (paneKey !== undefined) {
    const key = paneKeysOfSet(listedId)[number - 1];
    if (key === undefined) return gone();
    if (key !== paneKey.trim()) return mismatch();
  }
  if (listedId !== currentSetId()) {
    const result = removeNumberedFromSet(listedId, number);
    if (result === 'terminal') return fail('closed', st('appActions.screen.closeTerminal'));
    if (result === 'last') return fail('failed', st('appActions.screen.closeLast'));
    if (result === 'missing') return gone();
    return done({ panes: app.panes.length, otherSet: true });
  }
  const target = app.panes.find(candidate => candidate.id === paneOrder()[number - 1]);
  if (!target) return gone();
  if (target.terminal) return fail('closed', st('appActions.screen.closeTerminal'));
  const notice = hiddenPaneNotice(windowHidden);
  const result = closePane(target, { keepFocus: true });
  if (result === 'last') return fail('failed', st('appActions.screen.closeLast'));
  if (result !== 'ok') return gone();
  notice?.();
  return done({ panes: app.panes.length });
}

const paneClose: Handler = async (args, pane, context) => {
  const setKey = str(args, 'setKey');
  const paneKey = str(args, 'paneKey');
  // Reject keys without a number to avoid closing the calling conversation pane.
  if (num(args, 'set') !== undefined || num(args, 'pane') !== undefined || setKey !== undefined || paneKey !== undefined) return closeNumbered(num(args, 'set'), num(args, 'pane'), setKey, paneKey, context?.windowHidden === true);
  if (!pane) {
    // If the caller is outside the current set, give guidance for terminal IDs or close a chat pane in another set's saved layout without changing the visible set.
    const id = context?.sessionId;
    if (!id) return noTarget();
    if (app.panes.some(other => other.terminal && (other.terminal.id === id || other.terminal.sessionId === id))) return fail('closed', st('appActions.screen.closeTerminal'));
    const other = closeInSetOf(id);
    if (other === 'none') return noTarget();
    if (other === 'last') return fail('failed', st('appActions.screen.closeLast'));
    return done({ panes: app.panes.length, otherSet: true });
  }
  if (pane.terminal) return fail('closed', st('appActions.screen.closeTerminal'));
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = closePane(pane, { keepFocus: true });
  if (result === 'last') return fail('failed', st('appActions.screen.closeLast'));
  if (result !== 'ok') return fail('failed', st('appActions.screen.paneGone'));
  notice?.();
  return done({ panes: app.panes.length });
};

/** Pane IDs in numerical order matching the pane map's leaves. */
function paneOrder(): string[] {
  return leaves(app.tree);
}

function peekState() {
  if (!peekPane) return null;
  const sessionId = paneTargetSession(peekPane);
  // A new chat has no ID until its first send.
  if (!sessionId) return { sessionId: null, newChat: !peekPane.terminal, temporary: peekPane.newTemporary === true, inSet: false, ...peekPane.peek.size() };
  return { sessionId, inSet: heldInOtherSet(sessionId ?? ''), ...peekPane.peek.size() };
}

const panePeek: Handler = async args => {
  const action = str(args, 'action');
  const id = str(args, 'targetSessionId');
  if (!id?.trim()) return invalid('targetSessionId');
  if (args.pane !== undefined && action !== 'replace') return invalid('pane');
  if (args.width !== undefined && action !== 'resize') return invalid('width');
  if (action === 'open') {
    if (!tryPeek(id, 'open')) return fail('failed', st('appActions.screen.peekUnavailable'));
  } else {
    if (!peekPane || paneTargetSession(peekPane) !== id) return fail('failed', st('appActions.screen.peekChanged'));
    const { peek } = peekPane;
    switch (action) {
      case 'close': peek.close(); break;
      case 'full': peek.expand(); break;
      case 'resize': {
        const width = num(args, 'width');
        if (!width || !Number.isSafeInteger(width) || width < 1 || peek.size().full) return invalid('width');
        peek.resize(width);
        break;
      }
      case 'move':
        if (!revealInOtherSet(id, 'ai')) return fail('failed', st('appActions.screen.peekChanged'));
        break;
      case 'replace':
      case 'add': {
        if (heldInOtherSet(id)) return fail('failed', st('appActions.screen.openTargetElsewhere'));
        const number = num(args, 'pane');
        const target = number && Number.isInteger(number) ? app.panes[number - 1] : undefined;
        if (action === 'replace' && (!target || target.terminal)) return invalid('pane');
        if (!peek.insert(target)) return fail('failed', st('appActions.screen.openNoRoom'));
        break;
      }
      default: return invalid('action', SCREEN_AI_COMMANDS['pane-peek'].args.action.values);
    }
  }
  return done({ peek: peekState() });
};

const paneList: Handler = async () => {
  const panes = paneOrder().map((id, index) => {
    const pane = app.panes.find(candidate => candidate.id === id);
    const kind = pane?.terminal ? 'terminal' : pane && !pane.showingNew && pane.sessionId ? 'chat' : 'empty';
    const sessionId = pane && !pane.showingNew && !pane.terminal ? pane.sessionId : undefined;
    const summary = sessionId ? app.snapshot?.sessions.find(item => item.id === sessionId) : undefined;
    return { number: index + 1, title: shown(dockPaneTitle(pane, summary), 80), kind, visible: pane ? paneVisible(pane) : false, focused: id === app.focusedId };
  });
  const solo = app.soloId ? paneOrder().indexOf(app.soloId) : -1;
  return done({ panes, peek: peekState(), soloPane: solo >= 0 ? solo + 1 : null });
};

const swapPanesCommand: Handler = async (args, _pane, context) => {
  // With setKey and rev target that set. Use the existing path below for the current set or edit the saved layout otherwise. Respond only after confirmed persistence in either case.
  const keyed = keyedSet(args);
  if (keyed && isFailure(keyed)) return keyed;
  if (keyed && !keyed.current) return swapInSet(keyed.id, args, context);
  const source = num(args, 'sourcePane');
  const target = num(args, 'targetPane');
  const order = paneOrder();
  const usable = (value: number | undefined): value is number => value !== undefined && Number.isInteger(value) && value >= 1 && value <= order.length;
  if (!usable(source) || !usable(target) || source === target) return fail('failed', st('appActions.screen.swapPaneNumbers'));
  if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  const notice = hiddenPaneNotice(context?.windowHidden);
  swapPanes(order[source - 1], order[target - 1], { keepFocus: true });
  notice?.();
  if (keyed) return confirmedOutcome(keyed.id, { sourcePane: source, targetPane: target }, context);
  return done({ sourcePane: source, targetPane: target });
};

const MOVE_PANE_EDGES: readonly string[] = SCREEN_AI_COMMANDS['move-pane'].args.edge.values;

const movePaneCommand: Handler = async (args, _pane, context) => {
  const keyed = keyedSet(args);
  if (keyed && isFailure(keyed)) return keyed;
  if (keyed && !keyed.current) return moveInSet(keyed.id, args, context);
  const source = num(args, 'sourcePane');
  const target = num(args, 'targetPane');
  const edge = str(args, 'edge');
  const order = paneOrder();
  const usable = (value: number | undefined): value is number => value !== undefined && Number.isInteger(value) && value >= 1 && value <= order.length;
  if (!usable(source) || !usable(target) || edge === undefined || !MOVE_PANE_EDGES.includes(edge)) return fail('failed', st('appActions.screen.moveArgs'));
  if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = movePanes(order[source - 1], order[target - 1], edge as DockEdge, { keepFocus: true, quiet: Boolean(notice) });
  if (!result.ok) {
    const key = result.reason === 'narrow' ? 'appActions.screen.moveNarrow' : result.reason === 'solo' ? 'appActions.screen.moveSolo'
      : result.reason === 'tooSmall' ? 'appActions.screen.moveTooSmall' : result.reason === 'same' ? 'appActions.screen.moveSame' : 'appActions.screen.moveMissing';
    return fail('failed', st(key));
  }
  notice?.();
  const moved = { sourcePane: source, targetPane: target, edge, ...(result.undo ? { undo: result.undo } : {}) };
  return keyed ? confirmedOutcome(keyed.id, moved, context) : done(moved);
};

const undoMoveCommand: Handler = async (args, _pane, context) => {
  const undo = str(args, 'undo');
  if (!undo) return invalid('undo');
  if (!await settlePaneMove(currentSetId())) return fail('failed', st('appActions.screen.moveUndoChanged'));
  if (paneGestureActive()) return fail('failed', st('appActions.screen.paneGesture'));
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = undoPaneMoveById(undo);
  if (result === 'changed') return fail('failed', st('appActions.screen.moveUndoChanged'));
  if (result === 'missing') return fail('failed', st('appActions.screen.moveUndoMissing'));
  notice?.();
  return done();
};

const sidebarDockCollapsed: Handler = async args => {
  const collapsed = args.collapsed;
  if (typeof collapsed !== 'boolean') return invalid('collapsed');
  setDockCollapsed(collapsed);
  const panes = paneOrder().length;
  // Hide the pane map below two panes. Save the value and apply when more panes appear.
  return done({ collapsed: isDockCollapsed(), panes, mapShown: panes >= 2 });
};

const sidebarHistoryCollapsed: Handler = async args => {
  const collapsed = args.collapsed;
  if (typeof collapsed !== 'boolean') return invalid('collapsed');
  setHistoryCollapsed(collapsed);
  return done({ collapsed: isHistoryCollapsed() });
};

const sidebarWorkingExpanded: Handler = async args => {
  const expanded = args.expanded;
  if (typeof expanded !== 'boolean') return invalid('expanded');
  setWorkingExpanded(expanded);
  return done({ expanded: isWorkingExpanded() });
};

const answerWorkToggle: Handler = async (args, pane) => {
  const open = args.open;
  if (typeof open !== 'boolean') return invalid('open');
  if (pane) {
    const fresh = await freshenHiddenPane(pane);
    if (fresh === 'gone') return noTarget();
    if (fresh === 'stale') return fail('failed', st('appActions.screen.hiddenStale'));
  }
  const session = pane ? paneSession(pane) : null;
  const wanted = str(args, 'turnId');
  const turn = wanted === undefined ? session?.turns[session.turns.length - 1] : session?.turns.find(item => item.id === wanted);
  if (!session || !turn) return invalid('turnId');
  if (pane) reviveTurns(pane, [turn.id]);
  const group = pane?.turnNodes.get(turn.id)?.reply.nodes[0]?.querySelector<HTMLElement>('.work-group');
  const view = group && progressViews.get(group);
  if (view) {
    if (open) view.select('log'); else view.close();
    return done({ turnId: turn.id, open: Boolean(view.state().selected) });
  }
  return noTarget();
};

const restoreSizes: Handler = async (args, _pane, context) => {
  const undo = str(args, 'undo');
  if (!undo) return invalid('undo');
  const notice = hiddenPaneNotice(context?.windowHidden);
  const result = restorePaneSizes(undo);
  if (result === 'changed') return fail('failed', st('appActions.screen.sizesChanged'));
  if (result === 'missing') return fail('failed', st('appActions.screen.sizesMissing'));
  notice?.();
  return done();
};

/** read-aloud-start uses the same readTurn as the read button. While the button toggles playback, leave the same reply playing if already started. */
const readAloudStart: Handler = async (args, pane) => {
  const target = chatPane(pane);
  if (isFailure(target)) return target;
  const turnId = str(args, 'turnId');
  if (!turnId) return invalid('turnId');
  const sessionId = target.sessionId;
  if (!sessionId || target.showingNew) return noTarget();
  const reading = readingState();
  if (reading && reading.paneId === target.id && reading.sessionId === sessionId && reading.turnId === turnId) return done({ started: true, already: true });
  // Hidden windows skip per-conversation updates and may retain stale content. Refresh just that pane before reading aloud.
  // Never read stale text if refresh fails or exceeds three seconds within the ten-second deadline. Account for pane changes or playback already started during the wait.
  if (document.hidden) {
    const failures = refreshFailureCount();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), 3000); });
    const got = await Promise.race([refreshPane(target, true).then(() => 'ok' as const, () => 'late' as const), limit]).finally(() => clearTimeout(timer));
    if (!livePane(target) || target.sessionId !== sessionId || target.showingNew) return noTarget();
    if (got === 'late' || app.backendUnavailable || refreshFailureCount() !== failures) return fail('failed', st('appActions.screen.readAloudStale'));
    const now = readingState();
    if (now && now.paneId === target.id && now.sessionId === sessionId && now.turnId === turnId) return done({ started: true, already: true });
  }
  const result = readTurn({ paneId: target.id, sessionId, turnId });
  if (result === 'recording') return fail('failed', st('appActions.screen.readAloudRecording'));
  if (result === 'unavailable') return fail('failed', st('appActions.screen.readAloudUnavailable'));
  if (result === 'empty') return fail('failed', st('appActions.screen.readAloudEmpty'));
  return done({ started: true });
};

/** workspace-select-project calls enterWorkspace like a project row click. Change only sidebar selection, preserving pane focus and layout. */
const workspaceSelectProject: Handler = async args => {
  const projectId = str(args, 'projectId');
  if (!projectId) return invalid('projectId');
  const project = app.snapshot?.projects.find(item => item.id === projectId);
  if (!project) return fail('failed', st('appActions.screen.projectMissing'));
  enterWorkspace(project.id);
  return done({ projectId: project.id });
};

/** file-tree-refresh reloads the folder in the visible sidebar tree. Do not claim completion if deferred for an input row or if the tree changed during loading. */
const fileTreeRefresh: Handler = async () => {
  const result = await refreshVisibleTrees();
  if (!result) return fail('failed', st('appActions.screen.treeNone'));
  const folder = shown(result.folder, 200);
  if (result.status === 'refreshed') return done({ folder, refreshed: true });
  return { ok: true, status: 'started', data: { folder, refreshed: false, ...(result.status === 'deferred' ? { deferred: true } : { interrupted: true }) } };
};


let stopPendingUiLanguage: (() => void) | undefined;
export function cancelPendingUiLanguage(): void {
  stopPendingUiLanguage?.();
  stopPendingUiLanguage = undefined;
}

const setUiLanguage: Handler = async args => {
  const value = str(args, 'value');
  if (!isUiLanguageSetting(value)) return invalid('value');
  cancelPendingUiLanguage();
  if (value === uiLanguageSettingNow()) return done({ setting: value, changed: false });
  const settingsDraft = settingsOpen() && settingsDraftNames().length > 0;
  const editor = document.querySelector<HTMLElement>('.rename-modal-overlay, .quick-open-overlay, dialog[open]');
  if (settingsDraft || editor) {
    // Recheck for a new foreground draft after closing and input save callbacks start.
    const resume = () => queueMicrotask(() => {
      if (stopPendingUiLanguage !== stop) return;
      cancelPendingUiLanguage();
      void setUiLanguage({ value });
    });
    const offSettings = settingsDraft ? onSettingsClose(resume) : undefined;
    const observer = editor && !(editor instanceof HTMLDialogElement) ? new MutationObserver(() => {
      if (!editor.isConnected) resume();
    }) : undefined;
    if (observer) observer.observe(document.body, { childList: true });
    if (editor instanceof HTMLDialogElement) editor.addEventListener('close', resume);
    const stop = () => {
      offSettings?.();
      observer?.disconnect();
      if (editor instanceof HTMLDialogElement) editor.removeEventListener('close', resume);
    };
    stopPendingUiLanguage = stop;
    return { ok: true, status: 'started', data: { setting: value, deferred: true } };
  }
  const outcome = await commitUiLanguage(value, { skipSame: true });
  if (outcome.kind === 'failed') return fail('failed', st('appActions.screen.langFailed', reasonArgs(outcome.reasonKey ? Object.assign(new Error(outcome.reason), { reasonKey: outcome.reasonKey }) : outcome.reason, 120)));
  if (outcome.kind !== 'saved') return outcome.kind === 'busy' ? fail('failed', st('appActions.screen.langBusy')) : done({ setting: value, changed: false });
  // The main process reloads after this response. If applied is false, the saved change takes effect on next launch.
  return done({ setting: value, changed: true, reload: outcome.reload, ...(outcome.applied ? {} : { nextRun: true }) });
};

const terminalSettingsCommand: Handler = async args => {
  const shell = str(args, 'shell');
  const theme = str(args, 'theme');
  const fontSize = num(args, 'fontSize');
  if (shell === undefined && theme === undefined && fontSize === undefined) return fail('failed', st('appActions.screen.noChange'));
  if (shell !== undefined) {
    let list: Awaited<ReturnType<typeof terminalShells>>;
    try { list = await terminalShells(); } catch { return fail('failed', st('appActions.screen.readFailed')); }
    // An empty value selects the OS default shell.
    if (shell !== '' && !list.shells.some(item => item.id === shell)) return invalid('shell');
  }
  if (theme !== undefined && !TERMINAL_THEME_IDS.includes(theme)) return invalid('theme', TERMINAL_THEME_IDS);
  if (fontSize !== undefined && !validTerminalFontSize(fontSize)) return invalid('fontSize');
  const saved = saveTerminalSettings({
    ...(shell !== undefined ? { shellId: shell } : {}),
    ...(theme !== undefined ? { theme: theme as ReturnType<typeof terminalSettings>['theme'] } : {}), ...(fontSize !== undefined ? { fontSize } : {}),
  });
  if (!saved) return fail('failed', st('appActions.screen.notSaved'));
  const now = terminalSettings();
  return done({ shell: now.shellId, theme: now.theme, fontSize: now.fontSize });
};

/** Conversation color mode and background strength for this view. Accept known values only, then reread and report actual settings. Preserve strength if omitted. */
const setConvColorDisplay: Handler = async args => {
  const style = str(args, 'style');
  const strength = str(args, 'strength');
  if (style === undefined || !(CONVERSATION_COLOR_STYLES as readonly string[]).includes(style)) return invalid('style', CONVERSATION_COLOR_STYLES);
  if (strength !== undefined && !(CONVERSATION_COLOR_STRENGTHS as readonly string[]).includes(strength)) return invalid('strength', CONVERSATION_COLOR_STRENGTHS);
  try {
    const before = await window.lair.theme.get();
    const wanted = { style: style as ConversationColorStyle, strength: (strength ?? before.convColor.strength) as ConversationColorStrength };
    await window.lair.theme.setConvColor(wanted);
    const now = (await window.lair.theme.get()).convColor;
    if (now.style !== wanted.style || now.strength !== wanted.strength) return fail('failed', st('appActions.screen.notSaved'));
    return done({ style: now.style, strength: now.strength });
  } catch { return fail('failed', st('appActions.screen.notSaved')); }
};

/** Change only supplied theme motion settings for this view and report actual values and current status code afterward. */
const setThemeMotion: Handler = async args => {
  const mode = str(args, 'mode');
  const pauseOnBattery = typeof args.pauseOnBattery === 'boolean' ? args.pauseOnBattery : undefined;
  if (mode === undefined && pauseOnBattery === undefined) return fail('failed', st('appActions.screen.noChange'));
  if (mode !== undefined && !(THEME_MOTION_MODES as readonly string[]).includes(mode)) return invalid('mode', THEME_MOTION_MODES);
  const saved = changeThemeMotion({ ...(mode !== undefined ? { mode: mode as ThemeMotionMode } : {}), ...(pauseOnBattery !== undefined ? { pauseOnBattery } : {}) });
  if (!saved) return fail('failed', st('appActions.screen.notSaved'));
  return done({ ...themeMotionSettings(), state: themeMotionState() });
};

const readAloudSettings: Handler = async args => {
  const voice = str(args, 'voice');
  const rate = num(args, 'rate');
  const speakerArg = str(args, 'speaker');
  const styleArg = str(args, 'style');
  if (voice === undefined && rate === undefined && speakerArg === undefined && styleArg === undefined) return fail('failed', st('appActions.screen.noChange'));
  const now = readAloudSnapshot();
  if (voice !== undefined && voice !== 'auto' && !now.voices.some(item => item.uri === voice)) return invalid('voice');
  if (rate !== undefined && !now.rates.includes(rate)) return invalid('rate');
  const speaker = now.speakers.find(item => item === speakerArg);
  if (speakerArg !== undefined && !speaker) return invalid('speaker', now.speakers);
  const style = now.styles.find(item => item === styleArg);
  if (styleArg !== undefined && !style) return invalid('style', now.styles);
  const saved = saveReadAloudSettings({ ...(voice !== undefined ? { voice } : {}), ...(rate !== undefined ? { rate } : {}),
    ...(speaker ? { speaker } : {}), ...(style ? { style } : {}) });
  if (!saved) return fail('failed', st('appActions.screen.notSaved'));
  const after = readAloudSnapshot();
  return done({ voice: after.voice, rate: after.rate, speaker: after.speaker, style: after.style });
};

const voiceChatSettingsSet: Handler = async args => {
  const bargeIn = typeof args.bargeIn === 'boolean' ? args.bargeIn : undefined;
  const sendDelay = num(args, 'sendDelay');
  const mode = str(args, 'mode');
  if (bargeIn === undefined && sendDelay === undefined && !mode) return fail('failed', st('appActions.screen.noChange'));
  if (mode && mode !== 'basic') return invalid('mode', ['basic']);
  if (sendDelay !== undefined && !VOICE_SEND_DELAYS.includes(sendDelay)) return invalid('sendDelay', VOICE_SEND_DELAYS.map(String));
  const saved = saveVoiceChatSettings({ ...(bargeIn !== undefined ? { bargeIn } : {}), ...(sendDelay !== undefined ? { sendDelay } : {}) });
  if (!saved) return fail('failed', st('appActions.screen.notSaved'));
  if (mode && !await saveLive({ kind: 'set', mode: 'basic' })) return fail('failed', st('appActions.screen.notSaved'));
  return done({ ...voiceChatSettings(), mode: liveChosen() ? 'live' : 'basic' });
};

const dictationLanguage: Handler = async args => {
  const value = str(args, 'value');
  // The main process validates allowed languages in desktop/speech.ts set-language. Treat a different returned language as failure.
  if (!value) return invalid('value');
  try {
    const status = await window.lair.speechSetLanguage(value as SpeechLanguage);
    if (status.language !== value) return fail('failed', st('appActions.screen.dictationFailed'));
    return done({ language: status.language });
  } catch { return fail('failed', st('appActions.screen.dictationFailed')); }
};

let pendingDictationMicrophone: (() => void) | undefined;
let dictationMicrophoneRequest = 0;
function removeDictationVisibilityListener(): void {
  if (pendingDictationMicrophone) document.removeEventListener('visibilitychange', pendingDictationMicrophone);
  pendingDictationMicrophone = undefined;
}

export function cancelPendingDictationMicrophone(): void {
  dictationMicrophoneRequest += 1;
  removeDictationVisibilityListener();
}

/** Save the dictation microphone only on this device or browser, never on the host. Accept only listed device IDs or 'default' without activating the microphone. */
const dictationMicrophone: Handler = async args => {
  const value = str(args, 'value');
  if (!value) return invalid('value');
  cancelPendingDictationMicrophone();
  const request = dictationMicrophoneRequest;
  const isCurrent = () => request === dictationMicrophoneRequest;
  // Hidden documents cannot enumerate devices. Saving the default requires no enumeration.
  if (value !== 'default' && document.hidden) {
    pendingDictationMicrophone = () => {
      if (document.hidden) return;
      removeDictationVisibilityListener();
      void chooseDictationMicrophone(value, isCurrent);
    };
    document.addEventListener('visibilitychange', pendingDictationMicrophone);
    return { ok: true, status: 'started', data: { deferred: true } };
  }
  const result = await chooseDictationMicrophone(value, isCurrent);
  if (result === 'unknown') return invalid('value');
  if (result === 'superseded') return done({ changed: false, superseded: true });
  if (result === 'failed') return fail('failed', st('appActions.screen.notSaved'));
  if (value === 'default') return done({ deviceId: null, label: '' });
  const now = await dictationMicrophoneSnapshot();
  return done({ deviceId: now.deviceId, label: now.label });
};

const dictationRunner: Handler = async args => {
  const value = str(args, 'value');
  if (!value || !(DICTATION_RUNNER_VALUES as readonly string[]).includes(value)) return invalid('value', DICTATION_RUNNER_VALUES);
  // Local windows always run dictation locally and omit runner from dictation state.
  if (typeof window.lair.speechSetRunner !== 'function') return fail('failed', st('appActions.screen.runnerNone'));
  let before: Awaited<ReturnType<typeof window.lair.speechStatus>>;
  try { before = await window.lair.speechStatus(); } catch { return fail('failed', st('appActions.screen.runnerFailed')); }
  if (!before.runner) return fail('failed', st('appActions.screen.runnerNone'));
  try {
    const status = await window.lair.speechSetRunner(value as SpeechRunnerChoice);
    if (!status.runner) return fail('failed', st('appActions.screen.runnerFailed'));
    // The UI may normalize selections, mapping auto to host on web. Rejections throw, so report the returned value unchanged.
    return done({ requested: value, choice: status.runner.choice, where: status.runner.where });
  } catch (reason) {
    // Web rejects 'this'. Return the rejection text, retaining both languages for app-generated reasons and falling back to default wording if empty.
    const why = reasonArgs(reason, 120);
    return fail('failed', why.reasonEn !== undefined ? st('appActions.screen.failed', why) : why.reason || st('appActions.screen.runnerFailed'));
  }
};

/** Store unified microphone settings only on this device or browser. Require at least one of enable or button without starting recording. */
const dictationAnywhere: Handler = async args => {
  const enabled = args.enabled;
  const button = args.button;
  if (enabled !== undefined && typeof enabled !== 'boolean') return invalid('enabled');
  if (button !== undefined && typeof button !== 'boolean') return invalid('button');
  if (enabled === undefined && button === undefined) return fail('failed', st('appActions.screen.noChange'));
  setAnywhereSettings({ ...(enabled !== undefined ? { enabled } : {}), ...(button !== undefined ? { button } : {}) });
  const now = anywhereSettings();
  return done({ enabled: now.enabled, button: now.button });
};

const updateAutoCheck: Handler = async args => {
  const enabled = args.enabled;
  if (typeof enabled !== 'boolean') return invalid('enabled');
  try {
    // The main process adds saved to indicate settings file persistence. Runs without update support reject this call.
    const result = await window.lair.update.setAutoCheck(enabled) as { saved?: boolean };
    if (result.saved === false) return fail('failed', st('appActions.screen.notSaved'));
    return done({ enabled });
  } catch (reason) { return fail('failed', st('appActions.screen.updateFailed', reasonArgs(reason, 120))); }
};

/** Set app zoom only when available in a local window. Accept only preset percentages, then reread and report the actual value. */
const uiZoomCommand: Handler = async args => {
  // Check locality here because zoom restrictions cover only mainId commands. Use the same rejection wording.
  if (!isLocalWindow() || !uiZoomUsable()) return fail('closed', st('appActions.screen.unavailableHere'));
  const percent = num(args, 'percent');
  const factor = percent === undefined ? undefined : uiZoomStepOf(percent);
  if (factor === undefined) return invalid('percent');
  const bridge = window.lair.uiZoom!;
  try {
    bridge.set(factor);
    // Sending and querying share a channel that preserves order.
    const now = await bridge.get();
    if (now !== factor) return fail('failed', st('appActions.screen.readFailed'));
    return done({ percent: Math.round(now * 100) });
  } catch { return fail('failed', st('appActions.screen.readFailed')); }
};

/** Include current values first and fit local voices filtered by voiceQuery into remaining bytes. Read without focus changes or redraws. */
const screenSettings: Handler = async args => {
  const query = (str(args, 'voiceQuery') ?? '').trim().toLowerCase();
  const terminal = terminalSettings();
  const aloud = readAloudSnapshot();
  const shells = await terminalShells().then(list => ({ list: list.shells.map(item => ({ id: item.id, name: item.label })), defaultId: list.defaultId }), () => null);
  const speech = await window.lair.speechStatus().then(status => status, () => null);
  const language = speech?.language ?? null;
  const autoCheck = await window.lair.update.status().then(status => status?.autoCheck ?? null, () => null);
  const convColor = await window.lair.theme.get().then(theme => ({ style: theme.convColor.style, strength: theme.convColor.strength }), () => null);
  const base = {
    convColor,
    uiLanguage: { setting: uiLanguageSettingNow(), options: UI_LANGUAGE_SETTINGS },
    terminal: {
      shell: terminal.shellId, shells: shells?.list ?? [], theme: terminal.theme, themes: TERMINAL_THEME_IDS,
      fontSize: terminal.fontSize, fontSizeMin: TERMINAL_FONT_SIZE_MIN, fontSizeMax: TERMINAL_FONT_SIZE_MAX, composer: terminal.composer,
    },
    preferSet: preferSetOnClick(),
    suggestionsEnabled: suggestionsEnabled(),
    // Include only the saved default external editor. Enumerate editors only for external-editor-default because it checks installation paths synchronously.
    externalEditor: savedEditorId() ?? '',
    readAloud: { voice: aloud.voice, rate: aloud.rate, rates: aloud.rates, speaker: aloud.speaker, speakers: aloud.speakers, style: aloud.style, styles: aloud.styles },
    voiceChat: { ...voiceChatSettings(), sendDelays: VOICE_SEND_DELAYS },
    dictationLanguage: language,
    // Dictation microphone saved for this device or browser. Enumeration neither prompts for permission nor activates the microphone.
    dictationMicrophone: await dictationMicrophoneSnapshot(),
    // Voice input anywhere as saved on this device or browser
    dictationAnywhere: anywhereSettings(),
    // Include dictation location only in views with runner in state (web and windows connected to another computer).
    ...(speech?.runner ? { dictationRunner: { choice: speech.runner.choice, where: speech.runner.where } } : {}),
    autoUpdateCheck: autoCheck,
    // Include zoom only when available locally and the current scale is known.
    ...(isLocalWindow() && uiZoomUsable() && uiZoomPercent() !== null ? { uiZoom: { percent: uiZoomPercent(), steps: uiZoomPercents() } } : {}),
    // Overall and per-cell status bar visibility. Omit localized labels.
    statusBar: { on: statusBarOn(), cells: statusBarCells().map(cell => ({ id: cell.id, on: cell.checked })) },
  };
  const matching = aloud.voices.filter(item => !query || item.name.toLowerCase().includes(query) || item.lang.toLowerCase().includes(query));
  // Fill remaining bytes with voices in order. Count one byte per separating comma and reserve space for truncated set to true if cut short.
  let budget = SCREEN_COMMAND_DATA_MAX_BYTES - bytes({ ...base, voices: [], total: matching.length, truncated: true }) - 16;
  const voices: typeof matching = [];
  for (const item of matching) {
    const size = bytes(item) + 1;
    if (size > budget) break;
    budget -= size;
    voices.push(item);
  }
  const data = { ...base, voices, total: matching.length, truncated: voices.length < matching.length };
  if (bytes(data) > SCREEN_COMMAND_DATA_MAX_BYTES) return fail('failed', st('appActions.screen.readFailed'));
  return done(data);
};

/** Toggle one status bar cell only for known statusBarCells IDs and only when the value changes. */
const statusBarCell: Handler = async args => {
  const cellId = str(args, 'cellId');
  const on = args.on;
  if (!cellId) return invalid('cellId');
  if (typeof on !== 'boolean') return invalid('on');
  const cells = statusBarCells();
  const cell = cells.find(item => item.id === cellId);
  if (!cell) return fail('failed', st('appActions.screen.statusCellUnknown', { ids: cells.map(item => item.id).join(', ') }));
  if (cell.checked !== on) toggleCell(cellId);
  return done({ cellId, on });
};

/** Shortcut commands per read. Stop early at the response byte limit and continue with nextOffset. */
const KEYBINDINGS_PAGE = 40;

/** Read effective and default keys, override and fixed flags in batches of 40 from the same window-specific list as shortcut settings. */
const keybindingsRead: Handler = async args => {
  const offset = pageOffset(args);
  if (offset === undefined) return invalid('offset');
  const web = isWebClient();
  const ids = listedCommandIds();
  const items = ids.slice(offset, offset + KEYBINDINGS_PAGE).map(id => {
    const keys = [...keysOf(id)];
    const setId = Object.hasOwn(LEADER_SET_DEFAULTS, id) ? (id as LeaderSetCommand) : null;
    return {
      id, name: commandsText(`commands.${id}`), keys, labels: keys.map(key => formatKey(key, MAC_KEYS)), defaults: defaultKeys(id, { mac: MAC_KEYS, web }),
      changed: Object.hasOwn(overrides().overrides, id) || (setId !== null && Object.hasOwn(overrides().leader ?? {}, setId)), fixed: Boolean(COMMAND_INFO[id].bind?.fixed),
      ...(setId ? { leader: leaderKeyOf(setId) } : {}),
    };
  });
  const data = pagedData('commands', items, 0, { total: ids.length, offset });
  if (!data) return fail('failed', st('appActions.screen.readFailed'));
  const kept = (data.commands as unknown[]).length;
  if (offset + kept < ids.length) data.nextOffset = offset + kept;
  else delete data.nextOffset;
  return done(data);
};

/** keys uses 'default' to clear overrides, '' to unbind or up to two bindings separated by '|'. Omit to preserve direct keys.
 * leader for the five set commands takes an event.code token after the leader ('KeyO' or 'Shift+KeyN') or 'default'. Validate through saveOverrides as in UI settings. */
const keybindingSet: Handler = async args => {
  const command = str(args, 'command');
  const keysText = str(args, 'keys');
  const leaderText = str(args, 'leader');
  if (!command || !Object.hasOwn(COMMAND_INFO, command)) return invalid('command');
  if (keysText === undefined && leaderText === undefined) return invalid('keys');
  const id = command as CommandId;
  const setId = Object.hasOwn(LEADER_SET_DEFAULTS, id) ? (id as LeaderSetCommand) : null;
  if (leaderText !== undefined && !setId) return invalid('leader');
  if (!listedCommandIds().includes(id)) return fail('failed', sk('keyboard.ai.noCommand'));
  const next = { ...overrides().overrides };
  if (keysText === 'default') delete next[id];
  else if (keysText !== undefined) {
    const parts = keysText.trim() === '' ? [] : keysText.split('|').map(part => normalizeKey(part));
    if (parts.some(part => part === null)) return invalid('keys');
    next[id] = parts as string[];
  }
  const nextLeader = { ...(overrides().leader ?? {}) };
  if (setId && leaderText !== undefined) {
    if (leaderText === 'default' || leaderText === LEADER_SET_DEFAULTS[setId]) delete nextLeader[setId];
    else if (leaderText.trim() === '') return invalid('leader');
    else nextLeader[setId] = leaderText.trim();
  }
  const result = await saveOverrides(Object.keys(nextLeader).length ? { v: 1, overrides: next, leader: nextLeader } : { v: 1, overrides: next });
  if (!result.ok) {
    return fail('failed', sk('keyboard.ai.rejected', { code: result.code, command: shown(result.command ?? '', 100), conflictWith: shown(result.conflictWith ?? '', 100) }));
  }
  const keys = result.value.overrides[id] ?? defaultKeys(id, { mac: MAC_KEYS, web: isWebClient() });
  const leaderNow = setId ? { leader: result.value.leader?.[setId] ?? LEADER_SET_DEFAULTS[setId] } : {};
  return done({ command: id, keys, changed: Object.hasOwn(result.value.overrides, id) || (setId !== null && Object.hasOwn(result.value.leader ?? {}, setId)), ...leaderNow });
};

/** Four right panels with state readers matching screen command IDs. */
type PanelReaderId = 'attention' | 'schedule' | 'notepad' | 'board';

/**
 * Shared panel state readers for panels-state and panel toggle results in screen-commands.ts.
 * Use synchronously updated registry checked values for attention, schedules and notes. Read board panel state directly because its button checked updates only on the next render.
 * boardId identifies the board with rendered content. Report a selected board still loading or unreadable separately as pendingBoardId.
 */
export const PANEL_STATE_READERS: Readonly<Record<PanelReaderId, () => { open: boolean; boardId?: string | null; pendingBoardId?: string | null }>> = {
  attention: () => ({ open: Boolean(HANDLERS.attention.checked?.()) }),
  schedule: () => ({ open: Boolean(HANDLERS.schedule.checked?.()) }),
  notepad: () => ({ open: Boolean(HANDLERS.notepad.checked?.()) }),
  board: () => {
    const board = boardPanelState();
    return { open: board.open, boardId: board.boardId, pendingBoardId: boardIdPending() };
  },
};

/** Return current open state for command IDs with panel readers or undefined otherwise. */
export function panelOpenOf(id: string): boolean | undefined {
  return Object.prototype.hasOwnProperty.call(PANEL_STATE_READERS, id) ? PANEL_STATE_READERS[id as PanelReaderId]().open : undefined;
}

/**
 * Read panels-state through the four readers above and the settings view getter
 * without additional state, device access or disk reads. Verify actual results here when panel toggles return started.
 */
const panelsState: Handler = async () => {
  return done({
    attention: PANEL_STATE_READERS.attention(),
    schedule: PANEL_STATE_READERS.schedule(),
    notepad: PANEL_STATE_READERS.notepad(),
    board: PANEL_STATE_READERS.board(),
    settingsPage: settingsPageNow(),
    settingsVisible: settingsPageVisible(),
    engineDetail: engineDetailNow(),
  });
};

/** Reject commands handled directly by the host app-action-bridge if they reach the UI. Do not execute them. */
const answeredByHost: Handler = async () => fail('closed', st('appActions.screen.closed'));

export const SCREEN_AI_HANDLERS: Record<ScreenAiCommandId, Handler> = {
  'call-result': answeredByHost,
  'find-text': findText,
  'find-move': findMove,
  'pane-split': paneSplit,
  'pane-close': paneClose,
  'pane-list': paneList,
  'swap-panes': swapPanesCommand,
  'move-pane': movePaneCommand,
  'undo-pane-move': undoMoveCommand,
  'sidebar-dock-collapsed': sidebarDockCollapsed,
  'sidebar-history-collapsed': sidebarHistoryCollapsed,
  'sidebar-working-expanded': sidebarWorkingExpanded,
  'answer-work-toggle': answerWorkToggle,
  'restore-pane-sizes': restoreSizes,
  // screen-ai-editor.ts handles open-file and responds once the requested line is open.
  'open-file': openFile,
  'set-ui-language': setUiLanguage,
  'terminal-settings': terminalSettingsCommand,
  'set-conv-color-display': setConvColorDisplay,
  'set-theme-motion': setThemeMotion,
  'read-aloud-settings': readAloudSettings,
  'voice-chat-settings': voiceChatSettingsSet,
  'dictation-language': dictationLanguage,
  'dictation-microphone': dictationMicrophone,
  'dictation-runner': dictationRunner,
  'dictation-anywhere': dictationAnywhere,
  'update-auto-check': updateAutoCheck,
  'ui-zoom': uiZoomCommand,
  'screen-settings': screenSettings,
  'keybindings': keybindingsRead,
  'keybinding-set': keybindingSet,
  'browser-tabs': browserTabs,
  'browser-open': browserOpen,
  'browser-navigate': browserNavigate,
  'browser-nav-history': browserNavHistory,
  'browser-close': browserClose,
  'browser-clear-data': browserClearData,
  'browser-pin': browserPin,
  'browser-keep': browserKeep,
  'browser-mute': browserMute,
  'browser-move': browserMove,
  'browser-duplicate': browserDuplicate,
  'browser-reopen': browserReopen,
  // screen-ai-computers.ts handles open-window and reports creation completion and window ID.
  'remote-scan-qr': scanRemoteQr,
  'open-window': openLocalWindow,
  'switch-computer': switchComputer,
  'open-computer-window': openComputerWindow,
  'disconnect-computer': disconnectComputer,
  'browser-zoom': browserZoom,
  'browser-find': browserFind,
  'browser-find-result': browserFindResult,
  'browser-site-permissions': browserSitePermissions,
  'browser-vault-forget': browserVaultForget,
  'browser-site-permission-forget': browserSitePermissionForget,
  'browser-downloads': browserDownloads,
  'browser-download-control': browserDownloadControl,
  'browser-history': browserHistory,
  'browser-history-delete': browserHistoryDelete,
  'browser-bookmarks': browserBookmarks,
  'browser-bookmark-control': browserBookmarkControl,
  'terminal-list': terminalList,
  'terminal-read': terminalRead,
  'terminal-create': terminalCreate,
  'terminal-input': terminalInput,
  'terminal-close': terminalClose,
  'pane-solo': paneSolo,
  'pane-resize': paneResize,
  'pane-set-list': paneSetList,
  'pane-set-arrange': paneSetArrange,
  'pane-set-reset-auto-layout': paneSetResetAutoLayout,
  'pane-set-switch': paneSetSwitch,
  'pane-set-create': paneSetCreate,
  'pane-set-rename': paneSetRename,
  'pane-set-duplicate': paneSetDuplicate,
  'pane-set-move': paneSetMove,
  'pane-set-delete': paneSetDelete,
  'pane-open-session': paneOpenSession,
  'terminal-pane-split': terminalPaneSplit,
  'viewer-tabs': viewerTabs,
  'viewer-tabs-close': viewerTabsClose,
  'note-tabs': noteTabs,
  'note-tab-open': noteTabOpen,
  'note-tabs-close': noteTabsClose,
  'work-materials-state': workMaterialsState,
  'work-materials': workMaterials,
  'work-materials-scope': workMaterialsScope,
  'work-material-jump': workMaterialJump,
  'browser-tab-show': browserTabShow,
  'browser-follow': browserFollow,
  'browser-view-state': browserViewState,
  'browser-group': browserGroup,
  'browser-window': browserWindow,
  'browser-layout': browserLayoutCommand,
  'status-bar-cell': statusBarCell,
  'editor-state': editorState,
  'editor-save': editorSave,
  'editor-find': editorFind,
  'editor-mode': editorMode,
  'viewer-tab-pin': viewerTabPin,
  'sidebar-state': sidebarState,
  'sidebar-layout': sidebarLayout,
  'sidebar-folder-collapsed': sidebarFolderCollapsed,
  'sidebar-history-scope': sidebarHistoryScope,
  'set-peek-setting': setPeekSetting,
  'pane-peek': panePeek,
  'suggestions-setting': suggestionsSetting,
  'external-editor-default': externalEditorDefault,
  'terminal-composer': terminalComposer,
  'composer-height': composerHeight,
  'library-state': libraryState,
  'library-hide-broken': libraryHideBroken,
  'library-notice': libraryNotice,
  'library-tab': libraryTab,
  'account-notice-dismiss': accountNoticeDismiss,
  'engine-detail': engineDetail,
  'image-viewer-open': imageViewerOpen,
  'image-viewer-state': imageViewerState,
  'image-viewer-control': imageViewerControl,
  'read-aloud-start': readAloudStart,
  'workspace-select-project': workspaceSelectProject,
  'file-tree-refresh': fileTreeRefresh,
  'panels-state': panelsState,
  // Eleven theme-* commands from theme-commands.ts include theme-target-background and theme-icons. Register IDs in src/shared/screen-ai-commands.ts because spreading allows missing entries to pass type checking.
  ...THEME_COMMAND_HANDLERS,
  ...VIEW_COMMAND_HANDLERS,
  ...CHAT_CARD_HANDLERS,
  ...VOICE_COMMAND_HANDLERS,
};
