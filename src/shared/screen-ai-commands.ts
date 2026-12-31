// Keep AI-only screen command data separate from COMMAND_TABLE to exclude it from the palette and menus.
// Names use commands.ai.<id>. renderer/screen-ai-commands.ts executes commands and validates languages, shells, styles, colors and voices against renderer lists.
import type { CONVERSATION_COLOR_STYLES, CONVERSATION_COLOR_STRENGTHS } from './conversation-color';
import type { ScreenCommandAi } from './app-action-wire';
import type { SpeechRunnerChoice } from './contracts';
import { PANE_SET_NAME_MAX } from './pane-sets-policy';
import { THEME_LIMITS, THEME_SCENE_LAYERS } from './theme-catalog';
import type { BEST_SPEAKERS, READ_STYLES } from './voice-types';
import type { SessionFileSource } from './workspace-files-types';

/** since tracks argument versions 2–9, including pane arrangement (4), feature views (5), set keys and pane selection (6), terminal session and folder state (7), window video (8), auto-arrange and quick view (9). Require the corresponding app-commands-v2 through v9 capability because older windows silently ignore unknown arguments and may act differently. */
/**
 * Reserve values, min and maxValue for fixed literals and numeric ranges checked by handlers. The generator maps them to enum, minimum and maximum
 * for backend rejection before dispatch. Handlers read this table. Omit runtime or user-dependent values and shared lists or limits defined elsewhere.
 * Use literals directly because the generator cannot read constant references.
 */
export interface ScreenAiArg {
  type: 'string' | 'number' | 'boolean'; required?: true; max?: number; since?: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  /** Allowed string values. */
  values?: readonly string[];
  /** Inclusive numeric minimum. */
  min?: number;
  /** Inclusive numeric maximum. max limits string length. */
  maxValue?: number;
}
export interface ScreenAiCommand {
  /** view controls panes and windows, setting persists preferences, read retrieves values and change modifies user tabs or terminals via a confirmation card. */
  ai: Exclude<ScreenCommandAi, 'closed'>;
  /** Always target the caller regardless of args.sessionId for commands operating on the file viewer panel. */
  callerOnly?: true;
  /** Resolve by tab key, project, runId, ID or caller project. Skip pane visibility checks, focus and pane delivery to handlers. Caller verification and callerOnly still apply. */
  byTarget?: true;
  /**
   * Use 'visible' to restore minimized or hidden desktop windows for measurement or device access.
   * 'background' or omission dispatches without changing the window.
   */
  windowVisibility?: 'visible' | 'background';
  /** Argument definitions by name. max counts characters for strings. */
  args: Readonly<Record<string, ScreenAiArg>>;
}

export const SCREEN_AI_COMMANDS = {
  'find-text': { ai: 'view', args: { query: { type: 'string', required: true, max: 200 } } },
  'find-move': { ai: 'view', args: { direction: { type: 'string', required: true, max: 8, values: ['next', 'previous'] } } },
  'pane-split': { ai: 'view', windowVisibility: 'background', args: { direction: { type: 'string', max: 8, since: 2, values: ['right', 'down'] } } },
  // Close the specified 1-based pane in the pane-set-list set or current pane-list set by default. Omit both to close the caller's pane.
  // With setKey and paneKey from the list (pane required), find the set by key and verify pane identity at that number to prevent closing a different pane after reordering.
  // In hidden windows, swap-panes, move-pane, pane-resize, pane-set-arrange and pane-close also update the current set. The renderer notifies on visibility.
  'pane-close': { ai: 'view', windowVisibility: 'background', args: { set: { type: 'number', since: 2, min: 1 }, pane: { type: 'number', since: 2, min: 1 }, setKey: { type: 'string', since: 3, max: 200 }, paneKey: { type: 'string', since: 3, max: 400 } } },
  // Pane numbers follow 1-based map order and change after swaps. Read pane-list first.
  'pane-list': { ai: 'read', args: {} },
  // Supply setKey and rev from a keyed pane-set-list query to address that set's pane numbers. Only stored layout changes for inactive sets. Also applies to move-pane and pane-resize.
  'swap-panes': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { sourcePane: { type: 'number', required: true }, targetPane: { type: 'number', required: true }, setKey: { type: 'string', since: 4, max: 200 }, rev: { type: 'string', since: 4, max: 16 } } },
  // Move sourcePane beside targetPane at edge (left places it to the left). Numbers follow swap-panes and change after moving.
  'move-pane': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { sourcePane: { type: 'number', required: true }, targetPane: { type: 'number', required: true }, edge: { type: 'string', required: true, max: 8, values: ['left', 'right', 'top', 'bottom'] }, setKey: { type: 'string', since: 4, max: 200 }, rev: { type: 'string', since: 4, max: 16 } } },
  // Persist sidebar collapse state for the pane map and active work list just like manual controls.
  'sidebar-dock-collapsed': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { collapsed: { type: 'boolean', required: true } } },
  'sidebar-history-collapsed': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { collapsed: { type: 'boolean', required: true } } },
  'sidebar-working-expanded': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { expanded: { type: 'boolean', required: true } } },
  // Expand or collapse one reply's work steps in compact view. turnId defaults to the pane's latest request.
  'answer-work-toggle': { ai: 'view', windowVisibility: 'background', args: { open: { type: 'boolean', required: true }, turnId: { type: 'string', max: 200 } } },
  // Read or change checkboxes only in rendered, completed replies in folderless sessions. index is zero-based from reply-checklist. turnId defaults to the latest reply with checkboxes.
  'reply-checklist': { ai: 'view', windowVisibility: 'background', args: { turnId: { type: 'string', max: 200 }, offset: { type: 'number' } } },
  'reply-check-set': { ai: 'view', windowVisibility: 'background', args: { index: { type: 'number', required: true, min: 0 }, checked: { type: 'boolean', required: true }, turnId: { type: 'string', max: 200 } } },
  // Open schedule details in the schedule panel using the ID from the schedule list.
  'schedule-show': { ai: 'view', byTarget: true, args: { scheduleId: { type: 'string', required: true, max: 200 } } },
  // Like viewing a delegation manually, focus and highlight its chat card or open the right delegation panel if absent.
  'delegation-show': { ai: 'view', args: { delegationId: { type: 'string', required: true, max: 200 } } },
  // Read per-request progress in compact view, toggle details, show more or collapse completed items.
  'work-progress': { ai: 'view', windowVisibility: 'background', args: { turnId: { type: 'string', max: 200 }, item: { type: 'string', max: 300 }, open: { type: 'boolean' }, offset: { type: 'number' } } },
  // Toggle a completed delegation group using any delegationId in the group.
  'delegation-bundle': { ai: 'view', windowVisibility: 'background', args: { delegationId: { type: 'string', required: true, max: 200 }, open: { type: 'boolean', required: true } } },
  'restore-pane-sizes': { ai: 'view', windowVisibility: 'background', byTarget: true, args: { undo: { type: 'string', required: true, max: 200 } } },
  // Undo using the move-pane result's undo ID only if layout and size remain unchanged and the previous layout fits.
  'undo-pane-move': { ai: 'view', windowVisibility: 'background', byTarget: true, args: { undo: { type: 'string', required: true, max: 200 } } },
  'open-file': { ai: 'view', args: { path: { type: 'string', required: true, max: 1000 }, line: { type: 'number' } } },
  'set-ui-language': { ai: 'setting', args: { value: { type: 'string', required: true, max: 16 } } },
  // The catalog generator requires literal arrays here. Check them against the stored display options.
  'set-conv-color-display': { ai: 'setting', args: {
    style: { type: 'string', required: true, max: 16, values: ['header', 'background'] } satisfies ScreenAiArg & { values: typeof CONVERSATION_COLOR_STYLES },
    strength: { type: 'string', max: 16, values: ['mild', 'medium', 'strong'] } satisfies ScreenAiArg & { values: typeof CONVERSATION_COLOR_STRENGTHS },
  } },
  // Theme scene playback for this view. Validate mode (auto, on, off) against THEME_MOTION_MODES and require at least one of the two arguments.
  'set-theme-motion': { ai: 'setting', args: { mode: { type: 'string', max: 8 }, pauseOnBattery: { type: 'boolean' } } },
  'terminal-settings': { ai: 'setting', args: {
    shell: { type: 'string', max: 200 }, theme: { type: 'string', max: 40 }, fontSize: { type: 'number' },
  } },
  // speaker and style apply to the downloadable voice. The catalog generator requires literal arrays; they are checked against the shared lists.
  'read-aloud-settings': { ai: 'setting', args: {
    voice: { type: 'string', max: 500 }, rate: { type: 'number' },
    speaker: { type: 'string', max: 8, values: ['sohee', 'vivian', 'serena', 'uncle_fu', 'dylan', 'eric', 'ryan', 'aiden', 'ono_anna'] } satisfies ScreenAiArg & { values: typeof BEST_SPEAKERS },
    style: { type: 'string', max: 6, values: ['friend', 'bright', 'calm', 'clear'] } satisfies ScreenAiArg & { values: typeof READ_STYLES },
  } },
  // Voice chat on this device or browser. Require at least one argument.
  // mode only switches the paid realtime voice off. live-voice-use switches it on behind a confirmation card.
  'voice-chat-settings': { ai: 'setting', args: { bargeIn: { type: 'boolean' }, sendDelay: { type: 'number' }, mode: { type: 'string', max: 8, values: ['basic'] } } },
  'dictation-language': { ai: 'setting', args: { value: { type: 'string', required: true, max: 8 } } },
  // Store the dictation microphone device ID or 'default' (system) only on this device or browser. Sound tests and permission requests require user interaction.
  'dictation-microphone': { ai: 'setting', windowVisibility: 'background', args: { value: { type: 'string', required: true, max: 500 } } },
  'dictation-runner': { ai: 'setting', args: { value: { type: 'string', required: true, max: 8, values: ['auto', 'this', 'host'] } } },
  // Unified microphone settings stay on this device or browser. Require at least one argument.
  'dictation-anywhere': { ai: 'setting', args: { enabled: { type: 'boolean' }, button: { type: 'boolean' } } },
  // Speaking and listening on the computer that shows the window. Opening the microphone, paying, downloading, deleting and
  // naming a server address are 'change', so they ask with a card that shows the arguments. API keys never pass through here.
  // byTarget keeps the input the person is typing in; only the commands that act on a chat input move focus.
  'voice-state': { ai: 'read', args: {} },
  'read-aloud-control': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { action: { type: 'string', required: true, max: 8, values: ['pause', 'resume', 'stop', 'sample'] } } },
  'read-voice-use': { ai: 'setting', windowVisibility: 'background', args: { reader: { type: 'string', required: true, max: 4, values: ['os', 'best'] } } },
  'read-voice-download': { ai: 'change', byTarget: true, windowVisibility: 'background', args: {} },
  'read-voice-cancel': { ai: 'change', byTarget: true, windowVisibility: 'background', args: {} },
  'read-voice-delete': { ai: 'change', byTarget: true, windowVisibility: 'background', args: {} },
  'speech-server-check': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { target: { type: 'string', required: true, max: 3, values: ['stt', 'tts'] }, url: { type: 'string', required: true, max: 2000 }, model: { type: 'string', max: 200 }, voice: { type: 'string', max: 200 } } },
  'speech-server-use': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { target: { type: 'string', required: true, max: 3, values: ['stt', 'tts'] }, url: { type: 'string', required: true, max: 2000 }, model: { type: 'string', max: 200 }, voice: { type: 'string', max: 200 } } },
  'dictation-server-stop': { ai: 'setting', windowVisibility: 'background', args: {} },
  'live-voice-use': { ai: 'change', byTarget: true, args: { provider: { type: 'string', max: 6, values: ['openai', 'gemini', 'xai'] }, on: { type: 'boolean' } } },
  'live-voice-key-delete': { ai: 'change', byTarget: true, args: { provider: { type: 'string', required: true, max: 6, values: ['openai', 'gemini', 'xai'] } } },
  'voice-chat-start': { ai: 'change', windowVisibility: 'visible', args: {} },
  'voice-chat-send': { ai: 'change', byTarget: true, args: {} },
  'voice-chat-control': { ai: 'setting', args: { action: { type: 'string', required: true, max: 12, values: ['end', 'mute', 'stop-reading', 'drop-speech', 'discard', 'to-input', 'to-basic'] } } },
  'dictation-record': { ai: 'change', windowVisibility: 'visible', args: { action: { type: 'string', required: true, max: 6, values: ['start', 'stop', 'cancel'] } } },
  'dictation-original': { ai: 'view', args: { action: { type: 'string', required: true, max: 5, values: ['show', 'use', 'close'] } } },
  'dictation-microphone-test': { ai: 'change', byTarget: true, windowVisibility: 'visible', args: { stop: { type: 'boolean' } } },
  'update-auto-check': { ai: 'setting', args: { enabled: { type: 'boolean', required: true } } },
  // Local window zoom is a view command like zoom in and out. The renderer validates percentages against UI_ZOOM_STEPS.
  'ui-zoom': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { percent: { type: 'number', required: true } } },
  'screen-settings': { ai: 'read', args: { voiceQuery: { type: 'string', max: 100 } } },
  // Device shortcuts work on desktop and web. keys accepts up to two shortcuts ('CmdOrCtrl+B' or 'CmdOrCtrl+B|Ctrl+Tab'), '' to unbind or 'default' to restore.
  'keybindings': { ai: 'read', args: { offset: { type: 'number' } } },
  'keybinding-set': { ai: 'setting', args: { command: { type: 'string', required: true, max: 40 }, keys: { type: 'string', max: 80 }, leader: { type: 'string', max: 40 } } },
  // User browser tabs and visible terminals. change requires a card in ask and workspace modes and runs immediately in full. The backend requests a preview summary before the card.
  'browser-tabs': { ai: 'read', args: { offset: { type: 'number' } } },
  'browser-open': { ai: 'change', args: { url: { type: 'string', required: true, max: 2000 } } },
  // Use 'history' with a nonzero integer offset from browser-nav-history (negative for back). Do not combine it with other actions or url.
  // Handler and desktop enforce NAV_HISTORY_LIMIT. Keep the range defined once.
  // Omit URL matching because lists truncate long URLs and matching could probe unshared tabs.
  'browser-navigate': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, url: { type: 'string', max: 2000 }, action: { type: 'string', max: 16 }, offset: { type: 'number' } } },
  // Read user tab history nearest first, up to 15 each way, origins only for unshared tabs. Navigate via browser-navigate with history and offset.
  // offset indexes back entries followed by forward entries from zero. Reuse nextOffset unchanged after truncation.
  'browser-nav-history': { ai: 'read', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, offset: { type: 'number' } } },
  'browser-close': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 } } },
  'browser-clear-data': { ai: 'change', byTarget: true, windowVisibility: 'background', args: {} },
  // Tab bar operations apply only to user tabs like close. Fail if bridge methods are missing, as in web or remote windows.
  'browser-pin': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, on: { type: 'boolean', required: true } } },
  'browser-mute': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, on: { type: 'boolean', required: true } } },
  'browser-keep': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, on: { type: 'boolean', required: true } } },
  'browser-move': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, index: { type: 'number', required: true } } },
  'browser-duplicate': { ai: 'change', args: { tabId: { type: 'string', required: true, max: 200 } } },
  'browser-reopen': { ai: 'change', args: {} },
  // Opening a local app window changes window lifetime and requires a change card. Reject web and connection windows.
  'remote-scan-qr': { ai: 'change', byTarget: true, args: {} },
  'open-window': { ai: 'change', byTarget: true, args: {} },
  // Resolve computer against 'local', a registered host ID or a case-insensitive exact registered name. Fail on unknown computers.
  // switch-computer redirects the requesting window and open-computer-window opens a new one. Both work from connected windows regardless of their current target.
  // Both change the window or view target and use the same change card as open-window with a handler preview summary.
  'switch-computer': { ai: 'change', byTarget: true, args: { computer: { type: 'string', required: true, max: 200 } } },
  'open-computer-window': { ai: 'change', byTarget: true, args: { computer: { type: 'string', required: true, max: 200 } } },
  // AI equivalent of lair:computer-disconnect. Resolve as above and reject local or any computer still displayed in a window. Closing a connection is reversible but requires a change card.
  'disconnect-computer': { ai: 'change', byTarget: true, args: { computer: { type: 'string', required: true, max: 200 } } },
  // User tabs only. Find requires the tab visible in the panel. Only users can change site permissions.
  'browser-zoom': { ai: 'change', byTarget: true, args: { tabId: { type: 'string', required: true, max: 200 }, step: { type: 'string', required: true, max: 8 } } },
  'browser-find': { ai: 'change', byTarget: true, args: { tabId: { type: 'string', required: true, max: 200 }, text: { type: 'string', max: 200 }, forward: { type: 'boolean' }, next: { type: 'boolean' } } },
  // For delayed browser-find responses, use data.findId to read match count and position. tabId identifies the searched tab.
  'browser-find-result': { ai: 'read', byTarget: true, args: { tabId: { type: 'string', required: true, max: 200 }, findId: { type: 'string', required: true, max: 80 } } },
  'browser-site-permissions': { ai: 'read', args: { offset: { type: 'number' } } },
  // Clear one never-save origin to restore save prompts. Saving still requires the user's response.
  'browser-vault-forget': { ai: 'change', byTarget: true, args: { origin: { type: 'string', required: true, max: 300 } } },
  // Forget one site device permission so the user decides again on the next request. Validate permission against PREVIEW_SITE_PERMISSION_KINDS. The gateway strips kind.
  'browser-site-permission-forget': { ai: 'change', byTarget: true, args: { origin: { type: 'string', required: true, max: 300 }, permission: { type: 'string', required: true, max: 40 } } },
  // Separate reads and changes for user downloads. Exclude show in folder because it requires shell evaluation.
  'browser-downloads': { ai: 'read', args: { offset: { type: 'number' } } },
  'browser-download-control': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { id: { type: 'string', max: 100 }, action: { type: 'string', required: true, max: 20 } } },
  // History and bookmarks have two reads and two changes, one effect each. Encode ids as one JSON array string.
  'browser-history': { ai: 'read', args: {
    query: { type: 'string', max: 200 }, who: { type: 'string', max: 8 }, offset: { type: 'number' }, id: { type: 'string', max: 100 }, urlOffset: { type: 'number' },
  } },
  'browser-history-delete': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { ids: { type: 'string', max: 2000 }, range: { type: 'string', max: 8 }, who: { type: 'string', max: 8 } } },
  'browser-bookmarks': { ai: 'read', args: { offset: { type: 'number' }, id: { type: 'string', max: 100 }, urlOffset: { type: 'number' } } },
  'browser-bookmark-control': { ai: 'change', byTarget: true, windowVisibility: 'background', args: {
    action: { type: 'string', required: true, max: 8 }, id: { type: 'string', max: 100 }, url: { type: 'string', max: 2000 }, title: { type: 'string', max: 300 },
  } },
  // targetSessionId (v7) selects another terminal scope. Allow the caller, direct children or sessions sharing a nonempty projectId.
  'terminal-list': { ai: 'read', args: { offset: { type: 'number' }, targetSessionId: { type: 'string', max: 200, since: 7 } } },
  'terminal-read': { ai: 'read', args: { id: { type: 'string', required: true, max: 200 }, lines: { type: 'number' }, offset: { type: 'number' }, targetSessionId: { type: 'string', max: 200, since: 7 } } },
  'terminal-create': { ai: 'change', windowVisibility: 'background', args: { shell: { type: 'string', max: 200 }, engine: { type: 'string', max: 40 }, terminalSessionId: { type: 'string', max: 200, since: 2 }, targetSessionId: { type: 'string', max: 200, since: 7 } } },
  'terminal-input': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { id: { type: 'string', required: true, max: 200 }, text: { type: 'string', max: 300 }, press: { type: 'string', max: 20 }, enter: { type: 'boolean' } } },
  'terminal-close': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { id: { type: 'string', required: true, max: 200 } } },
  // Read pane numbers via pane-list, file and note keys via viewer-tabs and note-tabs, and material keys via work-materials-state.
  // Skip target pane lookup for pane-solo so it works even when solo view hides the caller.
  'pane-solo': { ai: 'view', windowVisibility: 'background', args: { on: { type: 'boolean', required: true }, pane: { type: 'number' } } },
  'pane-resize': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { pane: { type: 'number', required: true }, axis: { type: 'string', required: true, max: 8, values: ['width', 'height'] }, percent: { type: 'number', required: true }, setKey: { type: 'string', since: 4, max: 200 }, rev: { type: 'string', since: 4, max: 16 } } },
  // Read pane-set-list first. Set numbers follow 1-based overview order and change when users reorder sets.
  // Listing and switching skip pane lookup like pane-solo, even outside the caller's set. Create, rename and duplicate use view. Only deletion requires a change card.
  // The pane-sets overview is reserved for interactive user selection.
  // With setKey, return one set's layout text, rev and pane states. pane-set-arrange applies the layout text in one operation.
  // Older connection windows reject pane-set-arrange as unknown, so its arguments need no since version.
  'pane-set-list': { ai: 'read', args: { offset: { type: 'number' }, setKey: { type: 'string', since: 4, max: 200 } } },
  'pane-set-arrange': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { setKey: { type: 'string', required: true, max: 200 }, rev: { type: 'string', required: true, max: 16 }, layout: { type: 'string', required: true, max: 400 } } },
  'pane-set-reset-auto-layout': { ai: 'view', byTarget: true, windowVisibility: 'background', args: {
    enabled: { type: 'boolean', since: 9 },
    setKey: { type: 'string', required: true, max: 200 },
    rev: { type: 'string', required: true, max: 16 },
  } },
  'pane-set-switch': { ai: 'view', windowVisibility: 'background', byTarget: true, args: { number: { type: 'number' }, name: { type: 'string', max: PANE_SET_NAME_MAX } } },
  'pane-set-create': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { name: { type: 'string', required: true, max: PANE_SET_NAME_MAX }, projectId: { type: 'string', max: 200 } } },
  // The next four commands require setKey (sets[].key from pane-set-list) or number. If both are present, the handler checks they identify the same set.
  'pane-set-rename': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { number: { type: 'number' }, name: { type: 'string', required: true, max: PANE_SET_NAME_MAX }, setKey: { type: 'string', since: 6, max: 200 } } },
  'pane-set-duplicate': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { number: { type: 'number' }, setKey: { type: 'string', since: 6, max: 200 } } },
  // Move the set identified by number or setKey to its final 1-based pane-set-list position to. This is a view operation like rename.
  'pane-set-move': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { number: { type: 'number' }, to: { type: 'number', required: true }, setKey: { type: 'string', since: 6, max: 200 } } },
  'pane-set-delete': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { number: { type: 'number' }, setKey: { type: 'string', since: 6, max: 200 } } },
  // Open a session in an empty pane. Avoid sessionId because app-action-bridge consumes args.sessionId as the target pane session for view commands.
  // The session need not occupy a visible pane, so the dispatcher leaves focus away from the caller's pane.
  // Supply setKey, empty paneKey and rev together from pane-set-list (query by setKey for rev) to target that pane. Omit all three for automatic selection.
  'pane-open-session': { ai: 'view', windowVisibility: 'background', args: { targetSessionId: { type: 'string', required: true, max: 200 }, setKey: { type: 'string', since: 6, max: 200 }, paneKey: { type: 'string', since: 6, max: 400 }, rev: { type: 'string', since: 6, max: 16 } } },
  'terminal-pane-split': { ai: 'view', windowVisibility: 'background', args: { pane: { type: 'number', required: true }, direction: { type: 'string', max: 8, values: ['right', 'down'] } } },
  'viewer-tabs': { ai: 'read', args: { offset: { type: 'number' } } },
  // tabKeys encodes 1–30 key strings as a JSON array. Close only listed keys.
  'viewer-tabs-close': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabKeys: { type: 'string', required: true, max: 2000 } } },
  'note-tabs': { ai: 'read', args: { offset: { type: 'number' } } },
  'note-tab-open': { ai: 'view', byTarget: true, args: { noteId: { type: 'string', required: true, max: 200 } } },
  'note-tabs-close': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabKeys: { type: 'string', required: true, max: 2000 } } },
  'work-materials-state': { ai: 'read', args: { offset: { type: 'number' } } },
  'work-materials': { ai: 'view', args: { open: { type: 'boolean', required: true } } },
  'work-materials-scope': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { mode: { type: 'string', required: true, max: 8, values: ['follow', 'pinned'] } } },
  'work-material-jump': { ai: 'view', args: { itemKey: { type: 'string', required: true, max: 3000 } } },
  // Browser display and status bar fields. Read tab IDs from browser-tabs and group session IDs from browser-view-state.
  'browser-tab-show': { ai: 'view', args: { tabId: { type: 'string', required: true, max: 200 }, hold: { type: 'boolean' } } },
  'browser-follow': { ai: 'view', byTarget: true, args: {} },
  'browser-view-state': { ai: 'read', args: {} },
  'browser-group': { ai: 'view', byTarget: true, windowVisibility: 'background', args: { tabId: { type: 'string', required: true, max: 200 }, collapsed: { type: 'boolean', required: true } } },
  'browser-window': { ai: 'view', byTarget: true, args: { open: { type: 'boolean', required: true } } },
  // browser-layout toggles enlarged mode with large, opening the panel if needed. Restore the suspended file viewer when the browser panel closes.
  'browser-layout': { ai: 'view', byTarget: true, args: { large: { type: 'boolean', required: true } } },
  'status-bar-cell': { ai: 'setting', args: { cellId: { type: 'string', required: true, max: 40 }, on: { type: 'boolean', required: true } } },
  // Editor state, save, find, view switching and pinning temporary tabs. Read tabKey and bufferRev via editor-state.
  // tabKey (v5) selects the file tab by viewer-tabs key. Defaults to the active tab.
  'editor-state': { ai: 'read', args: { tabKey: { type: 'string', max: 1000, since: 5 } } },
  'editor-save': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabKey: { type: 'string', required: true, max: 1000 }, bufferRev: { type: 'string', required: true, max: 40 } } },
  'editor-find': {
    ai: 'view',
    byTarget: true,
    callerOnly: true,
    args: {
      tabKey: { type: 'string', required: true, max: 1000 }, query: { type: 'string', max: 200 }, direction: { type: 'string', max: 8, values: ['next', 'previous', 'close'] },
      caseSensitive: { type: 'boolean' }, regexp: { type: 'boolean' }, wholeWord: { type: 'boolean' },
    },
  },
  'editor-mode': { ai: 'view', byTarget: true, callerOnly: true, args: { tabKey: { type: 'string', required: true, max: 1000 }, mode: { type: 'string', required: true, max: 8, values: ['preview', 'code', 'canvas'] } } },
  'viewer-tab-pin': { ai: 'view', byTarget: true, callerOnly: true, windowVisibility: 'background', args: { tabKey: { type: 'string', required: true, max: 1000 } } },
  // Sidebar state, mode, width, folder collapse, history scope, suggested questions, default external editor and terminal input. Get folder keys from sidebar-state and editor IDs from the error list.
  // folderKey (v7) returns collapsed and shown status for one folder instead of the list.
  'sidebar-state': { ai: 'read', args: { offset: { type: 'number' }, folderKey: { type: 'string', max: 300, since: 7 } } },
  'sidebar-layout': { ai: 'setting', byTarget: true, windowVisibility: 'background', args: { mode: { type: 'string', max: 8 }, width: { type: 'number' }, resetWidth: { type: 'boolean' } } },
  'sidebar-folder-collapsed': { ai: 'view', byTarget: true, callerOnly: true, windowVisibility: 'background', args: { folderKey: { type: 'string', required: true, max: 300 }, collapsed: { type: 'boolean', required: true } } },
  'sidebar-history-scope': { ai: 'view', byTarget: true, callerOnly: true, windowVisibility: 'background', args: { scope: { type: 'string', required: true, max: 8, values: ['related', 'all'] } } },
  'set-peek-setting': { ai: 'setting', args: { preferSet: { type: 'boolean', required: true, since: 9 } } },
  'pane-peek': { ai: 'view', byTarget: true, windowVisibility: 'background', args: {
    action: { type: 'string', required: true, max: 12, values: ['open', 'full', 'resize', 'add', 'replace', 'move', 'close'] },
    targetSessionId: { type: 'string', required: true, max: 200 },
    pane: { type: 'number', min: 1 }, width: { type: 'number', min: 1 },
  } },
  'suggestions-setting': { ai: 'setting', args: { enabled: { type: 'boolean', required: true } } },
  'external-editor-default': { ai: 'setting', args: { editorId: { type: 'string', required: true, max: 200 } } },
  'terminal-composer': { ai: 'setting', args: { enabled: { type: 'boolean', required: true } } },
  // Use the composer drag handle's setter with either integer height in px (report clipping via clamped) or reset=true for automatic height. Reject during dragging.
  'composer-height': { ai: 'setting', windowVisibility: 'background', args: { height: { type: 'number' }, reset: { type: 'boolean' } } },
  'library-state': { ai: 'read', args: {} },
  'library-hide-broken': { ai: 'setting', args: { hidden: { type: 'boolean', required: true } } },
  'library-notice': { ai: 'view', callerOnly: true, args: { action: { type: 'string', required: true, max: 16, values: ['show', 'clear-filters', 'dismiss'] } } },
  // Open the library at favorites, workspace, session or all via the same path as tab buttons and shortcuts. The handler validates the tab.
  'library-tab': { ai: 'view', callerOnly: true, args: { tab: { type: 'string', required: true, max: 16 } } },
  'account-notice-dismiss': { ai: 'view', byTarget: true, callerOnly: true, args: { accountId: { type: 'string', required: true, max: 200 } } },
  // Expand the specified engine under engine and account settings and collapse others without login or updates. Validate engine against ENGINE_IDS.
  'engine-detail': { ai: 'view', byTarget: true, args: { engine: { type: 'string', required: true, max: 16 } } },
  // Image viewer controls and state. Open with exactly one of key, path and cardId. Get viewerId from the result or image-viewer-state.
  'image-viewer-open': { ai: 'view', args: { key: { type: 'string', max: 3000 }, path: { type: 'string', max: 1000 }, cardId: { type: 'string', max: 200 } } },
  'image-viewer-state': { ai: 'read', args: {} },
  'image-viewer-control': { ai: 'view', byTarget: true, args: { viewerId: { type: 'number', required: true }, action: { type: 'string', required: true, max: 12, values: ['previous', 'next', 'zoom-in', 'zoom-out', 'fit', 'actual', 'close'] } } },
  // For these four AI commands get turnId from history and projectId from history.list-projects. Read-aloud returns started without interrupting ongoing playback.
  'read-aloud-start': { ai: 'view', windowVisibility: 'background', args: { turnId: { type: 'string', required: true, max: 200 } } },
  'workspace-select-project': { ai: 'view', byTarget: true, callerOnly: true, args: { projectId: { type: 'string', required: true, max: 200 } } },
  'file-tree-refresh': { ai: 'view', byTarget: true, callerOnly: true, args: {} },
  // Themes have one read, nine low-risk edits (card in ask mode, immediate otherwise) and one deletion (change).
  // Scalars only. Encode objects and arrays in *Json strings (4096 serialized bytes, 3000 result bytes). Handlers validate public names, scopes and values against theme-catalog. Avoid duplicating area, target type, fit, position, opacity and blur constraints in values, min or maxValue.
  // Echo the device code targetId from theme-read unchanged on edits or receive target-changed. It is not display text.
  // part accepts summary (default), themes, current, targets, catalog, fonts, icons, palette or scene. All except summary paginate with offset. keysJson encodes public catalog names as a JSON array.
  // icons returns imported count, origin and replaceable names (paginate names via offset). Import via theme-icons.
  // themeId (v5) overrides the active theme for themes, current and catalog. target and id (v5) select one set or session background in targets as in theme-target-background.
  'theme-read': { ai: 'read', args: {
    part: { type: 'string', max: 12, values: ['summary', 'themes', 'current', 'targets', 'catalog', 'fonts', 'icons', 'palette', 'scene'] },
    keysJson: { type: 'string', max: 1000 }, offset: { type: 'number', min: 0 },
    themeId: { type: 'string', max: 40, since: 5 },
    target: { type: 'string', max: 8, since: 5, values: ['set', 'session'] }, id: { type: 'string', max: 200, since: 5 },
  } },
  // valuesJson maps up to 80 public names to values. Color scheme accepts light, dark, both or current (default). Only terminal.* colors default to both because main terminals always read dark. Omitted themeId uses the active theme or creates a numbered personal theme if none is active.
  // valuesJson also sets per-scheme fileKind.<pdf|doc|sheet|slide|code|video|audio|archive>.color and replaces the whole icons.files extension map such as "hwp=file-doc,abc=star". Clear via theme-reset.
  // icons.fileLabel toggles extension text on large file icons (on/off). Import file-pdf, file-doc or other matching names via theme-icons to replace the icons themselves.
  'theme-set': { ai: 'setting', args: {
    targetId: { type: 'string', required: true, max: 40 }, themeId: { type: 'string', max: 40 },
    valuesJson: { type: 'string', required: true, max: 3000 }, scheme: { type: 'string', max: 8, values: ['light', 'dark', 'both', 'current'] },
  } },
  // Animated theme scene with one HTML file and bundled assets. Use the .html assetId from app.theme-asset-stage. layer is back behind text or front above it.
  // Supply layer alone to change layers or remove=true to delete the scene. See theme-read part scene for authoring instructions.
  'theme-scene': { ai: 'setting', args: {
    targetId: { type: 'string', required: true, max: 40 }, themeId: { type: 'string', max: 40 },
    assetId: { type: 'string', max: 64 }, layer: { type: 'string', max: 5, values: THEME_SCENE_LAYERS }, remove: { type: 'boolean' },
  } },
  // Accept only theme areas window, sidebar, chat and panel. Use theme-target-background below for individual sets and sessions.
  // Use assetId from app.theme-asset-stage or remove=true to clear the background.
  // Video is window-only. Supply a staged .mp4 or .webm assetId with optional opacity, remove or opacity alone. Reject fit, position and blur. Removal preserves the image background.
  'theme-background': { ai: 'setting', args: {
    targetId: { type: 'string', required: true, max: 40 }, scope: { type: 'string', required: true, max: 16 },
    media: { type: 'string', max: 5, values: ['video'], since: 8 },
    assetId: { type: 'string', max: 64 }, remove: { type: 'boolean' },
    opacity: { type: 'number' }, fit: { type: 'string', max: 8 }, position: { type: 'string', max: 24 }, blur: { type: 'number' },
  } },
  // Device-local backgrounds outside themes. Use target set or session because app actions strip kind. Omitted id selects the current set or calling session.
  // Visible only in that set or session pane, covering broader window, chat or set images. Bake blur on save. No theme is created when disabled.
  'theme-target-background': { ai: 'setting', args: {
    targetId: { type: 'string', required: true, max: 40 }, target: { type: 'string', required: true, max: 8 }, id: { type: 'string', max: 200 },
    assetId: { type: 'string', max: 64 }, remove: { type: 'boolean' },
    opacity: { type: 'number' }, fit: { type: 'string', max: 8 }, position: { type: 'string', max: 24 }, blur: { type: 'number' },
  } },
  // Stage .json mapping names to SVG strings or .svg via app.theme-asset-stage, call with assetId, license and optional noticeAssetId, then report missing names.
  // name identifies a single SVG icon. Validate license against THEME_ICON_LICENSES. noticeAssetId refers to staged .txt or .md notices.
  // Supply *-fill names separately for active states. SVG fill and stroke using currentColor follow text color.
  // merge='true' appends JSON to imported icons, otherwise replace all. remove accepts comma-separated names or all and excludes assetId.
  'theme-icons': { ai: 'setting', args: {
    targetId: { type: 'string', required: true, max: 40 },
    assetId: { type: 'string', max: 64 }, name: { type: 'string', max: 40 }, license: { type: 'string', max: 16 },
    source: { type: 'string', max: THEME_LIMITS.iconSourceMax }, noticeAssetId: { type: 'string', max: 64 },
    merge: { type: 'string', max: 5, values: ['true', 'false'] }, remove: { type: 'string', max: 3000 },
  } },
  // of selects the latest history entry for current theme values (theme, default) or set and session backgrounds (targets).
  'theme-undo': { ai: 'setting', args: { targetId: { type: 'string', required: true, max: 40 }, of: { type: 'string', max: 8, values: ['theme', 'targets'] } } },
  // scope all clears all active theme overrides. keys clears only public names in keysJson and areas in areasJson, both arrays.
  'theme-reset': { ai: 'setting', args: {
    targetId: { type: 'string', required: true, max: 40 }, scope: { type: 'string', required: true, max: 8, values: ['all', 'keys'] },
    keysJson: { type: 'string', max: 1500 }, areasJson: { type: 'string', max: 200 },
  } },
  // from accepts default (empty theme), current (copy) or a theme ID. Omitted name generates a numbered personal theme. Apply immediately on creation.
  'theme-create': { ai: 'setting', args: { targetId: { type: 'string', required: true, max: 40 }, name: { type: 'string', max: 40 }, from: { type: 'string', max: 40 } } },
  // themeId is an ID from theme-read or none to disable styling. AI resolves names from the list.
  'theme-switch': { ai: 'setting', args: { targetId: { type: 'string', required: true, max: 40 }, themeId: { type: 'string', required: true, max: 40 } } },
  'theme-rename': { ai: 'setting', args: { targetId: { type: 'string', required: true, max: 40 }, themeId: { type: 'string', required: true, max: 40 }, name: { type: 'string', required: true, max: 40 } } },
  // Deletion requires a change card because history cannot undo it. Trash retains themes for 7 days.
  'theme-delete': { ai: 'change', byTarget: true, args: { targetId: { type: 'string', required: true, max: 40 }, themeId: { type: 'string', required: true, max: 40 } } },
  // Expose only existing user interface operations.
  'change-review-state': { ai: 'read', args: { offset: { type: 'number' } } },
  'change-review-set': { ai: 'view', byTarget: true, callerOnly: true, args: {
    mode: { type: 'string', max: 8, values: ['changes', 'base'] }, scope: { type: 'string', max: 8, values: ['turn', 'unstaged', 'staged'] },
    file: { type: 'string', max: 1000 }, collapsed: { type: 'boolean' },
  } },
  // Marking all seen persists on this device, so use setting. Scope is always the caller's working directory.
  'change-review-viewed': { ai: 'setting', windowVisibility: 'background', args: { file: { type: 'string', required: true, max: 1000 }, viewed: { type: 'boolean', required: true } } },
  'project-view-state': { ai: 'read', args: { offset: { type: 'number' } } },
  // Supply one filterId or inline criteria with comma-separated states and groupIds.
  'project-view-set': { ai: 'view', byTarget: true, callerOnly: true, windowVisibility: 'background', args: { filterId: { type: 'string', max: 200 }, states: { type: 'string', max: 100 }, activity: { type: 'string', max: 8 }, groupIds: { type: 'string', max: 2000 } } },
  'editor-buffer-read': { ai: 'read', args: { tabKey: { type: 'string', required: true, max: 1000 }, offset: { type: 'number' } } },
  'editor-buffer-edit': { ai: 'change', byTarget: true, windowVisibility: 'background', args: { tabKey: { type: 'string', required: true, max: 1000 }, bufferRev: { type: 'string', required: true, max: 40 }, oldText: { type: 'string', required: true, max: 1500 }, newText: { type: 'string', required: true, max: 1500 } } },
  // folder, worktree and copy require projectId. Omit it for new-folder and here, which use the working root without a project. base is worktree-only.
  'new-chat-place': { ai: 'setting', args: { projectId: { type: 'string', max: 200 }, place: { type: 'string', required: true, max: 10, values: ['folder', 'worktree', 'copy', 'new-folder', 'here'] }, base: { type: 'string', max: 250 } } },
  'library-filter': { ai: 'view', callerOnly: true, windowVisibility: 'background', args: {
    query: { type: 'string', max: 200 }, source: { type: 'string', max: 12, values: ['all', 'attachment', 'result', 'changed'] },
    kind: { type: 'string', max: 8, values: ['all', 'image', 'video', 'audio', 'doc', 'code', 'other'] },
  } },
  'library-layout': { ai: 'setting', args: { layout: { type: 'string', required: true, max: 8, values: ['grid', 'list'] } } },
  // Supply either integer width in px (report range clipping via clamped) or reset=true for default width.
  'right-panel-width': { ai: 'setting', windowVisibility: 'background', args: { width: { type: 'number' }, reset: { type: 'boolean' } } },
  'diff-display': { ai: 'view', byTarget: true, callerOnly: true, args: { tabKey: { type: 'string', required: true, max: 1000 }, sideBySide: { type: 'boolean' }, context: { type: 'boolean' } } },
  // Both terminal commands follow terminal-read scope. They always use the caller and reject args.sessionId.
  'terminal-find': { ai: 'view', byTarget: true, callerOnly: true, args: { id: { type: 'string', required: true, max: 200 }, query: { type: 'string', max: 200 }, direction: { type: 'string', max: 8, values: ['next', 'previous', 'close'] } } },
  'terminal-clear-view': { ai: 'change', byTarget: true, args: { id: { type: 'string', required: true, max: 200 } } },
  // Disable only. Enabling requires the user button. tabId is the viewer-tabs key.
  'canvas-internet-off': { ai: 'setting', args: { tabId: { type: 'string', required: true, max: 1000 } } },
  // Check panel visibility for attention, schedules, notes and boards (including boardId), settings visibility and page, and expanded engine details after a toggle returns started.
  'panels-state': { ai: 'read', args: {} },
  // Look up unconfirmed or started screen changes with callId from data.callId. The host answers without contacting the renderer.
  'call-result': { ai: 'read', args: { callId: { type: 'string', required: true, max: 80 } } },
} as const satisfies Record<string, ScreenAiCommand>;

export type ScreenAiCommandId = keyof typeof SCREEN_AI_COMMANDS;

// library-filter source must match SessionFileSource with 'all' replacing the empty value.
// The app action generator reads only literal string arrays above, so enforce agreement at type-check time.
type LibrarySourceValue = typeof SCREEN_AI_COMMANDS['library-filter']['args']['source']['values'][number];
type CanonicalLibrarySource = 'all' | Exclude<SessionFileSource, ''>;
type MustBeNever<T extends never> = T;
export type LibrarySourceDrift = MustBeNever<Exclude<LibrarySourceValue, CanonicalLibrarySource> | Exclude<CanonicalLibrarySource, LibrarySourceValue>>;

/** Pane docking directions. The renderer's DockEdge in renderer/pane-move.ts derives from move-pane edge values above. */
export const DOCK_EDGES = SCREEN_AI_COMMANDS['move-pane'].args.edge.values;

/** Dictation execution locations (SpeechRunnerChoice) come from dictation-runner values above for screen commands and remote window persistence and validation. */
export const DICTATION_RUNNER_VALUES = SCREEN_AI_COMMANDS['dictation-runner'].args.value.values satisfies readonly SpeechRunnerChoice[];

/** data.reason code for a terminal missing from this window, shared by screen-ai-terminal.ts and main process retries in screen-command-wait.ts. */
export const SCREEN_TERMINAL_NOT_FOUND = 'terminal-not-found';
