// Execute each ScreenCommandCall from the main process in this window and reply exactly once.
// Reuse runAppCommand/HANDLERS. Subscribe wherever the channel exists, including local windows, web workspaces and remote connection windows.
import { COMMAND_INFO, type CommandId, type MainCommandId, type ScreenCommandId } from '../shared/commands.js';
import { SCREEN_COMMAND_DATA_MAX_BYTES, SCREEN_PREVIEW_ARG, type ScreenCommandCall, type ScreenCommandResult } from '../shared/app-action-wire.js';
import { screenCommandWaitMs } from '../logic/screen-command-wait-ms.js';
import { SCREEN_AI_COMMANDS, type ScreenAiCommand, type ScreenAiCommandId } from '../shared/screen-ai-commands.js';
import { t } from '../shared/i18n/app-actions.js';
import { t as commandText } from '../shared/i18n/commands.js';
import { HANDLERS } from './command-handlers.js';
import { mdChangesEnabled } from './md-changes/view.js';
import { hasScreenCommandBridge, isLocalWindow, localBridge } from './local-bridge.js';
import { toast } from './modals.js';
import { openQuietly } from './panels/viewer.js';
import { openBoardForAi } from './screen-ai-board.js';
import { cancelPendingDictationMicrophone, cancelPendingUiLanguage, panelOpenOf, SCREEN_AI_HANDLERS } from './screen-ai-commands.js';
import { cancelPendingImage } from './screen-ai-image.js';
import { fail, reasonArgs, st } from './screen-ai-result.js';
import { runAppCommand, takeRunWasAsync } from './shortcuts.js';
import { app, equalizePanes, focusPane, hasNewChatInput, paneTargetSession, paneVisible, reusableNewChat, sessionExists, sessionPanes, temporaryChatBlock, type Pane } from './state.js';

/** Caller's pane, preferring a set pane over the preview. Commands that arrange set panes never use the preview. */
function callerPane(sessionId: string, command: string): Pane | undefined {
  return (SET_PANE_ONLY.has(command) ? app.panes : sessionPanes()).find(pane => paneTargetSession(pane) === sessionId);
}

const SET_PANE_ONLY: ReadonlySet<string> = new Set<ScreenAiCommandId | ScreenCommandId>([
  'pane-split', 'pane-close', 'pane-focus-left', 'pane-focus-right', 'pane-focus-up', 'pane-focus-down',
  'pane-swap-left', 'pane-swap-right', 'pane-swap-up', 'pane-swap-down', 'pane-zoom', 'pane-last',
]);

const has = (table: object, key: string): boolean => Object.prototype.hasOwnProperty.call(table, key);

/** AI commands requiring a pane without focusing the caller's pane. Exclude byTarget commands. */
const NO_PANE_FOCUS: ReadonlySet<ScreenAiCommandId> = new Set<ScreenAiCommandId>([
  'terminal-create', 'terminal-pane-split', 'pane-split', 'pane-close', 'pane-open-session',
  'image-viewer-open', 'image-viewer-state',
  // Listing note tabs belongs to the notepad and leaves pane focus unchanged.
  'note-tabs',
  // Starting read-aloud preserves focus because the user may be typing in another pane.
  'read-aloud-start',
  // The library follows the focused conversation, so moving focus would apply changes to a different library.
  // The library-filter handler in screen-ai-library.ts rejects calls when the library and calling conversations differ.
  'library-filter', 'library-notice',
  // Expanding reply activity also works in hidden windows and must preserve the user's input target.
  'answer-work-toggle',
  // Changing reply checkboxes, viewing delegations and expanding delegation groups likewise preserve focus.
  'reply-checklist', 'reply-check-set', 'work-progress', 'delegation-show', 'delegation-bundle',
]);

/** Hidden window catch-up outcomes include fresh (even without skipped changes), fetch failure and timeout. */
export type CatchUpResult = 'fresh' | 'failed' | 'late';

/** Commands depending on saved lists or conversation membership require confirmed current state. */
const LIST_BOUND: ReadonlySet<string> = new Set<ScreenAiCommandId>([
  'project-view-state', 'project-view-set', 'sidebar-state', 'sidebar-folder-collapsed', 'pane-list', 'pane-open-session', 'pane-peek',
]);
/** The same applies to terminal commands targeting a conversation via this argument. */
const TERMINAL_TARGET_BOUND: ReadonlySet<string> = new Set<ScreenAiCommandId>(['terminal-create', 'terminal-list', 'terminal-read']);

function needsFreshState(call: ScreenCommandCall): boolean {
  if (LIST_BOUND.has(call.command)) return true;
  return TERMINAL_TARGET_BOUND.has(call.command) && (call.args?.targetSessionId !== undefined || call.args?.terminalSessionId !== undefined);
}

// Showing browser tabs needs no pane. Pass the caller's pane if visible, otherwise call without one. Preserve focus.
const PANE_OPTIONAL: ReadonlySet<ScreenAiCommandId> = new Set<ScreenAiCommandId>(['browser-tab-show']);

/** Execute AI-only screen commands from screen-ai-commands.ts and main-process view commands for zoom. */
async function executeAi(call: ScreenCommandCall, aiId: ScreenAiCommandId | null, mainId: MainCommandId | null, deadline: number, replied: Promise<void>, hurry: Promise<void>): Promise<ScreenCommandResult> {
  // Apply view-level checks to main-process zoom without consulting the table.
  const spec: ScreenAiCommand | undefined = aiId === null ? undefined : SCREEN_AI_COMMANDS[aiId];
  const level = mainId ? 'view' : spec!.ai;
  if (!app.snapshot) return fail('not-ready', st('appActions.screen.start'));
  // Zoom has no effect outside local windows. Never report success for web or remote connection windows.
  if (mainId && !isLocalWindow()) return fail('closed', st('appActions.screen.unavailableHere'));
  let pane: Pane | undefined;
  // pane-solo skips target lookup, solo visibility checks and focus changes. As with reads, call without a pane and let the handler choose.
  // Allow restoring even when solo mode hides the caller's pane. The handler moves focus on activation.
  // byTarget commands such as set switches and pane or tab key targets skip lookup, visibility and focus. Require only initial state and an existing calling conversation.
  // Global setting commands skip pane lookup and dispatch without a pane so conversations in other sets or only in the sidebar can change settings.
  // If the current set lacks a chat or terminal pane for the caller, let pane-open-session find an empty pane in another set.
  // Likewise, pane-close closes the pane in another set's saved layout when absent from the current set.
  // Explicit set and pane IDs target that pane independently of the caller. Skip pane lookup and focus changes for pane-close.
  const closeByNumber = aiId === 'pane-close' && (call.args?.set !== undefined || call.args?.pane !== undefined);
  const callerSession = level === 'setting' ? undefined : call.sessionId;
  const currentPane = callerSession ? callerPane(callerSession, call.command) : undefined;
  // Explicit pane-open-session arguments (setKey, paneKey, rev) target that pane. As with byTarget, check only that the calling conversation still exists.
  const namedOpen = aiId === 'pane-open-session' && (call.args?.setKey !== undefined || call.args?.paneKey !== undefined || call.args?.rev !== undefined);
  // terminal-create with targetSessionId targets that conversation. The handler chooses placement without moving focus.
  const targetedTerminal = aiId === 'terminal-create' && call.args?.targetSessionId !== undefined;
  if (spec?.byTarget || namedOpen || targetedTerminal) {
    // Since setting leaves callerSession empty for lookup, check existence by the call's conversation ID.
    if (call.sessionId && !sessionExists(call.sessionId)) return fail('target-not-visible', st('appActions.screen.callerGone'));
  } else if (aiId !== null && PANE_OPTIONAL.has(aiId)) {
    // The browser panel needs no hidden pane. Allow missing panes and preserve focus.
    pane = currentPane && paneVisible(currentPane) ? currentPane : undefined;
  } else if (level !== 'read' && callerSession && aiId !== 'pane-solo' && (aiId !== 'pane-open-session' || currentPane) && (aiId !== 'pane-close' || (currentPane && !closeByNumber))) {
    pane = currentPane;
    if (!pane) {
      // For pane-close targeting a shell terminal ID or engine terminal conversation ID, return terminal pane guidance.
      const id = call.sessionId;
      if (aiId === 'pane-close' && app.panes.some(other => other.terminal && (other.terminal.id === id || other.terminal.sessionId === id))) return fail('closed', st('appActions.screen.closeTerminal'));
      return fail('target-not-visible', st('appActions.screen.noTarget'));
    }
    // Preapproval previews only verify the pane. Move focus only during execution because it switches browser panel projects.
    // terminal-create preserves focus because the user may be typing elsewhere.
    // pane-split and pane-close preserve focus except when closing the focused pane moves focus to its sibling. terminal-pane-split targets by ID without focusing.
    // Opening or inspecting enlarged views is pane-independent and preserves focus. Browser tab display uses PANE_OPTIONAL above and bypasses this path.
    // All setting commands preserve focus, including suggested questions, default external editor, terminal input and hiding broken library entries.
    if (call.args?.[SCREEN_PREVIEW_ARG] !== true && !NO_PANE_FOCUS.has(aiId!)) focusPane(pane);
  }
  if (mainId) {
    // Use the same main-process command path as the palette.
    window.lair.runMenuCommand(mainId);
    return { ok: true, status: 'done' };
  }
  let result: ScreenCommandResult;
  // replied resolves after reply transmission. screen-ai-computers.ts returns it from the pre-switch notification so started goes out before reconnecting.
  const context = { sessionId: call.sessionId, deadline, replied, callId: call.callId, hurry, ...(call.windowHidden ? { windowHidden: true as const } : {}) };
  try { result = await SCREEN_AI_HANDLERS[aiId!](call.args ?? {}, pane, context); }
  catch (reason) { return fail('failed', st('appActions.screen.failed', reasonArgs(reason, 120))); }
  if (result.ok && result.data && new TextEncoder().encode(JSON.stringify(result.data)).length > SCREEN_COMMAND_DATA_MAX_BYTES) return fail('failed', st('appActions.screen.readFailed'));
  return result;
}

async function execute(call: ScreenCommandCall, deadline: number, replied: Promise<void>, hurry: Promise<void>): Promise<ScreenCommandResult> {
  if (has(SCREEN_AI_COMMANDS, call.command)) return executeAi(call, call.command as ScreenAiCommandId, null, deadline, replied, hurry);
  const info = has(COMMAND_INFO, call.command) ? COMMAND_INFO[call.command as CommandId] : undefined;
  if (info && info.runs === 'main' && info.ai === 'view') return executeAi(call, null, info.id as MainCommandId, deadline, replied, hurry);
  if (!info || info.runs !== 'screen' || (info.ai !== 'view' && info.ai !== 'setting')) return fail('closed', st('appActions.screen.closed'));
  const id = info.id as ScreenCommandId;
  const handler = HANDLERS[id];
  if (!handler) return fail('closed', st('appActions.screen.closed'));
  if (!app.snapshot && id !== 'settings') return fail('not-ready', st('appActions.screen.start'));
  // Document viewing depends on the visible window tab. Check first so failed calls leave pane focus and solo mode unchanged.
  if (id === 'md-change-marks' && !mdChangesEnabled()) return fail('hidden', st('appActions.screen.changeMarksOff'));
  if ((id === 'md-change-next' || id === 'md-change-previous' || id === 'md-change-marks') && !handler.visible?.()) return fail('hidden', st('appActions.screen.hidden'));
  if (id === 'temporary-chat') {
    const block = temporaryChatBlock();
    if (block) return fail('failed', block);
  }
  // Reusing the new chat the user is writing would switch whether it is kept in the history.
  const writing = id === 'new-chat' || id === 'temporary-chat' ? reusableNewChat() : undefined;
  if (writing && hasNewChatInput(writing) && (writing.newTemporary === true) !== (id === 'temporary-chat')) return fail('failed', st('appActions.screen.newChatInUse'));
  // Global AI setting commands run even when the caller's pane is hidden. New chats open outside the set, so they need no caller pane either.
  if (call.sessionId && info.ai !== 'setting' && id !== 'equalize-panes' && id !== 'new-chat' && id !== 'temporary-chat' && id !== 'focus-next-region' && id !== 'focus-previous-region' && id !== 'open-start-guide') {
    const pane = callerPane(call.sessionId, id);
    if (!pane) return fail('target-not-visible', st('appActions.screen.noTarget'));
    focusPane(pane);
  }
  if (handler.visible && !handler.visible()) return fail('hidden', st('appActions.screen.hidden'));
  if (id === 'equalize-panes') {
    const result = equalizePanes();
    if (!result.ok) return fail('hidden', st('appActions.screen.hidden'));
    toast(commandText('commands.toast.equalized'), 2500);
    return { ok: true, status: 'done', undo: result.undo };
  }
  // With boardId, open the capture board and navigate to that board without toggling.
  const boardId = call.args?.boardId;
  if (id === 'board' && typeof boardId === 'string' && boardId) {
    return openBoardForAi(boardId);
  }
  takeRunWasAsync();
  // This AI-only path preserves focus when opening panels. For async operations this covers only the synchronous portion.
  openQuietly(() => runAppCommand(id, true, true));
  if (takeRunWasAsync()) return { ok: true, status: 'started' };
  // Report resulting panel visibility only for synchronous toggles. Async commands return started above and require panels-state for confirmation.
  // Read visibility through the same per-panel PANEL_STATE_READERS in screen-ai-commands.ts as panels-state.
  const panelOpen = panelOpenOf(id);
  return panelOpen !== undefined ? { ok: true, status: 'done', data: { open: panelOpen } } : { ok: true, status: 'done' };
}

let unsubscribe: (() => void) | null = null;

/**
 * Subscribe once at startup if the channel exists. Keep the subscription for the view's lifetime unless explicitly released via the returned function.
 * catchUp fetches skipped changes before commands so hidden windows exclude deleted conversations from pane lists. Stop waiting when hurry resolves.
 */
export function wireScreenCommands(catchUp?: (hurry: Promise<void>) => Promise<CatchUpResult>): (() => void) | null {
  if (unsubscribe || !hasScreenCommandBridge()) return unsubscribe;
  const bridge = localBridge();
  // Track hurry resolvers by callId until replying. Web and connection windows without this channel rely on the deadline timer alone.
  const hurries = new Map<string, () => void>();
  const offHurry = bridge.onAppCommandHurry?.(callId => hurries.get(callId)?.());
  const off = bridge.onAppCommand!(call => {
    // The sender sets the reply deadline before dispatch. Use local main-process deadlineAt directly on the shared clock without adding transit time.
    // For web hosts with different clocks, derive a local deadline from remainingMs on receipt. Older calls lacking both fields use the default wait from receipt. Never exceed the sender's wait.
    // parseScreenCommandCall already validated the value shape.
    const now = Date.now();
    const waitMs = screenCommandWaitMs(call);
    const deadline = Math.min(call.deadlineAt ?? Infinity, now + Math.min(call.remainingMs ?? waitMs, waitMs));
    // Resolve after reply transmission even on failure. Handlers use this to notify the main process that the reply was sent.
    let markReplied: () => void = () => undefined;
    const replied = new Promise<void>(resolve => { markReplied = resolve; });
    let hurryNow: () => void = () => undefined;
    const hurry = new Promise<void>(resolve => { hurryNow = resolve; });
    hurries.set(call.callId, hurryNow);
    void (async () => {
      let result: ScreenCommandResult;
      try {
        const caught: CatchUpResult = catchUp ? await catchUp(hurry).catch((): CatchUpResult => 'failed') : 'fresh';
        result = caught !== 'fresh' && needsFreshState(call)
          ? fail('failed', st('appActions.screen.listStale'))
          : await execute(call, deadline, replied, hurry);
      }
      catch (reason) { result = fail('blocked', st('appActions.screen.failed', reasonArgs(reason, 120))); }
      // Send exactly one reply. Do not surface transmission failures such as window shutdown as UI errors.
      hurries.delete(call.callId);
      await bridge.replyAppCommand!(call.callId, result).catch(() => undefined);
      markReplied();
    })();
  });
  unsubscribe = () => {
    if (typeof off === 'function') off();
    offHurry?.();
    hurries.clear();
    cancelPendingUiLanguage();
    cancelPendingImage();
    cancelPendingDictationMicrophone();
  };
  return unsubscribe;
}
