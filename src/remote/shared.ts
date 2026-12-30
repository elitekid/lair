/**
 * Shared remote gateway definitions for the host main process, gateway helper and desktop client.
 * Preserve phone contract field names from contract/phone-contract.ts. Desktop only adds fields.
 * Phones register with a host pairing QR code. Computers use a Tailscale address alone or a Cloudflare address with a host-generated password.
 * There are no recovery codes, security logs or registry signatures.
 */

import type { ScreenDoorIn, ScreenDoorOut } from './screen-protocol';
import type { ConversationTag } from '../shared/conversation-color';
import type { AttentionItem, Draft, EngineId, EngineInfo, FolderStatus, Project, SessionFolder, SessionState, SessionSummary, Snapshot } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import type { ROW_PREVIEW_KINDS } from '../shared/schedule-lists';
import type { IpcChannel } from '../shared/ipc-channels';
import type { BudgetSize, BudgetUnit } from '../shared/request-budget';
import type { QuickSetupItem } from '../shared/settings-catalog';
import type { GuestAction } from '../shared/guest-action';
import type { ScheduleMark } from '../logic/schedule-marks';

/**
 * Increment the desktop protocol version for semantic changes to requests, validation or persistence order.
 * Version 1 remained unchanged when connection password, recovery and security actions were removed.
 * Clients on 0.1.0 can reconnect with existing keys and use the remaining features.
 * 2. Unified approval mode under one setting and removed per-session approval requests. Raised the minimum too
 * because mixing versions could make displayed approvals inconsistent with execution.
 * 3. Added unknown delegation outcomes and reasons. Older web and desktop clients show only result.deleg.ended.unknown
 * without reasons or retry controls. Raised the minimum to exclude them. Phone CONTRACT_VERSION stayed unchanged.
 * 4. Added list-prepared-all, discard-prepared, dismiss-prepared, discarded receipt status and rejection of discarded IDs.
 * Kept the minimum because the same host serves updated web clients.
 * 5. Added session-images for the enlarged viewer plus copy saving and file info for replyImage.
 * Kept the minimum because older hosts reject the request and the viewer stays in single-image mode.
 * 6. Added turn.asyncQuestions without raising the minimum. For clients missing 'async-questions',
 * the host appends question text to the reply so questions remain visible.
 * 8. Added session.budget and budget-decide without raising the minimum.
 * Older clients lack budget bars and extension controls. Use the host or a newer client for paused budgets.
 * 9. Added session-set-parent to move existing sessions under another session. Kept the minimum.
 * Older hosts reject only the move and older clients omit the menu item.
 * 10. Added optional send.budgetSize, set-request-budget for defaults, snapshot budgetUnit and unlimited budgets.
 * Kept the minimum to allow older desktop clients. The host still enforces stopping correctly,
 * although older views show a numeric cap for unlimited budgets.
 * 12. Added chat to schedule-save to select the execution session. Kept the minimum.
 * Older clients omit chat on edits, preserving its value. New clients cannot connect to hosts on 11 or earlier.
 * 13. Added schedule-save.notifyParent and allowed child session links. Kept the minimum.
 * Omission by older views preserves the value. Version 13 views cannot connect to version 12 runtimes.
 * 14. Added set-project-color and project color without raising the minimum.
 * Older hosts reject only color changes and older views ignore color.
 * 15. Replaced project color and set-project-color with session color, colorNames settings, set-session-color and set-color-name.
 * Kept the minimum because older hosts reject only color changes and older views ignore session color.
 * 16. Replaced session colors with tags, color with tagId, colorNames with tags and set-session-color/set-color-name with create-tag, update-tag, delete-tag and set-session-tag. Kept the minimum.
 * 17. Added video cards with clip, board-add-clip and attachment result clips. Kept the minimum since older clients display empty text cards and omit them from session inserts.
 * 11. Added unlimited defaults via null set-request-budget limits and snapshot budgetUnit.defaultUnlimited.
 * Delta transfer needs no version bump. Older hosts ignore optional known and clients apply replies without turnOrder directly.
 * The same holds for snapshot deltas. Older hosts ignore known and clients apply replies without snapshotDiff directly.
 * Optional rules.app fields base and omitted for requests excluding memory and web sections need no bump. Older clients show all instructions as differing from the current version.
 * Only presentation differs. Sent instructions and execution match, and a bump would prevent new clients connecting to older hosts.
 * Optional cancelled on follow-ups cancelled during interruption needs no bump. Older clients show unconfirmed with unchanged execution. Phone statuses are extensible.
 * 18. Added multi-send, multi-stage-add, multi-stage-remove and multi-stage-clear. Kept the minimum because clients report rejection by older hosts.
 * 19. Added video attachment groups via Attachment.scene, Session.excludedScenes, attachment-clip-remove and attachment-scene-set. Kept the minimum since older hosts reject new requests and tolerate optional fields.
 * 20. Added optional snapshot answerDetail and set-answer-detail for reply context display. Kept the minimum since older hosts reject only this setting and older views show defaults.
 * 21. Browser handoffs now use Turn.browser.waits and browser-wait instead of pending approvals. Kept the minimum since older clients can return control by message and newer ones use older hosts' approval tabs.
 * 22. Raised capture board limits from 30 s/40 MiB to 10 min/140 MiB, shared with chunk uploads. Added AI board-clip-frames and optional scene attachment cardId and video. Kept the minimum since older hosts reject oversized uploads.
 * 23. Added navigate reload-hard, AI browser_resize desktop (1280), manual width 1280 and optional picker result component. Kept the minimum since older hosts report reload-hard and 1280 rejections in the notice bar.
 * 24. Added optional project groupId, snapshot projectGroups/projectFilters and create-project-group, update-project-group, delete-project-group, set-project-group, create-project-filter, update-project-filter, delete-project-filter. Kept the minimum since older hosts reject new operations and older views and phones tolerate optional fields. Phone lists omit groups.
 * 25. Added optional createdAt to session summaries and phone SessionRow for sidebar and drawer ordering. Kept the minimum since views fall back to last activity for older hosts.
 * 26. Added snapshot viewOptions and set-view-options. Moved unchanged set-auto-restart and set-output-folder types to src/shared/requests/view-options.ts. Kept the minimum since older hosts reject only the new setting and older views display defaults.
 * 27. Extended phone approvals, activity history, input and settings with session.setApproval, commandAllows.list, commandAllows.remove, session.takeOver, turn.sendCancel, turn.multiSend, budget.decide, session.setSpeed, session.setMcp, session.mcpServers and flags approval-raise, session-approval, command-allows, elicitation-answer, browser-approvals, activity-more, take-over, send-cancel, multi-send, budget, session-settings-more. Older phones skip new actions and tolerate optional fields, preserving the minimum.
 * 28. Added paginated worktree-list (phone worktrees.list) via history.list-worktrees excluding temporary sessions. Kept the minimum since older hosts reject only this read and phones require git-worktrees in the handshake.
 * 29. Added folder.setPath, gateway remote.status, optional SessionRow.worktree and delegatingCommands, SessionFolder.path, remote row worktreeOriginProjectId and flags list-marks and remote-status. Kept the minimum since older clients skip new actions.
 *     Added optional remote:host-admin operations revoke-all, pairing-code, tailscale-serve-state, tailscale-serve, cli-status, cli-install and cli-uninstall. Opened Git installation and gh linking via lair:changes to full access. Added custom-skill picker, device.revokeAll, remote.pairingCode.create, remote.tailscaleServe.*, cli.*, browser.storage.*, browser.data.clear, browser.history.*, git.settings.install, ghLink, skills.custom.register and flags tailscale-serve, cli-manage and browser-data.
 *     Also added migration (migrate-work, migrate-archive, import-summary, external history access for phones and archive picker) and settings-assistant.
 * 30. Added phone record.delegationSteer for character-paged delegation-steer-text, optional AutoApprovalItem.rowless, BudgetView.parts, Settings.budgetDefaultSize, DelegationWriteAttempt.hasPlace and flags auto-approval-rowless, budget-parts, delegation-place, delegation-steer-text. Settings.quickSetup and EngineLimits.resetCredits added settings-quick-setup and account-reset-credits without new request types. Older phones skip new actions and optional fields, preserving the minimum.
 *     Also added optional DelegationWriteAttempt.blockedI18n, filesErrorI18n and DelegationWriteFile.reasonI18n. Older phones ignore unknown fields.
 * 31. Added three optional fields to distinguish two pages viewing the same host.
 *     The second lair:watch-workspace or lair:watch-file argument is a positive page subscription ID. Track subscriptions per device and ID
 *     and append the ID to lair:file-changed and lair:workspace-changed events. Unsubscribing without an ID clears all device subscriptions.
 *     Strip optional originPage from lair:request bodies, retain it in the origin and return it as optional pageId on resulting AI UI calls.
 *     Clients target only that page and reject calls if it disappears.
 *     Kept the minimum. Phones, web and older clients omit and ignore these fields. Without IDs the host keeps one subscription per device and targets the last foreground page.
 *     Hosts on 30 or earlier reject version 31 clients with 426 under exact version matching.
 * 32. Added pane-sets-read, pane-sets-save, pane-sets-import and lair:pane-sets-legacy (src/shared/requests/pane-sets.ts). The host table (storage format 59) now supplies the shared desktop and web pane set list.
 *     Kept the minimum. Older hosts reject new requests, leaving localStorage as the only cache. No new optional fields. Hosts through 31 reject clients on 32 with 426.
 * 34. Added sessions selection and host flag 'transfer-sessions' for copying sessions.
 * 35. Added folder selection to transfer-export, optional target to transfer-inspect and transfer-apply, and host flag 'transfer-folder'.
 *     Kept the minimum. Missing flags yield peer-outdated for folders only, preserving note and board transfers. Hosts through 34 reject clients on 35 with 426.
 * 37. Added settings-read, settings-write and 'settings-compare' for comparing and synchronizing settings.
 *     Kept the minimum. Missing flags disable only comparison on older hosts.
 * 39. Added skills and mcp selections to transfer-export and host flags 'transfer-skills' and 'transfer-mcp'.
 *     Kept the minimum. Missing flags on older hosts yield peer-outdated for skill and MCP transfers.
 * 40. Added session ID and release as fourth and fifth remote:theme-asset-read arguments. Cross-session protection makes even new assets
 *     appear expired to older clients. Bump the version to report a mismatch under exact matching.
 * 42. Added watch summaries without addresses or paths to monitored task lists.
 * 41. Added local task schedules with 'every' in seconds, optional local and schedule-local-log.
 *     Older clients cannot render second-based intervals. Report a version mismatch and retain the minimum.
 * 43. Extended phones with schedule run details, issues, approval evidence images, budget defaults, status values, sessions without working folders, browser input and session duplication.
 * 44. Added task-action-get, task-action-set, purchase-rule-get, purchase-rule-set, task-state-get, task-dry-run, task-run-retry, task-resume, task-handoff-show, payment-execute and payment-settle.
 *     Remote clients can read and edit raw task actions and local commands. A '-' from older clients preserves the stored command.
 *     Kept the minimum since older hosts reject new requests.
 * 45. Return summaries from task-state-get and raw content from task-state-detail-get.
 *     task-dry-run immediately returns {runId, status:'accepted'}. Read results with task-dry-run-get and unresolved payments with payment-pending-list.
 *     Exclude view-only devices from these three reads. Changed response shapes require a version bump with the same minimum.
 * 46. Removed monitoring, purchase and payment requests before release. Switched recurring tasks to schedule.script and removed phone watch summaries.
 * 47. Restored monitoring integrations on scripted tasks with schedule.script.on triggers, script.on types in lists,
 *     task-wait-answer, task-export, task-import, task-webhook-info and deliver and chain actions. Kept the minimum since older hosts reject new requests.
 * 48. Added fixed-time recurrence for local and scripted tasks, script.waiting in lists and scheduleId filtering in list-effects.
 *     Older clients could save fixed-time local tasks as intervals in seconds. Bump the version to signal mismatch and retain the minimum.
 *     Reject fixed-time local or script saves from desktop clients below 48. For unversioned web clients reject only conversion to every 15 seconds.
 * 49. Added full-access transfer-skill-candidates reads with query, the matching host flag and app-commands-v7 for UI commands with the window down. Kept the minimum.
 * 50. Expanded AI access without changing the minimum.
 * 52. Unified approval settings under session approval mode. Removed browser risk mode, allow-all-sites, tool prompts and auto-continue settings.
 * 53. Added engineAny model size for any engine, 'auto' accounts and per-schedule startFallback,
 *     startFallback in recovery and delegation policies and app scheduleDefault. Bump to prevent older hosts rejecting or ignoring fields. Kept the minimum.
 * 54. Added recovery-read and partial set-recovery updates for supplied fields only, including orderAdd and orderRemove.
 *     Older hosts reject new reads and partial bodies. Bump the version while retaining full phone and web saves and the minimum.
 * 55. Added video theme assets and the media argument to theme-background for window background video.
 *     Bump to prevent older peers clearing image backgrounds when ignoring media. Send media only to app-commands-v8 connections. Kept the minimum.
 * 56. Added automatic child placement in parent pane sets, manual sets and a restore-auto-placement command.
 * 57. Send preview click behavior and auto-arrange toggles only to app-commands-v9 connections.
 * 58. Removed participants, organizations, comments, coediting, history sync, link sharing, code completion, issue linking, Windows unlock, virtual guidance and memory waits.
 * 59. Common rules accept block lists per scope. Single-body saves update only the first block. Engine file sync ends.
 * 60. Exchange common rule block names and engine and session previews of rules and memory.
 * 61. Exchange delegation policy UI roles and target lists by main engine.
 * 62. Added file contents and per-folder rules to AI instruction previews, plus global file linking and cleanup.
 * 63. Removed automatic pane counts. Saving sets now accepts row and column counts fitted to the workspace.
 * 64. Removed phone commonRules.resolve and aligned commonRules.update argument limits with the desktop parser.
 * 65. Added set-file-favorite, file-favorites, file-favorite-seen and rejection keys for the shared web and desktop client UI only.
 * 66. Removed request modes, plan approval, dismissal and revision actions and associated notices and wire text.
 * 67. Deleting a conversation moves it to the trash. Added read-trash, purge-trash, set-trash-keep, read-auto-backup and set-auto-backup.
 * 68. Old conversations are archived. Added read-archive, set-archive, optional archived on conversation state and optional external on backup results. Kept the minimum since older hosts reject only the new requests and older views ignore the fields.
 * 69. Page dialogs of browser tabs carry a number (PreviewTab.dialog.seq) and remote:browser dialog answers repeat it. Kept the minimum since hosts refuse only dialog answers from older views, which cannot tell which dialog they showed.
 * 70. Work scans report conversations left to move and history lists moved chats. Removed set-view-options.mentionHidden. Move history counts may include importedProjects. Kept the minimum since views fill missing move counts and older hosts only omit the moved list and the project split.
 * 71. Removed the screen delegation role from delegation policies. Kept the minimum: across 70 and 71 a resolved policy shows as unreadable on phones, and older clients that still send the role get their preset save refused.
 * 72. Removed snapshot answerDetail; set-answer-detail is accepted and ignored. Added viewOptions.tokenUsage and phone settings.setTokenUsage. Kept the minimum since older hosts reject only the new setting and older views show defaults.
 * 73. Added set-computer-use and the per-engine computer use choice in the snapshot. Kept the minimum since older hosts reject only the new request and older views ignore the field.
 * 74. Added model selection, per-model downloads, text cleanup and optional raw dictation text. Older clients still use the selected model.
 */
export const REMOTE_VERSION = 74;
export const REMOTE_MIN_VERSION = 3;
/**
 * Clients advertise additive features at connection time without a version bump via desktop headers or web query parameters.
 * Unless a connection advertises "elicitation", omit tool questions from approvals and reject replies to them.
 * This prevents older clients treating unfamiliar prompts as file change approvals.
 */
export const GUEST_FEATURES_HEADER = 'lair-remote-features';
export const GUEST_FEATURES_QUERY = 'features';
export const GUEST_FEATURE_ELICITATION = 'elicitation';
/** Clients can display turn.asyncQuestions. Otherwise the host appends questions to the reply. */
export const GUEST_FEATURE_ASYNC_QUESTIONS = 'async-questions';
/** Client supports approval mode chips. */
export const GUEST_FEATURE_APPROVAL_MODE = 'approval-mode';
/**
 * Session.projectId support appears in host handshake features, desktop headers and web query parameters.
 * No version bump. Without host support, hide membership menus and labels and omit projectId on creation.
 * Older clients infer membership from paths and may disagree with the host. Block their mutations and prompt an update.
 */
export const GUEST_FEATURE_SESSION_PROJECT = 'session-project';
/** Host handshake only. Supports GitHub PR reads via read-github. */
export const GUEST_FEATURE_GITHUB_PR = 'github-pr';
/** Host handshake only. Supports PR creation via read-pr-draft and pr-create. */
export const GUEST_FEATURE_GITHUB_PR_CREATE = 'github-pr-create';
/** Host handshake only. Supports read-issues, read-issue, link-issue, read-check-log and read-pr-reviews for GitHub issues, failure logs and reviews. */
export const GUEST_FEATURE_GITHUB_ISSUES = 'github-issues';
/** Host handshake only. Supports Git settings via read-git-settings, git-settings-author and git-settings-gh. */
export const GUEST_FEATURE_GIT_SETTINGS = 'git-settings';
/** Host handshake only. Hide connectivity and SSH public key buttons on hosts lacking git-settings-check and git-settings-ssh-key. */
export const GUEST_FEATURE_GIT_SETTINGS_ACTIONS = 'git-settings-actions';
/** Host handshake only. Supports create-session place for session folders under the app work root. */
export const GUEST_FEATURE_CHAT_FOLDER = 'chat-folder';
/** All client feature flags sent in headers or query parameters on connection. */
/** Omit engine update and wait progress fields unless the connection advertises update support. */
export const GUEST_FEATURE_ENGINE_UPDATE = 'engine-update';
/** Host handshake only. Allows full-access owners to install local providers and engines remotely. */
export const GUEST_FEATURE_REMOTE_TOOLS = 'remote-tools';
/** Hide the executable picker unless the host supports engine-path and EngineInfo.binaryPath. */
export const GUEST_FEATURE_ENGINE_PATH = 'engine-path';
export const GUEST_FEATURE_REMOTE_ACCOUNTS = 'remote-accounts';
/**
 * Advertise set-default-account, account-rename, engine-login-remove, engine-login-restore, account-delete replacement,
 * login aliases, removal and no-default indicators via PHONE_FEATURES. Hide controls and skip requests without host support.
 */
export const GUEST_FEATURE_ACCOUNTS_V2 = 'accounts-v2';
/** Host supports create-session accountAuto. */
export const GUEST_FEATURE_START_PICK = 'start-pick';
/** Both peers advertise temporary sessions, worktree preparation settings, schedule preflight and session folder cleanup. */
export const GUEST_FEATURE_REMOTE_TEMP = 'remote-temp';
/** Host handshake only. Update the connected computer via remote:update and remote:update-apply. */
export const GUEST_FEATURE_REMOTE_UPDATE = 'remote-update';
/** Host handshake only. View and control remote:browser. */
export const GUEST_FEATURE_REMOTE_BROWSER = 'remote-browser';
/** Host handshake only. Supports remote:browser tab strip, zoom, find, page menu and PDF actions. */
export const GUEST_FEATURE_REMOTE_BROWSER_PAGE = 'remote-browser-page';
/** Host handshake only. Supports remote:browser tab copy attachment, confirmation and board capture. */
export const GUEST_FEATURE_REMOTE_BROWSER_COPY = 'remote-browser-copy';
/** Host handshake only. Supports remote:browser downloads, history, bookmarks, address history suggestions and storage modes. */
export const GUEST_FEATURE_REMOTE_BROWSER_LIBRARY = 'remote-browser-library';
/** Host handshake only. View and answer remote:browser login save prompts via login-states and login-answer. */
export const GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS = 'remote-browser-login-offers';
/** Host handshake only. Authenticated web connections can use remote:browser Chrome extension tab actions chrome-state, view, ack, stop and input. */
export const GUEST_FEATURE_REMOTE_BROWSER_CHROME = 'remote-browser-chrome';
/** Host handshake only. Desktop clients can also use remote:browser Chrome tabs. Without this flag only web connections qualify and desktop uses local Chrome. */
export const GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP = 'remote-browser-chrome-desktop';
/** Required host flags by remote browser action group. The base group needs none. */
export const REMOTE_BROWSER_GROUP_FEATURES: Readonly<Record<'page' | 'copy' | 'library' | 'login' | 'chrome', string>> = {
  page: GUEST_FEATURE_REMOTE_BROWSER_PAGE, copy: GUEST_FEATURE_REMOTE_BROWSER_COPY, library: GUEST_FEATURE_REMOTE_BROWSER_LIBRARY, login: GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS,
  chrome: GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP,
};
/** Host handshake only. Supports respond-approval handoff 'agent' to resume AI control. Hide the button on older hosts that would treat it as completion. */
export const GUEST_FEATURE_HANDOFF_AGENT = 'handoff-agent';
/** Desktop and server hosts advertise project resource uploads with purpose 'source'. */
export const GUEST_FEATURE_SOURCE_UPLOAD = 'source-upload';
/** Desktop and server hosts advertise browser activity downloads via remote:export-browser-record. */
export const GUEST_FEATURE_BROWSER_RECORD_EXPORT = 'browser-record-export';
/** Host handshake only. Full-access owners can set host notifications remotely via set-notifications target host. */
export const GUEST_FEATURE_REMOTE_NOTIFY = 'remote-notify';
// Show hidden folders in the host folder picker.
export const GUEST_FEATURE_BROWSE_HIDDEN = 'browse-hidden';
// List and launch editors on the host.
export const GUEST_FEATURE_REMOTE_EDITOR = 'remote-editor';
/** Host handshake only. Confirms reply-paths-check; links from older hosts open unconfirmed. */
export const GUEST_FEATURE_REPLY_PATH_CHECK = 'reply-path-check';
// Open HTML in the host's default browser. Hide the option on older hosts that lack the browser ID.
export const GUEST_FEATURE_BROWSER_OPEN = 'browser-open';
// Download a copy of the selected file revision.
export const GUEST_FEATURE_VERSION_COPY = 'version-copy';
/** Register remote skill folders through the custom-skill picker and lair-custom-skill-*. */
export const GUEST_FEATURE_MCP_SKILLS_MINIMAL = 'mcp-skills-minimal';
/** Send global custom skill requests only to supporting hosts (lair-custom-skill-* scope 'global' and lists without projectId). */
export const GUEST_FEATURE_SKILLS_GLOBAL = 'skills-global';
/** Host handshake only. Hide the previous work discovery page (migrate-scan-* requests) on older hosts. */
export const GUEST_FEATURE_MIGRATE_SCAN = 'migrate-scan';
/** Host handshake only. Browse other folders, attach selected files and open external project files via lair:list-folder, lair:attach-folder-files and open-in-editor source 'path'. */
export const GUEST_FEATURE_OTHER_FOLDER = 'other-folder';
/**
 * Both peers advertise app-action approvals and set-app-actions settings for AI app access in sessions.
 * Hide these controls and omit cards and settings for unsupported peers.
 */
export const GUEST_FEATURE_APP_ACTIONS = 'app-actions-v1';
/**
 * Supports app-action plan cards (action 'plan') and chain continuation cards (action 'chain.continue').
 * Omit both for v1-only peers and reject their replies with 426. Single actions require only v1.
 */
export const GUEST_FEATURE_APP_ACTIONS_V2 = 'app-actions-v2';
/**
 * Desktop and web clients support rules.delegationAccounts for per-engine default delegation accounts. Older presets can drop this field,
 * so the host rejects set-role-policy before saving and prompts an update.
 */
export const GUEST_FEATURE_DELEGATION_ACCOUNTS = 'delegation-accounts';
export const GUEST_FEATURE_ROLE_TARGETS = 'role-targets';
/**
 * The UI handles 'lair:app-command' events for AI commands and replies via 'remote:app-command-reply'.
 * Skip UI commands for older connections without this flag.
 */
export const GUEST_FEATURE_APP_COMMANDS = 'app-commands';
/** Require this flag for commands with since 2 arguments from src/shared/screen-ai-commands.ts. */
export const GUEST_FEATURE_APP_COMMANDS_V2 = 'app-commands-v2';
/** Require this flag for since 3 arguments including pane-close setKey and paneKey. */
export const GUEST_FEATURE_APP_COMMANDS_V3 = 'app-commands-v3';
/** Require this flag for since 4 arguments including pane-set-list setKey and move-pane, swap-panes and pane-resize setKey and rev. */
export const GUEST_FEATURE_APP_COMMANDS_V4 = 'app-commands-v4';
/** Require this flag for since 5 arguments including editor-state tabKey and theme-read themeId, target and id. */
export const GUEST_FEATURE_APP_COMMANDS_V5 = 'app-commands-v5';
/** Require this flag for since 6 arguments including pane-set-rename, duplicate, move and delete setKey and pane-open-session setKey, paneKey and rev. */
export const GUEST_FEATURE_APP_COMMANDS_V6 = 'app-commands-v6';
/** Require this flag for since 7 arguments including terminal-create, list and read targetSessionId and sidebar-state folderKey. */
export const GUEST_FEATURE_APP_COMMANDS_V7 = 'app-commands-v7';
/** Require this flag for since 8 arguments including theme-background media for window background video. */
export const GUEST_FEATURE_APP_COMMANDS_V8 = 'app-commands-v8';
export const GUEST_FEATURE_APP_COMMANDS_V9 = 'app-commands-v9';
/**
 * Host handshake only. Supports session-wide approval via respond-approval allowFor, command-allows-list and command-allow-remove.
 * Hide the button and list controls on older hosts. Phone contract unchanged.
 */
export const GUEST_FEATURE_COMMAND_ALLOWS = 'command-allows';
/**
 * Host handshake only. Supports per-session approval mode via set-session-approval.
 * Hide session approval controls on older hosts. Phone contract unchanged.
 */
export const GUEST_FEATURE_SESSION_APPROVAL = 'session-approval';
/**
 * Host handshake only. Supports the 200k auto-compaction threshold and project and session overrides via set-auto-compact-override.
 * Hide 200k and override controls on older hosts accepting only 150k and 250k for autoCompactTokens. Phone contract unchanged.
 */
export const GUEST_FEATURE_AUTO_COMPACT_LAYERS = 'auto-compact-layers';
/**
 * Host handshake only. Accepts any auto-compaction threshold within AUTO_COMPACT_MIN_TOKENS and AUTO_COMPACT_MAX_TOKENS and reports model ranges.
 * Older hosts accept only the fixed 150k, 200k and 250k, so hide 300k and free entry there. Phone contract unchanged.
 */
export const GUEST_FEATURE_AUTO_COMPACT_FREE = 'auto-compact-free';
/**
 * Host handshake only. Accepts any concurrent sub-chat number and no limit (SUB_SESSION_LIMITS).
 * Older hosts accept only 1 to 8, so offer only those there. Phone contract: optional `unlimited` on settings.get.
 */
export const GUEST_FEATURE_SUB_SESSION_FREE = 'sub-session-free';
/**
 * Host handshake only. Supports the whole branch argument for session duplication.
 * Older hosts drop whole and perform a normal rewind. Block duplication and prompt an update. Phone contract unchanged.
 */
export const GUEST_FEATURE_DUPLICATE_CHAT = 'duplicate-chat';

/**
 * Host handshake only. Supports separate output directories via set-output-folder.
 * Hide this setting on older hosts. Phone contract unchanged.
 */
export const GUEST_FEATURE_OUTPUT_FOLDER = 'output-folder';
/** Host handshake only. Hide output and new worktree locations on older hosts lacking set-save-locations. Phone contract unchanged. */
export const GUEST_FEATURE_SAVE_LOCATIONS = 'save-locations';
/** Desktop host handshake only. Limited remote:host-admin access for phone push, pairing codes, Tailscale Serve and lair CLI installation. */
export const GUEST_FEATURE_HOST_ADMIN = 'host-admin';
/** Host handshake only. Hide shared memory duration on older hosts that drop expiresAt and store entries permanently. */
export const GUEST_FEATURE_MEMORY_EXPIRY = 'memory-expiry';
/** Host handshake only. Hide memory name, target engines and on/off state on older hosts that drop those fields. */
export const GUEST_FEATURE_MEMORY_OPTIONS = 'memory-options';
/** Web workspace supports chunked reply-part responses. Send whole replies to older web clients, desktop clients and phones without this flag. */
export const GUEST_FEATURE_REPLY_PARTS = 'reply-parts';

export const GUEST_FEATURES_ANNOUNCED = ['transfer', 'transfer-sessions', 'transfer-folder', 'transfer-pane-sets', 'settings-compare', 'transfer-skills', 'transfer-mcp', GUEST_FEATURE_ELICITATION, GUEST_FEATURE_ASYNC_QUESTIONS, GUEST_FEATURE_APPROVAL_MODE, GUEST_FEATURE_SESSION_PROJECT, GUEST_FEATURE_CHAT_FOLDER, GUEST_FEATURE_ENGINE_UPDATE, GUEST_FEATURE_REMOTE_TEMP, GUEST_FEATURE_APP_ACTIONS, GUEST_FEATURE_APP_ACTIONS_V2, GUEST_FEATURE_DELEGATION_ACCOUNTS, GUEST_FEATURE_ROLE_TARGETS, GUEST_FEATURE_APP_COMMANDS, GUEST_FEATURE_APP_COMMANDS_V2, GUEST_FEATURE_APP_COMMANDS_V3, GUEST_FEATURE_APP_COMMANDS_V4, GUEST_FEATURE_APP_COMMANDS_V5, GUEST_FEATURE_APP_COMMANDS_V6, GUEST_FEATURE_APP_COMMANDS_V7, GUEST_FEATURE_APP_COMMANDS_V8, GUEST_FEATURE_APP_COMMANDS_V9, GUEST_FEATURE_MEMORY_EXPIRY].join(',');
/**
 * Check session membership support for menus and labels using handshake features from window.lair.remote.hostFeatures().
 * Local null always passes. Remote checks fail before handshake or without the flag. Views can use hostSupports(GUEST_FEATURE_SESSION_PROJECT).
 */
export function hostKnowsSessionProject(features: readonly string[] | null | undefined): boolean {
  return features === null || Boolean(features?.includes(GUEST_FEATURE_SESSION_PROJECT));
}
/** Omit projectId from new sessions on unsupported hosts to create unassigned sessions. Pass other requests through. */
export function withoutSessionProject(channel: string, args: unknown[], features: readonly string[] | null | undefined): unknown[] {
  if (channel !== 'lair:request' || hostKnowsSessionProject(features)) return args;
  const first = args[0] as { kind?: unknown; projectId?: unknown } | null;
  if (first === null || typeof first !== 'object' || first.kind !== 'create-session' || !('projectId' in first)) return args;
  const { projectId: _dropped, ...rest } = first;
  return [rest, ...args.slice(1)];
}
/** Define the phone contract version only in phone-contract.ts. Avoid re-exporting it here to keep phone schemas out of web and UI bundles. */

export const DEFAULT_TAILSCALE_PORT = 47881;
export const DEFAULT_CLOUDFLARE_PORT = 47882;

export type Tunnel = 'tailscale' | 'cloudflare';
/** Device permissions from the phone contract. */
export type DevicePermission = 'full' | 'view-only';
export type DeviceKind = 'phone' | 'desktop';
export type WebCredentialMode = 'remembered' | 'public';
export interface WebCredential { version: 1; mode: WebCredentialMode; expiresAt: string }
/** Match exact origin and Host per listener. Never grant access automatically from Host or Forwarded. */
export interface WebBinding {
  tunnel: Tunnel;
  channelOrigin: string;
  upstreamHost: string;
  /** Development loopback HTTP only. Exclude production external routes. */
  development?: boolean;
  /**
   * Separate SSH tunnel HTTP flag. Even in packaged builds require cloudflare.enabled and cloudflare.via === 'ssh',
   * channelOrigin of http://localhost:port or http://127.0.0.1:port and upstreamHost matching the same host:port.
   */
  ssh?: boolean;
}
export const WEB_CONTRACT = 'lair.web.v1';
export const WEB_DEVICE_COOKIE = '__Host-lair-device';
export const WEB_PREP_COOKIE = '__Host-lair-web-prep';
/** Separate development loopback cookie because browsers discard __Host-/Secure cookies over HTTP. */
export const WEB_DEVICE_COOKIE_DEV = 'lair-device-dev';
export const WEB_PREP_COOKIE_DEV = 'lair-web-prep-dev';
/** SSH HTTP bindings use a distinct cookie from development, without __Host- or Secure because browsers discard them over HTTP. */
export const WEB_DEVICE_COOKIE_SSH = 'lair-device-ssh';
export const WEB_PREP_COOKIE_SSH = 'lair-web-prep-ssh';
export const WEB_CSRF_HEADER = 'x-lair-web-csrf';
export const WEB_PROTOCOL_HEADER = 'x-lair-web';
/** Lifetime of isolated HTML canvas read IDs. */
export const WEB_GRANT_MS = 5 * 60_000;
/** Host main process mediates isolated web canvas permission checks. */
export const WEB_CANVAS_GRANT_CHANNEL = 'web:canvas-grant';
/**
 * Phone features unavailable on the server. Omit them from handshakes via the spread below and reject corresponding actions in phone.ts.
 * Names listed directly below affect only handshakes and direct channels and bypass phone.ts action checks.
 */
export const RUNTIME_SERVER_BLOCKED_PHONE_FEATURES = [
  // The server lacks trash support in node-consumers.ts, making new file rewind incomplete.
  'rewind',
  // branch-whole-copy uses branch.create whole. The server rejects branch.create as part of rewind.
  'branch-whole-copy',
  // Only main.ts supplies app update status. Servers support backend tool prompts and reply language and return default UI settings from settings.get.
  'app-update-view',
  // Servers lack main.ts remote:host-admin for the host-wide phone notification switch.
  'device-manage',
  // This also excludes revoke-all, pairing codes, Tailscale Serve and CLI installation. Missing remote:browser prevents browser storage and history access.
  'tailscale-serve', 'cli-manage', 'browser-data',
  'app-update-control',
  // The missing remote:browser panel also excludes browser.tabs, open, navigate, close, capture and viewEnd.
  'browser-panel',
  // browser.input (browser-panel-input) also requires remote:browser input.
  'browser-panel-input',
  // Phone PHONE_FEATURES names host.editors and file.openOnPc require a desktop UI to launch editors.
  'host-editor',
  // Phone trash feature file.trash is distinct from desktop project-trash.
  'file-trash',
] as const;
export const GUEST_FEATURE_THEME_PACKAGE = 'theme-package';

/**
 * Exclude display, voice, OS, restart and remote backup/restore features on Node server and browser hosts.
 * Omit backup, restore and restart only from handshakes. Servers still accept phone actions, so keep them off the phone rejection list.
 * Electron hosts default to all PHONE_FEATURES. Filter only Node servers outside utilityProcess.
 * startRemoteRuntime({ runtimeFeatures }) supplies the same list for hello, session, desktop, phone and web handshakes.
 * Reject direct RUNTIME_CHANNEL_FEATURE channels missing from the list with 403 unsupported.
 */
export const RUNTIME_SERVER_UNSUPPORTED_FEATURES = [
  GUEST_FEATURE_THEME_PACKAGE,
  'transfer-themes',
  'screen-settings', 'dictation', 'restart', 'backup', 'restore', 'screen', 'project-trash', 'preview-tunnel',
  ...RUNTIME_SERVER_BLOCKED_PHONE_FEATURES,
  // Server host-controller.ts lacks temporary view capability and event filtering. Omit the flag to avoid offering a view that will be rejected.
  GUEST_FEATURE_REMOTE_TEMP,
  // Only main.ts has an app update manager.
  GUEST_FEATURE_REMOTE_UPDATE,
  // Only main.ts has a browser panel.
  GUEST_FEATURE_REMOTE_BROWSER,
  GUEST_FEATURE_REMOTE_BROWSER_PAGE,
  GUEST_FEATURE_REMOTE_BROWSER_COPY,
  GUEST_FEATURE_REMOTE_BROWSER_LIBRARY,
  GUEST_FEATURE_REMOTE_BROWSER_LOGIN_OFFERS,
  GUEST_FEATURE_REMOTE_BROWSER_CHROME,
  GUEST_FEATURE_REMOTE_BROWSER_CHROME_DESKTOP,
  // Servers do not display OS notifications.
  GUEST_FEATURE_REMOTE_NOTIFY,
  // Server browsing excludes hidden folders.
  GUEST_FEATURE_BROWSE_HIDDEN,
  // Servers lack the desktop UI required to launch editors.
  GUEST_FEATURE_REMOTE_EDITOR,
  // Servers lack the desktop UI required to launch browsers.
  GUEST_FEATURE_BROWSER_OPEN,
  // node-consumers.ts rejects other-folder browsing and attachments on servers.
  GUEST_FEATURE_OTHER_FOLDER,
  // Only main.ts provides remote:host-admin.
  GUEST_FEATURE_HOST_ADMIN,
] as const;
/** Map direct app and HTTP channels to hello features. Skip feature checks for unmapped channels. */
export const RUNTIME_CHANNEL_FEATURE: Readonly<Record<string, string>> = {
  'remote:theme-transfer': 'transfer-themes',
  'remote:theme-package': GUEST_FEATURE_THEME_PACKAGE,
  'internal:dictation': 'dictation',
  'remote:update': GUEST_FEATURE_REMOTE_UPDATE,
  'remote:update-apply': GUEST_FEATURE_REMOTE_UPDATE,
  'remote:browser': GUEST_FEATURE_REMOTE_BROWSER,
  'remote:export-browser-record': GUEST_FEATURE_BROWSER_RECORD_EXPORT,
  'remote:browse': 'pc-browse',
  'remote:pick': 'pc-browse',
  'remote:editors': GUEST_FEATURE_REMOTE_EDITOR,
  'remote:open-in-editor': GUEST_FEATURE_REMOTE_EDITOR,
  'remote:version-copy': GUEST_FEATURE_VERSION_COPY,
  'remote:host-admin': GUEST_FEATURE_HOST_ADMIN,
  'lair:list-folder': GUEST_FEATURE_OTHER_FOLDER,
  'lair:attach-folder-files': GUEST_FEATURE_OTHER_FOLDER,
} satisfies Partial<Record<IpcChannel | `remote:${string}` | `internal:${string}`, string>>;
export function runtimeChannelBlocked(channel: string, supported: ReadonlySet<string>): boolean {
  const feature = RUNTIME_CHANNEL_FEATURE[channel];
  return Boolean(feature && !supported.has(feature));
}
/** Live per-device credentials from the gateway let the host verify request claims. */
export interface RegistryDeviceLiveAuth {
  deviceId: string;
  revision: number;
  registryEpoch: number;
  keyHash: string;
  permission: DevicePermission;
  revokedAt: string | null;
  webCredential: WebCredential | null;
}
/** Capture context synchronously with authentication after registry reset. Never reread epoch after awaiting. */
export interface RegistryAuthContext {
  registryEpoch: number;
  deviceId: string;
  keyHash: string;
  permission: DevicePermission;
  /** Browser cookie context authenticated via /lair/web. The host rejects requests until live auth arrives. */
  webTrusted?: boolean;
}
/** Devices to purge on registry epoch cleanup, including HTTP-only and disconnected devices. */
export interface RegistryEpochDeviceSnapshot { deviceId: string }
/**
 * Registration method code covers pairing codes and Tailscale owners, password covers Cloudflare and recovery marks legacy records.
 * Store Tailscale owners as code for compatibility and distinguish them via admission.
 */
export type RegisterVia = 'code' | 'password' | 'recovery';

/**
 * Actual Cloudflare route type. Default cloudflare trusts CF-Connecting-IP while proxy (custom HTTPS) ignores IP headers.
 * Explicit ssh uses tunneled loopback HTTP and trusts neither IP headers nor Tailscale identity. Only one route type can be active.
 */
export type CloudflareVia = 'cloudflare' | 'proxy' | 'ssh';

/** Port 47882 uses SSH only when enabled with via set to ssh. Missing values disable SSH mode. */
export function sshHttpMode(settings: { cloudflare: { enabled: boolean; via?: CloudflareVia } }): boolean {
  return settings.cloudflare.enabled === true && settings.cloudflare.via === 'ssh';
}

export interface RemoteSettings {
  enabled: boolean;
  /** Stable PC identifier from the phone contract. */
  hostId: string;
  hostName: string;
  /** port listens on 127.0.0.1 and trusts Tailscale identity. servePort exposes HTTPS to the tailnet and defaults to 443. */
  tailscale: { enabled: boolean; port: number; servePort?: number };
  /** Public Cloudflare route without Access assertion checks. Read and discard legacy team names and AUD. */
  cloudflare: { enabled: boolean; port: number; via?: CloudflareVia };
  /** HTTPS route addresses to advertise to devices. */
  addresses: string[];
  /** Remote display defaults off. Full-access devices can view it only after local activation. */
  screen: { enabled: boolean };
  /** Unattended hosts prevent sleep while the gateway is enabled by default. */
  host: { preventSleep: boolean };
  /** Global phone notifications default on. Disabling suppresses delivery to every phone. */
  push: { enabled: boolean };
  /** Remote file access outside work folders defaults on. When disabled, restrict devices to work folders and registered projects. */
  outsideFiles?: boolean;
  /** Optional browser origin to upstream Host bindings. Default to mapping addresses to channelOrigin. */
  web?: {
    bindings?: WebBinding[];
    /** Monotonic web origin counter. Never reuse assigned IDs in numberWebOrigins. */
    originSeq?: number;
    /** Current web origin IDs. Drop entries when origins leave the valid set. */
    originIds?: Record<string, number>;
  };
}

/** Unattended host status supplied by the host main process. */
export interface HostEnvironment {
  /** Start at login via macOS user LaunchAgent, Windows login item or Linux XDG autostart. */
  openAtLogin: boolean;
  loginMethod: 'launch-agent' | 'login-item' | 'xdg-autostart' | 'none';
  /** Running as a LaunchAgent so launchd can restart after unexpected exit. */
  launchedByAgent: boolean;
  preventSleep: boolean;
  /** Sleep modes currently inhibited */
  blocking: 'none' | 'system' | 'display';
  fileVault: 'on' | 'off' | 'unknown';
  autoLogin: 'on' | 'off' | 'unknown';
}

/** Remote display status for the host window, supplied by the host main process. */
export interface ScreenHostInfo {
  /** Current viewer device name */
  viewer: string | null;
  /** macOS screen recording permission (always granted on Windows) */
  screenPermission: 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';
  /** macOS accessibility permission (always true on Windows) */
  inputPermission: boolean;
}

export interface DeviceView {
  deviceId: string;
  name: string;
  kind: DeviceKind;
  os: string;
  appVersion: string;
  permission: DevicePermission;
  registeredAt: string;
  lastSeenAt: string | null;
  lastTunnel: Tunnel | null;
  /** Route identity at registration (Tailscale login or Cloudflare token name and user). Mask in the UI. */
  identity: string | null;
  via: RegisterVia;
  /** Registered via the address-only Tailscale owner path. Display only. */
  admission?: 'tailscale' | 'approved';
  revokedAt: string | null;
  /** Browser devices only. Used for UI badges and expiry. */
  webCredential?: WebCredential | null;
  /** Exact browser registration origin. Absent on legacy records. */
  webOrigin?: string;
  /** Origin ID at registration. Absent on legacy records. */
  webOriginId?: number;
}

export type RemoteState = 'off' | 'starting' | 'on' | 'blocked' | 'failed';

export interface NearbyComputer { address: string; name: string; sameOwner: boolean; hostId?: string }
export interface ReturnInvite { address: string; code: string; expectedHostId: string }
export interface RemoteStatus {
  requests?: { id: string; name: string; login: string }[];
  state: RemoteState;
  problem: string | null;
  settings: RemoteSettings;
  devices: DeviceView[];
  /** Listener result per port with failure reason. */
  listening: { tailscale: string | null; cloudflare: string | null };
  /** Gateway supplies failure keys and arguments for display. listening retains the fixed Korean text. */
  listeningI18n?: { tailscale: WireText | null; cloudflare: WireText | null };
  /**
   * Host pairing code. Display code in groups of five and use the unbroken value for c in the link.
   * For expired or locked codes, set ended and clear link. Dim the code and leave only regeneration available. Used codes become null.
   */
  pairing: { locator?: string; code: string; expiresAt: string; link: string; ended: null | 'expired' | 'locked' } | null;
  /** Remote viewing locks pairing, discards the code and prevents creation. */
  controlLocked: boolean;
  /** Corrupt or unknown registry format. Reject device requests until local reset. detailI18n supplies keys and arguments for the fixed Korean detail. */
  blocked: null | { reason: 'unreadable'; detail: string; detailI18n?: WireText };
  /** Remote display supplied by the host main process */
  screen: ScreenHostInfo;
  /** Unattended host status supplied by the host main process */
  host: HostEnvironment;
  /**
   * Last accepted connection or activity after version validation. Supplies evidence of success on readiness line four.
   * Unmarked legacy entries remain advisory only in lastSeenAt. Return null without reading when the gateway is off.
   */
  lastAccess: { deviceId: string; name: string; kind: DeviceKind; at: string; tunnel: Tunnel | null } | null;
  /**
   * Host main process supplies password status without the verifier.
   * applied indicates gateway acknowledgement of the current generation. True while off since startup loads the latest value.
   */
  password: { set: boolean; setAt: string | null; applied: boolean };
  /** UI list of browser origins from resolveWebBindings channelOrigin. Empty or absent when web access is unavailable. */
  webOrigins?: string[];
  /** Distinct devices with open connections. Absent when the gateway is off. */
  connected?: number;
  /** Stale web credential cleanup status. settled holds the processed webOriginFingerprint and pending lists devices still awaiting cleanup. */
  webCleanup?: { settled: string | null; pending: Array<{ deviceId: string; name: string; reason: string }> };
}

/** Append this browser entry path to the origin for the displayed URL. */
export const WEB_APP_PATH = '/lair/web/';
export const webOpenUrl = (origin: string): string => `${origin}${WEB_APP_PATH}`;

/** Extract a display-only browser name from registration os text (platform and userAgent). */
export function webBrowserName(os: string): string {
  if (/\bEdg(?:e|A|iOS)?\//.test(os)) return 'Edge';
  if (/\bOPR\/|\bOPiOS\/|\bOpera\b/.test(os)) return 'Opera';
  if (/\bFirefox\/|\bFxiOS\//.test(os)) return 'Firefox';
  if (/\b(?:Headless)?Chrome\/|\bCriOS\//.test(os)) return 'Chrome';
  if (/\bSafari\//.test(os)) return 'Safari';
  return '';
}

/** Host window operations sent from the main process to the gateway. */
export type HostOp =
  | { op: 'status' }
  | { op: 'set-permission'; deviceId: string; permission: DevicePermission }
  | { op: 'rename'; deviceId: string; name: string }
  | { op: 'revoke'; deviceId: string }
  /** Revoke all devices, discard active codes and clear reissue records while retaining used IDs. */
  | { op: 'revoke-all';
      /** If supplied, require the confirmed count to match at registry mutation time or revoke nothing. */
      expected?: { devices: number } }
  | { op: 'answer-connection'; id: string; allow: boolean }
  | { op: 'pairing-code'; preferredAddress?: string | null }
  /** Set aside the unreadable registry and start empty. Old keys become unknown rather than revoked. */
  | { op: 'new-registry' }
  /** Run stale web credential cleanup once and return status for the server address command. */
  | { op: 'web-cleanup' };

/** Desktop client connection status for the header. */
export type RemotePhase = 'connecting' | 'connected' | 'reconnecting' | 'revoked' | 'version-mismatch' | 'failed';
export interface RemoteConnection {
  phase: RemotePhase;
  hostId: string;
  hostName: string;
  shortId: string;
  address: string;
  tunnel: Tunnel;
  detail: string | null;
  permission: DevicePermission | null;
  hostPlatform: string;
  /** Registered device name used to identify where an approval was answered. */
  deviceName: string;
  /** Web-only registration ID for identifying responding devices by ID instead of name. */
  deviceId?: string;
  since: string;
  /** Host app version and build from the handshake. Empty if unknown. */
  hostVersion: string;
  hostBuild: string;
  /** Web handshake protocol version, distinct from the app release. */
  hostProtocol?: number;
  /** Whether the host advertised renaming and downgrading other devices. Absent means unknown. */
  hostDeviceAdmin?: boolean;
  /** Host features from the handshake. Absent until received. */
  hostFeatures?: string[];
}

/** Registered hosts for this computer's connection list. Excludes device keys. */
export interface RemoteHostEntry { hostId: string; hostName: string; shortId: string; address: string; registeredAt: string; deviceName: string;
  /** First authenticated connection time for onboarding. Absent if never connected. */
  connectedAt?: string;
  /** Route addresses received at registration for display, without keys. */
  knownAddresses?: string[] }

/** Route type for registration and address changes. */
export function tunnelOfAddress(address: string): Tunnel | null {
  const origin = channelOrigin(address);
  if (!origin) return null;
  return new URL(origin).hostname.endsWith('.ts.net') ? 'tailscale' : 'cloudflare';
}

/**
 * Client equivalent of tunnelOfAddress that also maps SSH tunnel origins http://localhost and http://127.0.0.1 to the Cloudflare slot.
 * Host public route checks use tunnelOfAddress.
 */
export function guestTunnelOfAddress(address: string): Tunnel | null {
  const origin = guestChannelOrigin(address);
  if (!origin) return null;
  return new URL(origin).hostname.endsWith('.ts.net') ? 'tailscale' : 'cloudflare';
}

/** Client only. Merge saved, registered and currently authenticated addresses via guestChannelOrigin without keys. */
export function normalizeHostAddresses(entry: { address: string; addresses?: string[] }, live: string[] = []): string[] {
  const out = new Set<string>();
  const add = (item: string) => { const origin = guestChannelOrigin(item); if (origin) out.add(origin); };
  add(entry.address);
  for (const item of entry.addresses ?? []) add(item);
  for (const item of live) add(item);
  return [...out];
}

/**
 * Registration from the connection panel uses a Tailscale address alone, a Cloudflare password
 * or a pairing code from a pasted link. Require the responding host to match the link's expectedHostId before saving.
 * Send no service token.
 */
export interface RemoteConnectParams { accessId?: string; accessSecret?: string; invite?: ReturnInvite; address: string; deviceName: string; code?: string; password?: string; expectedHostId?: string }

/** Host window remote settings actions received by the main process. */
export type RemoteHostAction =
  | { kind: 'nearby'; locator?: string }
  | { kind: 'status' }
  | { kind: 'enable' }
  | { kind: 'disable' }
  | { kind: 'save-settings'; settings: Partial<Pick<RemoteSettings, 'hostName' | 'addresses' | 'web' | 'outsideFiles'>> & { tailscale?: Partial<RemoteSettings['tailscale']>; cloudflare?: Partial<RemoteSettings['cloudflare']> } }
  /** Reject password creation, regeneration and deletion during remote viewing. */
  | { kind: 'password'; op: 'new' | 'clear' }
  /** Copy the single-display password only after the main process verifies the lock and current generation. */
  | { kind: 'password-copy'; text: string }
  | { kind: 'host'; request: HostOp }
  | { kind: 'suggest' }
  /** Toggle remote display without restarting the gateway. */
  | { kind: 'screen'; enabled: boolean }
  /** Open macOS System Settings for manual permission grants. */
  | { kind: 'screen-permission'; which: 'screen' | 'input' }
  /** Disconnect the viewer. */
  | { kind: 'screen-kick' }
  /** Unattended host settings */
  | { kind: 'host-options'; openAtLogin?: boolean; preventSleep?: boolean; pushEnabled?: boolean }
  /** Run readiness checks only on explicit local action. Exclude remote windows and phones. */
  | { kind: 'check' }
  /** Read Tailscale Serve status from the local app window only. */
  | { kind: 'tailscale-serve-state' }
  /**
   * Toggle Tailscale Serve after user confirmation because this changes tailnet settings.
   * When servePort is supplied, close any previous app-owned port first, save the new port and enable it.
   * Only use force to disable an unowned entry confirmed by the user. AI calls omit it.
   */
  | { kind: 'tailscale-serve'; on: boolean; servePort?: number; force?: boolean }
  /** Run tailscale up without arguments on this PC. Return tailscaleUp.loginUrl only to the local app window. */
  | { kind: 'tailscale-up' };

/** Readiness route result. none means Tailscale is disabled or has no address. */
export type RouteResult = 'match' | 'mismatch' | 'unknown';
/** Address response observed locally. */
export type ReachResult = 'lair' | 'guarded' | 'other' | 'none';
/**
 * Readiness results use initial settings as basis. Discard if settings change during or after the check.
 * Excludes live remote status such as app access and other device connections.
 */
export interface RemoteCheck {
  at: string;
  basis: { addresses: string[]; tailscale: { enabled: boolean; port: number }; cloudflare: { enabled: boolean; port: number } };
  route: { result: RouteResult | 'none'; detail: string; items: Array<{ address: string; result: RouteResult; detail: string }> };
  /** Render via wireLocal(detailI18n, detail). The route result uses host-language text without a key. */
  reach: { result: ReachResult; detail: string; detailI18n?: WireText; items: Array<{ address: string; result: ReachResult; detail: string; detailI18n?: WireText }> };
}

export type TailscaleServePhase = 'missing' | 'stopped' | 'needs-login' | 'needs-machine-auth' | 'ready' | 'on' | 'conflict' | 'needs-approval' | 'denied' | 'error';
export interface TailscaleServeState {
  phase: TailscaleServePhase;
  /** Checked tailnet HTTPS port from ownership, then configured servePort, then 443. */
  servePort?: number;
  /** When on, true for matching ownership or false for the same target without a record (confirmation required to disable). Otherwise absent. */
  owned?: boolean;
  /** On conflict suggest the first vacant Serve port among 8443, 4443 and 10000 if available. */
  suggestedPort?: number;
  /** Check Self.CapMap for HTTPS capability to detect pending tailnet Serve approval. Absent unless Running. */
  httpsAllowed?: boolean;
  /** https://<device DNS name> without the final dot, or null if unknown */
  address: string | null;
  /** Enable command for display and copying, tailscale serve --bg --https=443 http://127.0.0.1:<port> */
  command: string;
  /** Disable command, tailscale serve --https=443 --set-path=/ off */
  offCommand: string;
  /** Existing target at 443 '/' or TCP handler description on conflict */
  existingProxy: string | null;
  /** CLI approval URL when needs-approval */
  approvalUrl: string | null;
  /** Command for denied access (sudo tailscale set --operator=$USER on Linux or Homebrew daemons), otherwise null */
  hint: string | null;
  /** Localized one-line reason ready for display, or null */
  detail: string | null;
}

export interface RemoteHostResult {
  sshCandidates?: { host: string; user: string; port: number }[];
  nearby?: NearbyComputer[];
  status: RemoteStatus;
  tailscaleServe?: TailscaleServeState;
  /**
   * tailscale-up results include running (already or newly active), login (URL available), machine-auth (awaiting admin approval),
   * needs-app (settings overwrite error requiring the Tailscale app), denied (permission error with command in hint), missing and error.
   * Return loginUrl only for login to the local app window. Exclude AI and logs.
   */
  tailscaleUp?: { result: 'running' | 'login' | 'machine-auth' | 'needs-app' | 'denied' | 'missing' | 'error'; loginUrl?: string; hint?: string | null; detail?: string | null };
  /** Newly generated plaintext password grouped by four. Returned only once in this reply. */
  password?: string;
  suggest?: { address: string | null; serveCommand: string; tailscaleProblem: string | null };
  check?: RemoteCheck;
}

/** Messages between the main process and gateway helper. */
export type DoorInbound =
  | { kind: 'ssh-link'; ssh: { routes: Array<{ user: string; host: string; port: number }>; hostKey: string | null } | null }
  | { kind: 'reverse-result'; id: string; ok: boolean }
  | { kind: 'init'; dataDir: string; settings: RemoteSettings; appVersion: string; appBuild: string; hostOs: string; packaged?: boolean; transition?: boolean;
    /** Preview routes always reject app-owned ports such as the main process --remote-debugging-port. */
    appPorts?: number[];
    /** SSH-only link fields. routes supplies local user, LAN address and port 22. hostKey is one 'ssh-ed25519 AAAA…' line. Omit SSH fields if absent. */
    ssh?: { routes: Array<{ user: string; host: string; port: number }>; hostKey: string | null };
    /** Latest password generation and verifier read at startup (null if deleted) */
    password: { generation: number; hash: string | null } }
  /** Apply only newer password generations. Acknowledge the active generation even for equal or older requests. */
  | { kind: 'password'; generation: number; hash: string | null }
  /** Set deviceId only for host operations invoked by remote devices. */
  | { kind: 'host'; id: string; request: HostOp; deviceId?: string }
  | { kind: 'settings'; settings: RemoteSettings }
  | { kind: 'control-lock'; locked: boolean }
  /** Reject terminal input during remote restart or restore preparation. */
  | { kind: 'transition'; on: boolean }
  /** i18n carries the error wire key and arguments from src/shared/i18n/wire.ts. Preserve the error message. */
  | { kind: 'app-reply'; id: string; ok: boolean; value?: unknown; error?: string; code?: string; detail?: unknown; i18n?: WireText; doorInstanceId: string }
  | { kind: 'app-host-accepted'; id: string; doorInstanceId: string }
  /** Partial dictation results include all text so far and may repeat before the final app-reply. */
  | { kind: 'app-partial'; id: string; doorInstanceId: string; text: string }
  /** Send an AI UI command only to the requesting connection. The gateway rechecks credentials and replies with app-command-sent. */
  | { kind: 'app-command'; id: string; deviceId: string; connectionId: string; doorInstanceId: string; call: unknown }
  /** Send Chrome tab events to one web connection. Reply chrome-closed if missing or expired and chrome-skipped for frames dropped under congestion. */
  | { kind: 'chrome-send'; connectionId: string; doorInstanceId: string; channel: string; payload: unknown; frame?: { streamId: string; frameId: number } }
  /** Host finalized the channel cancellation outcome. */
  | { kind: 'app-request-cancel-outcome'; id: string; doorInstanceId: string; outcome: 'cancelled' | 'already-accepted' }
  | { kind: 'registry-epoch-cleanup-done'; cleanupId: string; epoch: number; ok: boolean; doorInstanceId: string }
  | { kind: 'registry-reset-barrier-done'; barrierId: string; doorInstanceId: string }
  | { kind: 'device-auth-ack'; revision: number; doorInstanceId: string }
  | { kind: 'app-event'; channel: string; args: unknown[]; deviceId?: string; exceptDeviceId?: string;
    /** Limit temporary session events to eligible connections. Send others the same event with altArgs if supplied, otherwise skip them. */
    tempOnly?: { altArgs?: unknown[] } }
  /** Attached channel to the terminal helper. */
  | { kind: 'terminal-port' }
  /** Attached channel to the remote display capture window. */
  | { kind: 'screen-port' }
  /** Attached direct read channel to the runtime. */
  | { kind: 'backend-port' }
  | ScreenDoorIn
  | { kind: 'shutdown' };

export type DoorOutbound =
  | { kind: 'reverse'; id: string; invite: ReturnInvite }
  | { kind: 'ready'; status: RemoteStatus; doorInstanceId: string }
  /** Remove only page watches for the closed socket. */
  | { kind: 'app-connection-closed'; connectionId: string }
  | { kind: 'host-result'; id: string; ok: boolean; value?: unknown; error?: string; i18n?: WireText }
  | { kind: 'status'; status: RemoteStatus }
  /** Send one host OS notification for new registrations or remote shutdown by another device. Keep no security log. */
  | { kind: 'notify'; text: string }
  | { kind: 'app-request'; id: string; deviceId: string; permission: DevicePermission; deviceName: string; deviceKind: DeviceKind; channel: string; args: unknown[];
    registryEpoch: number; doorInstanceId: string; requestInstanceId: string; keyHash: string; webTrusted?: boolean;
    /** Gateway-assigned requesting app connection ID. Absent for connectionless requests and never supplied by devices. */
    connectionId?: string;
    /** Gateway sets this for full-access, non-phone connections advertising remote-temp. Clients cannot supply it. */
    tempVisible?: true }
  /** Client aborted upload commit before host acceptance. */
  | { kind: 'app-request-cancel'; id: string; doorInstanceId: string }
  /** sent indicates app-command delivery to the connection. False if selection or sending failed. */
  | { kind: 'app-command-sent'; id: string; sent: boolean }
  /** The web connection closed or can no longer receive. Stop its Chrome stream and remove subscriptions in the main process. */
  | { kind: 'chrome-closed'; connectionId: string }
  /** Congestion dropped a Chrome frame. The main process immediately acknowledges it to the extension to keep streaming. */
  | { kind: 'chrome-skipped'; connectionId: string; streamId: string; frameId: number }
  | { kind: 'registry-epoch-cleanup'; cleanupId: string; epoch: number; doorInstanceId: string; devices: RegistryEpochDeviceSnapshot[] }
  /** Barrier before host acceptance immediately after registry reset starts. */
  | { kind: 'registry-reset-barrier'; barrierId: string; staleEpoch: number; doorInstanceId: string }
  /** Notify the host window of hard-to-reverse phone actions. */
  | { kind: 'remote-notice'; text: string }
  | { kind: 'device-gone'; deviceId: string; registryEpoch: number; doorInstanceId: string }
  | { kind: 'device-auth'; doorInstanceId: string; revision: number; devices: RegistryDeviceLiveAuth[] }
  | { kind: 'disable-requested'; deviceId: string }
  /** Password acknowledgement. current is the active gateway generation. A higher value means this request is stale. */
  | { kind: 'password-applied'; generation: number; current: number }
  | ScreenDoorOut
  | { kind: 'log'; line: string };

/** Pairing alphabet excludes ambiguous 0, O, 1 and I. */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Gateway and client uppercase manual pairing codes and retain only letters and digits, ignoring case, hyphens and spaces. */
export function normalizePairCode(text: string): string {
  return text.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

/** Display host pairing codes in groups of five (ABCDE-FGHJK). */
export function groupPairCode(code: string): string {
  return code.match(/.{1,5}/g)?.join('-') ?? code;
}

export interface PairLink { addresses: string[]; code: string; hostId: string; hostName: string | null }

/**
 * Parse lair://pair?u=address&u=address&c=code&pc=hostId&n=hostName pasted into the client address field.
 * Return null for non-links and only a localized error code in problem for invalid host IDs, codes or addresses.
 * Require the host ID present in generated links to verify the responder before saving. Apply phone origin rules to addresses.
 */
export type PairLinkProblem = 'host-id' | 'code' | 'address';

export function parsePairLink(text: string): { link: PairLink } | { problem: PairLinkProblem } | null {
  const trimmed = text.trim();
  if (!/^lair:\/\/pair\?/i.test(trimmed)) return null;
  const params = new URLSearchParams(trimmed.slice(trimmed.indexOf('?') + 1));
  const hostId = params.get('pc') ?? '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hostId)) {
    return { problem: 'host-id' };
  }
  const code = normalizePairCode(params.get('c') ?? '');
  if (!/^[0-9A-Z]{10}$/.test(code)) return { problem: 'code' };
  const addresses = [...new Set(params.getAll('u').map(item => guestChannelOrigin(item)).filter((item): item is string => item !== null))];
  if (!addresses.length) return { problem: 'address' };
  return { link: { addresses, code, hostId: hostId.toLowerCase(), hostName: params.get('n')?.slice(0, 80).replace(/[\uD800-\uDBFF]$/, '') || null } };
}

/**
 * Normalize channel addresses to HTTPS origins using the phone app's parseOrigin rules.
 * Accept https://name[:port] with one optional trailing slash. Require dotted ASCII alphanumeric or hyphen labels and reject numeric final labels (IPs).
 * Return lowercase without trailing slash or port 443, or null on failure. Use the same function for host saves and loads.
 */
export function channelOrigin(text: string): string | null {
  const match = /^https:\/\/([^/?#@\s]+)\/?$/i.exec(text.trim());
  if (!match) return null;
  const hostPort = /^([^:]+)(?::(\d{1,5}))?$/.exec(match[1].toLowerCase());
  if (!hostPort) return null;
  const host = hostPort[1];
  if (host.length > 253 || !host.includes('.')) return null;
  const labels = host.split('.');
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || /^\d+$/.test(labels[labels.length - 1])) return null;
  if (hostPort[2] === undefined) return `https://${host}`;
  const port = Number(hostPort[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port === 443 ? `https://${host}` : `https://${host}:${port}`;
}

export const isChannelOrigin = (text: string): boolean => channelOrigin(text) !== null;

/**
 * SSH tunnels accept only http://localhost[:port] or http://127.0.0.1[:port] with an optional trailing slash. Reject userinfo, paths, queries, fragments, other names, other IPs and [::1].
 * Normalize like channelOrigin with lowercase, no trailing slash and default port 80 omitted.
 */
function sshTunnelOrigin(text: string): string | null {
  const match = /^http:\/\/(127\.0\.0\.1|localhost)(?::(\d{1,5}))?\/?$/i.exec(text.trim());
  if (!match) return null;
  const host = match[1].toLowerCase();
  if (match[2] === undefined) return `http://${host}`;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port === 80 ? `http://${host}` : `http://${host}:${port}`;
}

/**
 * Client windows, links and saved addresses accept only channelOrigin HTTPS or SSH tunnel HTTP on localhost or 127.0.0.1.
 * Phones and public host addresses continue using channelOrigin.
 */
export function guestChannelOrigin(text: string): string | null {
  return channelOrigin(text) ?? sshTunnelOrigin(text);
}

/** Does guestChannelOrigin identify an HTTP loopback SSH tunnel? */
export const isSshTunnelOrigin = (origin: string): boolean => sshTunnelOrigin(origin) !== null;

/** Allow HTTP only for development loopback addresses. */
export function developmentLoopbackOrigin(text: string): string | null {
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/i.exec(text.trim());
  if (!match) return null;
  const port = match[2] === undefined ? 80 : Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = match[1].toLowerCase();
  return port === 80 ? `http://${host}` : `http://${host}:${port}`;
}

/**
 * Reserve this Tailscale HTTPS port for canvases. Reusing one origin for workspaces and canvases leaks persistent browser storage
 * such as localStorage between roles. Disable the dedicated canvas origin if the workspace already uses this port.
 */
export const TAILSCALE_CANVAS_SERVE_PORT = 8448;

/** Probe the canvas origin for this gateway separately to avoid sending grant IDs and filenames to other services. */
export const WEB_CANVAS_PING_PATH = '/lair/web/canvas-ping';

/**
 * A dedicated web HTML canvas origin must differ from the workspace origin to enable allow-same-origin.
 * Development swaps 127.0.0.1 and localhost on one port to separate cookies. Tailscale uses another HTTPS port on the same hostname.
 * Cloudflare and SSH lack separate origins. Return null to keep canvases isolated on opaque origins.
 */
export function webCanvasOrigin(binding: Pick<WebBinding, 'tunnel' | 'channelOrigin' | 'development' | 'ssh'>): string | null {
  if (binding.ssh) return null;
  const url = new URL(binding.channelOrigin);
  if (binding.development) return `http://${url.hostname === 'localhost' ? '127.0.0.1' : 'localhost'}${url.port ? `:${url.port}` : ''}`;
  if (binding.tunnel !== 'tailscale') return null;
  if ((url.port ? Number(url.port) : 443) === TAILSCALE_CANVAS_SERVE_PORT) return null;
  return `https://${url.hostname}:${TAILSCALE_CANVAS_SERVE_PORT}`;
}

/** On failure include Korean problem text for terminal commands and a problemKey from src/shared/i18n/desktop-remote.ts for the UI. */
type WebBindingsResult = { ok: true; bindings: WebBinding[] } | { ok: false; problem: string; problemKey: string };

/**
 * Filter incompatible web origins on save and load so mode changes preserve other origins.
 * Outside SSH mode remove ssh bindings. In SSH mode remove unmarked Cloudflare HTTPS bindings. Skip validation here.
 */
export function webBindingsForMode(raw: readonly unknown[], sshHttp: boolean): unknown[] {
  return raw.filter(item => {
    if (!item || typeof item !== 'object') return true;
    const ssh = (item as WebBinding).ssh === true;
    if (!sshHttp) return !ssh;
    return ssh || (item as WebBinding).tunnel !== 'cloudflare';
  });
}

function normalizeWebBindingList(mapped: unknown[], packaged = false, sshHttp = false): WebBindingsResult {
  if (!mapped.length) return { ok: true, bindings: [] };
  const out: WebBinding[] = [];
  for (const item of mapped) {
    if (!item || typeof item !== 'object') return { ok: false, problem: '웹 출처 설정 형식이 올바르지 않습니다.', problemKey: 'desktopRemote.host.webShape' };
    const tunnel = (item as WebBinding).tunnel;
    if (tunnel !== 'tailscale' && tunnel !== 'cloudflare') return { ok: false, problem: '웹 출처의 연결 방식이 올바르지 않습니다.', problemKey: 'desktopRemote.host.webTunnel' };
    const development = (item as WebBinding).development === true;
    const ssh = (item as WebBinding).ssh === true;
    if (development && packaged) return { ok: false, problem: '설치 버전에서는 개발 loopback 웹 출처를 사용할 수 없습니다.', problemKey: 'desktopRemote.host.webDevPackaged' };
    if (ssh && (development || tunnel !== 'cloudflare')) return { ok: false, problem: /* i18n-keep: Original CLI text. The UI uses problemKey. */ 'SSH 웹 출처는 개발용 설정과 함께 사용할 수 없으며 외부용 연결(47882)에만 지정할 수 있습니다.', problemKey: 'desktopRemote.host.webSshShape' };
    if (ssh && !sshHttp) return { ok: false, problem: /* i18n-keep: Original CLI text. The UI uses problemKey. */ 'SSH 웹 출처는 외부용 연결이 켜져 있고 연결 방식이 ssh일 때만 사용할 수 있습니다.', problemKey: 'desktopRemote.host.webSshOff' };
    if (sshHttp && tunnel === 'cloudflare' && !ssh) return { ok: false, problem: /* i18n-keep: Original CLI text. The UI uses problemKey. */ 'SSH 모드에서는 같은 연결에 https 웹 출처를 함께 지정할 수 없습니다.', problemKey: 'desktopRemote.host.webSshMixed' };
    const channelOriginValue = typeof (item as WebBinding).channelOrigin === 'string' ? (item as WebBinding).channelOrigin : '';
    const upstreamHost = typeof (item as WebBinding).upstreamHost === 'string' ? (item as WebBinding).upstreamHost.trim().toLowerCase() : '';
    const channel = development ? developmentLoopbackOrigin(channelOriginValue) : ssh ? sshTunnelOrigin(channelOriginValue) : channelOrigin(channelOriginValue);
    if (!channel) return { ok: false, problem: '웹 channelOrigin 값이 올바르지 않습니다.', problemKey: ssh ? 'desktopRemote.host.webSshOrigin' : 'desktopRemote.host.webChannelOrigin' };
    if (!upstreamHost || upstreamHost.length > 253) return { ok: false, problem: '웹 upstreamHost 값이 올바르지 않습니다.', problemKey: 'desktopRemote.host.webUpstreamHost' };
    if (ssh && upstreamHost !== new URL(channel).host) return { ok: false, problem: /* i18n-keep: Original CLI text. The UI uses problemKey. */ 'SSH 웹 출처의 upstreamHost 값은 channelOrigin의 host:포트와 정확히 같아야 합니다.', problemKey: 'desktopRemote.host.webSshOrigin' };
    if (development && !/^http:\/\//.test(channel)) return { ok: false, problem: '개발 loopback 주소는 http://127.0.0.1 또는 http://localhost만 허용합니다.', problemKey: 'desktopRemote.host.webDevLoopback' };
    if (!development && !ssh && !/^https:\/\//.test(channel)) return { ok: false, problem: '개발용이 아닌 웹 출처는 https 주소만 허용합니다.', problemKey: 'desktopRemote.host.webHttpsOnly' };
    out.push({ tunnel, channelOrigin: channel, upstreamHost, ...(development ? { development: true } : {}), ...(ssh ? { ssh: true } : {}) });
  }
  const ts = out.filter(item => item.tunnel === 'tailscale');
  const cf = out.filter(item => item.tunnel === 'cloudflare');
  if (ts.length > 1 && new Set(ts.map(item => item.channelOrigin)).size !== ts.length) return { ok: false, problem: '테일스케일 웹 출처는 연결마다 하나씩만 저장할 수 있습니다.', problemKey: 'desktopRemote.host.webTailscaleOnce' };
  if (cf.length > 1 && new Set(cf.map(item => item.channelOrigin)).size !== cf.length) return { ok: false, problem: '클라우드플레어 웹 출처는 연결마다 하나씩만 저장할 수 있습니다.', problemKey: 'desktopRemote.host.webCloudflareOnce' };
  if (ts.some(item => item.channelOrigin === 'all' || item.upstreamHost === 'all') || cf.some(item => item.channelOrigin === 'all' || item.upstreamHost === 'all')) {
    return { ok: false, problem: '두 포트에 공통인 all 주소는 허용하지 않습니다.', problemKey: 'desktopRemote.host.webSharedAll' };
  }
  return { ok: true, bindings: out.slice(0, 16) };
}

/** Validate only user-saved web bindings. Never persist automatic address mappings. */
export function normalizeStoredWebBindings(raw: unknown, packaged = false, sshHttp = false): WebBindingsResult {
  if (!Array.isArray(raw) || !raw.length) return { ok: true, bindings: [] };
  return normalizeWebBindingList(raw, packaged, sshHttp);
}

/**
 * Resolve runtime bindings from stored values or derive them from addresses without saving.
 * sshHttp comes from sshHttpMode(settings). Reject ssh bindings when false and exclude Cloudflare HTTPS addresses from automatic mapping when true.
 */
export function resolveWebBindings(raw: unknown, addresses: string[], tailscalePort: number, cloudflarePort: number, packaged = false, sshHttp = false): WebBindingsResult {
  if (Array.isArray(raw) && raw.length) return normalizeWebBindingList(raw, packaged, sshHttp);
  const mapped = addresses.flatMap(origin => {
    const channel = channelOrigin(origin);
    if (!channel) return [];
    const tunnel = new URL(channel).hostname.endsWith('.ts.net') ? 'tailscale' as const : 'cloudflare' as const;
    if (sshHttp && tunnel === 'cloudflare') return [];
    return [{ tunnel, channelOrigin: channel, upstreamHost: new URL(channel).host }];
  });
  void tailscalePort; void cloudflarePort;
  return normalizeWebBindingList(mapped, packaged, sshHttp);
}

type WebOriginSettings = Pick<RemoteSettings, 'addresses' | 'tailscale' | 'cloudflare' | 'web'>;

/** Use explicit web origins or derive them from addresses with SSH mode from settings. Return none if resolution fails. */
export function effectiveWebOrigins(settings: WebOriginSettings, packaged = false): string[] {
  const resolved = resolveWebBindings(settings.web?.bindings, settings.addresses, settings.tailscale.port, settings.cloudflare.port, packaged, sshHttpMode(settings));
  return resolved.ok ? [...new Set(resolved.bindings.map(item => item.channelOrigin))] : [];
}

function validOriginIds(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [origin, id] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) out[origin] = id;
  }
  return out;
}

/**
 * Preserve IDs for valid web origins and allocate IDs from the cumulative counter for new ones.
 * Drop obsolete entries without resetting the counter even when empty. Return a new settings object.
 * extraIds supplies IDs and a counter from a saved copy for origins missing IDs in current settings.
 */
export function numberWebOrigins<T extends WebOriginSettings>(settings: T, packaged = false, extra?: { originSeq?: unknown; originIds?: unknown }): T {
  const origins = effectiveWebOrigins(settings, packaged);
  const own = validOriginIds(settings.web?.originIds);
  const other = validOriginIds(extra?.originIds);
  const known = { ...other, ...own };
  const seqOf = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);
  let seq = Math.max(seqOf(settings.web?.originSeq), seqOf(extra?.originSeq), ...Object.values(own), ...Object.values(other));
  const ids: Record<string, number> = {};
  for (const origin of origins) ids[origin] = known[origin] ?? ++seq;
  const { web: _web, ...rest } = settings;
  const bindings = settings.web?.bindings;
  const web = { ...(bindings?.length ? { bindings } : {}), ...(seq > 0 ? { originSeq: seq, originIds: ids } : {}) };
  return (Object.keys(web).length ? { ...rest, web } : rest) as T;
}

/** Return the current origin ID or null for invalid or unnumbered origins to deny authentication. */
export function webOriginIdOf(settings: WebOriginSettings, origin: string, packaged = false): number | null {
  if (!effectiveWebOrigins(settings, packaged).includes(origin)) return null;
  const id = validOriginIds(settings.web?.originIds)[origin];
  return id ?? null;
}

/** Fingerprint origins and IDs only to compare completed cleanup settings with current settings. */
export function webOriginFingerprint(settings: WebOriginSettings, packaged = false): string {
  const ids = validOriginIds(settings.web?.originIds);
  return JSON.stringify(effectiveWebOrigins(settings, packaged).map(origin => [origin, ids[origin] ?? 0]).sort());
}

/** @deprecated Use resolveWebBindings or normalizeStoredWebBindings. */
export function normalizeWebBindings(raw: unknown, addresses: string[], tailscalePort: number, cloudflarePort: number, packaged = false): WebBindingsResult {
  return resolveWebBindings(raw, addresses, tailscalePort, cloudflarePort, packaged);
}

/** Display the last eight alphanumeric PC ID characters in uppercase groups of four. */
export function shortHostId(hostId: string): string {
  const tail = hostId.replace(/[^0-9a-z]/gi, '').slice(-8).toUpperCase();
  return `${tail.slice(0, 4)}-${tail.slice(4)}`;
}

/** Mask route identities for display, showing only the first two email characters. */
export function maskIdentity(identity: string | null): string {
  if (!identity) return '없음';
  return identity.replace(/([^:@\s]{2})[^:@\s]*@([^\s]+)/g, '$1***@$2');
}

// ---------------------------------------------------------------------------
// Direct reads between the gateway and runtime
// ---------------------------------------------------------------------------

/** Extend app session summaries with an additional account and one-line preview. */
export type RemoteRow = SessionSummary & { account?: string; effort: string | null; /** A browser tab awaits return in this session (attention 'browser-wait', phone SessionRow.browserWait). */ browserWait?: true; /** Worktree source project ID following desktop sidebar rules. Null if unregistered and absent outside worktrees (phone SessionRow.worktree). */ worktreeOriginProjectId?: string | null; preview: string; previewKind?: (typeof ROW_PREVIEW_KINDS)[number]; previewI18n?: WireText;
  /** Schedules using this session as their primary session, matching sidebar clocks in logic/schedule-marks.ts. Older PCs omit SessionRow.scheduleMarks. */
  scheduleMarks?: ScheduleMark[] };
export interface RemoteRows { rows: RemoteRow[]; missing: string[]; folders?: SessionFolder[]; projects?: Project[]; folderStatus?: Record<string, FolderStatus>; tags?: ConversationTag[] }
export interface RemoteOpen { state: SessionState; row: RemoteRow | null; draft: Draft | null; folderStatus?: FolderStatus }
export interface RemoteMeta {
  attention: AttentionItem[];
  engines: Record<EngineId, EngineInfo>;
  settings: Pick<Snapshot, 'workspace' | 'newChatDefault' | 'engineLogins' | 'approvalConsented' | 'claudeUserMcp' | 'delegation' | 'notifications' | 'tags' | 'appInstructions' | 'appActionsEnabled' | 'rulesStamp' | 'about' | 'storage'>
    /** Preserve legacy phone auto-compaction percentages (50 or 70). Backend remote-meta-settings converts desktop autoCompactTokens. */
    & { autoCompact: 50 | 70 | null }
    /** Shared settings (common-settings) are optional because older PCs omit them. */
    & Partial<Pick<Snapshot, 'recovery' | 'mcp'>>
    & { tokenUsage?: boolean; subSessionRunning?: { value: number; min: number; max: number; unlimited?: boolean }; outputFolderEnabled?: boolean; engineEnabled?: { engine: EngineId; enabled: boolean }[];
      /** Default budget size (budget-parts) and quick setup questionnaire (settings-quick-setup). Only carry results computed by the PC. */
      budgetDefaultSize?: BudgetSize; quickSetup?: { items: QuickSetupItem[] };
      /** Default budget unit for request-budget-settings uses budgetUnitOf like snapshot budgetUnit. */
      budgetUnit?: BudgetUnit;
      /** Sessions whose approval mode would change when applying full access everywhere (approval-apply-all). */
      approvalOverriddenChats?: number };
}
/** The runtime accepts only these gateway reads on this channel. */
export const DOOR_READS = ['remote-rows', 'remote-open', 'remote-meta', 'remote-find-requests', 'session-turns', 'search-sessions', 'find-in-session',
  'read-handoff', 'read-compaction', 'read-delegation', 'read-delivery', 'attention-pending',
] as const;

// Keep RemoteBridge and SSH input and result types here to avoid an import cycle with contracts.ts.
// ---------------------------------------------------------------------------
// SSH route types carry only codes. The UI maps them to translation keys.
// src/desktop/remote-routes/ and src/desktop/remote-connect.ts implement matching shapes without a shared-to-desktop import.
// ---------------------------------------------------------------------------

/** Start SSH from a pairing link (lair://pair?...&s=&k=&sp=&tp=) or manual input. */
export interface RemoteSshConnectParams {
  /** Raw link contains a registration code. Never retain it on screen or in logs. */
  link?: string;
  /** Manual connection details when no link is available */
  manual?: { user: string; host: string; port: number };
  /** Manually entered registration code without a link */
  code?: string;
  /** Ask the user for the remote OS password only once after need-password. Never store it. */
  password?: string;
  /** Local computer name shown in the receiving device list */
  deviceName: string;
  /** Exact confirm-hostkey fingerprint verified by the user */
  hostKeyConfirmed?: string;
}

export type RemoteSshConnectResult =
  /** App key authentication failed. Ask for the remote OS account password and retry with password. */
  | { kind: 'need-password' }
  /** Host key fingerprint (SHA256:...) for manual input. Retry with the same hostKeyConfirmed value after user confirmation. */
  | { kind: 'confirm-hostkey'; fingerprint: string }
  | { kind: 'registered'; hostId: string; hostName: string; shortId: string }
  /** SSH codes include auth, hostkey, refused, timeout, forward, other, not-ready, exited and spawn. After password entry, auth means incorrect password.
   *  Input and setup codes include invalid-input, no-route, no-port, no-code, forbidden-remote-port, missing-ssh, key-failed, hostkey-scan, busy, cancelled and unavailable.
   *  key-install-failed means registration saved the host but public key installation failed. Paste my-public-key into the receiving app's device keys to connect at next startup.
   *  Registration errors include gateway codes code-invalid, code-expired, code-used and code-locked, register-unknown for uncertain outcomes and register-failed otherwise. */
  /** Desktop-localized registration failure message for display only. Never branch on it. */
  | { kind: 'failed'; code: string; message?: string };

/** lair:remote-ssh-state reports changes to the tunnel opened at client mode startup. */
export interface RemoteSshStateEvent {
  state: 'starting' | 'ready' | 'retrying' | 'failed' | 'closed';
  /**
   * Failure or retry reason code, or null.
   * SSH codes include auth, hostkey, refused, timeout, forward and other. Manager codes include spawn, not-ready and exited.
   * Pre-tunnel failures include missing-ssh, invalid-input, forbidden-remote-port and other.
   * In failed state, auth, hostkey and forward are permanent. Stop socket retries and show registration, host key or receiver permission guidance.
   */
  code: string | null;
}

/** Receiving OS SSH server status */
export interface RemoteSshServerStatus {
  state: 'on' | 'off' | 'missing' | 'unknown';
  /** Whether 127.0.0.1:22 accepted a connection */
  listening: boolean;
  platform: string;
  /** Only on listening Windows servers, check firewall access to port 22 for active networks. Otherwise null. */
  firewall: 'ok' | 'blocked' | 'unknown' | null;
  /** Distinct blocked active network types when firewall is 'blocked', otherwise empty. */
  blockedProfiles: Array<'public' | 'private' | 'domain'>;
}
export type RemoteSshEnableResult = {
  code: 'opened-settings' | 'done' | 'cancelled' | 'unavailable' | 'failed'; exitCode: number | null;
  /** Copyable Linux terminal command tailored to the package manager and systemd unit if pkexec is missing, fails or is cancelled. */
  command?: string;
};
/** Client Windows OpenSSH installation result after administrator approval for ssh.exe. Elsewhere unavailable. */
export type RemoteSshInstallClientResult = { code: 'done' | 'cancelled' | 'unavailable' | 'failed' };
/** Receiver Windows firewall expansion result for current network types after administrator approval. Elsewhere unavailable. */
export type RemoteSshAllowNetworkResult = { code: 'done' | 'cancelled' | 'unavailable' | 'failed' };

/** One Lair device key in authorized_keys marked lair-device:<id> */
export interface RemoteSshDeviceKey { id: string; name: string; keyType: 'ssh-ed25519' | 'ecdsa-sha2-nistp256' | 'ssh-rsa'; fingerprintInput: string }
export type RemoteSshDeviceKeys = { ok: true; keys: RemoteSshDeviceKey[] } | { ok: false; code: 'unreadable' | 'failed' };
export type RemoteSshKeyChange = { ok: true; removed: number } | { ok: false; code: 'invalid' | 'cancelled' | 'unavailable' | 'failed' };

/** Host-side lair:remote-ssh input */
export type RemoteSshAction =
  | { kind: 'status' }
  /** Open Sharing settings on macOS (opened-settings) or enable the server after administrator approval on Windows and Linux. */
  | { kind: 'enable' }
  | { kind: 'keys' }
  /** Install a public device key restricted to tunnels to Lair's external listener. Disallow shells and commands. */
  | { kind: 'add-key'; publicKey: string; deviceName: string }
  | { kind: 'remove-key'; id: string }
  /** Generate the client app key and return only the public key line for copying. */
  | { kind: 'my-public-key' }
  /** Install missing ssh.exe with Windows administrator approval in local or guest mode. Guests accept only this kind and my-public-key, otherwise returning { ok: false, code: 'guest-mode' }. */
  | { kind: 'install-client' }
  /** Extend OpenSSH-Server-In-TCP to current Windows network types with administrator approval. No inputs. Elsewhere unavailable. */
  | { kind: 'allow-network' };

/** Result shape by input kind */
export interface RemoteSshResults {
  status: RemoteSshServerStatus;
  enable: RemoteSshEnableResult;
  keys: RemoteSshDeviceKeys;
  'add-key': RemoteSshKeyChange;
  'remove-key': RemoteSshKeyChange;
  'my-public-key': { publicKey: string | null };
  'install-client': RemoteSshInstallClientResult;
  'allow-network': RemoteSshAllowNetworkResult;
}

// ---------------------------------------------------------------------------
// Cloudflare route types carry codes that the UI maps to translation keys.
// Exclude cert.pem apiToken, tunnel credential JSON, tunnel tokens and login URLs. See src/desktop/remote-routes/cloudflare-*.ts.
// ---------------------------------------------------------------------------

/** named uses app-managed login, tunnel and DNS for a custom domain. token uses a manually pasted dashboard tunnel run token. */
export type RemoteCloudflareMode = 'named' | 'token';

/** Select failure and waiting messages solely by this reason code. */
export type RemoteCloudflareCode =
  // cloudflared executable
  | 'missing-binary' | 'unsupported-platform' | 'download-failed' | 'digest-mismatch' | 'binary-broken'
  // Interactive browser login
  | 'login-running' | 'login-timeout' | 'login-cancelled' | 'login-failed' | 'login-needed' | 'cert-invalid'
  // Domains, names and permissions
  | 'no-zone' | 'zone-unknown' | 'name-invalid' | 'name-taken' | 'dns-conflict' | 'permission' | 'network' | 'api-failed'
  // Creation
  | 'create-failed' | 'route-failed'
  // Token mode
  | 'token-invalid' | 'token-storage-unavailable' | 'token-locked' | 'state-unreadable'
  // Execution and reachability
  | 'edge-down' | 'door-off' | 'public-unreachable' | 'public-protected'
  // Removal
  | 'delete-busy' | 'delete-failed' | 'dns-cleanup-failed' | 'target-changed'
  // Shared
  | 'busy' | 'guest-mode' | 'failed';

export interface RemoteCloudflareStatus {
  binary: {
    found: boolean;
    /** app uses the downloaded copy in <data directory>/tools. system uses an existing PATH or standard installation copy for read and execution only. */
    source: 'app' | 'system' | null;
    version: string | null;
    /** Pinned version downloaded by the app */
    pinned: string;
    /** Download in progress */
    installing: boolean;
  };
  mode: RemoteCloudflareMode | null;
  /** App certificate exists and is structurally valid. Management requests reveal revocation via permission or cert-invalid. */
  loggedIn: boolean;
  /** Login child is running during browser selection. Only then can the page reopen. */
  loginRunning: boolean;
  /** Optional last login outcome for UI errors (login-timeout, login-cancelled, login-failed, cert-invalid or target-changed). Null on success or before any attempt. */
  loginCode?: RemoteCloudflareCode | null;
  /** Domain selected at login or null if unreadable (zone-unknown requires manual entry) */
  zone: string | null;
  /** Public hostname such as lair-mac-3f2a.example.com, or null */
  hostname: string | null;
  /** App-created or token-based tunnel */
  tunnel: { id: string; name: string } | null;
  /** Progress from none to created (tunnel only) to routed (DNS included). Retry resumes unfinished steps. */
  stage: 'none' | 'created' | 'routed';
  /** Remove DNS only when the app created the record (route dns returned new) and it still targets this tunnel. */
  dnsOwned: boolean;
  /** User or AI requested execution. Stopping clears this to prevent automatic restart at next launch. */
  desiredRunning: boolean;
  run: {
    state: 'stopped' | 'starting' | 'ready' | 'retrying' | 'failed';
    /** Active edge connections from cloudflared /ready */
    connections: number;
    code: RemoteCloudflareCode | null;
  };
  /** Gateway reachability via the public address independently of edge connections. protected indicates an intermediary such as Cloudflare Access. */
  publicCheck: 'unknown' | 'checking' | 'ok' | 'protected' | 'unreachable';
  /** Token mode has a locally stored token. Omit its value. */
  tokenSaved: boolean;
  /** Pending cleanup such as dns-cleanup-failed, or null */
  pending: RemoteCloudflareCode | null;
  /** Default subdomain lair-<PC name>-<short installation ID> */
  suggestedName: string;
}

export type RemoteCloudflareAction =
  | { kind: 'status' }
  /** Download pinned cloudflared unless already present. */
  | { kind: 'install' }
  /** Launch the login child and return immediately with loginRunning. cloudflared opens the browser. A status event reports completion. */
  /** fresh repeats login in a temporary home after revocation or to reselect an account or domain. Replace the existing certificate only on success. */
  | { kind: 'login'; fresh?: boolean }
  /** Reopen the same login page in the default browser while the child runs. */
  | { kind: 'login-reopen' }
  | { kind: 'login-cancel' }
  /** Resume tunnel creation, DNS routing and app-specific configuration. Enter domain manually only when zone is unreadable. */
  | { kind: 'create'; subdomain: string; domain?: string }
  /** Save a token from the user interface only, without AI access. hostname is the public address configured in the dashboard. */
  | { kind: 'save-token'; token: string; hostname: string }
  | { kind: 'start' }
  | { kind: 'stop' }
  /** Recheck public reachability. */
  | { kind: 'check' }
  /** In named mode remove app-created tunnel, DNS and credentials only for matching tunnelId. In token mode remove only the local token. */
  | { kind: 'delete'; tunnelId: string }
  /** For pending cleanup, forget local records only and leave Cloudflare unchanged. */
  | { kind: 'forget' };

export interface RemoteCloudflareResult { ok: boolean; code: RemoteCloudflareCode | null; status: RemoteCloudflareStatus }

export interface RemoteBridge {
  /** Whether this window is a remote client connected to a host. */
  mode: 'local' | 'remote';
  /** Connected host ID used to isolate UI storage keys per host. */
  hostId: string | null;
  /** Host remote settings actions. */
  host(action: RemoteHostAction): Promise<RemoteHostResult>;
  onHostStatus(listener: (status: RemoteStatus) => void): () => void;
  /** Connect using a Tailscale address alone, Cloudflare password or pairing link code. Only the main process holds device keys. */
  connect(params: RemoteConnectParams): Promise<{ hostId: string; hostName: string; shortId: string; address: string }>;
  /** Connect via SSH and return a result kind without throwing. Initial connection may require need-password for the remote OS or confirm-hostkey for manual input. */
  sshConnect(params: RemoteSshConnectParams): Promise<RemoteSshConnectResult>;
  /** Host SSH server status, activation and device key management. */
  ssh<A extends RemoteSshAction>(params: A): Promise<RemoteSshResults[A['kind']]>;
  /** Subscribe to guest SSH tunnel state changes and return an unsubscribe function. */
  onSshState(listener: (event: RemoteSshStateEvent) => void): () => void;
  /** Host Cloudflare tunnel operations for cloudflared setup, login, creation, execution and removal share one result shape. */
  cloudflare(params: RemoteCloudflareAction): Promise<RemoteCloudflareResult>;
  /** Subscribe to Cloudflare login, execution and creation status and return an unsubscribe function. */
  onCloudflareState(listener: (status: RemoteCloudflareStatus) => void): () => void;
  /** Client operations for status, registered hosts, switching targets and gateway actions (device.*, remote.disable). */
  guest(action: GuestAction): Promise<unknown>;
  onConnection(listener: (state: RemoteConnection) => void): () => void;
  /** Advertised host features such as project-edit and project-trash. Null locally or before handshake. Hide controls for missing features. */
  hostFeatures(): Promise<string[] | null>;
  /** Gateway events including handshakes and permission changes. */
  onEvent(listener: (channel: string, value: unknown) => void): () => void;
  /** Request a remote display channel as ports[0] on the 'lair-screen-port' window message. Closing the port ends viewing. */
  screen(): void | (() => void);
}
