import { BOARD_CHANNELS } from './requests/boards';
import { NOTE_CHANNELS } from './requests/notes';

// Window IPC channels received by the main process. This table holds data only. src/desktop/ipc-register.ts applies the policies.
// invoke uses ipcMain.handle, send uses ipcMain.on without a reply and sync adds event.returnValue. IPC_EVENTS lists outgoing notifications separately.
export type IpcKind = 'invoke' | 'send' | 'sync';
// Sender policies
// window requires all three trusted() checks in main.ts (registered work page, main frame and page URL). handle throws on failure and on returns silently.
// window-sender accepts only registered work page contents for first paint notifications.
// caller supplies a predicate checking whether the sender is the current target window.
// none skips validation for the reason documented on the row.
export type IpcSender = 'window' | 'window-sender' | 'caller' | 'none';
// Window target policies
// both selects the handler by window target, local or connected computer.
// app covers device-wide behavior regardless of target, including theme, zoom, shortcuts, UI language, close settings, updates, window lifecycle, preview browser, capture and realtime voice.
// local-only rejects connected computer windows, matching NOT_YET in src/desktop/guest-mode.ts.
export type IpcTarget = 'both' | 'app' | 'local-only';

const INVOKE_WINDOW = { kind: 'invoke', sender: 'window', target: 'both' } as const;
const INVOKE_APP = { kind: 'invoke', sender: 'window', target: 'app' } as const;
const INVOKE_LOCAL = { kind: 'invoke', sender: 'window', target: 'local-only' } as const;
const SEND_WINDOW = { kind: 'send', sender: 'window', target: 'both' } as const;
const SEND_APP = { kind: 'send', sender: 'window', target: 'app' } as const;

export const MD_DIFF_BLOCK_LIMIT = 4000;
export const MD_DIFF_CHAR_LIMIT = 600_000;
export const MD_CODE_LINE_LIMIT = 40_000;
export const MD_DIFF_HISTORY_LIMIT = 8;
export interface CodeAlignment {
  /** Groups of four values give the previous start and end followed by the current start and end. */
  ranges: Uint16Array;
  labels: Uint16Array;
  /** Each changed line pair stores span count plus one (0 for deletion or addition, 65535 for TS), both token counts, four values per span and UTF-16 token lengths for both sides. */
  words?: Uint16Array;
}
export interface MdDiffBridge {
  compareCodeLines(texts: string[], labels: boolean): Promise<CodeAlignment | null>;
  alignMdBlocks(a: Uint16Array, b: Uint16Array): Promise<Uint16Array | null>;
}

export const IPC_CHANNELS = {
  'lair:first-paint': { kind: 'send', sender: 'window-sender', target: 'app' },
  'lair:startup-stall': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:renderer-ready': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:overlay-ready': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:overlay-done': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:overlay-cancel': { kind: 'send', sender: 'caller', target: 'app' },
  // Once the region is confirmed and image creation starts, global Esc no longer cancels capture.
  'lair:overlay-busy': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:overlay-fail': { kind: 'send', sender: 'caller', target: 'app' },
  // Retry saving after a save failure in the recording bar.
  'lair:record-retry': { kind: 'send', sender: 'caller', target: 'app' },
  // Lair-style confirmation dialog. message-box.ts checks the sender webContents against the dialog.
  'lair:dialog-size': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:dialog-answer': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:popup-window-act': { kind: 'send', sender: 'caller', target: 'app' },
  'lair:screen-capture': { kind: 'send', sender: 'caller', target: 'app' },
  // Preload asks synchronously at startup for the language alone. Always reply regardless of sender or failure.
  'lair:ui-language-get': { kind: 'sync', sender: 'none', target: 'app' },
  // One-time UI state copy. Preload on a hidden page or the first page of a new target session makes this synchronous request outside the app UI.
  // The handler in targets/target-sessions.ts verifies the page contents. Skip the sender filter here so every sender gets a reply.
  'lair:storage-dump': { kind: 'sync', sender: 'none', target: 'app' },
  'lair:storage-seed': { kind: 'sync', sender: 'none', target: 'app' },
  // A connected window retrieves one legacy pane set key from the default session once. Return a value only for remote targets and retain the original.
  'lair:pane-sets-legacy': INVOKE_APP,
  'lair:close-window': SEND_APP,
  // Switch computers in place or open another computer in a new window. The main process requires 'local' or a registered host ID.
  'lair:window-switch-target': INVOKE_APP,
  'lair:window-open-target': INVOKE_APP,
  // The window header lists connection states and pending counts for local and registered computers. Disconnect only the selected host. Both actions are app-wide.
  'lair:computers': INVOKE_APP,
  'lair:computer-disconnect': INVOKE_APP,
  // List conversations and send to one on another computer from the conversation menu. The recipient must be a registered host regardless of window target.
  'lair:computer-sessions': INVOKE_APP,
  'lair:computer-send': INVOKE_APP,
  'lair:computer-resources': INVOKE_APP,
  'lair:transfer-peers': INVOKE_APP,
  'lair:transfer-start': INVOKE_APP,
  'lair:transfer-apply': INVOKE_APP,
  'lair:transfer-cancel': INVOKE_APP,
  'lair:transfer-undo': INVOKE_APP,
  // Settings comparison lists eligible peers, compares public settings on both computers and applies the direction chosen per row.
  'lair:settings-compare-peers': INVOKE_APP,
  'lair:settings-compare': INVOKE_APP,
  'lair:settings-apply': INVOKE_APP,
  'lair:transfer-retarget': INVOKE_APP,

  'lair:window-buttons-hidden': SEND_APP,
  // The first view of a target under this window ID has saved its restore layout, marking the target as opened by this window.
  'lair:window-layout-saved': SEND_APP,
  'lair:window-control': SEND_APP,
  'lair:quit-app': SEND_APP,
  'lair:run-menu-command': SEND_APP,
  'lair:close-ready': SEND_APP,
  'lair:browser-show': SEND_APP,
  'lair:browser-panel-active': SEND_APP,
  'lair:remote-status-shown': SEND_APP,
  'lair:board-capture-target': SEND_APP,
  'lair:board-start-drag': SEND_APP,
  'lair:terminal-connect': SEND_WINDOW,
  'lair:ui-language-set': INVOKE_APP,
  'lair:keybindings-get': INVOKE_APP,
  'lair:keybindings-set': INVOKE_APP,
  'lair:provider-key-status': INVOKE_WINDOW,
  'lair:provider-key-set': INVOKE_WINDOW,
  'lair:provider-key-clear': INVOKE_WINDOW,
  'lair:mcp-secret-status': INVOKE_WINDOW,
  'lair:mcp-secret-set': INVOKE_WINDOW,
  'lair:mcp-secret-clear': INVOKE_WINDOW,
  'lair:update-status': INVOKE_APP,
  'lair:update-check': INVOKE_APP,
  'lair:update-download': INVOKE_APP,
  'lair:update-cancel': INVOKE_APP,
  'lair:update-auto': INVOKE_APP,
  'lair:update-open-folder': INVOKE_APP,
  'lair:update-apply': INVOKE_APP,
  'lair:browser-tabs': INVOKE_APP,
  'lair:browser-open': INVOKE_APP,
  'lair:browser-navigate': INVOKE_APP,
  'lair:browser-nav-history': INVOKE_APP,
  'lair:browser-close': INVOKE_APP,
  'lair:browser-pin': INVOKE_APP,
  'lair:browser-mute': INVOKE_APP,
  'lair:browser-move': INVOKE_APP,
  'lair:browser-duplicate': INVOKE_APP,
  'lair:browser-reopen': INVOKE_APP,
  'lair:browser-pick': INVOKE_APP,
  'lair:browser-area': INVOKE_APP,
  'lair:browser-width': INVOKE_APP,
  'lair:browser-cover': INVOKE_APP,
  'lair:browser-window-state': INVOKE_APP,
  'lair:browser-window-request': INVOKE_APP,
  'lair:browser-window-ready': INVOKE_APP,
  'lair:browser-window-give-back': INVOKE_APP,
  'lair:browser-window-front': INVOKE_APP,
  'lair:browser-window-to-primary': INVOKE_APP,
  'lair:browser-console': INVOKE_APP,
  'lair:browser-answer-dialog': INVOKE_APP,
  'lair:browser-continue-certificate': INVOKE_APP,
  'lair:browser-clear-data': INVOKE_APP,
  'lair:browser-storage-mode': INVOKE_APP,
  'lair:browser-set-storage-mode': INVOKE_APP,
  'lair:browser-devtools': INVOKE_APP,
  'lair:browser-download-cancel': INVOKE_APP,
  // Chrome extension connection (src/desktop/browser/chrome/door.ts) handles status, stream startup, window display, disconnect, stream acknowledgments and stops, and user input.
  'lair:browser-chrome-state': INVOKE_APP,
  'lair:browser-chrome-view': INVOKE_APP,
  'lair:browser-chrome-show-window': INVOKE_APP,
  'lair:browser-chrome-disconnect': INVOKE_APP,
  'lair:browser-chrome-stream': SEND_APP,
  'lair:browser-chrome-input': SEND_APP,
  'lair:browser-download-show': INVOKE_APP,
  'lair:browser-share': INVOKE_APP,
  'lair:browser-takeover': INVOKE_APP,
  'lair:browser-keep': INVOKE_APP,
  'lair:browser-dismiss-blocked': INVOKE_APP,
  'lair:browser-allow-blocked': INVOKE_APP,
  'lair:browser-thumb': INVOKE_APP,
  'lair:browser-attach-tab': INVOKE_WINDOW,
  'lair:browser-attach-check': INVOKE_WINDOW,
  'lair:browser-open-external': INVOKE_APP,
  'lair:browser-candidates': INVOKE_APP,
  'lair:browser-zoom': INVOKE_APP,
  'lair:browser-find': INVOKE_APP,
  'lair:browser-find-stop': INVOKE_APP,
  'lair:browser-page-action': INVOKE_APP,
  'lair:browser-print': INVOKE_APP,
  'lair:browser-pdf': INVOKE_APP,
  'lair:browser-permission-answer': INVOKE_APP,
  'lair:browser-site-permissions': INVOKE_APP,
  'lair:browser-site-permission-remove': INVOKE_APP,
  'lair:browser-downloads': INVOKE_APP,
  'lair:browser-download-control': INVOKE_APP,
  'lair:browser-history': INVOKE_APP,
  'lair:browser-history-delete': INVOKE_APP,
  'lair:browser-history-suggest': INVOKE_APP,
  'lair:browser-bookmarks': INVOKE_APP,
  'lair:browser-bookmark-control': INVOKE_APP,
  'lair:browser-vault-list': INVOKE_APP,
  'lair:browser-vault-delete': INVOKE_APP,
  'lair:browser-vault-forget': INVOKE_APP,
  'lair:browser-vault-fill': INVOKE_APP,
  'lair:browser-login-answer': INVOKE_APP,
  'lair:browser-login-states': INVOKE_APP,
  'lair:browser-vault-code': INVOKE_APP,
  'lair:browser-vault-code-cancel': INVOKE_APP,
  'lair:browser-vault-code-remove': INVOKE_APP,
  'lair:browser-vault-code-copy': INVOKE_APP,
  'lair:browser-import-sources': INVOKE_APP,
  'lair:browser-import-pick': INVOKE_APP,
  'lair:browser-import-start': INVOKE_APP,
  'lair:browser-import-cancel': INVOKE_APP,
  'lair:browser-import-delete-file': INVOKE_APP,
  'lair:browser-profile-get': INVOKE_APP,
  'lair:browser-profile-save': INVOKE_APP,
  'lair:browser-profile-remove': INVOKE_APP,
  'lair:browser-profile-fill-preview': INVOKE_APP,
  'lair:browser-profile-fill': INVOKE_APP,
  'lair:ui-theme': INVOKE_APP,
  'lair:set-ui-theme': INVOKE_APP,
  // Read and write custom themes (src/desktop/theme/). Only local windows use these device settings.
  'lair:theme-read': INVOKE_APP,
  'lair:theme-request': INVOKE_APP,
  'lair:theme-export-file': INVOKE_APP,
  'lair:theme-import-file-inspect': INVOKE_APP,
  'lair:theme-import-file': INVOKE_APP,
  'lair:theme-import-file-discard': INVOKE_APP,
  'lair:theme-video-pick': INVOKE_APP,
  // Read and set UI zoom (src/desktop/ui-zoom.ts). Connected mode shares the local window zoom.
  'lair:ui-zoom-get': INVOKE_APP,
  'lair:ui-zoom-set': SEND_APP,
  'lair:close-behavior': INVOKE_APP,
  'lair:set-close-behavior': INVOKE_APP,
  'lair:request': INVOKE_WINDOW,
  'lair:restart': INVOKE_WINDOW,
  'lair:save-draft': INVOKE_WINDOW,
  ...(Object.fromEntries(Object.keys(NOTE_CHANNELS).map(channel => [channel, INVOKE_WINDOW])) as Record<keyof typeof NOTE_CHANNELS, typeof INVOKE_WINDOW>),
  'lair:md-diff': INVOKE_APP,
  'lair:md-code-diff': INVOKE_APP,
  'lair:preview-file': INVOKE_WINDOW,
  'lair:copy-image': INVOKE_WINDOW,
  'lair:copy-capture': INVOKE_WINDOW,
  'lair:save-capture': INVOKE_WINDOW,
  'lair:read-handoff': INVOKE_WINDOW,
  'lair:read-compaction': INVOKE_WINDOW,
  'lair:read-rule-file': INVOKE_WINDOW,
  'lair:write-rule-file': INVOKE_WINDOW,
  'lair:common-rules': INVOKE_WINDOW,
  'lair:memory': INVOKE_WINDOW,
  'lair:common-memory': INVOKE_WINDOW,
  'lair:project-rules': INVOKE_WINDOW,
  'lair:changes': INVOKE_WINDOW,
  'lair:project-files': INVOKE_WINDOW,
  'lair:editors': INVOKE_WINDOW,
  'lair:open-in-editor': INVOKE_WINDOW,
  'lair:read-delegation': INVOKE_WINDOW,
  'lair:read-delivery': INVOKE_WINDOW,
  'lair:search-sessions': INVOKE_WINDOW,
  'lair:build-diagnostics': INVOKE_WINDOW,
  'lair:find-in-session': INVOKE_WINDOW,
  'lair:session-state': INVOKE_WINDOW,
  'lair:session-turns': INVOKE_WINDOW,
  'lair:list-workspace-files': INVOKE_WINDOW,
  'lair:list-folder': INVOKE_WINDOW,
  'lair:watch-workspace': INVOKE_WINDOW,
  'lair:watch-file': INVOKE_WINDOW,
  'lair:list-session-files': INVOKE_WINDOW,
  'lair:remove-unused-files': INVOKE_WINDOW,
  'lair:list-restore-leftovers': INVOKE_WINDOW,
  'lair:remove-restore-leftover': INVOKE_WINDOW,
  'lair:list-file-sessions': INVOKE_WINDOW,
  'lair:open-log-folder': INVOKE_WINDOW,
  'lair:records': INVOKE_APP,
  'lair:records-phase': INVOKE_WINDOW,
  'lair:format-upgrade': INVOKE_WINDOW,
  'lair:copy-text': INVOKE_WINDOW,
  // Connected windows reject choose-folder and choose-engine-binary using the rejection table in src/desktop/ipc-register.ts.
  'lair:choose-folder': INVOKE_LOCAL,
  'lair:choose-folders': INVOKE_WINDOW,
  'lair:app-command-reply': INVOKE_APP,
  'lair:choose-engine-binary': INVOKE_LOCAL,
  'lair:choose-source-files': INVOKE_WINDOW,
  'lair:choose-archive-files': INVOKE_WINDOW,
  'lair:remote-host': INVOKE_WINDOW,
  'lair:remote-connect': INVOKE_WINDOW,
  'lair:remote-guest': INVOKE_WINDOW,
  // The next three use both because connected windows have dedicated handlers for client-side SSH and adding hosts.
  'lair:remote-ssh-connect': INVOKE_WINDOW,
  'lair:remote-ssh': INVOKE_WINDOW,
  'lair:remote-cloudflare': INVOKE_WINDOW,
  ...(Object.fromEntries(Object.keys(BOARD_CHANNELS).map(channel => [channel, INVOKE_WINDOW])) as Record<keyof typeof BOARD_CHANNELS, typeof INVOKE_WINDOW>),
  'lair:board-add-image': INVOKE_WINDOW,
  'lair:board-add-clip': INVOKE_WINDOW,
  'lair:board-record': INVOKE_APP,
  'lair:board-record-status': INVOKE_APP,
  'lair:board-record-stop': INVOKE_APP,
  'lair:board-record-cancel': INVOKE_APP,
  'lair:board-record-system-picker': INVOKE_APP,
  'lair:board-set-thumb': INVOKE_WINDOW,
  'lair:board-attach-image': INVOKE_WINDOW,
  'lair:board-prepare-drag': INVOKE_APP,
  'lair:board-capture-browser': INVOKE_APP,
  'lair:board-pick-browser-area': INVOKE_APP,
  'lair:board-capture-screen': INVOKE_APP,
  'lair:board-list-windows': INVOKE_APP,
  'lair:board-capture-permission': INVOKE_APP,
  'lair:board-open-capture-permission': INVOKE_APP,
  'lair:capture-shortcut-get': INVOKE_APP,
  'lair:capture-shortcut-set': INVOKE_APP,
  'lair:terminal-shells': INVOKE_WINDOW,
  'lair:terminal-create': INVOKE_WINDOW,
  'lair:terminal-command': INVOKE_WINDOW,
  'lair:terminal-kill': INVOKE_WINDOW,
  'lair:terminal-status': INVOKE_WINDOW,
  'lair:terminal-list': INVOKE_WINDOW,
  'lair:open-link': INVOKE_WINDOW,
  'lair:save-file-copy': INVOKE_WINDOW,
  'lair:save-version-copy': INVOKE_WINDOW,
  'lair:export-session': INVOKE_WINDOW,
  'lair:delegation-export': INVOKE_WINDOW,
  'lair:note-export': INVOKE_WINDOW,
  'lair:save-diagnostics': INVOKE_WINDOW,
  'lair:file-media': INVOKE_WINDOW,
  'lair:file-audio-data': INVOKE_WINDOW,
  'lair:choose-files': INVOKE_WINDOW,
  'lair:drop-files': INVOKE_WINDOW,
  'lair:attach-workspace-files': INVOKE_WINDOW,
  'lair:attach-folder-files': INVOKE_WINDOW,
  'lair:attach-text': INVOKE_WINDOW,
  'lair:paste-image': INVOKE_WINDOW,
  'lair:stage-files': INVOKE_WINDOW,
  'lair:browser-attach-image': INVOKE_WINDOW,
  'lair:speech': INVOKE_WINDOW,
  'lair:live': INVOKE_APP,
  'lair:voice': INVOKE_APP,
  'lair:file-thumbnail': INVOKE_WINDOW,
  'lair:file-info': INVOKE_WINDOW,
  'lair:file-canvas': INVOKE_WINDOW,
  'lair:canvas-internet': INVOKE_WINDOW,
  // Only connected windows handle the next two via src/desktop/guest-mode.ts. Local windows reject them because they lack handlers.
  'lair:terminal-copies': INVOKE_WINDOW,
  'lair:screen-connect': SEND_WINDOW,
  // For the lair command and lair:// links, the UI signals readiness once after subscribing to lair:prefill-new and reports when the user sends or discards the draft.
  'lair:cli-ready': SEND_APP,
  'lair:cli-ticket-done': SEND_APP,
  'lair:mcp-link-done': SEND_APP,
  // Command line and link settings are declared here and handled in src/desktop/cli-install.ts.
  'lair:cli-install-status': INVOKE_APP,
  'lair:cli-install': INVOKE_APP,
  'lair:cli-uninstall': INVOKE_APP,
  'lair:link-handler-status': INVOKE_APP,
  'lair:link-handler-set': INVOKE_APP,
} as const satisfies Record<string, { kind: IpcKind; sender: IpcSender; target: IpcTarget }>;

export type IpcChannel = keyof typeof IPC_CHANNELS;
export type IpcInvokeChannel = { [C in IpcChannel]: (typeof IPC_CHANNELS)[C]['kind'] extends 'invoke' ? C : never }[IpcChannel];
export type IpcSendChannel = { [C in IpcChannel]: (typeof IPC_CHANNELS)[C]['kind'] extends 'send' ? C : never }[IpcChannel];

// Keep outgoing events separate. The renderer receives only main process events, so it needs no sender check.
// send uses webContents.send and port transfers a MessagePort via webContents.postMessage.
export const IPC_EVENTS = {
  'lair:error': { via: 'send' },
  'lair:prepare-close': { via: 'send' },
  'lair:flush-drafts': { via: 'send' },
  'lair:git-changed': { via: 'send' },
  'lair:open-target': { via: 'send' },
  // Commands and links prefill the composer (PrefillNew in src/shared/cli-bridge.ts) only after the renderer sends lair:cli-ready.
  'lair:prefill-new': { via: 'send' },
  // lair://mcp/add prefills the MCP server dialog (McpAddLink in src/shared/cli-bridge.ts) using the same readiness queue. The main process saves nothing.
  'lair:mcp-add-link': { via: 'send' },
  'lair:attention': { via: 'send' },
  'lair:window-state': { via: 'send' },
  // In-window switch progress { targetId, phase: 'connecting' | 'loading' | 'failed', message? }. While the prior page remains visible, the badge shows only connecting or failed.
  'lair:window-switch-state': { via: 'send' },
  // Coalesce changes to connection status, pending counts and registered computers into one signal to all work windows. The UI requests the list again.
  'lair:computers-changed': { via: 'send' },
  // Folder TransferProgress goes only to the originating window (src/desktop/transfer/ipc.ts).
  'lair:transfer-progress': { via: 'send' },
  'lair:canvas-blocked': { via: 'send' },
  // All work windows receive Chrome extension connection and tab changes. Only the stream owner receives frames, stop signals, AI pointer updates and active tab switches from Chrome.
  'lair:browser-chrome-changed': { via: 'send' },
  'lair:browser-chrome-frame': { via: 'send' },
  'lair:browser-chrome-stalled': { via: 'send' },
  'lair:browser-chrome-pointer': { via: 'send' },
  'lair:browser-chrome-activated': { via: 'send' },
  'lair:update-changed': { via: 'send' },
  // The old app is about to quit for an update restart. Show a full-window restart overlay.
  'lair:update-restarting': { via: 'send' },
  'lair:records-phase': { via: 'send' },
  'lair:format-upgrade': { via: 'send' },
  'lair:show-imported-folders': { via: 'send' },
  'lair:show-diagnostics': { via: 'send' },
  'lair:command': { via: 'send' },
  'lair:app-command': { via: 'send' },
  // Screen command callId nearing its reply deadline. End catch-up and retry waits for that command immediately.
  'lair:app-command-hurry': { via: 'send' },
  'lair:find': { via: 'send' },
  'lair:remote-connection': { via: 'send' },
  'lair:remote-ssh-state': { via: 'send' },
  'lair:remote-cloudflare-state': { via: 'send' },
  'lair:changed': { via: 'send' },
  'lair:remote-event': { via: 'send' },
  'lair:boards-changed': { via: 'send' },
  'lair:draft-changed': { via: 'send' },
  'lair:notes-changed': { via: 'send' },
  'lair:speech-status': { via: 'send' },
  // Partial dictation { id, text } with cumulative text goes only to the renderer that requested lair:speech transcribe with partial: true.
  'lair:speech-partial': { via: 'send' },
  'lair:live-event': { via: 'send' },
  'lair:remote-status': { via: 'send' },
  'lair:file-changed': { via: 'send' },
  'lair:workspace-changed': { via: 'send' },
  'lair:browser-relayout': { via: 'send' },
  'lair:browser-surface': { via: 'send' },
  'lair:browser-tab': { via: 'send' },
  'lair:browser-pick-toggle': { via: 'send' },
  'lair:browser-reopen-shortcut': { via: 'send' },
  'lair:browser-bookmark-shortcut': { via: 'send' },
  'lair:browser-tidied': { via: 'send' },
  'lair:browser-pick-end': { via: 'send' },
  'lair:browser-area': { via: 'send' },
  'lair:browser-pick': { via: 'send' },
  // User selection in a mockup tab (data-lair-choice) and the ID of the conversation that owns the tab
  'lair:browser-choice': { via: 'send' },
  'lair:browser-detected': { via: 'send' },
  'lair:browser-found': { via: 'send' },
  'lair:browser-downloads-changed': { via: 'send' },
  'lair:browser-import-progress': { via: 'send' },
  'lair:browser-history-changed': { via: 'send' },
  'lair:browser-bookmarks-changed': { via: 'send' },
  'lair:browser-login': { via: 'send' },
  'lair:browser-find-shortcut': { via: 'send' },
  'lair:browser-focus-address': { via: 'send' },
  'lair:browser-tab-key': { via: 'send' },
  'lair:browser-page-menu': { via: 'send' },
  'lair:terminal-reset': { via: 'send' },
  'lair:ui-theme': { via: 'send' },
  'lair:ui-zoom': { via: 'send' },
  'lair:theme-custom': { via: 'send' },
  'lair:keybindings-changed': { via: 'send' },
  'lair:overlay-start': { via: 'send' },
  'lair:dialog-start': { via: 'send' },
  'lair:popup-window': { via: 'send' },
  'lair:terminal-port': { via: 'port' },
  'lair:screen-port': { via: 'port' },
  'lair:screen-frames-port': { via: 'port' },
} as const satisfies Record<string, { via: 'send' | 'port' }>;

export type IpcEventChannel = keyof typeof IPC_EVENTS;

/** Browser library event channels relayed by the connected computer to web and desktop guests. Desktop guest-events and the web bridge share this list. */
export const REMOTE_LIBRARY_EVENT_CHANNELS: readonly IpcEventChannel[] = ['lair:browser-downloads-changed', 'lair:browser-history-changed', 'lair:browser-bookmarks-changed', 'lair:browser-detected'];
