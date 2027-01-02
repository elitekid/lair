// AI app action coverage data. scripts/build-app-actions.mjs and the backend interpret these verdicts.
// Adding a window channel to IPC_CHANNELS without a verdict here fails type checking.
import type { IpcChannel } from './ipc-channels';
import type { DoorActionName, RemoteRequestChannel } from './remote-channels';
import type { HISTORY_CHANNELS } from './requests/history-actions';
import type { APP_SETTING_CHANNELS } from './requests/app-setting-actions';

// open = available through an app action, shell = equivalent shell or file tool, closed = no app action yet,
// internal = UI and window plumbing such as readiness signals, replies and window controls.
// screen.work-progress lists progress and images per request and expands or collapses row details.
// account-credit-use and account-reset-credit are open with cards based on approval mode.
// LOCAL_MODEL_ACTIONS in engine-release-data.ts stay open. When LOCAL_MODELS_PUBLIC is false, the catalog omits them and the backend returns engine-hidden.
// local-model-connect registers a local model server as an account and makes it primary for the chat, subject to approval mode. Key, login and deletion actions under account-* stay closed.
// Targets per primary engine use existing policy reads and writes without additional IPC.
// role-policy-read reads scoped delegation policies without a card. Pass its revision as expectedRevision to set-role-policy.
// new-chat-default-read reads new chat defaults without a card.
// auto-compact-read reads global, project and chat thresholds without a card. set-auto-compact-override changes one project or chat layer. Its mode-dependent card shows the layer and old/new values (inherit, engine default or a number).
// set-default-account changes an engine's default account for new chats subject to approval mode. set-new-chat-default always shows a card when account is present.
// app.remote-enable (lair:remote-enable) follows approval mode. AI_APP_REMOTE_ONLY_IF in request-gate.ts blocks remote callers. Use remote-pairing-code, remote-device-full and remote-screen-on for pairing, elevation and screen sharing.
// local-model-scan lists running local model servers and model names without a card.
// local-server-state reads the app's own local models without a card. local-server-run downloads, starts or stops one and follows approval mode.
// system-resources reads local CPU, memory, GPU and disk usage plus breakdowns by chat, delegation and local model without a card.
// system-resources-cleanup ends leftover processes from finished chats and local-model-unload unloads Ollama models. Both follow approval mode.
// browser-origins reads or removes allowed sites and remembered actions. Browser risk settings use the chat approval mode route.
// mcp-save (including login settings), mcp-login and secret-store (MCP OAuth client secret only) follow approval mode. mcp-login-finish is open and masks the return URL.
// AI setup and repair buttons for MCP and skills only prefill a new chat. The AI uses mcp-save, mcp-get, mcp-set-enabled, mcp-delete, mcp-test, app.mcp-secret-set and mcp-login (card) directly.
// migrate-undo-run follows approval mode and cannot be planned. migrate-undo-preview is read-only.
// migrate-rules-scan finds candidates and migrate-rules-preview shows file text before and after changes. Both are reads. migrate-rules-apply is open with approval handled by the write step.
// migrate-memory-scan finds memory files from other tools and migrate-memory-paste splits pasted text. Both reads disclose that candidates go to the chat's model provider.
// migrate-memory-apply follows approval mode. Its card shows each scope, source and full text to save. Only users can copy the paste prompt in the UI.
// Archive reads (migrate-archive-sources, conversations, read) disclose that text goes to the chat's engine provider. Import, resume, stop and migrate-archive-delete follow approval mode.
// The deletion card shows imported filenames, chat counts and irreversibility. Only users can open lair:choose-archive-files.
// Permission grants use narrowly scoped app actions. Secret inputs still need shared summary and log redaction.
// Path arguments replace file pickers and save dialogs.
// local-handoff-draft reads the failure record and local connection to draft a retry in a new local chat after input overflow. It needs no card and sends or changes nothing.
// set-session-approval accepts full only after initial user consent, otherwise returning closed. The caller's approval mode controls cards. The backend checks restrictions per argument.
// app.restart and update-apply schedule work in memory after all requests finish. restart-cancel cancels it. app.records-restore uses the same scheduling mechanism.
export type AiVerdict = 'open' | 'shell' | 'closed' | 'internal';

export const IPC_AI = {
  'lair:transfer-peers': 'open', // transferKinds in history.list-computers
  'lair:transfer-start': 'open', // request.transfer-notes-inspect / transfer-boards-inspect / transfer-sessions-inspect / transfer-pane-sets-inspect / transfer-folder-inspect / transfer-skills-inspect / transfer-mcp-inspect / transfer-themes-inspect
  // MCP bundles carry definitions only. They arrive disabled with blank environment and header values. As with mcp-secret-set, only users enter values to keep remote secrets out of chat history and tool results.
  'lair:transfer-apply': 'open', // request.transfer-notes / transfer-boards / transfer-sessions / transfer-pane-sets / transfer-folder / transfer-skills / transfer-mcp / transfer-themes
  'lair:transfer-retarget': 'open', // request.transfer-folder-retarget previews a different destination without resending (read-only). request.transfer-preview pages through items and request.transfer-candidates lists import candidates.
  'lair:transfer-cancel': 'open', // request.transfer-cancel cancels copying before insertion (mutation). Window close cleanup (cancelOwner) stays internal.
  'lair:transfer-undo': 'open', // request.transfer-undo-copy (always confirm)
  'lair:settings-compare-peers': 'open', // settingsCompare in history.list-computers
  'lair:settings-compare': 'open', // request.settings-compare
  'lair:settings-apply': 'open', // request.settings-apply-from (always confirm)
  // Readiness signals, replies, window controls and capture overlays are internal renderer/main process protocols.
  'lair:first-paint': 'internal',
  'lair:renderer-ready': 'internal',
  'lair:startup-stall': 'internal',
  'lair:overlay-ready': 'internal',
  'lair:overlay-done': 'internal',
  'lair:overlay-cancel': 'internal',
  'lair:overlay-busy': 'internal',
  'lair:record-retry': 'internal',
  'lair:overlay-fail': 'internal',
  'lair:screen-capture': 'internal',
  // lair:screen-frames-port sends the secure desktop frame port from main to the capture window. This internal IPC_EVENTS notification falls outside the table.
  'lair:ui-language-get': 'internal',
  'lair:ui-zoom-get': 'internal', // AI zoom controls use zoom-in, zoom-out, zoom-reset and ui-zoom.
  'lair:ui-zoom-set': 'internal',
  'lair:storage-dump': 'internal', // One-time copy of saved UI settings for the target session's first page.
  'lair:storage-seed': 'internal',
  'lair:pane-sets-legacy': 'internal', // The connected window imports legacy pane sets from the default session into the backend once. The AI uses screen.pane-set-*.
  'lair:close-window': 'internal',
  'lair:window-switch-target': 'internal', // Separate screen commands switch computers and open windows (screen.switch-computer and open-computer-window).
  'lair:window-open-target': 'internal',
  'lair:computers': 'internal', // Computer pill list. The AI reads it via history.list-computers.
  'lair:computer-disconnect': 'internal', // Users disconnect from the list. screen.disconnect-computer shows a change card and the same IPC rejects it if a window is viewing that computer.
  'lair:computer-sessions': 'internal', // Send dialog list. The AI uses bridge.searchSessions {computer}.
  'lair:computer-send': 'internal', // Send dialog submission. The AI uses request.send {computer}.
  'lair:computer-resources': 'internal', // Window header resource data for another computer. The AI calls request.system-resources from a chat on that computer.
  'lair:window-buttons-hidden': 'internal', // The UI signals overlay state changes automatically. The AI uses screen commands such as image-viewer-open.
  'lair:window-layout-saved': 'internal', // The UI records window restoration automatically after saving the initial layout.
  'lair:window-control': 'internal', // Custom Windows title bar controls replace native buttons. close-window remains user-only.
  'lair:quit-app': 'internal',
  'lair:run-menu-command': 'internal',
  'lair:close-ready': 'internal',
  // browser_list exposes only tabs selected by the user in the extension. Appending to the composer is open.
  // Read the draft and revision with history.session-state and save appended text with history.save-draft.
  // Use app.browser-attach-image and attach-text for attachments. Users select pages in the browser.
  // The AI finds forwarded tabs with browser_list and uses browser_read and browser_evaluate without new window IPC.
  'lair:browser-show': 'internal',
  // The renderer signals panel activity changes to main automatically. lair:browser-focus-address requests address bar focus from a focused page. This internal main-to-renderer IPC_EVENTS notification falls outside the table.
  // The AI uses browser_navigate, screen.browser-zoom and browser_resize.
  'lair:browser-panel-active': 'internal',
  'lair:remote-status-shown': 'internal',
  'lair:board-capture-target': 'internal',
  'lair:board-start-drag': 'internal',
  'lair:board-prepare-drag': 'internal',
  'lair:terminal-connect': 'internal',
  'lair:app-command-reply': 'internal',
  'lair:browser-window-state': 'internal',
  'lair:browser-window-request': 'internal',
  'lair:browser-window-ready': 'internal',
  'lair:browser-window-give-back': 'internal',
  'lair:browser-window-front': 'internal',
  'lair:browser-window-to-primary': 'internal',
  'lair:browser-cover': 'internal',
  'lair:browser-width': 'internal',
  'lair:browser-area': 'internal',
  'lair:dialog-size': 'internal',
  'lair:dialog-answer': 'internal',
  'lair:popup-window-act': 'internal',
  'lair:browser-storage-mode': 'open', // app.browser-storage-mode reads or switches storage modes.
  'lair:records-phase': 'internal',
  'lair:format-upgrade': 'internal', // Step shown on the start screen while records are updated.
  'lair:watch-workspace': 'internal',
  'lair:watch-file': 'internal',
  'lair:screen-connect': 'internal',
  'lair:terminal-copies': 'internal',
  'lair:file-thumbnail': 'internal',
  'lair:file-info': 'shell', // Result cards display file type and size. The shell provides file sizes, as with remote:file-info.
  'lair:file-media': 'internal',
  'lair:file-audio-data': 'internal',
  'lair:file-canvas': 'internal',
  'lair:canvas-internet': 'open', // screen.canvas-internet-off only disables access. Only users can enable it.

  'lair:provider-key-status': 'open', // app.provider-key-status reports storage availability and method without values or keys.
  'lair:provider-key-set': 'open', // app.provider-key-set
  'lair:provider-key-clear': 'open', // app.provider-key-clear never reads or enters secrets. Removal is hard to undo and requires confirmation under the approval policy.
  'lair:mcp-secret-status': 'open', // app.mcp-secret-status reports storage availability and method without values or keys.
  'lair:mcp-secret-set': 'open', // app.mcp-secret-set
  'lair:mcp-secret-clear': 'open', // app.mcp-secret-clear never reads or enters values and requires confirmation under the approval policy.
  // Sidebar and notification restarts use the existing apply action. Dismissing notifications and expanding release notes affect only that view.
  'lair:update-status': 'open', // app.update-status reads state. update-check checks, update-download downloads and update-apply schedules installation.
  'lair:update-check': 'open', // app.update-check checks for updates and discards mismatched downloads. app.update-apply schedules installation.
  'lair:update-download': 'open', // app.update-download starts the download. Monitor with update-status and schedule installation with app.update-apply.
  'lair:update-cancel': 'open', // app.update-cancel cancels active checks, downloads and checks deferred by a lock.
  'lair:update-auto': 'open', // screen.update-auto-check configures automatic checks. app.update-download downloads and app.update-apply schedules installation.
  'lair:update-open-folder': 'shell', // The AI opens the folder via the shell on the execution host.
  'lair:update-apply': 'open', // app.update-apply on this computer.
  'lair:remote-host': 'open', // app.remote-pairing-code·remote-device-full·remote-screen-on
  'lair:remote-connect': 'open', // app.remote-connect
  'lair:remote-guest': 'open', // state and hosts map to history.list-computers, use-local and switch to screen.switch-computer, forget to app.remote-host-forget, reconnect, update-address and reregister to app.remote-*. Browse and pick collect internal selection evidence. Subsequent actions accept paths directly.
  'lair:remote-ssh-connect': 'open', // app.remote-ssh-connect · app.remote-ssh-register
  'lair:remote-ssh': 'open', // Use app.remote-ssh-status, remote-ssh-enable, remote-ssh-allow-network, remote-ssh-keys, remote-ssh-key-add and remote-ssh-key-remove. OS prompts, account passwords and private keys stay with the user and out of results. install-client requires the UI. my-public-key maps to app.remote-ssh-key-create (always confirm) or app.remote-ssh-public-key for existing keys.
  'lair:remote-cloudflare': 'open', // app.remote-cloudflare-*
  'lair:choose-folder': 'shell', // The AI finds paths via the shell and passes them directly to actions. AI requests skip picker evidence checks.
  'lair:choose-folders': 'shell', // AI requests can supply paths directly.
  'lair:choose-engine-binary': 'open', // Engine requests (engine-actions) accept executable paths; local-server-run add accepts a model file path.
  'lair:choose-source-files': 'shell', // The AI finds paths via the shell and passes them directly to actions.
  'lair:choose-archive-files': 'open', // request.migrate-archive-import accepts a path.
  'lair:choose-files': 'open', // Use bridge.attachFolderFiles or attachWorkspaceFiles.
  'lair:drop-files': 'internal', // Quick previews also use bridge.attach* and history.save-draft. Boards use board-add-image and board-add-text.
  'lair:paste-image': 'internal', // User paste handling. The AI uses bridge.attach*.
  'lair:stage-files': 'internal', // User input for staging messages to multiple chats.
  'lair:browser-attach-image': 'open', // app.browser-attach-image
  'lair:browser-attach-tab': 'open', // app.browser-attach-tab
  'lair:browser-attach-check': 'open', // app.browser-attach-check
  'lair:board-attach-image': 'open', // boards.board-attach adds a board image to a chat.
  'lair:board-add-image': 'open', // app.board-add-image creates an image card from a local PNG path.
  // Users grant screen capture and recording permissions in system settings. The AI leaves permission dialogs to them.
  'lair:board-add-clip': 'internal', // The UI uploads web recordings. The AI uses app.board-record.
  'lair:board-record': 'open', // app.board-record starts video recording subject to approval mode.
  'lair:board-record-status': 'open', // Read recording from app.capture-state.
  'lair:board-record-stop': 'open', // app.board-record-stop stops recording and waits for the card to be saved.
  'lair:board-record-cancel': 'open', // app.board-record-cancel cancels recording or a pending save.
  'lair:board-record-system-picker': 'open', // Read systemPicker from app.capture-state (true on Wayland).
  'lair:board-set-thumb': 'internal', // Saves thumbnails generated by the UI.
  'lair:board-capture-browser': 'open', // Use boardId in browser_screenshot.
  'lair:board-pick-browser-area': 'open', // Use boardId in browser_screenshot or area in app.board-capture-screen for a region.
  'lair:board-capture-screen': 'open', // app.board-capture-screen captures a screen, window or region as an image card.
  'lair:board-list-windows': 'open', // app.board-list-windows lists windows without thumbnails.
  'lair:board-capture-permission': 'open', // Read permission from app.capture-state.
  'lair:board-open-capture-permission': 'open', // app.board-open-capture-permission opens macOS permission settings. Users grant access.
  // Only users can share browser logins across all projects because this expands login scope.
  'lair:browser-set-storage-mode': 'open', // app.browser-storage-mode
  'lair:capture-shortcut-get': 'open', // app.capture-shortcut-get reads the setting.
  'lair:capture-shortcut-set': 'open', // app.capture-shortcut-set writes the setting (change card).
  // destination replaces the save dialog. Versions, captures and export formats depend on the app DB and cannot be reproduced in the shell. Finalization uses the UI flow's function and never overwrites files.
  'lair:save-capture': 'open', // app.save-capture
  'lair:copy-capture': 'open', // app.copy-capture copies a capture from the app DB to the clipboard.
  'lair:copy-image': 'shell', // Copy image files via the shell (macOS osascript, Windows PowerShell, Linux wl-copy or xclip).
  'lair:save-file-copy': 'open', // app.save-file-copy
  'lair:save-version-copy': 'open', // app.save-version-copy
  'lair:export-session': 'open', // app.export-session
  'lair:note-export': 'open', // app.note-export
  'lair:delegation-export': 'open', // app.delegation-export
  'lair:save-diagnostics': 'open', // app.save-diagnostics
  'lair:open-link': 'shell', // The AI opens URLs via the execution host's shell. Links in a remote connection window open on that window's computer.
  'lair:speech': 'open', // screen.dictation-* settings, dictation-record and dictation-microphone-test; app.dictation-model-* and app.dictation-settings manage local models, WAV tests and text cleanup. Only the OS microphone permission is the user's.
  'lair:live': 'open', // screen.live-voice-use (paid, confirmed), live-voice-key-delete and voice-chat-settings mode basic. The user types the key; AI results never carry it.
  'lair:voice': 'open', // screen.read-voice-*, speech-server-check and speech-server-use (the card shows the address) and voice-state. The user types the key; it stays with its server.
  'lair:browser-continue-certificate': 'open', // app.browser-continue-certificate
  'lair:browser-answer-dialog': 'open', // browser_dialog answers prompts in AI tabs. Users answer prompts in their own tabs.
  'lair:browser-open-external': 'shell', // As with open-link, the AI opens URLs via the shell.
  'lair:browser-pick': 'internal', // Users point out elements to the AI, which uses refs from browser_read.
  // lair:browser-choice forwards user mockup choices from main to the renderer via IPC_EVENTS outside this table. It is closed because the AI cannot answer its own questions. Submission uses respond-approval.

  // Open channels include lair:request, memory, rules, changes, project-files, 5 bridge channels, 5 note channels and 13 board channels.
  // Script task requests follow REQUEST_POLICY with a read override for task-action-get.
  // Monitoring requests (task-wait-answer, task-export, task-import and task-webhook-info) also use lair:request.
  // set-file-favorite and file-favorites are open.
  // file-favorite-seen is closed because only a user opening the file updates it.
  'lair:request': 'open', // Pass the card title (requestTitle) to request.send and the first message of request.create-session.
  'lair:memory': 'open',
  'lair:common-memory': 'open',
  'lair:common-rules': 'open', // Scoped blocks, file linking, editing, deduplication and per-engine instruction previews.
  'lair:project-rules': 'open',
  'lair:changes': 'open',
  'lair:project-files': 'open',
  'lair:attach-workspace-files': 'open',
  'lair:attach-folder-files': 'open',
  'lair:attach-text': 'open',
  'lair:search-sessions': 'open',
  'lair:session-turns': 'open',
  'lair:notes-list': 'open',
  'lair:note-read': 'open',
  'lair:notes-search': 'open',
  'lair:note-save': 'open',
  'lair:note-delete': 'open',
  'lair:boards-list': 'open',
  'lair:board-read': 'open',
  'lair:board-create': 'open',
  'lair:board-rename': 'open',
  'lair:board-duplicate': 'open',
  'lair:board-delete': 'open',
  'lair:board-add-text': 'open',
  'lair:board-move': 'open',
  'lair:board-save-text': 'open',
  'lair:board-delete-cards': 'open',
  'lair:board-restore-cards': 'open',
  'lair:board-transfer': 'open',
  'lair:board-attach': 'open', // Dragging and pasting image and video cards use the same attachment request.
  'lair:board-clip-frames': 'open',

  // Shell and file tools can read, preview and list files.
  'lair:md-diff': 'internal',
  'lair:md-code-diff': 'internal',
  'lair:preview-file': 'shell',
  'lair:list-workspace-files': 'shell',
  'lair:list-folder': 'shell',
  'lair:list-session-files': 'open', // history.list-session-files reads attachment and result relationships stored only in the app DB.
  'lair:list-file-sessions': 'open', // history.list-file-sessions finds chats that created a file using app-only DB records.
  'lair:read-rule-file': 'shell',
  'lair:write-rule-file': 'shell',
  'lair:editors': 'shell',
  'lair:open-in-editor': 'shell', // Launch external editors via the shell (code -g, open -a, xdg-open). Use screen.open-file inside Lair.
  'lair:open-log-folder': 'shell',
  'lair:build-diagnostics': 'open', // app.build-diagnostics reads live app state unavailable to the shell and supports continuation reads.
  'lair:copy-text': 'shell', // Use macOS pbcopy, Windows Set-Clipboard or Linux wl-copy/xclip. The AI informs the user if the tool is missing.

  // Drafts, chat history, legacy records, UI settings and the browser panel.
  'lair:save-draft': 'open', // history.save-draft saves without sending (change card).
  'lair:restart': 'open', // app.restart on this computer.
  'lair:read-handoff': 'open', // history.read-handoff
  'lair:read-compaction': 'open', // history.read-compaction
  'lair:read-delegation': 'open', // history.read-delegation
  'lair:read-delivery': 'open', // history.read-delivery
  'lair:find-in-session': 'open', // history.find-in-session
  'lair:session-state': 'open', // history.session-state returns a limited summary.
  'lair:records': 'open', // Partial access via app.records-backup, records-import-inspect and records-import (APP_AI_ONLY_AI, always confirm imports). app.records-restore schedules restoration.
  'lair:remove-unused-files': 'open', // history.remove-unused-files (irreversible).
  'lair:list-restore-leftovers': 'open', // app.list-restore-leftovers
  'lair:remove-restore-leftover': 'open', // app.remove-restore-leftover (irreversible).
  'lair:browser-tabs': 'open', // screen.browser-tabs lists user tabs with origins only for unshared tabs.
  'lair:browser-chrome-state': 'open', // browser_list shows Chrome extension status and attached tabs. browser_open with target 'chrome' reports missing connections.
  'lair:browser-chrome-view': 'internal', // Chrome tab video stream in the browser panel. The AI uses browser_screenshot.
  'lair:browser-chrome-disconnect': 'internal', // Users disconnect or close Chrome tabs from the menu. Only users can unshare attached tabs (RT.userTabNoClose). The AI can close Lair-created tabs via browser_close.
  'lair:browser-chrome-show-window': 'internal', // Chrome tab menu and view recovery button. browser_handoff brings the tab and window forward when the user needs to take over.
  'lair:browser-chrome-stream': 'internal', // Stream frame acknowledgments and pause signals.
  'lair:browser-chrome-input': 'open', // Users signal completion after browser_handoff and interact directly with Chrome tabs. AI equivalents include browser_click, type, press, scroll, hover, browser_drag (same input.mouse route), browser_fill and browser_upload when the extension supports page.upload.
  'lair:browser-console': 'open', // browser_console works on owned or shared tabs. Only users can share their tabs.
  'lair:browser-download-cancel': 'open', // Use cancel in browser_downloads.
  'lair:browser-download-show': 'shell', // Get paths via screen.browser-tabs or browser_downloads and reveal via the shell (open -R, explorer /select, xdg-open).
  'lair:browser-devtools': 'open', // devtools in browser_console applies only to owned or shared tabs, independently of CDP permission.
  'lair:browser-share': 'open', // app.browser-share
  'lair:browser-takeover': 'open', // app.browser-takeover
  'lair:browser-keep': 'open', // screen.browser-keep toggles retention of AI tabs after a request, like pinning.
  'lair:browser-dismiss-blocked': 'internal', // Users dismiss blocked navigation notices. The AI learns of blocks from tab details or navigation results.
  'lair:browser-allow-blocked': 'open', // app.browser-allow-blocked
  'lair:browser-thumb': 'internal', // Internal chat chip thumbnails are requested only when visible.
  'lair:browser-candidates': 'open', // Use candidates in browser_list.
  'lair:browser-clear-data': 'open', // screen.browser-clear-data irreversibly clears the entire project partition, including user tab logins. The change card explains this.
  'lair:ui-language-set': 'open', // screen.set-ui-language uses the settings UI's language save flow.
  // screen.keybindings and screen.keybinding-set validate and apply settings directly in the connected UI. lair:keybindings-changed is an internal IPC_EVENTS notification outside this table.
  'lair:keybindings-get': 'open',
  'lair:keybindings-set': 'open',
  'lair:ui-theme': 'open', // app.ui-theme reads the theme.
  'lair:set-ui-theme': 'open', // Use screen.theme-* and screen.set-conv-color-display.
  'lair:theme-read': 'open', // screen.theme-read reads theme settings including motion.speed.
  'lair:theme-request': 'open', // Theme writes use screen.theme-set, theme-scene, theme-background, theme-target-background, theme-icons, theme-undo, theme-reset, theme-create, theme-switch, theme-rename and theme-delete. Images use assetId from app.theme-asset-stage.
  'lair:theme-export-file': 'open', // app.theme-export-file
  'lair:theme-import-file-inspect': 'open', // app.theme-import-file-inspect
  'lair:theme-import-file': 'open', // app.theme-import-file
  'lair:theme-import-file-discard': 'internal',
  'lair:theme-video-pick': 'open', // For window background videos, stage .mp4 or .webm via app.theme-asset-stage and pass assetId to screen.theme-background with scope window and media video.
  'lair:close-behavior': 'open', // app.close-behavior reads the setting.
  'lair:set-close-behavior': 'open', // app.set-close-behavior shows a change card.

  // User browser tabs and input to visible terminals.
  'lair:browser-open': 'open', // screen.browser-open opens a user tab (change card).
  'lair:browser-navigate': 'open', // screen.browser-navigate targets user tabs and AI tabs opened by the calling chat.
  'lair:browser-nav-history': 'open', // screen.browser-nav-history reads user tab back/forward entries (origins only for unshared tabs). Jump via screen.browser-navigate with action history and offset.
  'lair:browser-close': 'open', // screen.browser-close closes user tabs and AI tabs opened by the calling chat.
  'lair:browser-pin': 'open', // screen.browser-pin pins or unpins user tabs and the calling chat's AI tabs at the front.
  'lair:browser-mute': 'open', // screen.browser-mute mutes or unmutes user tabs.
  'lair:browser-move': 'open', // screen.browser-move reorders user tabs and the calling chat's AI tabs.
  'lair:browser-duplicate': 'open', // screen.browser-duplicate duplicates user tabs and the calling chat's AI tabs.
  'lair:browser-reopen': 'open', // screen.browser-reopen restores the last closed user tab.
  'lair:browser-zoom': 'open', // screen.browser-zoom adjusts user tab zoom, an easily reversible per-tab setting.
  'lair:browser-find': 'open', // screen.browser-find searches the visible tab unless AI actions are running there.
  'lair:browser-find-stop': 'open', // Companion route to stop screen.browser-find.
  'lair:browser-site-permissions': 'open', // Lists remembered site device permissions.
  'lair:browser-downloads': 'open', // screen.browser-downloads lists user downloads.
  'lair:browser-history': 'open', // screen.browser-history reads full entries for the calling chat and origins for all others.
  'lair:browser-history-delete': 'open', // screen.browser-history-delete deletes by id or time range and actor.
  'lair:browser-history-suggest': 'open', // User address bar suggestions. screen.browser-history provides the same data.
  'lair:browser-bookmarks': 'open', // screen.browser-bookmarks reads project bookmarks.
  'lair:browser-bookmark-control': 'open', // screen.browser-bookmark-control adds, edits or removes bookmarks.
  'lair:browser-download-control': 'open', // screen.browser-download-control pauses, resumes, cancels or deletes downloads. Use the shell for show as with lair:browser-download-show.
  'lair:browser-page-action': 'internal', // Page context menu. The AI uses browser tools.
  'lair:browser-print': 'open', // app.browser-print prints silently to the default printer. Paper use requires confirmation under the approval policy.
  'lair:browser-pdf': 'open', // app.browser-pdf accepts a destination path in place of a save dialog.
  'lair:browser-permission-answer': 'open', // app.browser-permission-answer
  'lair:browser-site-permission-remove': 'open', // screen.browser-site-permission-forget removes one remembered device permission so the site must ask the user again.
  'lair:browser-vault-list': 'open', // app.browser-vault-list
  'lair:browser-vault-delete': 'open', // app.browser-vault-delete
  'lair:browser-vault-forget': 'open', // screen.browser-vault-forget removes one never-save origin. The next login prompts again and the user decides whether to save.
  'lair:browser-vault-fill': 'open', // browser_fill_login also serves Chrome extension tabs via the chat's default storage vault (chrome/login.ts).
  'lair:browser-login-answer': 'open', // app.browser-login-answer
  'lair:browser-login-states': 'open', // app.browser-login-states
  'lair:browser-vault-code': 'open', // app.browser-vault-code
  'lair:browser-vault-code-cancel': 'internal', // Handles closing the user's code enrollment dialog. app.browser-vault-code handles enrollment.
  'lair:browser-vault-code-remove': 'open', // app.browser-vault-code-remove
  'lair:browser-vault-code-copy': 'closed', // User-only because this copies a saved two-factor code in plain text to the OS clipboard.
  'lair:browser-import-sources': 'open', // app.browser-import-sources
  'lair:browser-import-pick': 'open', // app.browser-import-pick
  'lair:browser-import-start': 'open', // app.browser-import-start
  'lair:browser-import-cancel': 'open', // app.browser-import-cancel
  'lair:browser-import-delete-file': 'open', // app.browser-import-delete-file
  'lair:browser-profile-get': 'open', // app.browser-profile-get
  'lair:browser-profile-save': 'open', // app.browser-profile-save
  'lair:browser-profile-remove': 'open', // app.browser-profile-remove
  'lair:browser-profile-fill-preview': 'open', // app.browser-profile-fill-preview
  'lair:browser-profile-fill': 'open', // app.browser-profile-fill
  'lair:terminal-shells': 'open', // Shell list in screen.screen-settings.
  'lair:terminal-create': 'open', // screen.terminal-create
  'lair:terminal-command': 'internal', // terminal-input uses this only to rewrite PowerShell .ps1 references to .cmd without execution.
  'lair:terminal-kill': 'open', // screen.terminal-close
  'lair:terminal-status': 'open', // screen.terminal-list includes status.
  'lair:terminal-list': 'open', // screen.terminal-list
  // lair commands and lair:// links. lair:prefill-new is an internal UI notification in IPC_EVENTS outside this table.
  'lair:cli-ready': 'internal', // Signals that the UI has subscribed to prefill events.
  'lair:mcp-link-done': 'internal', // Clears the main process buffer after the UI handles a lair://mcp/add link. Internal like lair:cli-ready.
  'lair:cli-ticket-done': 'internal', // Reports send or discard to the waiting command. The AI uses request.create-session and request.send.
  'lair:cli-install-status': 'shell', // Check command installation (~/.local/bin/lair link and PATH) via the shell.
  'lair:cli-install': 'shell', // The shell can install the command by creating a link and PATH entry.
  'lair:cli-uninstall': 'shell', // The shell can undo installation by removing just that link and PATH entry.
  'lair:link-handler-status': 'shell', // Query the OS via the shell for the current lair:// handler.
  'lair:link-handler-set': 'open', // app.link-handler-set changes an OS setting without granting device access. Replacing another app's handler requires confirmation under the approval policy.
} as const satisfies Record<IpcChannel, AiVerdict>;

// AI-only history verdicts cover exactly HISTORY_CHANNELS outside IpcChannel. The generator validates them together with IPC_AI.
export const HISTORY_AI_ONLY_AI = {
  'lair:list-projects': 'open', // history.list-projects reads project IDs, names and paths for set-session-project destinations.
  'lair:list-tags': 'open', // history.list-tags reads chat tag IDs, colors and names for update-tag and set-session-tag (tagId).
  'lair:list-project-groups': 'open', // history.list-project-groups reads group and saved filter IDs, names and membership for actions such as set-project-group.
  'lair:list-attention': 'open', // history.list-attention lists pending items across chats, including approvalId and attemptId for pending approvals but omitting full commands.
  'lair:list-schedules': 'open', // history.list-schedules lists schedule summaries.
  'lair:read-turn': 'open', // history.read-turn reads original user messages and replies to check facts missing from a fresh start summary.
  'lair:read-schedule': 'open', // history.read-schedule reads one schedule's prompt, run history and recurrence state.
  'lair:list-effects': 'open', // history.list-effects reads actors, actions and outcomes stored only in the app DB.
  'lair:list-worktrees': 'open', // history.list-worktrees reads preparation stages, failures and linked chats for worktrees and isolated copies.
  'lair:list-chat-folders': 'open', // history.list-chat-folders reads chat folder IDs, names and paths for move-session-folder (folderId).
  'lair:list-delegations': 'open', // history.list-delegations lists delegations awaiting approval, selection or application alongside other delegations.
  'lair:list-children': 'open', // history.list-children reads child chat status, hold reasons and latest errors.
  'lair:list-account-models': 'open', // history.list-account-models lists model IDs for connected accounts without saving data or exposing keys.
  'lair:list-computers': 'open', // history.list-computers reads local and registered computers, connection status and pending counts from the app's window header pill.
} as const satisfies Record<Exclude<keyof typeof HISTORY_CHANNELS, IpcChannel>, AiVerdict>;

// AI-only app verdicts cover exactly APP_SETTING_CHANNELS outside IpcChannel. The generator validates them together with IPC_AI.
export const APP_AI_ONLY_AI = {
  'lair:records-restore': 'open', // app.records-restore schedules restoration after requests finish.
  'lair:restart-cancel': 'open', // app.restart-cancel
  'lair:remote-device-full': 'open', // app.remote-device-full
  'lair:remote-screen-on': 'open', // app.remote-screen-on
  'lair:remote-nearby': 'open', // app.remote-nearby supports six-digit lookup and candidate pagination. screen.remote-scan-qr uses the camera.
  'lair:remote-answer': 'open', // app.remote-answer can reject or request acceptance. Only users can confirm another Tailscale account in the host dialog shared with settings.
  'lair:remote-pairing-code': 'open', // app.remote-pairing-code
  'lair:remote-reconnect': 'open', // app.remote-reconnect
  'lair:remote-update-address': 'open', // app.remote-update-address
  'lair:remote-reregister': 'open', // app.remote-reregister

  'lair:runner-status': 'open',
  'lair:runner-register': 'open',
  'lair:remote-devices': 'open', // app.remote-devices lists active registrations and remote access status without keys, pairing codes or identities.
  'lair:remote-device-rename': 'open', // app.remote-device-rename renames a remote device.
  'lair:remote-device-view-only': 'open', // app.remote-device-view-only reduces access to view-only. Only users can elevate it.
  'lair:remote-device-revoke': 'open', // app.remote-device-revoke revokes access until a user registers the device again.
  'lair:remote-screen-off': 'open', // app.remote-screen-off disables remote screen sharing. Only users can enable it.
  'lair:remote-screen-kick': 'open', // app.remote-screen-kick disconnects a remote viewer.
  'lair:remote-host-rename': 'open', // app.remote-host-rename restarts remote access if the host name changes.
  'lair:remote-tailscale-serve': 'open', // app.remote-tailscale-serve toggles access via Tailscale subject to approval mode.
  'lair:remote-tailscale-state': 'open', // app.remote-tailscale-state reads local Tailscale status.
  'lair:remote-tailscale-up': 'open', // app.remote-tailscale-up starts Tailscale and sign-in subject to approval mode. Users complete sign-in.
  'lair:remote-ssh-status': 'open', // app.remote-ssh-status reads local SSH server status.
  'lair:remote-ssh-enable': 'open', // app.remote-ssh-enable enables the SSH server subject to approval mode. Users handle macOS settings, Windows UAC and Linux authentication prompts.
  'lair:remote-ssh-allow-network': 'open', // app.remote-ssh-allow-network extends the Windows OpenSSH-Server-In-TCP firewall rule to the current network profile subject to approval mode. Users approve UAC.
  'lair:remote-ssh-keys': 'open', // app.remote-ssh-keys lists only IDs, names and key types for device keys added by Lair.
  'lair:remote-ssh-key-add': 'open', // app.remote-ssh-key-add grants access by registering a public device key subject to approval mode.
  'lair:remote-ssh-key-remove': 'open', // app.remote-ssh-key-remove removes a Lair-added device key subject to approval mode.
  'lair:remote-cloudflare-status': 'open', // app.remote-cloudflare-status returns allowed tunnel status fields only, excluding tokens, login URLs and certificates.
  'lair:remote-cloudflare-install': 'open', // app.remote-cloudflare-install downloads a pinned cloudflared version subject to approval mode and uses it only after hash verification.
  'lair:remote-cloudflare-login': 'open', // app.remote-cloudflare-login starts sign-in subject to approval mode. Users select and authorize domains in the browser.
  'lair:remote-cloudflare-create': 'open', // app.remote-cloudflare-create creates a tunnel and links DNS without overwriting, subject to approval mode.
  'lair:remote-ssh-register': 'open', // app.remote-ssh-register
  'lair:remote-cloudflare-save-token': 'open', // app.remote-cloudflare-save-token
  'lair:remote-cloudflare-start': 'open', // app.remote-cloudflare-start starts the tunnel subject to approval mode.
  'lair:remote-cloudflare-stop': 'open', // app.remote-cloudflare-stop stops the tunnel subject to approval mode.
  'lair:remote-cloudflare-delete': 'open', // app.remote-cloudflare-delete removes app-created tunnels, DNS and credentials subject to approval mode. Reject a tunnelId that differs from the current tunnel.
  'lair:capture-state': 'open', // app.capture-state reads screens, the scheduling banner, permissions and recording status.
  // Actions without window IPC include disabling remote access and backing up or importing records. Restoration requires a restart and is scheduled separately.
  'lair:remote-disable': 'open', // app.remote-disable revokes all remote access. Disconnecting phones requires confirmation under the approval policy. app.remote-enable also requires confirmation.
  // Enabling remote access preserves registered devices and omits connection codes and passwords from results.
  'lair:remote-enable': 'open', // app.remote-enable follows approval mode. Pairing code generation, elevation and screen sharing activation are user-only.
  'lair:records-backup': 'open', // app.records-backup accepts a destination folder path and shares the remote records lock.
  'lair:records-import-inspect': 'open', // app.records-import-inspect previews the live Lair folder read-only.
  'lair:records-import': 'open', // app.records-import imports live Lair chats subject to approval mode.
  // Shell edits to theme data would bypass validation, application and broadcasts. Staging images also requires access to temporary assets in host memory.
  // request-gate.ts determines which actions reject remote callers.
  'lair:board-record-retry': 'open', // app.board-record-retry retries saving a recording after failure.
  'lair:records-result': 'open', // app.records-result pages through failures from the latest import.
  'lair:records-restore-inspect': 'open', // app.records-restore-inspect previews restoration. app.records-restore schedules it.
  'lair:dictation-model-status': 'open', // app.dictation-model-status reads dictation model status.
  'lair:dictation-model-download': 'open', // app.dictation-model-download starts a download.
  'lair:dictation-model-delete': 'open', // app.dictation-model-delete deletes a model (always confirm).
  'lair:dictation-model-select': 'open', // app.dictation-model-select chooses the model.
  'lair:dictation-model-test': 'open', // app.dictation-model-test transcribes a supplied WAV file.
  'lair:dictation-settings': 'open', // app.dictation-settings updates text cleanup and spelling.
  'lair:dictation-model-cancel': 'open', // app.dictation-model-cancel cancels a download.
  'lair:remote-status': 'open', // app.remote-status reads connection status without codes, passwords or identities.
  'lair:remote-check': 'open', // app.remote-check runs the read-only connection readiness check from settings.
  'lair:remote-host-options': 'open', // app.remote-host-options controls phone notifications and sleep prevention.
  'lair:remote-device-revoke-all': 'open', // app.remote-device-revoke-all revokes all devices (always confirm).
  'lair:remote-host-forget': 'open', // app.remote-host-forget removes a saved host (always confirm).
  'lair:remote-ssh-public-key': 'open', // app.remote-ssh-public-key reads only the existing public app key without creating keys.
  'lair:remote-ssh-key-create': 'open', // app.remote-ssh-key-create creates a missing app key subject to approval mode and returns only the public key.
  'lair:remote-open-permission-settings': 'open', // app.remote-open-permission-settings opens macOS permission settings for user approval.
  'lair:theme-asset-stage': 'open', // app.theme-asset-stage stages images (png, jpeg), icons (json, svg), fonts (ttf, otf, woff2), notices (txt, md) and scenes (html and bundled files) under a 10-minute asset ID. Apply via screen.theme-background, theme-icons, theme-set (font file) or theme-scene.
} as const satisfies Record<Exclude<keyof typeof APP_SETTING_CHANNELS, IpcChannel>, AiVerdict>;

// Remote request channels from devices to hosts (remote:* and internal:*, listed in src/shared/remote-channels.ts). Missing entries fail type checking.
export const REMOTE_AI = {
  'remote:file-info': 'shell', // Get file information via the shell.
  'remote:logs': 'shell', // Read logs via shell or file tools.
  'remote:browse': 'shell', // Browse host folders via the shell.
  'remote:editors': 'shell', // Same as lair:editors.
  'remote:open-in-editor': 'shell', // Same as lair:open-in-editor.
  'remote:speech': 'open', // screen.dictation-* runs in the sending UI. Users handle speech and model downloads.
  'remote:browser': 'open', // screen.browser-* runs in the sending UI.
  'remote:update': 'open', // update-auto-check and screen-settings run in the sending UI. Users check, download and apply updates.
  // Remote requests use the following local equivalents.
  'remote:screen-settings': 'open', // screen.* settings commands run in this computer's front window for phone requests.
  'remote:save-file': 'open', // Use app.save-* for host folders.
  'remote:export-session': 'open', // Local equivalent app.export-session.
  'remote:export-session-to': 'open', // Use app.export-session for host folders.
  'remote:export-delegation': 'open', // Local equivalent app.delegation-export.
  'remote:export-note': 'open', // Local equivalent app.note-export.
  'remote:export-browser-record': 'open', // Local equivalent changes.save-browser-record.
  'remote:theme-package': 'open', // app.theme-export-file / theme-import-file-inspect / theme-import-file
  'remote:version-copy': 'open', // Local equivalent app.save-version-copy.
  'remote:host-admin': 'open', // Remote connections and device settings.
  'remote:save-diagnostics': 'open', // Local equivalent app.save-diagnostics.
  'remote:attach-pc-files': 'open', // Use bridge.attach*.
  'remote:pick': 'internal', // Validates paths and records selection evidence without an OS dialog.
  'remote:restart': 'open', // Local equivalent app.restart.
  'remote:update-apply': 'open', // Local equivalent app.update-apply.
  'remote:backup': 'open', // Use app.records-backup.
  'remote:restore-inspect': 'open', // Local equivalent app.records-restore-inspect.
  'remote:restore': 'open', // app.records-restore uses the same post-request scheduler.
  'remote:import-inspect': 'open', // Use app.records-import-inspect.
  'remote:import-run': 'open', // Use app.records-import.
  'remote:last-restore': 'internal', // Queries restoration results after reconnection.
  'remote:pc-presence': 'internal', // Connection window plumbing.
  'remote:theme-asset-read': 'shell', // Internal transfer of theme asset bytes staged on the host by a connected window. Chat file tools already read the originals.
  'remote:theme-read': 'internal', // The web workspace and connected computer window read host themes here. screen.theme-read in that window already includes the connected computer's collection.
  'remote:theme-transfer': 'internal',
  'remote:theme-request': 'internal', // The web workspace and connected computer window write host themes here. screen.theme-* covers these writes, including theme-switch for connected computer themes.
  'remote:app-command-reply': 'internal', // Screen command replies.
  'internal:dictation': 'closed', // User speech stays closed.
  'internal:commit-upload': 'internal', // Upload finalization.
  'internal:canvas-source': 'internal', // Remote access file routing.
  'internal:file-source': 'internal', // Remote access file routing.
} as const satisfies Record<RemoteRequestChannel, AiVerdict>;

// Door actions (door:*) are open where local app.remote-* actions list, rename, downgrade or revoke devices or disable remote access.
export const DOOR_AI = {
  'device.list': 'open', // Use app.remote-devices.
  'device.rename': 'open', // Use app.remote-device-rename.
  'device.rename-other': 'open', // Use app.remote-device-rename.
  'device.lower-permission': 'open', // Use app.remote-device-view-only. Only users can elevate access.
  'device.revoke': 'open', // Use app.remote-device-revoke.
  'remote.disable': 'open', // app.remote-disable revokes access and disconnects phones, requiring confirmation under the approval policy.
  'remote.status': 'open', // Use app.remote-devices.
} as const satisfies Record<DoorActionName, AiVerdict>;

// Expanding additional targets or steps on approval cards (moreItem in app-action-approval.ts) only extends the visible list without IPC or requests.
// This stays closed because the AI already has the list in its arguments and expansion changes neither approval scope nor outcome.

// Omit actions covered by shell or file tools. User-facing guidance belongs in src/backend/app-action-descriptions.ts.
// scripts/build-app-actions.mjs stops the build if a name is missing from the source.
export const SHELL_ACTIONS = [
  // Resume card folder row (branch and changed file count). The AI queries Git via the shell.
  'request.import-card-folder',
  'changes.stage-file',
  'changes.stage-all',
  'changes.stage-files',
  'changes.unstage-file',
  'changes.unstage-all',
  'changes.commit',
  'changes.fetch',
  'changes.pull',
  'changes.push',
  'changes.read',
  'changes.read-commit',
  'changes.read-commit-file',
  'changes.list',
  'changes.list-history',
  'changes.list-file-history',
  'changes.list-marks',
  'changes.check-ignored',
  'changes.write-file',
  'changes.write-index',
  'changes.read-remote',
  'changes.read-badge',
  'changes.locate',
  'project-files.read-text',
  'project-files.write-text',
  'project-files.list-dir',
  'project-files.search',
  'project-files.create',
  'project-files.replace',
  'project-files.exists',
  'project-files.scripts',
  'project-files.locate',
  'project-files.quick-open',
  // Set previews are open. screen.screen-settings and set-peek-setting control sidebar clicks. screen.pane-list and pane-peek inspect, open, resize, zoom, add to sets, move and close previews without new IPC.
  // Screen size determines the automatic pane count. View settings never read or write it as an argument.
  // screen.pane-set-list (read) reports layout mode. enabled in screen.pane-set-reset-auto-layout (view) toggles automatic layout per set. Both are open and support inactive sets.
  // Pane set persistence is internal. The AI manages sets through screen.pane-set-* in screen-ai-commands.ts.
  // These three requests let screen commands and the UI persist lists in the backend. Direct AI writes would desynchronize stored data from open sets and parked panes.
  'request.pane-sets-read',
  'request.pane-sets-save',
  'request.pane-sets-import',
] as const;
