import { ROLE_IDS } from '../shared/role-policy';
import { SCHEDULE_LIMIT_REMEDIES, SCHEDULE_MODEL_TIERS } from '../shared/schedules';
/**
 * Phone contract v2. The phone accepts versions 1 and 2 (CONTRACT_ACCEPTS).
 *
 * The phone app and test server share this contract.
 * The remote gateway uses a byte-for-byte copy at src/remote/phone-contract.ts.
 *
 * Node 26 reads this TypeScript file directly, so use only erasable syntax.
 * Avoid enum, namespace, constructor parameter properties
 * and import assignments (import =).
 *
 * Contract parsing rules
 * - Read PC action results, events and notifications leniently. Drop unknown fields (v.object)
 *   and map unknown enum values to UNRECOGNIZED (openEnum).
 * - Parse long-lived lists item by item, including sessions, turns, attachments, steers, activities,
 *   attention items, queued requests, compaction, migration and delegation records, session files, devices and terminals.
 *   readList preserves malformed entries as Unreadable summaries so the UI can still display the rest.
 * - Parse one-off lists such as search results, directory entries and record lines as a unit (v.array).
 *   Mark a malformed result unreadable and allow retrying that request.
 * - Write phone action arguments and WebSocket messages strictly using v.picklist and required fields.
 *   The gateway rejects mismatches with invalid-args.
 */
import * as v from 'valibot';

// ---------------------------------------------------------------------------
// Versions, paths and headers
// ---------------------------------------------------------------------------

export const CONTRACT_VERSION = 2;
/** Supported contract versions sent during hello and registration. */
export const CONTRACT_ACCEPTS = { min: 1, max: 2 } as const;

export const PATHS = {
  register: '/lair/register',
  hello: '/lair/hello',
  call: '/lair/call',
  events: '/lair/events',
  file: '/lair/file',
  thumb: '/lair/thumb',
  canvas: '/lair/canvas',
  download: '/lair/download',
  upload: '/lair/upload',
  dictation: '/lair/dictation',
  /** Capture board images (board-media). GET /lair/board/<cardId>/<version>/<variant> with the device key header. See BOARD_FILE_VARIANTS_PHONE. */
  board: '/lair/board',
  /** For board-media-play, POST PATHS.board/<cardId>/<version>/<variant> with the device key returns { path: '/lair/board-play/<token>', expiresAt (ms) }. The player uses GET or HEAD PATHS.boardPlay/<token> without a key header. Range requests are supported. */
  boardPlay: '/lair/board-play',
  /** One WebSocket per remote-screen viewing session. Headers carry the device key, contract version, features and two Cloudflare fields. See remote screen formats below. */
  screen: '/lair/screen',
} as const;

export const HEADERS = {
  deviceKey: 'Lair-Device-Key',
  contract: 'Lair-Contract',
  prompt: 'Lair-Prompt',
  partial: 'Lair-Partial',
  preview: 'Lair-Preview',
  chunk: 'Lair-Chunk',
  offset: 'Lair-Offset',
  /** Comma-separated phone features such as approvals-v2. Repeat hello features on every request and event connection for consistent handling before hello after PC restarts. */
  features: 'Lair-Features',
  cfClientId: 'CF-Access-Client-Id',
  cfClientSecret: 'CF-Access-Client-Secret',
} as const;

/** Provisional defaults. Update the documentation alongside measured values. */
export const DEFAULTS = {
  registerCodeLength: 10,
  registerCodeMinutes: 5,
  registerCodeAttempts: 5,
  requestMemoryHours: 24,
  requestMemoryCount: 10_000,
  requestMemoryBytes: 16 * 1024 * 1024,
  eventMemoryMinutes: 10,
  eventMemoryCount: 5000,
  eventMemoryBytes: 8 * 1024 * 1024,
  eventLagBytes: 256 * 1024,
  sessionPatchMs: 250,
  draftSaveIdleMs: 1000,
  pingSeconds: 25,
  openTurns: 10,
  openTurnsMax: 30,
  turnsPerCall: 20,
  uploadChunkBytes: 1024 * 1024,
  uploadFilesPerSend: 16,
  uploadAskBytes: 100 * 1024 * 1024,
  uploadKeepHours: 24,
  downloadKeepMinutes: 60,
  thumbCacheBytes: 256 * 1024 * 1024,
  pickMinutes: 10,
  callTimeoutSeconds: 30,
  longCallTimeoutSeconds: 300,
  heavyReadSeconds: 5,
  terminalBatchMs: 50,
  terminalBatchBytes: 16 * 1024,
  terminalLagBytes: 256 * 1024,
  terminalScreenLines: 1000,
  dictationMaxBytes: 16_000 * 2 * 30,
  dictationPromptChars: 2000,
  pushActiveSeconds: 30,
  /** Reminder window after an event connection closes, extended from 60 to 120. */
  pushResendSeconds: 120,
  /** Gateway idle timeout for event connections, checked every 30 seconds. */
  eventIdleCloseSeconds: 75,
  /** Registration retry window measured from the first send. */
  registerRetryMinutes: 5,
  /** UTF-8 byte limit for /lair/call JSON bodies, independent of registration and hello limits. */
  callBodyBytes: 8 * 1024 * 1024,
  /** New connection password length in NFC-normalized characters. */
  newPasswordMinChars: 12,
  newPasswordMaxChars: 200,
  /** Recovery code length excluding hyphens. */
  recoveryCodeLength: 24,
} as const;

// ---------------------------------------------------------------------------
// Forward-compatible parsing
// ---------------------------------------------------------------------------

/** Placeholder for unknown phone enum values. Display the summary instead. */
export const UNRECOGNIZED = 'unrecognized' as const;
export type Unrecognized = typeof UNRECOGNIZED;

/** Preserve recognized string or numeric PC enum values and map others to UNRECOGNIZED. */
export function openEnum<const T extends readonly (string | number)[]>(values: T) {
  return v.pipe(
    v.unknown(),
    v.transform((input): T[number] | Unrecognized =>
      (values as readonly unknown[]).includes(input) ? (input as T[number]) : UNRECOGNIZED),
  );
}

/** Unreadable list entry. An empty summary prompts the view to use its own localized message. */
export type Unreadable = { readonly unreadable: true; readonly summary: string };

export function unreadable(raw: unknown): Unreadable {
  const summary = typeof raw === 'object' && raw !== null && typeof (raw as { summary?: unknown }).summary === 'string'
    ? (raw as { summary: string }).summary
    : '';
  return { unreadable: true, summary };
}

export function isUnreadable(value: unknown): value is Unreadable {
  return typeof value === 'object' && value !== null && (value as { unreadable?: unknown }).unreadable === true;
}

/** Parse one entry, falling back to Unreadable. */
export function readItem<TSchema extends v.GenericSchema>(schema: TSchema, raw: unknown): v.InferOutput<TSchema> | Unreadable {
  const result = v.safeParse(schema, raw);
  return result.success ? result.output : unreadable(raw);
}

/** Require an array and parse each entry independently. */
export function readList<TSchema extends v.GenericSchema>(schema: TSchema) {
  return v.pipe(v.array(v.unknown()), v.transform((list) => list.map((raw) => readItem(schema, raw))));
}

// ---------------------------------------------------------------------------
// Basic types
// ---------------------------------------------------------------------------

/** Accept any string for ISO 8601 UTC timestamps to preserve entries with malformed dates. */
export const IsoTime = v.string();
/** The phone treats all IDs as opaque strings. */
export const Id = v.pipe(v.string(), v.minLength(1));
/** Optional message key and arguments. The phone localizes known keys and falls back to the adjacent text. Older versions ignore this field. */
export const WireTextShape = v.object({ key: v.string(), args: v.optional(v.record(v.string(), v.union([v.string(), v.number()]))) });
/** Optional parallel array matching the original text array in length. null marks unkeyed text. Older phones ignore it. */
export const WireTextsShape = v.array(v.nullable(WireTextShape));
/** Human-readable Korean summary of up to 200 characters. */
export const Summary = v.string();
/** Result for actions without a return value. */
export const NoResult = v.optional(v.unknown());
/** Arguments for actions without parameters. */
export const NoArgs = v.optional(v.object({}));
/** Confirmation flag for hard-to-reverse actions. */
export const Confirmed = v.literal(true);

/** Single-line name with 1 to max trimmed characters and no line breaks or control characters, matching the app. */
export function OneLineName(max: number) {
  return v.pipe(
    v.string(),
    v.regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/, '줄바꿈이나 제어 문자는 쓸 수 없습니다.'),
    v.check((text) => {
      const length = text.normalize('NFC').trim().length;
      return length >= 1 && length <= max;
    }, `앞뒤 공백을 뺀 1~${max}자로 입력해 주세요.`),
  );
}

// ---------------------------------------------------------------------------
// Rejection reasons, permissions and features
// ---------------------------------------------------------------------------

export const REASON_CODES = [
  'no-key', 'not-registered', 'device-revoked',
  'code-invalid', 'code-expired', 'code-used', 'code-locked',
  'version-mismatch', 'pc-only', 'view-only', 'unknown-action', 'invalid-args',
  'request-conflict', 'confirm-required', 'pc-blocked', 'not-found', 'conflict',
  'too-large', 'feature-off', 'rejected', 'internal',
  // Credential and identity errors
  'password-invalid', 'recovery-invalid', 'password-paused', 'owner-only',
  'identity-missing', 'identity-rejected', 'throttled', 'registry-blocked', 'screen-off',
  // Preserve v2 revision errors when saving or setting common rules.
  // Do not map these errors to rejected.
  'rules-conflict', 'rules-revision-required',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** Action table permission groups. PC-only actions are outside the contract. */
export const PERMISSION_GROUPS = ['view', 'this-phone', 'read-mark', 'change', 'pc-look'] as const;
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number];

export const DEVICE_PERMISSIONS = ['full', 'view-only'] as const;
export type DevicePermission = (typeof DEVICE_PERMISSIONS)[number];

/** Baseline features on every v1 PC. */
export const BASE_FEATURES = ['sessions', 'send', 'approvals', 'attention', 'drafts', 'queue', 'records', 'search'] as const;
/** Feature names advertised in hello. */
export const FEATURES = [
  'files', 'upload', 'media', 'canvas', 'dictation', 'push', 'login', 'accounts', 'terminal',
  'projects', 'git', 'editor', 'scripts', 'rules', 'memory', 'common-rules',
  'settings', 'screen-settings', 'mcp', 'delegation', 'backup', 'restore', 'import', 'restart',
  'logs', 'diagnostics', 'restart-here', 'pc-browse',
  // Security features
  'credentials', 'emergency-lock', 'security',
  // Approval mode and effort
  'execution-settings',
  // Notification preferences
  'push-prefs',
  // Session placement, restart files and rewind
  'session-project', 'create-place', 'restart-files',
  'rewind',
  // session.delete moves to the trash, and session.readTrash lists it. Older PCs delete for good after the undo window.
  'session-trash',
  // Tool prompts, response language, engine versions and updates, and local app update status
  'answer-language', 'engine-versions', 'app-update-view',
  // Document sources, project materials, cited web search and common memory
  'documents', 'web-sources', 'common-memory',
  // Advertise direct only after implementing execution, exact returns, acceptance recovery, request metadata and worker mode. command-approval requires pendingApproval projection, updates and answer checks. delegation alone is insufficient.
  'delegation-direct', 'delegation-command-approval',
  // policy.get and set support three scopes with layer revisions and a final CAS before saving. Omit raw input and mark lossy or unreadable layers invalid to block edits. Require more than delegation alone.
  'delegation-policy',
  // Project Turn.asyncQuestions. Answers use ordinary messages as on the PC, with no extra field.
  'async-questions',
  // record.delegationFile uses the PC branch-view delegation-file adapter. Send only when advertised.
  'delegation-files',
  // Require this feature for setting defaults, renaming, removing or restoring engine logins and displaying aliases, removal or no default.
  'accounts-v2',
  // Show the manual engine executable picker and EngineInfo.binaryPath only when advertised.
  'engine-path',
  // List, pause, resume or delete schedules on the phone. Refresh after changes.
  'schedules',
  // Structured app action approvals, stopping active plans and persistent per-session command permissions. Advertise on the PC once phone handling and projection work. The phone advertises via hello features.
  'approvals-v2',
  // With phone support in hello and Lair-Features, session.open and watched updates limit delegation and compaction to nearby, active or approval-pending records. SessionView.recordScope gives totals. Other phones receive all records.
  'record-scope',
  // Show PushPrefs.autoTurns for automatic turn completion notifications only when advertised.
  'push-auto-turns',
  // Require this PC hello feature for tag UI and actions.
  'tags',
  // Require this PC hello feature for multi-session watch.sessionIds and resume.watchMany.
  'watch-many',
  // Require this feature to display Attachment.scene, durationMs and SessionView.excludedScenes as video scenes.
  'attachment-scenes',
  // Send separate PushPrefs.approvals and questions only when advertised.
  'push-split',
  // Require this feature for SessionRow.parentId, openQuestion, browserWait, session.setParent, detachParent and create.parentSessionId.
  'sub-sessions',
  // Send file.versions and file.version for changes only when advertised.
  'file-versions',
  // Show and send PushPrefs.progress only when advertised on Android. Keep it disabled on iOS.
  'progress-push',
  // Require this feature for mcp.mentionable and the MCP server group in @ suggestions. Send selections as @[name](mcp:serverId) in normal turn.send text.
  'mcp-mention',
  // approval-raise covers Approval.canRaise and approval.respond.raiseToFull. session-approval-mode covers SessionView.approvalOverride, approvalFixed and session.setApproval.
  // command-allow-list covers commandAllows.list and remove. Both special approvals require matching phone hello features and headers before the PC sends structures or accepts answers.
  // elicitation-answer uses approval.respond{decision,content} for Approval.elicitation MCP forms. browser-approvals covers external URLs, risky actions, takeover, Turn.browserWaits and turn.send.waitId.
  // Distinct names avoid false positives from older PCs including desktop guest flags session-approval and command-allows in phone hello.
  'approval-raise', 'session-approval-mode', 'command-allow-list', 'elicitation-answer', 'browser-approvals',
  // activity-more covers Activity.imagePath, shellDelegation, sessionId, Steer.attachments, Turn.nativeAgents, autoApprovals, continuation, chatRefs, QueueItem.continuation and replyImage file targets.
  // take-over: QueueItem.waitingFor. send-cancel: turn.sendCancel·SessionView.lastCanceled. multi-send: turn.multiSend. budget: turn.send.budgetSize·SessionView.budget·budget.decide.
  // session-settings-more: SessionView.speed·mcpOff·EngineModel.speeds·session.setSpeed·session.setMcp·session.mcpServers.
  'activity-more', 'take-over', 'send-cancel', 'multi-send', 'budget', 'session-settings-more',
  // Use only SessionView.sendCancelTarget when advertised in PC hello. Otherwise keep the existing checks.
  'send-cancel-target',
  // Send replyPath for reply file links only when advertised in PC hello. Preserve older link handling otherwise.
  'reply-path',
  // Require this feature for SessionRow.worktree, delegatingCommands, SessionFolder.path and folder.setPath.
  'list-marks',
  // Use remote.status for the gateway status bar only when advertised.
  'remote-status',
  // Require this feature for settings.get fields answerDetail, subSessionRunning, outputFolderEnabled, recovery, engineEnabled and appActionsEnabled, plus settings.set* and engine.setEnabled.
  'common-settings',
  // Require this feature for engines.status account provider and hasKey, secret.store, account.createProvider, account.provider.update, account.provider.models and account.resetCredit.
  'accounts-more',
  // Require this feature for settings.get mcp, mcp.* and settings.setCodexUserMcp.
  'mcp-manage',
  // Require this feature for skills.* listing, reading, disabling, reverting and enabling, deleting or registering custom skills. Register folders selected via pc.pick with purpose custom-skill.
  'skills-manage',
  // Avoid the desktop guest flag git-settings (shared.ts GUEST_FEATURE_GIT_SETTINGS). Gate git.settings.* reads, connection checks, SSH public keys, authors, gh accounts, Git/gh installation and gh credential linking. Full remote access permits installation and linking.
  'git-config',
  // device.lowerPermission, global phone notifications (remote.setPushEnabled, remote.status.pushEnabled), device.revokeAll and remote.pairingCode.create require desktop-only remote:host-admin. Server hosts omit this feature.
  'device-manage',
  // Browser origins and remembered actions (browser.origins.*) use backend requests supported on server hosts too.
  'browser-settings',
  // Desktop hosts alone advertise remote.tailscaleServe.*, lair command installation (cli.*), browser.storage.*, browser.data.clear and browser.history.*.
  // Names avoid desktop guest flags (shared.ts GUEST_FEATURE_*).
  'tailscale-serve', 'cli-manage', 'browser-data',
  // Gate all 24 migrate.* actions for scanning, migrating, reviewing and undoing prior work and importing MCP, rules and memory. Avoid guest flag migrate-scan (shared.ts GUEST_FEATURE_MIGRATE_SCAN). Server hosts support these backend calls.
  'migrate-work',
  // Gate seven migrate.archive.* actions. Select files via pc.pick with purpose archive. Avoid shared.ts GUEST_FEATURE_* names. Server hosts support these backend calls.
  'migrate-archive',
  // Server hosts also support four imported session summary actions (importSummary.preview, start, decide and importCard.folder).
  'import-summary',
  // Gate AI setup (settingsAssistant.open, topicStart, topicsClose, quickSetup), settingsProposal.respond and optional SessionView.settingsProposals and settingsTopics. Avoid shared.ts GUEST_FEATURE_* and HOST_ONLY_FEATURES. Server hosts support these calls.
  'settings-assistant',
  // delegation-apply gates delegation.applyPreview, apply, scheduleApply, cancelSchedule, discard and undo.
  // delegation-state covers Delegation.mainApply, deadlineAt, handoffs, deliveryWait, deliveryCanceled, correctedAt, correctionDeliveredTurnId and Steer.delivery.
  // delegation-lineage covers Delegation.followupOf, followupCount, continueOf and followupAllowed.
  'delegation-apply', 'delegation-state', 'delegation-lineage',
  // Backward-compatible v2 file features gate the corresponding phone actions and fields. phone-files.ts and phone.ts forward existing PC backend requests.
  // file-rename enables file.rename. file-trash enables desktop-only file.trash via the PC trash. project-search-filters adds project.search include, exclude and disabled results.
  // project-replace enables project.replacePreview and replaceApply. document-view enables file.document for documents, tables, large text and project sources. phone-source-upload uses UploadStartSourceRequest for project materials.
  // file-provenance adds via, turnIndex, steerId and queueId to files.session entries. host-editor enables desktop-only host.editors and file.openOnPc.
  'file-rename', 'file-trash', 'project-search-filters', 'project-replace', 'document-view', 'phone-source-upload', 'file-provenance', 'host-editor',
  // Backward-compatible v2 Git features gate corresponding actions forwarded to existing PC handlers by phone-git.ts and phone.ts.
  // git-branches enables git.branches and git.switchBranch. git-sync enables git.fetch and git.pull (derive expect head and upstream from git.history head and tips with scope 'related'). git-history enables git.history, git.commitDetail and git.commitFile.
  // git-worktrees covers worktree.mergePreview, merge, cleanPreview, clean and worktrees.list via PC worktree-list. github-read covers github.issues, issue, prs and checkLog.
  'git-branches', 'git-sync', 'git-history', 'git-worktrees', 'github-read',
  // This backward-compatible v2 feature gates terminal.resize and terminal.size. The phone becomes eligible to control PC terminal size only after sending resize.
  'terminal-resize',
  // Desktop only. Gate six update.* actions (status, check, download, cancel, automatic checks and apply) and canApply, failed, waiting, startupUpdate, available.changes and available.linkReason.
  'app-update-control',
  // Gate settings.get releaseNotes, release.seen and settings.setReleaseNotesAfterUpdate on desktop and server hosts.
  'release-notes',
  // Gate schedules.read, save, link, run and seen on desktop and server hosts.
  'schedule-edit',
  // Gate issue.link for retaining the starting issue in a session on desktop and server hosts. GitHub issue listing and reading still use github-read.
  'issue-start',
  // Gate engineImport.sources, list and open for resuming external terminal sessions on desktop and server hosts. Avoid shared.ts GUEST_FEATURE_* names.
  'engine-import',
  // Gate folder.inspectScope, project.folders.set, broad in project.add and folder.setPath, and sessions.list projects[].folders and projectFolderMax.
  'project-folders',
  // Gate project.relocate preview and confirmation for moving a project folder.
  'project-relocate',
  // Gate project.rename preview and confirmation for renaming a project folder.
  'project-rename',
  // Gate projectGroups.*, project.setGroup, projectFilters.*, projects.view and sessions.list projects[].groupId on desktop and server hosts.
  'project-groups',
  // Gate notes.* (list, read, save, delete) and notes.changed on desktop and server hosts. Save conflicts return { conflict: true, current }.
  'notes',
  // Gate boards.* (list, read, create, rename, duplicate, delete, text cards and moves) and boards.changed on desktop and server hosts. Media uploads and image bytes require separate support.
  'boards',
  // Gate board image reads (GET PATHS.board) and image or video uploads (POST PATHS.upload with purpose 'board', UploadStartBoardRequest) on desktop and server hosts.
  'board-media',
  // When advertised, POST PATHS.board/<id>/<version>/<variant> for video variants and give the player GET PATHS.boardPlay/<token>. Tokens last 10 minutes and renew on use up to 2 hours. Server hosts supported.
  'board-media-play',
  // Gate browser.tabs, open, navigate, close, capture and viewEnd on desktop-only remote:browser. Avoid guest names such as shared.ts GUEST_FEATURE_REMOTE_BROWSER.
  'browser-panel',
  // Additional phone features
  // auto-approval-rowless: AutoApprovalItem.rowless. budget-parts: BudgetView.parts·Settings.budgetDefaultSize. delegation-place: DelegationWriteAttempt.hasPlace.
  // delegation-steer-text enables record.delegationSteer to read full delegation results sent as steers.
  // settings-quick-setup exposes the Settings.quickSetup questionnaire. account-reset-credits exposes EngineLimits.resetCredits.
  'auto-approval-rowless', 'budget-parts', 'delegation-place', 'delegation-steer-text', 'settings-quick-setup', 'account-reset-credits',
  // turn-sent-from exposes Turn.sentFrom. branch-edit-send adds branch.create args.send and results checked, firstError and missing.
  // limits-credits exposes EngineLimits.credits. compaction-after-turn exposes Compaction.afterTurnId.
  'turn-sent-from', 'branch-edit-send', 'limits-credits', 'compaction-after-turn',
  // compaction-line covers Compaction.durationMs, errorI18n, restart.auto, reason and newWork. sent-from-chain covers Turn.sentFrom.chainCount.
  'compaction-line', 'sent-from-chain',
  // Gate the turn.continueWithAccount button and creditUse in accounts and engineLogins for resuming a limited request with another account.
  'continue-account',
  // Gate paneSets.read, save and paneSets.changed via backend pane-sets-read and save on desktop and server hosts. Avoid shared.ts GUEST_FEATURE_* names.
  'pane-sets',
  // Send paneSets.save revision only when advertised. Older PCs reject unknown arguments with 400. Only supporting PCs return conflict.
  'pane-sets-revision',
  // BudgetView.autoContinue, WorkCardView.autoContinue and turnId, and Turn.imported.tools and clipped use existing backend projections on desktop and server hosts. Older PCs omit them.
  'work-card-link',
  // Desktop hosts advertise remote-screen in hello only when enabled for a full-access device. Open the PATHS.screen WebSocket only then.
  // See RemoteScreen* below. Viewing and control both require full access. Missing accessibility permission sets state.inputProblem and limits use to viewing.
  'remote-screen',
  // Gate expiresAt for commonMemory.expire and candidateSave and expiresAt and expired for memory, history and version reads. Older PCs omit these fields.
  // Phones must advertise support in hello and Lair-Features to receive expired memories and candidates. Older phones get filtered lists. Distinct from guest flag memory-expiry.
  'common-memory-expiry',
  // Gate settings.setApprovalMode applyAll and Settings.approvalOverriddenChats on desktop and server hosts. Older PCs silently ignore applyAll and report success without changing all sessions.
  'approval-apply-all',
  // Gate settings.setApprovalConsent on desktop and server hosts. Older PCs support reading Settings.approvalConsented only.
  'approval-consent',
  // Gate SessionRow.scheduleMarks and branchRootId on desktop and server hosts.
  'row-marks',
  // Gate ScheduleItem.runEvent, matchesFailureFilter, watch, localState and ScheduleRunLine.trigger, count, event, errorCode, precheckFail, error, errorI18n and turnId on desktop and server hosts.
  'schedule-details',
  // Gate schedule failures in attention.list and attention.changed problems on desktop and server hosts. Preserve items and badge semantics.
  'attention-problems',
  // Gate ApprovalBrowserAction.image and rect and record.browserCapture image reads on desktop and server hosts.
  'approval-evidence-image',
  // Gate Settings.budgetUnit and settings.setRequestBudget on desktop and server hosts.
  'request-budget-settings',
  // Gate host.resources on desktop and server hosts. Sample status bar resources once per call without background monitoring.
  'host-resource-summary',
  // Gate session.create noFolder on desktop and server hosts. Older PCs lack this option.
  'create-no-folder',
  // Gate browser.input clicks and text entry on the same desktop-only remote:browser channel as browser-panel.
  'browser-panel-input',
  // Gate branch.create whole on desktop and server hosts. Older PCs ignore whole and create a normal rewind branch.
  'branch-whole-copy',
  // Gate ScheduleItem.script human wait indicators and schedules.resumeTask on desktop and server hosts.
  'schedule-task',
  // Gate display and submission of schedule engineAny, account 'auto' and startFallback on desktop and server hosts. PCs before remote version 53 reject these fields.
  'schedule-start-choices',
  // Gate account 'auto' and startFallback for schedules resuming the same session (chat.kind same) on desktop and server hosts. Older PCs require a fixed account here.
  'same-chat-start-pick',
  // Send session.relocate noFolder only when advertised.
  'relocate-no-folder',
  // Gate AI instructions including commonRules.read engine, sessionId and newChat, returned blocks, links and preview, and commonRules.update.
  // The same feature gates SessionRow.unreadOutcome. Server hosts also support these backend requests.
  'ai-instructions',
] as const;
export type Feature = (typeof BASE_FEATURES)[number] | (typeof FEATURES)[number];

/** Device kinds. Phones register as phone. */
export const DEVICE_KINDS = ['phone', 'desktop'] as const;
/** Registration methods include host QR code, connection password and recovery code. */
export const REGISTER_VIA = ['code', 'password', 'recovery'] as const;
/** Connection routes. */
export const TUNNELS = ['tailscale', 'cloudflare'] as const;
/** Security record types. Display text for unknown types. */
export const SECURITY_KINDS = [
  'registered', 'recovered', 'revoked', 'renamed', 'permission', 'password-changed', 'recovery-regenerated',
  'registration-paused', 'registration-resumed', 'emergency-lock', 'throttle-started', 'registry-changed-outside',
  'registry-reset', 'registry-trusted', 'owners-changed', 'remote-disabled', 'reissued',
] as const;
/** Terminal input rejection reasons. */
export const TERMINAL_REJECT_REASONS = ['view-only', 'restarting', 'not-attached', 'ended', 'gone'] as const;
/** Phone fallback for older PCs supporting watch-many without hello limits.watchManyMax. */
export const WATCH_MANY_MAX = 4;
/** Watch list rejection reasons (watch.rejected). */
export const WATCH_REJECT_REASONS = ['too-many'] as const;

// ---------------------------------------------------------------------------
// Action envelopes
// ---------------------------------------------------------------------------

/** POST /lair/call body. Validate args against ACTIONS[action].args. */
export const CallRequest = v.object({
  id: Id,
  action: v.string(),
  args: v.optional(v.unknown()),
});

export const CallError = v.object({
  code: openEnum(REASON_CODES),
  message: v.string(),
  detail: v.optional(v.unknown()),
  i18n: v.optional(WireTextShape),
});

/** POST /lair/call response. Parse result with ACTIONS[action].result. */
export const CallResponse = v.union([
  v.object({ id: Id, ok: v.literal(true), result: v.optional(v.unknown()) }),
  v.object({ id: Id, ok: v.literal(false), error: CallError }),
]);

/** Version mismatch rejection detail. */
export const VersionMismatchDetail = v.object({
  pcAccepts: v.object({ min: v.number(), max: v.number() }),
});

// ---------------------------------------------------------------------------
// Registration and hello
// ---------------------------------------------------------------------------

const Accepts = v.object({ min: v.pipe(v.number(), v.integer(), v.minValue(1)), max: v.pipe(v.number(), v.integer(), v.minValue(1)) });
const PhoneApp = v.object({ version: v.string(), build: v.string() });
const PhoneOs = v.object({ name: v.picklist(['android', 'ios']), version: v.string() });
/**
 * Notification preferences for PCs advertising push-prefs.
 * With prefs, content overrides includeTitle. A channels value of 1 indicates the phone created three notification channels.
 */
export const PushPrefs = v.object({
  content: v.picklist(['kind', 'title', 'preview']),
  result: v.picklist(['all', 'participated', 'off']),
  issues: v.boolean(),
  minor: v.boolean(),
  skipAtPc: v.boolean(),
  awayMinutes: v.picklist([1, 3, 5, 10]),
  channels: v.optional(v.literal(1)),
  /** Include completion of automatic turns (AI instructions, delivery alone or schedules). False or absent limits notifications to user requests. Older phones omit this field. */
  autoTurns: v.optional(v.boolean()),
  /** False disables approval notifications. Unlike autoTurns, omission preserves delivery for older phones (push-split). */
  approvals: v.optional(v.boolean()),
  /** False disables question notifications. Omission enables delivery (push-split). */
  questions: v.optional(v.boolean()),
  /**
   * Opt in to active turn data pushes (ProgressPushData without title or body). False or absent disables delivery by default.
   * Android updates a persistent progress notification with the same ID. iOS leaves progress-push disabled.
   */
  progress: v.optional(v.boolean()),
});
export type PushPrefs = v.InferOutput<typeof PushPrefs>;
/** Phone language for localized push text at registration. Fall back to Korean if absent. Older PCs ignore it. */
export const PUSH_LANGUAGES = ['ko', 'en'] as const;
/** Notification settings. security enables security alerts without a target. */
const PushSetting = v.object({
  token: v.nullable(v.string()),
  includeTitle: v.boolean(),
  security: v.optional(v.boolean()),
  prefs: v.optional(PushPrefs),
  language: v.optional(v.picklist(PUSH_LANGUAGES)),
});

/** Send connection password and recovery code input unchanged. */
export const Secret = v.pipe(v.string(), v.minLength(1));
/** New connection password of 12–200 NFC-normalized characters, matching PC validation. */
export const NewPassword = v.pipe(
  v.string(),
  v.check((text) => {
    const length = text.normalize('NFC').length;
    return length >= DEFAULTS.newPasswordMinChars && length <= DEFAULTS.newPasswordMaxChars;
  }, `새 연결 암호는 ${DEFAULTS.newPasswordMinChars}~${DEFAULTS.newPasswordMaxChars}자로 입력해 주세요.`),
);

/** Security entry. seq identifies the security record independently of event order. The PC masks route identity in text. */
export const SecurityRecord = v.object({
  seq: v.number(),
  at: IsoTime,
  kind: openEnum(SECURITY_KINDS),
  text: v.string(),
  deviceId: v.optional(Id),
  tunnel: v.optional(openEnum(TUNNELS)),
});

export const PcInfo = v.object({
  id: Id,
  name: v.string(),
  os: v.string(),
  appVersion: v.string(),
});

export const DeviceSelf = v.object({
  deviceId: Id,
  name: v.string(),
  permission: openEnum(DEVICE_PERMISSIONS),
});

/**
 * POST /lair/register takes one proof in place of a device key. Use code (host QR registration code),
 * password or recoveryCode with newPassword. The PC reads only one in recoveryCode, password, code order.
 * Send exactly one proof. Phones specify kind phone, also the PC default when omitted.
 */
export const RegisterRequest = v.pipe(
  v.object({
    requestId: Id,
    kind: v.optional(v.literal('phone')),
    code: v.optional(v.string()),
    password: v.optional(Secret),
    recoveryCode: v.optional(Secret),
    newPassword: v.optional(NewPassword),
    deviceName: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
    os: PhoneOs,
    app: PhoneApp,
    accepts: Accepts,
    push: PushSetting,
  }),
  v.check((input) => {
    const proofs = [input.code, input.password, input.recoveryCode].filter((value) => value !== undefined).length;
    return proofs === 1 && (input.recoveryCode === undefined) === (input.newPassword === undefined);
  }, '등록 증명으로는 등록 코드, 연결 암호, 복구 코드와 새 연결 암호 가운데 하나만 보내 주세요.'),
);

export const HelloRequest = v.object({
  accepts: Accepts,
  app: PhoneApp,
  os: PhoneOs,
  push: PushSetting,
  /** Features the phone can display and operate in v2. Treat omission as an empty list and ignore unknown names. */
  features: v.optional(v.array(v.string())),
});

export const HelloResponse = v.object({
  contract: v.number(),
  pc: PcInfo,
  features: v.array(v.string()),
  /** Only present on phones without remote-screen access. Branch on pc-only, view-only, feature-off or screen-off and display i18n guidance. Changes apply on the next connection or hello without a version bump. */
  remoteScreenBlocked: v.optional(v.object({ reason: openEnum(REASON_CODES), i18n: WireTextShape })),
  device: DeviceSelf,
  limits: v.object({
    uploadFileBytes: v.optional(v.number()),
    uploadFilesPerSend: v.optional(v.number()),
    dictationMaxBytes: v.optional(v.number()),
    /** A value of 1 enables partial NDJSON dictation results with Lair-Partial: 1. Otherwise expect a single {text, ms} response. */
    dictationPartial: v.optional(v.number()),
    /** A value of 1 allows appending only new PCM to an open segment. See DictationResponse. */
    dictationAppend: v.optional(v.number()),
    /** Minimum preview interval in ms for incremental uploads. Increase to match latency on slow connections. */
    dictationPreviewMs: v.optional(v.number()),
    openTurnsMax: v.optional(v.number()),
    /** Concurrent sessions per connection with watch-many. Fall back to WATCH_MANY_MAX if omitted. */
    watchManyMax: v.optional(v.number()),
  }),
  addresses: v.array(v.string()),
  /** The phone uses prefs only to confirm the notification settings applied on the PC. */
  push: v.object({ pcEnabled: v.boolean(), registered: v.boolean(), prefs: v.optional(PushPrefs) }),
  now: IsoTime,
  retireAt: v.optional(IsoTime),
  /** Up to 20 latest security entries unseen by this device with a different deviceId. */
  warnings: v.optional(readList(SecurityRecord)),
});

/**
 * Registration returns the device key only once alongside the same PC information as hello.
 * Only recovery and its retries return recoveryCode in hyphenated groups of four. Display it once.
 */
export const RegisterResponse = v.object({
  deviceKey: v.string(),
  recoveryCode: v.optional(v.string()),
  hello: HelloResponse,
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/**
 * Phones sending prefs get checks success or failure text, outcome and target.checksNumber. Filter successes by minor and failures by issues.
 * Older phones receive kind 'checks' with generic type text and no outcome or checksNumber.
 */
export const PUSH_KINDS = ['approval', 'question', 'failed', 'unknown', 'result', 'held', 'delegation', 'ended', 'checks', 'budget', 'progress'] as const;

/** Progress push turn state. Read using openEnum. */
export const PROGRESS_STATES = ['running', 'done', 'failed', 'stopped'] as const;
/**
 * progress-push sends high-priority Expo data messages without title or body only to devices with PushPrefs.progress enabled.
 * Parse kind progress with this schema. Like SecurityPushData it lacks a target. Update one persistent notification per sessionId.
 * steps counts activities. step gives the current activity title unless prefs.content is 'kind' or device includeTitle is false.
 * Suppress pushes while watching over a socket. Send the latest state at most every 15 seconds per device and session. Send non-running states once immediately.
 */
export const ProgressPushData = v.object({
  kind: v.literal('progress'),
  hostId: Id,
  sessionId: Id,
  turnId: v.string(),
  state: openEnum(PROGRESS_STATES),
  startedAt: IsoTime,
  updatedAt: IsoTime,
  steps: v.optional(v.number()),
  step: v.optional(v.string()),
});

/** Expo notification metadata contains kind and target IDs. eventId stays constant for the same event. */
export const PushData = v.object({
  v: v.literal(1),
  pc: Id,
  eventId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
  kind: openEnum(PUSH_KINDS),
  target: v.object({
    sessionId: Id,
    turnId: v.optional(v.string()),
    queueItemId: v.optional(v.string()),
    approvalId: v.optional(v.string()),
    delegationId: v.optional(v.string()),
    terminal: v.optional(v.boolean()),
    /** For checks only. Match AttentionItem.checks.number in the same session. */
    checksNumber: v.optional(v.number()),
  }),
  /** For checks only. Match the same numbered attention item in this session. */
  outcome: v.optional(openEnum(['pass', 'fail'] as const)),
});

/**
 * Security notifications lack a target and have a separate schema from PushData.
 * Send only to phones advertising security: true. Parse kind security with this schema.
 */
export const SECURITY_PUSH_KIND = 'security' as const;
export const SecurityPushData = v.object({
  v: v.literal(1),
  pc: Id,
  kind: v.literal(SECURITY_PUSH_KIND),
  target: v.object({}),
});

// ---------------------------------------------------------------------------
// Action table
// ---------------------------------------------------------------------------

export type ActionSpec<A extends v.GenericSchema, R extends v.GenericSchema> = {
  /** Strict outgoing phone arguments. */
  readonly args: A;
  /** Leniently parsed PC results. */
  readonly result: R;
  /** Permission group. */
  readonly permission: PermissionGroup;
  /** Feature name. Hide the action unless advertised in hello. */
  readonly feature: Feature;
  /** Long-running action with a 300-second timeout. */
  readonly long?: true;
};

export function action<A extends v.GenericSchema, R extends v.GenericSchema>(spec: ActionSpec<A, R>): ActionSpec<A, R> {
  return spec;
}
export const DeviceInfo = v.object({
  deviceId: Id,
  name: v.string(),
  os: v.string(),
  registeredAt: IsoTime,
  lastSeenAt: v.optional(IsoTime),
  lastTunnel: v.optional(v.string()),
  permission: openEnum(DEVICE_PERMISSIONS),
  current: v.boolean(),
  // Currently omitted from PC responses to phones.
  kind: v.optional(openEnum(DEVICE_KINDS)),
  via: v.optional(openEnum(REGISTER_VIA)),
  /** PC-masked route identity at registration, or null if registered without identity. */
  identity: v.optional(v.nullable(v.string())),
});

export const CALL_STATES = ['not-received', 'processing', 'done', 'unknown'] as const;


// ---------------------------------------------------------------------------
// Data schemas
// ---------------------------------------------------------------------------

// Match desktop EngineId. Gemini returned as an ACP engine alongside copilot and cursor.
export const ENGINE_IDS = ['codex', 'claude', 'grok', 'agy', 'opencode', 'kiro', 'gemini', 'qwen', 'copilot', 'cursor'] as const;
export const SESSION_ROW_STATUSES = ['idle', 'running', 'waiting-approval', 'stopping', 'completed', 'failed', 'interrupted', 'unknown'] as const;
export const TURN_STATUSES = ['running', 'waiting-approval', 'stopping', 'completed', 'failed', 'interrupted', 'unknown'] as const;
export const ENGINE_TERMINAL_STATES = ['working', 'waiting', 'asking', 'ended'] as const;
export const ATTACHMENT_MODES = ['reference', 'copy'] as const;
export const QUEUE_STATES = ['pending', 'held', 'waiting'] as const;
export const STEER_STATUSES = ['sending', 'accepted', 'delivered', 'unknown', 'cancelled'] as const;
export const ACTIVITY_KINDS = ['note', 'reasoning', 'plan', 'command', 'file-change', 'tool', 'web-search', 'image', 'agent', 'notice'] as const;
export const ACTIVITY_ACTIONS = ['read', 'search', 'list'] as const;
export const ACTIVITY_STATUSES = ['running', 'completed', 'failed', 'declined'] as const;
export const FILE_CHANGE_KINDS = ['added', 'deleted', 'renamed', 'modified'] as const;
export const FAILURE_KINDS = ['usage-limit', 'context-window', 'retry-later', 'auth', 'policy', 'sandbox', 'other'] as const;
export const APPROVAL_KINDS = ['command', 'file-change', 'question', 'elicitation', 'browser-origin', 'browser-handoff', 'app-action', 'browser-action'] as const;
export const APPROVAL_STATUSES = ['pending', 'accepted', 'declined', 'expired'] as const;
export const ANSWERED_BY = ['pc', 'device'] as const;
/** Delegation display mode. command represents a shell command (executor.kind shell) and is excluded from direct worker requests. */
export const DELEGATION_MODES = ['research', 'generate', 'command', 'write', 'check'] as const;
export const DELEGATION_ROLES = ROLE_IDS;

/** Policy layer selecting the delegation target (PC PolicyLayer). */
export const POLICY_LAYERS = ['app', 'global', 'project', 'session'] as const;
/** Target resolution basis (PC Delegation.resolved.by). */
// 'auto' indicates automatic policy resolution.
export const DELEGATION_RESOLVED_BY = ['target', 'role', 'mode-role', 'setting', 'auto'] as const;
/** Delegation origin. Defaults to tool, the main agent's delegation tool. */
export const DELEGATION_ORIGINS = ['tool', 'direct'] as const;
/** Delegation executor distinguishes shell commands from engine workers. */
export const DELEGATION_EXECUTORS = ['shell', 'worker'] as const;
export const DELEGATION_STATUSES = ['running', 'completed', 'failed', 'timeout', 'stopped', 'interrupted', 'unknown'] as const;
export const COMPACTION_STATUSES = ['running', 'completed', 'failed', 'interrupted', 'unknown'] as const;
export const COMPACTION_KINDS = ['summary'] as const;
export const COMPACTION_SOURCES = ['thread', 'record'] as const;
export const COMPACTION_TRIGGERS = ['auto'] as const;
export const DISPATCH_STATES = ['pending', 'sent'] as const;
export const INTERRUPTION_REASONS = ['app-exit'] as const;
export const RESULT_FILE_SOURCES = ['changed', 'mentioned'] as const;
export const SEARCH_WHERE = ['prompt', 'reply', 'steer', 'attachment', 'result', 'delegation', 'tool'] as const;
export const SESSION_FILE_KINDS = ['attachment', 'result'] as const;
export const FILE_FILTER_SOURCES = ['', 'attachment', 'result', 'changed'] as const;
export const FILE_FILTER_KINDS = ['', 'image', 'video', 'audio', 'doc', 'code', 'other'] as const;
export const PREVIEW_KINDS = ['text', 'image', 'video', 'audio', 'pdf', 'unsupported'] as const;
export const PC_BROWSE_PURPOSES = ['new-chat', 'project', 'workspace', 'relocate', 'save', 'backup', 'import', 'files', 'custom-skill', 'archive'] as const;
export const PC_ENTRY_KINDS = ['dir', 'file', 'link'] as const;
export const RESTORE_LEFTOVER_KINDS = ['old', 'staging'] as const;
export const DIAGNOSTICS_SECTIONS = ['app', 'engines', 'storage', 'failures', 'errors', 'settings', 'workspace', 'log'] as const;
export const SPEECH_STATES = ['missing', 'downloading', 'verifying', 'ready'] as const;
export const SPEECH_LANGUAGES = ['ko', 'auto', 'en'] as const;
export const ENGINE_STATES = ['checking', 'ready', 'missing', 'unsupported-version', 'login-required', 'usage-limit', 'unknown'] as const;
export const ACCOUNT_KINDS = ['chatgpt', 'claude', 'grok', 'api-key', 'bedrock', 'other', 'none'] as const;
export const LOGIN_STATES = ['starting', 'waiting', 'submitting', 'failed'] as const;
export const LOGIN_INPUTS = ['code'] as const;
export const LOGIN_FAILURES = ['no-url', 'no-pty', 'expired', 'exited'] as const;
export const ENGINE_CAPABILITIES = ['images', 'approvals', 'steer', 'stop', 'resume', 'sandbox', 'compaction', 'summary', 'questions', 'worker', 'accounts'] as const;
/** Supported worker modes (EngineCapabilities.workerModes). Shell command execution falls outside worker modes. */
export const WORKER_MODES = ['research', 'generate', 'write', 'check'] as const;
export const SANDBOX_MODES =['read-only', 'none', 'workspace-write', 'full-access'] as const;
/** One approval mode across PC sessions. Preserve unknown strings when reading. */
export const APPROVAL_MODES = ['ask', 'workspace', 'full'] as const;
/** Engine-provided effort string of 1–40 characters, matching validEffort. */
export const Effort = v.pipe(v.string(), v.minLength(1), v.maxLength(40));

/** Direct delegation limits match parseDelegateTarget in role-policy-resolve (200 characters per field, no empty objects or unknown keys), delegateDirect (20,000 task characters) and the store loader (integer timeoutMinutes 1–120). */
const DelegateTargetText = v.pipe(v.string(), v.maxLength(200), v.check((text) => text.trim().length > 0, 'empty-text'));
/** Partial target. Send only specified fields without filling defaults. Reject empty objects and unknown fields. */
const DelegateTargetArgs = v.pipe(
  v.strictObject({
    engine: v.optional(v.picklist(ENGINE_IDS)),
    model: v.optional(DelegateTargetText),
    effort: v.optional(DelegateTargetText),
    account: v.optional(DelegateTargetText),
  }),
  v.check((target) => Object.values(target).some((value) => value !== undefined), 'target-empty'),
);
/** Preserve task text up to 20,000 characters. Reject whitespace-only input. */
const DelegateTaskText = v.pipe(v.string(), v.maxLength(20000), v.check((text) => text.trim().length > 0, 'task-empty'));
const DelegateFolderText = v.pipe(v.string(), v.maxLength(4096), v.check((text) => text.trim().length > 0, 'folder-empty'));
const DelegateTimeoutMinutes = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(120));

// ---------------------------------------------------------------------------
// Delegation policy schemas
// See shared/role-policy.ts (RolePolicy, RoleEntry, RoleRules, ResolvedPolicy), backend/store.ts readRolePolicy validation
// and setRolePolicy per-scope storage. Avoid PC normalization that drops unknown fields or retired targets and maps read failures to undefined.
// Use the same strict schema for set arguments and ok policies. Reject unknown fields and values but retain rejected layers
// as invalid with raw input. Host-side atomic revision checks, membership, access control and raw reads before normalization require separate implementation.
// ---------------------------------------------------------------------------

export const ROLE_USES = ['delegate', 'main', 'off'] as const;
export const POLICY_PRESETS = ['save', 'balanced', 'best', 'lair-dev', 'custom'] as const;
export const DELEGATION_FREQUENCIES = ['low', 'normal', 'high'] as const;
/** Three policy scopes corresponding to POLICY_LAYERS except app. */
export const POLICY_SCOPES = ['global', 'project', 'session'] as const;
/** UTF-8 byte cap for one serialized JSON policy (PC ROLE_POLICY_MAX_BYTES). Never substitute an item limit or truncate on save. */
export const POLICY_MAX_BYTES = 256 * 1024;
export const POLICY_NOTES_MAX = 2000;

/** Count UTF-8 bytes without Buffer or TextEncoder for React Native and Node. Count unpaired surrogates as three bytes. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) { bytes += 4; index++; }
    else bytes += 3;
  }
  return bytes;
}

/** UTF-8 byte length of the original policy serialized as JSON, or undefined if serialization fails. */
export function rolePolicyBytes(policy: unknown): number | undefined {
  try {
    const text = JSON.stringify(policy);
    return text === undefined ? undefined : utf8ByteLength(text);
  } catch {
    return undefined;
  }
}

function withinPolicyBytes(policy: unknown): boolean {
  const bytes = rolePolicyBytes(policy);
  return bytes !== undefined && bytes <= POLICY_MAX_BYTES;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const other = right as unknown[];
    return left.length === other.length && left.every((item, index) => jsonEqual(item, other[index]));
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && jsonEqual(a[key], b[key]));
}

/** Match PC store validation (model pattern up to 128 characters, effort 24, account 128). The direct 200-character limit does not apply. 'default' explicitly selects the engine default account. */
const PolicyModel = v.pipe(v.string(), v.regex(/^[a-z\d][a-z\d._:/[\]-]{0,127}$/i, 'model-invalid'));
const PolicyEffort = v.pipe(v.string(), v.regex(/^[a-z0-9_-]{1,24}$/, 'effort-invalid'));
const PolicyAccount = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,128}$/, 'account-invalid'));

/** PC RoleTarget accepts legacy gemini for stored data. Check execution support separately. Omitted account differs from 'default'. */
export const RoleTarget = v.strictObject({
  engine: v.picklist(ENGINE_IDS),
  model: PolicyModel,
  effort: v.optional(PolicyEffort),
  account: v.optional(PolicyAccount),
});
export type RoleTarget = v.InferOutput<typeof RoleTarget>;

/** PC TargetMatcher requires only engine. Omitted fields match any value. */
export const TargetMatcher = v.strictObject({
  engine: v.picklist(ENGINE_IDS),
  model: v.optional(PolicyModel),
  effort: v.optional(PolicyEffort),
  account: v.optional(PolicyAccount),
});
export type TargetMatcher = v.InferOutput<typeof TargetMatcher>;

/**
 * PC RoleEntry inherits omitted fields. null explicitly clears targets, first or second at this layer. An empty targets array specifies no targets.
 * use cannot be null. targets gives failover order with a size limit only. Preserve legacy first and second alongside targets.
 */
export const RoleEntry = v.strictObject({
  use: v.optional(v.picklist(ROLE_USES)),
  targets: v.optional(v.nullable(v.array(RoleTarget))),
  byMainEngine: v.optional(v.record(v.picklist(ENGINE_IDS), v.nullable(v.array(RoleTarget)))),
  first: v.optional(v.nullable(RoleTarget)),
  second: v.optional(v.nullable(RoleTarget)),
});
export type RoleEntry = v.InferOutput<typeof RoleEntry>;

const PolicyReviewRounds = v.picklist([0, 1, 2] as const);
/** allowedTargets accepts 'all', [] to deny all, or a list matching any entry. Omission inherits the parent. Preserve these distinctions. */
const PolicyAllowedTargets = v.union([v.literal('all'), v.array(TargetMatcher)]);
const PolicyNotes = v.pipe(v.string(), v.maxLength(POLICY_NOTES_MAX));

/** Rules specified by one layer (PC Partial<RoleRules>). Ordinary rules disallow null. */
export const RoleRulesPartial = v.strictObject({
  frequency: v.optional(v.picklist(DELEGATION_FREQUENCIES)),
  reviewRounds: v.optional(PolicyReviewRounds),
  allowWrite: v.optional(v.boolean()),
  mainApplies: v.optional(v.boolean()),
  startFallback: v.optional(v.boolean()),
  allowedTargets: v.optional(PolicyAllowedTargets),
  notes: v.optional(PolicyNotes),
});

/** Resolved PC RoleRules. Startup failover remains optional for older hosts. */
const RoleRulesFull = v.strictObject({
  frequency: v.picklist(DELEGATION_FREQUENCIES),
  reviewRounds: PolicyReviewRounds,
  allowWrite: v.boolean(),
  mainApplies: v.boolean(),
  startFallback: v.optional(v.boolean()),
  allowedTargets: PolicyAllowedTargets,
  notes: PolicyNotes,
});

const RolePolicyRoles = v.strictObject(v.entriesFromList(ROLE_IDS, v.optional(RoleEntry)));

/**
 * Per-scope PC RolePolicy requires roles and rules. Even {roles:{},rules:{}} enables policy. A null policy
 * in set or a layer read means no stored value and removes the layer on write. Reject unknown fields and values. Limit JSON to 256 KiB UTF-8.
 */
const rolePolicyFields = {
  preset: v.optional(v.picklist(POLICY_PRESETS)),
  roles: RolePolicyRoles,
  rules: RoleRulesPartial,
};

export const RolePolicy = v.pipe(
  v.strictObject(rolePolicyFields),
  v.check((policy) => withinPolicyBytes(policy), 'policy-too-large'),
);
export type RolePolicy = v.InferOutput<typeof RolePolicy>;

const ScopedRolePolicyInput = v.pipe(
  v.strictObject({
    ...rolePolicyFields,
    rules: v.strictObject({
      ...RoleRulesPartial.entries,
      startFallback: v.optional(v.nullable(v.boolean())),
    }),
  }),
  v.check((policy) => withinPolicyBytes(policy), 'policy-too-large'),
);

/** PC ResolvedPolicy includes role and rule values and their source layers. */
const ResolvedSlot = v.strictObject({ target: RoleTarget, source: v.picklist(POLICY_LAYERS) });
const ResolvedRole = v.strictObject({ use: v.picklist(ROLE_USES), useSource: v.picklist(POLICY_LAYERS), targets: v.array(ResolvedSlot) });
export const ResolvedPolicy = v.strictObject({
  active: v.boolean(),
  roles: v.strictObject(v.entriesFromList(ROLE_IDS, ResolvedRole)),
  rules: RoleRulesFull,
  ruleSources: v.strictObject({
    frequency: v.picklist(POLICY_LAYERS),
    reviewRounds: v.picklist(POLICY_LAYERS),
    allowWrite: v.picklist(POLICY_LAYERS),
    mainApplies: v.picklist(POLICY_LAYERS),
    startFallback: v.optional(v.picklist(POLICY_LAYERS)),
    allowedTargets: v.picklist(POLICY_LAYERS),
    notes: v.picklist(POLICY_LAYERS),
  }),
});
export type ResolvedPolicy = v.InferOutput<typeof ResolvedPolicy>;

/** Shared policy.get arguments and result target. Reject unknown fields and IDs from other scopes in each of the three variants. */
export const PolicyScope = v.variant('scope', [
  v.strictObject({ scope: v.literal('global') }),
  v.strictObject({ scope: v.literal('project'), projectId: Id }),
  v.strictObject({ scope: v.literal('session'), sessionId: Id }),
]);
export type PolicyScope = v.InferOutput<typeof PolicyScope>;

/** Opaque string of 1–2048 characters. Return unchanged without parsing, comparing or editing. */
export const PolicyRevision = v.pipe(v.string(), v.minLength(1), v.maxLength(2048));

/**
 * Raw input before normalization. Treat source as opaque. It identifies global delegation settings, project or session rolePolicy, or wire for phone input.
 * json preserves parsed values outside the policy schema, including null. text preserves corrupt input that fails JSON parsing.
 * Omit missing raw input. Never synthesize or automatically resave it.
 */
export const PolicyRaw = v.variant('format', [
  v.object({ format: v.literal('json'), source: v.pipe(v.string(), v.minLength(1)), value: v.unknown() }),
  v.object({ format: v.literal('text'), source: v.pipe(v.string(), v.minLength(1)), text: v.string() }),
]);
export type PolicyRaw = v.InferOutput<typeof PolicyRaw>;

type PolicyWireText = v.InferOutput<typeof WireTextShape>;
/** Layer read result. ok with null policy means no stored value. invalid identifies corrupt or unknown data and unavailable indicates read failure, each with a reason. */
export type PolicyLayerRead =
  | { state: 'ok'; policy: RolePolicy | null; raw?: PolicyRaw }
  | { state: 'invalid' | 'unavailable'; reason: string; reasonI18n?: PolicyWireText; raw?: PolicyRaw };
export type PolicyLayersRead = { global?: PolicyLayerRead; project?: PolicyLayerRead; session?: PolicyLayerRead };
/** Resolution returns ok or unavailable for unreadable required layers or unsupported phone values. Preserve raw when available. */
export type PolicyResolution =
  | { state: 'ok'; value: ResolvedPolicy }
  | { state: 'unavailable'; reason: string; reasonI18n?: PolicyWireText; raw?: unknown };

// These values and validation messages are codes. The phone supplies localized display text.
const POLICY_TEXT_UNREADABLE = 'policy-unreadable';
const POLICY_TEXT_MISSING = 'policy-missing';
const POLICY_TEXT_MISMATCH = 'policy-mismatch';
const POLICY_TEXT_BLOCKED = 'policy-blocked';

const PolicyLayerWire = v.variant('state', [
  v.object({ state: v.literal('ok'), policy: v.optional(v.unknown()), raw: v.optional(PolicyRaw) }),
  v.object({ state: v.literal('invalid'), reason: v.string(), reasonI18n: v.optional(WireTextShape), raw: v.optional(PolicyRaw) }),
  v.object({ state: v.literal('unavailable'), reason: v.string(), reasonI18n: v.optional(WireTextShape), raw: v.optional(PolicyRaw) }),
]);
const PolicyResolutionWire = v.variant('state', [
  v.object({ state: v.literal('ok'), value: v.unknown() }),
  v.object({ state: v.literal('unavailable'), reason: v.string(), reasonI18n: v.optional(WireTextShape), raw: v.optional(v.unknown()) }),
]);
const PolicyGetWire = v.object({
  target: PolicyScope,
  projectId: v.nullable(Id),
  layers: v.strictObject({
    global: v.optional(PolicyLayerWire),
    project: v.optional(PolicyLayerWire),
    session: v.optional(PolicyLayerWire),
  }),
  inherited: PolicyResolutionWire,
  effective: PolicyResolutionWire,
  editable: v.boolean(),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
  revision: PolicyRevision,
});
type PolicyGetWireValue = v.InferOutput<typeof PolicyGetWire>;

/** Reject structurally inconsistent host responses. Host responsibilities remain separate. */
function policyGetConsistent(wire: PolicyGetWireValue): boolean {
  const { target, projectId, layers } = wire;
  if (target.scope === 'global' && projectId !== null) return false;
  if (target.scope === 'project' && projectId !== target.projectId) return false;
  const needed: string[] = target.scope === 'global' ? ['global']
    : target.scope === 'project' ? ['global', 'project']
      : projectId === null ? ['global', 'session'] : ['global', 'project', 'session'];
  const present = POLICY_SCOPES.filter((key) => layers[key] !== undefined);
  if (present.length !== needed.length || present.some((key) => !needed.includes(key))) return false;
  const allOk = present.every((key) => layers[key]?.state === 'ok');
  const parentsOk = present.filter((key) => key !== target.scope).every((key) => layers[key]?.state === 'ok');
  if (wire.editable && !allOk) return false;
  if (wire.effective.state === 'ok' && !allOk) return false;
  if (wire.inherited.state === 'ok' && !parentsOk) return false;
  return true;
}

function readPolicyLayer(layer: v.InferOutput<typeof PolicyLayerWire>): { layer: PolicyLayerRead; downgraded: boolean } {
  if (layer.state !== 'ok') {
    return {
      layer: { state: layer.state, reason: layer.reason, ...(layer.reasonI18n ? { reasonI18n: layer.reasonI18n } : {}), ...(layer.raw ? { raw: layer.raw } : {}) },
      downgraded: false,
    };
  }
  // Preserve an unreadable policy as invalid with host-supplied raw input or the received value as fallback.
  const downgrade = (reason: string, raw: PolicyRaw | undefined): { layer: PolicyLayerRead; downgraded: boolean } =>
    ({ layer: { state: 'invalid', reason, ...(raw ? { raw } : {}) }, downgraded: true });
  if (!('policy' in layer)) return downgrade(POLICY_TEXT_MISSING, layer.raw);
  if (layer.policy === null) {
    if (layer.raw && !(layer.raw.format === 'json' && layer.raw.value === null)) return downgrade(POLICY_TEXT_MISMATCH, layer.raw);
    return { layer: { state: 'ok', policy: null, ...(layer.raw ? { raw: layer.raw } : {}) }, downgraded: false };
  }
  const parsed = v.safeParse(RolePolicy, layer.policy);
  if (!parsed.success) return downgrade(POLICY_TEXT_UNREADABLE, layer.raw ?? { format: 'json', source: 'wire', value: layer.policy });
  // Never mark normalized data as valid when it differs from raw input.
  if (layer.raw && !(layer.raw.format === 'json' && jsonEqual(layer.raw.value, parsed.output))) return downgrade(POLICY_TEXT_MISMATCH, layer.raw);
  return { layer: { state: 'ok', policy: parsed.output, ...(layer.raw ? { raw: layer.raw } : {}) }, downgraded: false };
}

function readPolicyResolution(resolution: v.InferOutput<typeof PolicyResolutionWire>, blocked: boolean): PolicyResolution {
  if (resolution.state === 'unavailable') {
    return {
      state: 'unavailable',
      reason: resolution.reason,
      ...(resolution.reasonI18n ? { reasonI18n: resolution.reasonI18n } : {}),
      ...(resolution.raw !== undefined ? { raw: resolution.raw } : {}),
    };
  }
  if (blocked) return { state: 'unavailable', reason: POLICY_TEXT_BLOCKED, ...(resolution.value !== undefined ? { raw: resolution.value } : {}) };
  const parsed = v.safeParse(ResolvedPolicy, resolution.value);
  if (!parsed.success) return { state: 'unavailable', reason: POLICY_TEXT_UNREADABLE, ...(resolution.value !== undefined ? { raw: resolution.value } : {}) };
  return { state: 'ok', value: parsed.output };
}

export type PolicyGetResult = {
  target: PolicyScope;
  projectId: string | null;
  layers: PolicyLayersRead;
  inherited: PolicyResolution;
  effective: PolicyResolution;
  editable: boolean;
  reason?: string;
  reasonI18n?: PolicyWireText;
  revision: string;
};

function readPolicyGet(wire: PolicyGetWireValue): PolicyGetResult {
  const layers: PolicyLayersRead = {};
  let anyDowngraded = false;
  let parentDowngraded = false;
  for (const key of POLICY_SCOPES) {
    const entry = wire.layers[key];
    if (!entry) continue;
    const read = readPolicyLayer(entry);
    layers[key] = read.layer;
    if (read.downgraded) {
      anyDowngraded = true;
      if (key !== wire.target.scope) parentDowngraded = true;
    }
  }
  const inherited = readPolicyResolution(wire.inherited, parentDowngraded);
  const effective = readPolicyResolution(wire.effective, anyDowngraded);
  // Block editing if any layer or resolved value is unreadable on the phone, even when the host allows editing.
  const editable = wire.editable && !anyDowngraded && inherited.state === 'ok' && effective.state === 'ok';
  const unresolved = inherited.state !== 'ok' ? inherited : effective.state !== 'ok' ? effective : undefined;
  const reason = wire.reason ?? (wire.editable && !editable ? (anyDowngraded ? POLICY_TEXT_UNREADABLE : unresolved?.state === 'unavailable' ? unresolved.reason : POLICY_TEXT_UNREADABLE) : undefined);
  return {
    target: wire.target,
    projectId: wire.projectId,
    layers,
    inherited,
    effective,
    editable,
    ...(reason !== undefined ? { reason } : {}),
    ...(wire.reasonI18n ? { reasonI18n: wire.reasonI18n } : {}),
    revision: wire.revision,
  };
}

/** policy.get reads layers, resolution, editability and revision together. Block edits and preserve raw input if phone parsing disagrees with the host. */
export const PolicyGetResult = v.pipe(
  PolicyGetWire,
  v.check(policyGetConsistent, 'policy-scope-mismatch'),
  v.transform(readPolicyGet),
);
export const TERMINAL_KINDS = ['shell', 'engine'] as const;
export const TERMINAL_STATES = ['starting', 'running', 'resting', 'ended'] as const;
export const TERMINAL_LOOKS = ['lair', 'editor', 'card', 'minimal', 'wt', 'd2coding'] as const;
export const TERMINAL_THEMES = ['auto', 'app', 'vscode', 'tokyo', 'catppuccin', 'campbell', 'one', 'gruvbox', 'solarized', 'rosepine', 'dracula', 'nord', 'paper'] as const;
export const SIDEBAR_MODES = ['push', 'overlay'] as const;
// Read response languages, engine versions and app update status using openEnum.
export const ANSWER_LANGUAGE_CODES = ['ko', 'en', 'ja', 'zh'] as const;
export const ANSWER_LANGUAGE_SETTINGS = ['screen', 'written', ...ANSWER_LANGUAGE_CODES] as const;
export const ANSWER_LANGUAGE_REASONS = ['setting', 'screen', 'written', 'previous'] as const;
export const ENGINE_INSTALL_PHASES = ['receiving', 'installing', 'checking', 'waiting'] as const;
export const ENGINE_SOURCE_KINDS = ['official', 'npm', 'brew', 'winget', 'desktop-app', 'explicit', 'unknown'] as const;
export const ENGINE_CHANNELS = ['stable', 'alpha'] as const;
export const APP_UPDATE_PHASES = ['off', 'idle', 'checking', 'available', 'downloading', 'verifying', 'ready', 'applying', 'error'] as const;
export const APP_UPDATE_OUTCOMES = ['updated', 'rolled-back', 'held', 'unknown'] as const;
// Read document sources, web sources and common memory using openEnum.
export const DOC_KINDS = ['pdf', 'docx', 'xlsx', 'csv', 'text', 'image', 'unknown', 'unsupported'] as const;
export const DOC_STATES = ['queued', 'reading', 'done', 'partial', 'failed', 'unsupported'] as const;
export const DOC_LOC_KINDS = ['page', 'block', 'cells', 'lines', 'image'] as const;
export const SOURCE_ORIGINS = ['request', 'project'] as const;
export const SOURCE_MODES = ['reference', 'copy'] as const;
export const SOURCE_FEED_MODES = ['full', 'search'] as const;
export const SOURCE_HEALTH = ['ok', 'unread', 'needs-reread', 'changed', 'original-missing'] as const;
export const EVIDENCE_MISMATCH_REASONS = ['changed', 'missing', 'removed', 'unavailable'] as const;
export const WEB_SITE_CONTROLS = ['enforced', 'search-only', 'none'] as const;
export const WEB_SEARCH_STATUSES = ['ok', 'empty', 'failed', 'unknown'] as const;
export const WEB_CITE_STATES = ['opened', 'listed', 'open-failed', 'open-unknown', 'same-host', 'trimmed', 'unknown'] as const;
export const MEMORY_DELIVERY_STATES = ['sent', 'withdrawn', 'off'] as const;
export const MEMORY_DELIVERY_REASONS = ['temporary', 'session-off', 'empty'] as const;
export const MEMORY_SCOPES = ['global', 'project', 'session'] as const;
export const MEMORY_HOWS = ['manual', 'candidate', 'auto'] as const;
export const MEMORY_LOG_ACTIONS = ['add', 'edit', 'move', 'delete'] as const;
export const MEMORY_CANDIDATE_STATES = ['pending', 'saved', 'dismissed', 'duplicate'] as const;
export const MEMORY_CANDIDATE_BLOCKED = ['unsaved-result', 'temporary', 'session-off'] as const;
export const MEMORY_AUTO_SKIPPED = ['sensitive', 'limit', 'scope'] as const;
export const MEMORY_CANDIDATE_EDITED = ['at-save', 'later'] as const;
export const MEMORY_FAIL_CODES = ['stale', 'limit', 'sensitive', 'invalid', 'not-found', 'blocked'] as const;
export const AUTO_COMPACT_VALUES = [50, 70] as const;
export const GIT_REPO_STATES = ['missing', 'none', 'ignored', 'ok'] as const;
export const CHANGE_GROUPS = ['unstaged', 'staged'] as const;
export const CHANGE_ENTRY_KINDS = ['added', 'deleted', 'modified', 'conflict'] as const;
export const CHANGE_MARKS = ['M', 'U', 'A', 'D', 'R', '!'] as const;
export const RULE_SCOPES = ['user', 'workspace'] as const;
/** commonRules.update cleanup (ai-instructions). file keeps file text and removes the Lair block. rule keeps the block and removes the marked file region. */
export const COMMON_RULE_FILE_KEEPS = ['file', 'rule'] as const;
/** Match src/backend/requests/rules.ts commonRules.update limits. Only the PC checks the 32 KiB block total, forbidden Lair marker lines and absolute link paths. */
export const COMMON_RULE_TITLE_MAX = 160;
export const COMMON_RULE_FILE_TEXT_MAX = 2_097_152;
const RuleProjectId = v.pipe(v.string(), v.regex(/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i));
const RuleCount = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER));
export const COMMON_RULES_TARGET_STATES = ['missing', 'plain', 'block', 'drift', 'broken', 'unavailable'] as const;
export const RULE_FILE_KINDS = ['user', 'project', 'local', 'managed', 'memory', 'other'] as const;
export const RULE_SAVE_KINDS = ['saved', 'conflict'] as const;
export const COMMON_RULES_ACTIONS = ['created', 'inserted', 'updated', 'removed', 'same', 'drift', 'skipped', 'none'] as const;
export const PROJECT_RULE_NAMES = ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.override.md'] as const;
export const PROJECT_SCRIPT_SOURCES = ['package', 'make'] as const;
export const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
export const HANDOFF_MODES = ['full', 'delta'] as const;
export const HANDOFF_SOURCES = ['thread', 'record'] as const;
export const ATTENTION_KINDS = ['approval', 'question', 'failed', 'unknown', 'held', 'result', 'delegation', 'checks', 'budget', 'browser-wait'] as const;
export const BLOCKER_KINDS = ['active-work', 'storage-error', 'copy-saving', 'send-pending', 'busy-terminals', 'unsaved'] as const;
/** 'setting' represents an unsaved settings value. Older phones read it as an unknown type in this open list. */
export const UNSAVED_KINDS = ['draft', 'rule-file', 'common-rules', 'edit-file', 'setting'] as const;
export const APP_RESTARTING_REASONS = ['restart', 'restore'] as const;

/** Session revision. */
export const Rev = v.object({ epoch: v.string(), n: v.number() });
export type Rev = v.InferOutput<typeof Rev>;

export const Usage = v.object({
  inputTokens: v.number(),
  cachedInputTokens: v.nullable(v.number()),
  outputTokens: v.number(),
});

/** Canonical video scene kinds. The build generates src/shared/schedule-lists.ts for PC BoardClipFrameKind without requiring a shared import here. */
export const SCENE_KINDS = ['start', 'change', 'interval', 'end'] as const;
/**
 * Attachment with optional scene and durationMs under attachment-scenes.
 * Fetch scene images, including excluded scenes, via existing attachment targets on GET /lair/file and /lair/thumb.
 */
export const Attachment = v.object({
  id: Id,
  name: v.string(),
  path: v.string(),
  size: v.number(),
  mode: openEnum(ATTACHMENT_MODES),
  createdAt: IsoTime,
  /** Captured video scenes sharing a clipId form one group. Omit source video paths and card IDs. */
  scene: v.optional(v.object({ clipId: Id, ms: v.number(), kind: openEnum(SCENE_KINDS), durationMs: v.number() })),
  /** Video duration in ms read from mp4, mov or m4v headers at attachment time. Absent on older or unreadable attachments. */
  durationMs: v.optional(v.number()),
});
export type Attachment = v.InferOutput<typeof Attachment>;

export const Steer = v.object({
  id: Id,
  text: v.string(),
  createdAt: IsoTime,
  status: openEnum(STEER_STATUSES),
  /** activity-more attachments sent with this steer. Fetch via {sessionId,turnId,attachmentId}. */
  attachments: v.optional(readList(Attachment)),
  summary: Summary,
  /** Delegation result IDs carried by this steer (PC Steer.delivery, delegation-state). Present only for result batches. */
  delivery: v.optional(v.array(Id)),
});

export const Activity = v.object({
  id: Id,
  kind: openEnum(ACTIVITY_KINDS),
  action: v.optional(openEnum(ACTIVITY_ACTIONS)),
  status: openEnum(ACTIVITY_STATUSES),
  title: v.string(),
  titleI18n: v.optional(WireTextShape),
  detail: v.optional(v.string()),
  detailI18n: v.optional(WireTextShape),
  /** Expanded lines with original text, key and prefix. Fall back to detail. */
  detailItemsI18n: v.optional(v.array(v.object({ raw: v.string(), text: v.optional(WireTextShape), label: v.optional(v.string()) }))),
  truncated: v.optional(v.boolean()),
  exitCode: v.optional(v.number()),
  durationMs: v.optional(v.number()),
  diffStat: v.optional(v.object({ added: v.number(), removed: v.number() })),
  searchExempt: v.optional(v.boolean()),
  titleCut: v.optional(v.boolean()),
  progressOnly: v.optional(v.boolean()),
  /** activity-more preserves the PC image path viewed by the AI. Fetch via {sessionId,turnId,replyImage: imagePath}. */
  imagePath: v.optional(v.string()),
  /** activity-more preserves the PC label for another AI engine CLI or registered delegation script invoked by an engine shell command. Skip phone reclassification. */
  shellDelegation: v.optional(v.string()),
  /** activity-more ID of another session linked by a start notice (kind notice). */
  sessionId: v.optional(Id),
  startedAt: IsoTime,
  completedAt: v.optional(IsoTime),
  summary: Summary,
});
export type Activity = v.InferOutput<typeof Activity>;

export const ApprovalQuestion = v.object({
  question: v.string(),
  header: v.string(),
  options: v.array(v.object({ label: v.string(), description: v.string() })),
  multiSelect: v.boolean(),
});

/** One app action approval plan step (v2, approvals-v2). */
export const ApprovalAppActionStep = v.object({
  action: v.string(),
  title: v.string(),
  target: v.optional(v.string()),
  preview: v.optional(v.array(v.string())),
  irreversible: v.optional(v.boolean()),
  problem: v.optional(v.string()),
  /** Wire keys for app-generated problem and result text. Localize known keys on the phone and otherwise display the original. */
  problemI18n: v.optional(WireTextShape),
  status: openEnum(['pending', 'running', 'done', 'failed', 'skipped', 'not-run'] as const),
  result: v.optional(v.string()),
  resultI18n: v.optional(WireTextShape),
});
/** App action plan. state is independent of Approval.status. */
export const ApprovalAppActionPlan = v.object({
  id: Id,
  title: v.string(),
  steps: v.array(ApprovalAppActionStep),
  state: openEnum(['waiting', 'running', 'stopped', 'finished', 'rejected'] as const),
  stopRequested: v.optional(v.boolean()),
  summary: v.optional(Summary),
});
/** App action chain. Acceptance raises this chain's limit once by extend. */
export const ApprovalAppActionChain = v.object({
  count: v.number(),
  limit: v.number(),
  extend: v.number(),
  path: v.array(v.string()),
  next: v.optional(v.string()),
});
/** App action approval. truncated indicates remote shortening when true, full content when false and unknown status when absent. */
export const ApprovalAppAction = v.object({
  action: v.string(),
  title: v.string(),
  targets: v.optional(v.array(v.string())),
  change: v.optional(v.object({
    from: v.string(),
    to: v.string(),
    /** Ordered literal and localizable fragments equivalent to from. Localize known keys or fall back to from. */
    fromI18n: v.optional(v.array(v.union([v.string(), WireTextShape]))),
    /** Ordered literal and localizable fragments equivalent to to. Localize known keys or fall back to to. */
    toI18n: v.optional(v.array(v.union([v.string(), WireTextShape]))),
  })),
  undo: v.optional(v.string()),
  /** Localizable fragment equivalent to undo. Fall back to undo for unknown keys. */
  undoI18n: v.optional(WireTextShape),
  irreversible: v.optional(v.boolean()),
  external: v.optional(v.boolean()),
  /** Argument summary with secrets masked by the PC. */
  details: v.optional(v.string()),
  /** Ordered literal and localizable fragments equivalent to details. Fall back to details for unknown keys. Omit fragments when details is shortened. */
  detailsI18n: v.optional(v.array(v.union([v.string(), WireTextShape]))),
  plan: v.optional(ApprovalAppActionPlan),
  chain: v.optional(ApprovalAppActionChain),
  truncated: v.optional(v.boolean()),
});

// ---------------------------------------------------------------------------
// Phone approval, activity, input and session extensions
// ---------------------------------------------------------------------------
// Advertise these additive approval schemas via FEATURES. Use PC decisions, allowlists and limits.
// Canonical lists generate src/shared/schedule-lists.ts for PC types in browser-origins.ts, approval.ts, browser-wait.ts and request-budget.ts without importing shared here.
export const BROWSER_ORIGIN_SCOPES = ['once', 'project', 'project-all'] as const;
export const BROWSER_ACTION_RISKS = ['payment', 'delete', 'send', 'account', 'submit', 'unknown', 'credential', 'upload'] as const;
/** Allowed origins result excluding allowed from PC BrowserOriginsResult. */
const BrowserOriginsViewShape = v.object({
  origins: v.array(v.string()),
  /** Required through remote version 51 for older phones. Always false since blanket site access was removed. */
  allSites: v.optional(v.boolean()),
  grants: v.optional(v.array(v.object({ origin: v.string(), risk: openEnum(BROWSER_ACTION_RISKS) }))),
});
const BrowserFolderArg = v.pipe(v.string(), v.minLength(1));
/** PC schemas for browser storage, history, Tailscale Serve and lair command installation. openEnum maps unknown values to UNRECOGNIZED. */
const BROWSER_STORAGE_MODES = ['project', 'shared'] as const;
const BROWSER_HISTORY_WHO = ['all', 'user', 'agent'] as const;
const BROWSER_HISTORY_RANGES = ['hour', 'day', 'week', 'month', 'all'] as const;
const BrowserHistoryPageShape = v.object({
  entries: v.array(v.object({ id: v.string(), at: v.number(), who: openEnum(['user', 'agent'] as const), origin: v.string(), url: v.optional(v.string()), title: v.optional(v.string()), sid: v.optional(v.string()) })),
  nextOffset: v.optional(v.number()),
});
const TailscaleServeStateShape = v.object({
  phase: openEnum(['missing', 'stopped', 'needs-login', 'needs-machine-auth', 'ready', 'on', 'conflict', 'needs-approval', 'denied', 'error'] as const),
  servePort: v.optional(v.number()), owned: v.optional(v.boolean()), suggestedPort: v.optional(v.number()), httpsAllowed: v.optional(v.boolean()),
  address: v.nullable(v.string()), command: v.string(), offCommand: v.string(),
  existingProxy: v.nullable(v.string()), approvalUrl: v.nullable(v.string()), hint: v.nullable(v.string()), detail: v.nullable(v.string()),
});
const CliInstallStatusShape = v.object({
  state: openEnum(['installed', 'missing', 'other', 'package', 'dev', 'unsupported'] as const),
  door: v.optional(v.object({ state: openEnum(['open', 'off', 'refused'] as const), reason: v.optional(v.string()) })),
  path: v.optional(v.string()), onPath: v.optional(v.boolean()),
  reason: v.optional(openEnum(['new-terminal', 'failed', 'other-owner', 'dev-run'] as const)),
});
export const BROWSER_APPROVAL_OPS = ['click', 'press', 'type', 'dialog', 'fill-login', 'fill-code', 'fill-profile', 'upload'] as const;
export const ELICITATION_MODES = ['form', 'url', 'unsupported'] as const;
export const ELICITATION_FIELD_TYPES = ['string', 'number', 'integer', 'boolean', 'select', 'multiselect'] as const;
export const ELICITATION_FIELD_FORMATS = ['email', 'uri', 'date', 'date-time'] as const;
export const BROWSER_WAIT_KINDS = ['handoff', 'takeover'] as const;
export const BROWSER_WAIT_STATES = ['waiting', 'returned', 'closed'] as const;
/** Persistent command tool types (CommandAllowItem.tool and Approval.repeat.tool). PC command-allows.ts uses the same generated list. */
export const COMMAND_ALLOW_TOOLS = ['bash', 'powershell', 'exec'] as const;
/** BrowserWaitItem.auto distinguishes idle after interaction from untouched. PC shared/browser-wait.ts uses the same generated list. */
export const BROWSER_GIVE_BACK_AUTOS = ['idle', 'untouched'] as const;
// Budget sizes, states and counters. turn.send, turn.multiSend and budget.decide share the generated size list with PC validation.
export const BUDGET_SIZES = [1, 2, 4, 8, 'unlimited'] as const;
export const BUDGET_STATES = ['open', 'halted', 'closed'] as const;
export const BUDGET_COUNTERS = ['time', 'delegations', 'commands', 'reviews', 'checks'] as const;
/** Canonical BudgetView.parts[].kind values. PC src/logic/budget-display.ts derives types from generated src/shared/schedule-lists.ts. */
export const BUDGET_PART_KINDS = ['time', 'delegations', 'commands', 'reviews', 'checks', 'tools', 'failures', 'retries'] as const;
/** Canonical ranges per default budget unit (request-budget-settings, time in minutes). PC BUDGET_UNIT_RANGE derives from generated src/shared/schedule-lists.ts. */
export const BUDGET_UNIT_MIN = { timeMinutes: 10, delegations: 1, commands: 1, reviews: 1, checks: 1 } as const;
export const BUDGET_UNIT_MAX = { timeMinutes: 1440, delegations: 999, commands: 99, reviews: 99, checks: 99 } as const;
// QueueItem.waitKind and waitingFor.kind derive from PC wait data (prep, children, admin, engineUpdate).
export const QUEUE_WAIT_KINDS = ['folder', 'prep', 'admin', 'engine-update', 'children'] as const;

// activity-more copies stored PC values without phone reclassification.
/**
 * Codex subagent (Turn.nativeAgents). Include hasResult and resultTruncated only. Fetch full text via record.delegation
 * using delegationId native:<turnId>:<agentId>. Preserve PC state including unknown values alongside starting, running, completed, failed, interrupted, closed and unconfirmed.
 */
export const NativeAgentItem = v.object({
  id: Id,
  parentThreadId: v.optional(v.string()),
  callId: v.optional(v.string()),
  path: v.optional(v.string()),
  task: v.optional(v.string()),
  requestedModel: v.optional(v.string()),
  requestedEffort: v.optional(v.string()),
  model: v.optional(v.string()),
  configuredModel: v.optional(v.string()),
  configuredEffort: v.optional(v.string()),
  state: v.string(),
  error: v.optional(v.string()),
  hasResult: v.optional(v.boolean()),
  resultTruncated: v.optional(v.boolean()),
  startedAt: IsoTime,
  completedAt: v.optional(IsoTime),
});
/** Automatic app approval under the current mode (Turn.autoApprovals). Copy stored PC values separately and preserve Turn.approvals. */
export const AutoApprovalItem = v.object({
  id: Id,
  kind: openEnum(APPROVAL_KINDS),
  command: v.optional(v.string()),
  cwd: v.string(),
  at: IsoTime,
  summary: Summary,
  /** On PCs advertising auto-approval-rowless, omission excludes this entry from grouped approvals without individual rows. */
  rowless: v.optional(v.literal(true)),
});
/** Fixed record of another session referenced by the request (Turn.chatRefs), copied from stored PC ChatRefRecord. */
export const ChatRefItem = v.object({
  id: Id,
  title: v.string(),
  readAt: IsoTime,
  excerpt: v.optional(v.string()),
  chars: v.optional(v.number()),
  trimmed: v.optional(v.literal(true)),
  missing: v.optional(v.string()),
});
/** Send Activity.imagePath and reply image src via replyImage (activity-more) for PC image validation. */
export const FileTargetReplyImage = v.object({ sessionId: Id, turnId: Id, replyImage: v.string() });

// Input fields copied from the PC (take-over, send-cancel, budget).
export const LastCanceledView = v.object({
  id: Id,
  at: IsoTime,
  title: v.string(),
  files: v.number(),
  freshThread: v.optional(v.literal(true)),
  steer: v.optional(v.literal(true)),
});
/** Request budget (SessionView.budget, budget). Omit closed budgets. Use budget.decide to extend or end a halted budget. */
export const BudgetView = v.object({
  id: Id,
  openedAt: IsoTime,
  state: openEnum(BUDGET_STATES),
  limits: v.object({ timeMinutes: v.number(), delegations: v.number(), commands: v.number(), reviews: v.number(), checks: v.number() }),
  unlimited: v.optional(v.literal(true)),
  used: v.object({ activeMs: v.number(), delegations: v.number(), commands: v.number(), reviews: v.number(), checks: v.number(), tools: v.number(), failures: v.number(), retries: v.number() }),
  activeSince: v.optional(IsoTime),
  halt: v.optional(v.object({ reason: openEnum(BUDGET_COUNTERS), at: IsoTime })),
  /** PC RequestBudget.autoContinue summary. count tracks continuations and stopped indicates user cancellation. */
  autoContinue: v.optional(v.object({ count: v.number(), stopped: v.optional(v.literal(true)) })),
  /** Match PC budget bar segments and order. Use long format when halted and measure elapsed running time at projection. */
  parts: v.optional(v.array(v.object({ kind: v.picklist(BUDGET_PART_KINDS), used: v.number(), limit: v.optional(v.number()) }))),
});
/** One turn.multiSend target. The phone generates a requestId per target. */
export const MultiSendTarget = v.object({ sessionId: Id, requestId: Id, budgetSize: v.optional(v.picklist(BUDGET_SIZES)) });
/** Per-target send result. Preserve PC failure code, i18n and message with paths masked. */
export const MultiSendResultItem = v.object({ sessionId: Id, ok: v.boolean(), code: v.optional(v.string()), message: v.optional(v.string()), i18n: v.optional(WireTextShape) });

/** Flattened PC ElicitationField for MCP forms (elicitation-answer). label gives the title. Preserve tool-supplied names, descriptions and option text. */
export const ApprovalElicitationField = v.object({
  name: v.string(),
  label: v.string(),
  description: v.optional(v.string()),
  required: v.boolean(),
  type: openEnum(ELICITATION_FIELD_TYPES),
  options: v.optional(v.array(v.object({ value: v.string(), label: v.string() }))),
  format: v.optional(openEnum(ELICITATION_FIELD_FORMATS)),
  minLength: v.optional(v.number()),
  maxLength: v.optional(v.number()),
  minimum: v.optional(v.number()),
  maximum: v.optional(v.number()),
  minItems: v.optional(v.number()),
  maxItems: v.optional(v.number()),
  default: v.optional(v.union([v.string(), v.number(), v.boolean(), v.array(v.string())])),
});
/** Tool prompt (kind 'elicitation', elicitation-answer). Render fields for form, open the link for url and allow only rejection or cancellation for unsupported. Answer via approval.respond{decision,content}. */
export const ApprovalElicitation = v.object({
  serverName: v.string(),
  mode: openEnum(ELICITATION_MODES),
  message: v.string(),
  fields: v.optional(v.array(ApprovalElicitationField)),
  url: v.optional(v.string()),
  elicitationId: v.optional(v.string()),
});
/**
 * Risky agent action approval (kind 'browser-action', browser-approvals). Render page-supplied names, text and phrases as plain text only.
 * Existing /lair/file and /lair/thumb targets cannot read browserAction.image. Only PCs advertising approval-evidence-image send image and rect for record.browserCapture.
 */
export const ApprovalBrowserAction = v.object({
  risks: v.array(openEnum(BROWSER_ACTION_RISKS)),
  op: openEnum(BROWSER_APPROVAL_OPS),
  origin: v.string(),
  url: v.string(),
  target: v.optional(v.object({ role: v.string(), name: v.string() })),
  destination: v.optional(v.string()),
  text: v.optional(v.string()),
  dialog: v.optional(v.string()),
  fill: v.optional(v.object({ part: openEnum(['login', 'code', 'profile'] as const), kinds: v.array(v.string()), count: v.number(), section: v.optional(v.string()), index: v.optional(v.number()) })),
  insecure: v.optional(v.boolean()),
  /** When present, allow persistent site approval (scope project). Otherwise approve once only. */
  remember: v.optional(v.boolean()),
  files: v.optional(v.array(v.object({ name: v.string(), size: v.number() }))),
  /** approval-evidence-image includes the capture ID and pixel dimensions for this approval. Fetch via record.browserCapture{sessionId, turnId, captureId: id}. Older PCs omit it. */
  image: v.optional(v.object({ id: Id, width: v.number(), height: v.number() })),
  /** approval-evidence-image target bounds normalized to 0–1 within the image. Older PCs omit them. */
  rect: v.optional(v.object({ x: v.number(), y: v.number(), width: v.number(), height: v.number() })),
});
/** Persistent command permission for this session (command-allow-list), flattened from PC CommandAllow. */
export const CommandAllowItem = v.object({
  id: Id,
  engine: openEnum(ENGINE_IDS),
  tool: openEnum(COMMAND_ALLOW_TOOLS),
  command: v.string(),
  cwd: v.string(),
  at: IsoTime,
  from: v.optional(openEnum(['local', 'device'] as const)),
});
/** Browser tab awaiting user handback (Turn.browserWaits, browser-approvals). Reply via turn.send{waitId}. The PC shortens and masks reason and url. */
export const BrowserWaitItem = v.object({
  id: Id,
  kind: openEnum(BROWSER_WAIT_KINDS),
  reason: v.optional(v.string()),
  url: v.optional(v.string()),
  at: IsoTime,
  state: openEnum(BROWSER_WAIT_STATES),
  endedAt: v.optional(IsoTime),
  auto: v.optional(openEnum(BROWSER_GIVE_BACK_AUTOS)),
});

export const Approval = v.object({
  id: Id,
  attemptId: Id,
  itemId: v.optional(Id),
  kind: openEnum(APPROVAL_KINDS),
  command: v.optional(v.string()),
  cwd: v.string(),
  reason: v.optional(v.string()),
  /** Wire key for reason when the PC record contains reasonI18n. Omitted for regenerated masked reasons such as browser takeover. */
  reasonI18n: v.optional(WireTextShape),
  details: v.optional(v.string()),
  /** External browser-origin approval address in scheme://host[:port] form. */
  origin: v.optional(v.string()),
  /** approval-raise mirrors PC eligibility to approve and grant full session access (approval.respond.raiseToFull). Present only for pending approvals. */
  canRaise: v.optional(v.boolean()),
  /** browser-approvals URL requested for external access or current at takeover. */
  url: v.optional(v.string()),
  /** browser-approvals scopes offered by the PC. Skip selection when absent. Send the chosen scope via approval.respond.scope. */
  scopes: v.optional(v.array(openEnum(BROWSER_ORIGIN_SCOPES))),
  /** browser-approvals scope saved by the PC for an accepted approval. */
  scope: v.optional(openEnum(BROWSER_ORIGIN_SCOPES)),
  browserAction: v.optional(ApprovalBrowserAction),
  /** browser-approvals tab ID for takeover. */
  tabId: v.optional(v.string()),
  /** browser-approvals record of choosing AI continuation when accepting takeover. */
  handoffNext: v.optional(openEnum(['agent'] as const)),
  questions: v.optional(v.array(ApprovalQuestion)),
  answers: v.optional(v.record(v.string(), v.string())),
  elicitation: v.optional(ApprovalElicitation),
  action: v.optional(v.picklist(['accept', 'decline', 'cancel'] as const)),
  content: v.optional(v.record(v.string(), v.any())),
  status: openEnum(APPROVAL_STATUSES),
  createdAt: IsoTime,
  resolvedAt: v.optional(IsoTime),
  answeredBy: v.optional(v.union([
    v.object({ by: v.literal('pc') }),
    v.object({ by: v.literal('device'), deviceId: Id, name: v.string() }),
  ])),
  summary: Summary,
  /** For app-action with unknown type, state or unreadable structure, show only summary and disable acceptance. */
  appAction: v.optional(ApprovalAppAction),
  /** Include only for actual shell commands with complete unmasked command text. Omit on downgraded cards. */
  repeat: v.optional(v.object({ tool: openEnum(COMMAND_ALLOW_TOOLS) })),
  /** User approval granting persistent permission in this session. */
  allowedFor: v.optional(openEnum(['session'] as const)),
  /** Automatic approval via the session allowlist. Send as completed only to newer phones. */
  allowedBy: v.optional(openEnum(['session'] as const)),
});

export const FileChangeSummary = v.object({
  path: v.string(),
  kind: openEnum(FILE_CHANGE_KINDS),
  added: v.number(),
  removed: v.number(),
});

export const AgentReport = v.object({
  verified: v.optional(v.array(v.string())),
  remaining: v.optional(v.array(v.string())),
});

export const RuleFile = v.object({
  path: v.string(),
  kind: openEnum(RULE_FILE_KINDS),
  label: v.optional(v.string()),
  tokens: v.optional(v.number()),
});

export const AppliedRules = v.object({
  files: v.optional(v.array(RuleFile)),
  app: v.object({ version: v.string(), chars: v.number() }),
  memoryDir: v.optional(v.string()),
});

/** Canonical app action outcomes, display categories, work cards and worker activities. Generated src/shared/schedule-lists.ts supplies app-action-wire, request-budget and delegation-types. */
export const APP_ACTION_OUTCOMES = ['done', 'accepted', 'blocked', 'conflict', 'partial', 'failed', 'unknown'] as const;
export const APP_ACTION_EFFECTS = ['read', 'view', 'change'] as const;
export const WORK_CARD_VERIFY_STATUSES = ['planned', 'done', 'skipped'] as const;
export const WORK_CARD_STATES = ['working', 'done', 'waiting-user', 'blocked'] as const;
export const WORKER_ACTIVITY_KINDS = ['read', 'search', 'list', 'command', 'web', 'edit', 'other'] as const;
export const WORKER_ACTIVITY_STATES = ['started', 'ok', 'error', 'unknown'] as const;

/** App action below a PC reply (PC AppActionRecord excluding undo). */
export const AppActionLine = v.object({
  id: Id,
  action: v.string(),
  summary: v.string(),
  at: IsoTime,
  ok: v.boolean(),
  auto: v.boolean(),
  display: v.optional(v.object({
    effect: v.optional(openEnum(APP_ACTION_EFFECTS)),
    outcome: v.optional(openEnum(APP_ACTION_OUTCOMES)),
    detail: v.optional(v.string()),
    detailI18n: v.optional(WireTextShape),
  })),
});

/** Request work card (PC WorkCard excluding by). pending counts unknown targets plus planned checks. halted indicates a budget limit. */
export const WorkCardView = v.object({
  deliverable: v.string(),
  done: v.array(v.string()),
  targets: v.optional(v.object({ confirmed: v.number(), candidate: v.number(), unknown: v.number(), note: v.optional(v.string()) })),
  verify: v.optional(v.array(v.object({ label: v.string(), status: openEnum(WORK_CARD_VERIFY_STATUSES) }))),
  conflicts: v.optional(v.array(v.string())),
  state: v.optional(openEnum(WORK_CARD_STATES)),
  halted: v.optional(v.literal(true)),
  pending: v.number(),
  updatedAt: IsoTime,
  /** Last request writing this card (PC WorkCard.by.turnId), linking it to a turn. Absent on older cards. */
  turnId: v.optional(Id),
  /** PC RequestBudget.autoContinue count or stopped for user cancellation. The PC displays cards during active automatic continuation. */
  autoContinue: v.optional(v.object({ count: v.number(), stopped: v.optional(v.literal(true)) })),
});

/** Worker tool invocation (PC DelegationActivity). Use a string because engine item IDs can be empty. */
export const DelegationWorkerActivity = v.object({
  id: v.string(),
  kind: openEnum(WORKER_ACTIVITY_KINDS),
  tool: v.string(),
  target: v.optional(v.string()),
  state: openEnum(WORKER_ACTIVITY_STATES),
  exitCode: v.optional(v.number()),
  outputTail: v.optional(v.string()),
  outputTruncated: v.optional(v.literal(true)),
  at: IsoTime,
});

export const HandoffTurn = v.object({
  mode: openEnum(HANDOFF_MODES),
  from: v.array(v.string()),
  turns: v.number(),
  omitted: v.number(),
  clipped: v.optional(v.boolean()),
  decisions: v.number(),
  attachments: v.number(),
  chars: v.number(),
  recovered: v.optional(v.boolean()),
  summary: v.optional(v.object({
    compactionId: Id,
    engine: v.string(),
    covers: v.number(),
    chars: v.number(),
    kind: v.optional(openEnum(COMPACTION_KINDS)),
    skipped: v.optional(v.number()),
  })),
  restart: v.optional(v.object({
    compactionId: Id,
    engine: v.string(),
    turns: v.number(),
    documents: v.number(),
    chars: v.number(),
  })),
  /** Only for handoffs carrying imported history summaries. Include compaction ID, summarizing engine and character count of that handoff section. */
  importedSummary: v.optional(v.object({ compactionId: v.string(), engine: v.string(), chars: v.number() })),
});

export const CHANGED_FILE_SOURCES = ['both', 'observed', 'engine'] as const;
export const OVERLAP_KINDS = ['both', 'unsure', 'command', 'terminal', 'temporary'] as const;
export const RESTORE_KINDS = ['rewind', 'undo', 'apply'] as const;
export const RESTORE_STAGES = ['planned', 'writing', 'done', 'failed', 'interrupted'] as const;
export const RESTORE_GROUPS = ['restore', 'trash', 'protect'] as const;
export const RESTORE_PROTECT_REASONS = ['outside', 'other-session', 'shared', 'mixed', 'unconfirmed', 'broken', 'changed', 'overlap', 'unknown', 'later', 'branch-excluded'] as const;
export const RESTORE_OUTCOMES = ['written', 'trashed', 'skipped', 'pending', 'unknown'] as const;
export const BRANCH_KINDS = ['rewind', 'edit', 'regenerate', 'compare'] as const;


/** File changed since checkpoint (rewind). Missing added or removed means unknown line counts. */
export const ChangedFile = v.object({
  path: v.string(),
  kind: openEnum(FILE_CHANGE_KINDS),
  added: v.optional(v.number()),
  removed: v.optional(v.number()),
  source: v.optional(openEnum(CHANGED_FILE_SOURCES)),
  uncertain: v.optional(v.boolean()),
});

/** Notice of another session running concurrently in the same folder (rewind). Temporary sessions include only kind. */
export const TurnOverlap = v.object({
  sessionId: v.optional(Id),
  turnId: v.optional(Id),
  title: v.optional(v.string()),
  kind: openEnum(OVERLAP_KINDS),
  paths: v.optional(v.array(v.string())),
  more: v.optional(v.number()),
});

/** Preliminary check for rewinding before this turn (rewind). restore.plan determines actual availability. */
export const TurnRewind = v.object({ available: v.boolean(), reason: v.optional(v.string()) });

export const TurnExecution = v.object({
  engine: openEnum(ENGINE_IDS),
  model: v.string(),
  projectPath: v.string(),
  sandbox: openEnum(SANDBOX_MODES),
  account: v.optional(v.object({ id: Id, name: v.string() })),
  /** Engine login alias at request time (accounts-v2). Absent for additional accounts. */
  engineLoginName: v.optional(v.string()),
  /** Effective approval mode fixed at turn start. Current PC settings may differ. */
  approval: v.optional(v.string()),
  /** Actual effort sent. null uses the engine default. Omission means the PC did not report it. */
  effort: v.optional(v.nullable(v.string())),
});

export const RestartDocument = v.object({
  name: v.string(),
  path: v.string(),
  /** project indicates a repository document in the session working directory used in AI suggestions and resulting restarts. */
  source: openEnum(['attachment', 'result', 'project'] as const),
  mode: v.optional(openEnum(ATTACHMENT_MODES)),
});

/** AI suggestion to restart and continue after this request, stored per Turn. */
export const RestartAsk = v.object({
  id: Id,
  next: v.string(),
  reason: v.optional(v.string()),
  documents: v.array(RestartDocument),
  askedAt: IsoTime,
  state: openEnum(['pending', 'started', 'done', 'skipped', 'failed', 'interrupted', 'cancelled'] as const),
  stateReason: v.optional(v.string()),
});

// ---------------------------------------------------------------------------
// Document evidence, web sources and common memory (documents, web-sources, common-memory).
// Optional fields exclude absolute paths, file paths, inserted fragments (items), character budget (budget) and web excerpt text.
// ---------------------------------------------------------------------------

/** Source locations use page for pages, from and to for blocks or lines, sheet, range and row1 through col2 for cells, and no fields for images. */
export const DocLoc = v.object({
  kind: openEnum(DOC_LOC_KINDS),
  page: v.optional(v.number()),
  from: v.optional(v.number()),
  to: v.optional(v.number()),
  sheet: v.optional(v.string()),
  range: v.optional(v.string()),
  row1: v.optional(v.number()),
  row2: v.optional(v.number()),
  col1: v.optional(v.number()),
  col2: v.optional(v.number()),
});

/** One source included in the request. Never reuse n for another source in this session. */
export const EvidenceSourceView = v.object({
  n: v.number(),
  name: v.string(),
  kind: openEnum(DOC_KINDS),
  /** request indicates an attachment and project indicates project material. */
  origin: openEnum(SOURCE_ORIGINS),
  attachmentId: v.optional(Id),
  projectId: v.optional(Id),
  sourceId: v.optional(Id),
  /** Inclusion method, either full text or search. */
  mode: v.optional(openEnum(SOURCE_FEED_MODES)),
  included: v.optional(v.number()),
  total: v.optional(v.number()),
  /** Human-readable omitted ranges. */
  omitted: v.optional(v.array(v.string())),
  notes: v.optional(v.array(v.string())),
  /** Parallel wire keys matching omitted and notes in length. Fall back to original text. */
  omittedI18n: v.optional(WireTextsShape),
  notesI18n: v.optional(WireTextsShape),
});

/** Citation in a reply. turnId points to a previous request's record. Read excerpts via sources.evidence. */
export const EvidenceCiteView = v.object({ s: v.number(), c: v.number(), loc: DocLoc, turnId: v.optional(Id) });

export const WebEvidenceView = v.object({
  policy: v.object({ off: v.optional(v.literal(true)), sites: v.optional(v.array(v.string())), control: openEnum(WEB_SITE_CONTROLS) }),
  searches: v.array(v.object({ i: v.number(), q: v.string(), status: openEnum(WEB_SEARCH_STATUSES), error: v.optional(v.string()) })),
  sources: v.array(v.object({ n: v.number(), url: v.string(), host: v.string(), title: v.optional(v.string()), outOfScope: v.optional(v.literal(true)) })),
  /** Source number n in the current request unless ref.turnId identifies a previous request. */
  cited: v.array(v.object({ url: v.string(), state: openEnum(WEB_CITE_STATES), ref: v.optional(v.object({ turnId: v.optional(Id), n: v.number() })), outOfScope: v.optional(v.literal(true)) })),
  dropped: v.optional(v.object({ searches: v.optional(v.number()), sources: v.optional(v.number()), cited: v.optional(v.number()) })),
});

/** Request evidence record. Web-only evidence uses an empty sources array. */
export const TurnEvidenceView = v.object({
  sources: v.array(EvidenceSourceView),
  cited: v.array(EvidenceCiteView),
  /** Syntactically valid citations such as S9-1 missing from all records. */
  unknown: v.array(v.string()),
  citedDropped: v.optional(v.number()),
  itemsDropped: v.optional(v.number()),
  sourcesDropped: v.optional(v.number()),
  /** Names and reasons only for excluded materials still loading, unreadable or unsupported. */
  skipped: v.optional(v.array(v.object({ name: v.string(), origin: openEnum(SOURCE_ORIGINS), reason: v.string(), reasonI18n: v.optional(WireTextShape) }))),
  web: v.optional(WebEvidenceView),
});

/** Session web search policy. Defaults to engine settings (enabled, unrestricted). */
export const SessionWeb = v.object({ off: v.optional(v.literal(true)), sites: v.optional(v.array(v.string())) });
/** Outgoing phone web policy. The PC validates site lists and returns rejection text for errors. */
export const SessionWebInput = v.object({ off: v.optional(v.literal(true)), sites: v.optional(v.pipe(v.array(v.string()), v.maxLength(50))) });

/** Transient display state for project material reads. */
export const SourceRead = v.object({
  state: openEnum(DOC_STATES),
  kind: openEnum(DOC_KINDS),
  progress: v.optional(v.object({ done: v.number(), total: v.number(), unit: v.string(), unitI18n: v.optional(WireTextShape) })),
  missing: v.array(v.string()),
  notes: v.array(v.string()),
  /** Parallel wire keys matching missing and notes in length. Fall back to original text. */
  missingI18n: v.optional(WireTextsShape),
  notesI18n: v.optional(WireTextsShape),
  reason: v.optional(v.string()),
  /** Wire key and arguments for reason. Fall back to reason text. */
  reasonI18n: v.optional(WireTextShape),
  chunkCount: v.optional(v.number()),
  charCount: v.optional(v.number()),
  pages: v.optional(v.number()),
  lines: v.optional(v.number()),
  blocks: v.optional(v.number()),
  sheets: v.optional(v.array(v.object({ name: v.string(), rows: v.number(), cols: v.number() }))),
  ocr: v.optional(v.object({ units: v.number(), confidence: v.number(), blurry: v.number() })),
  finishedAt: v.optional(v.number()),
});

/** Project material with project-relative path. External originals and app-managed copies include only the name. */
export const ProjectSourceItem = v.object({
  id: Id,
  name: v.string(),
  kind: openEnum(DOC_KINDS),
  /** reference points to an original inside the project folder. copy indicates an app-managed copy. */
  mode: openEnum(SOURCE_MODES),
  path: v.optional(v.string()),
  addedAt: IsoTime,
  size: v.optional(v.number()),
  readAt: v.optional(IsoTime),
  health: openEnum(SOURCE_HEALTH),
  read: v.optional(SourceRead),
});
export const ProjectSourceListView = v.object({ projectId: Id, items: readList(ProjectSourceItem), limit: v.number() });

/** Evidence result contains only the stored excerpt and location text. Omit original file IDs and paths. */
export const EvidenceOpenView = v.object({
  s: v.number(),
  c: v.number(),
  name: v.string(),
  kind: openEnum(DOC_KINDS),
  origin: openEnum(SOURCE_ORIGINS),
  loc: DocLoc,
  /** Request ID when another request's record supplies the citation. */
  definedIn: v.string(),
  /** Whether the current file version matches the evidence source version. */
  match: v.boolean(),
  reason: v.optional(openEnum(EVIDENCE_MISMATCH_REASONS)),
  reasonText: v.optional(v.string()),
  excerpt: v.optional(v.string()),
  excerptAt: v.optional(v.object({ offset: v.number(), line: v.optional(v.number()) })),
});

/** Count of common memories sent to the engine. Omit item IDs. */
export const TurnMemoryView = v.object({
  state: openEnum(MEMORY_DELIVERY_STATES),
  reason: v.optional(openEnum(MEMORY_DELIVERY_REASONS)),
  count: v.optional(v.number()),
});
export const MemoryCandidateTurnView = v.object({
  key: v.string(),
  text: v.string(),
  scope: openEnum(MEMORY_SCOPES),
  projectId: v.optional(Id),
  sensitive: v.optional(v.string()),
  /** Candidate expiration in ISO UTC. Omission means no expiry. Older phones ignore it. */
  expiresAt: v.optional(IsoTime),
});

/** Memory source session. Leave fields empty for temporary or deleted sessions unknown to the PC. */
export const CommonMemorySourceView = v.object({ sessionId: v.optional(Id), turnId: v.optional(Id) });
export const CommonMemoryItem = v.object({
  id: Id,
  scope: openEnum(MEMORY_SCOPES),
  projectId: v.optional(Id),
  /** Owner of a session-scoped memory, distinct from source. */
  sessionId: v.optional(Id),
  /** For hidden entries this is an empty compatibility placeholder. */
  text: v.string(),
  /**
   * v2 masks session memories owned by sessions inaccessible to the phone. Avoid displaying empty memories or starting edits from this text.
   * Empty text from older PCs without the flag does not establish masking. Apply to lists, mutation result memory and conflict current.
   * Omit hidden owner sessionId. Skip the flag for global or project memories when only the source is hidden.
   */
  hidden: v.optional(v.literal(true)),
  rev: v.number(),
  createdAt: IsoTime,
  updatedAt: IsoTime,
  how: openEnum(MEMORY_HOWS),
  source: v.optional(CommonMemorySourceView),
  /** Expiration time in ISO format (UTC). Omit for no expiration. Older phone apps ignore this unknown field. */
  expiresAt: v.optional(IsoTime),
  /** PC-computed expiration flag. Omission means unexpired. */
  expired: v.optional(v.boolean()),
});
/** Across versions the PC omits memories owned by hidden sessions. If only the source is hidden, keep the entry with source {}. */
export const CommonMemoryLogItem = v.object({
  seq: v.number(),
  memoryId: Id,
  rev: v.number(),
  action: openEnum(MEMORY_LOG_ACTIONS),
  how: openEnum(MEMORY_HOWS),
  scope: openEnum(MEMORY_SCOPES),
  projectId: v.optional(Id),
  sessionId: v.optional(Id),
  /** Deleted memories have no text. */
  text: v.optional(v.string()),
  source: v.optional(CommonMemorySourceView),
  /** Expiration of this revision in ISO UTC. Older phones ignore it. */
  expiresAt: v.optional(IsoTime),
  at: IsoTime,
});
/** Across versions the PC omits memoryId, rev, shownText and undoable for memories owned by sessions inaccessible to the phone. */
export const MemoryCandidateStateView = v.object({
  turnId: Id,
  key: v.string(),
  state: openEnum(MEMORY_CANDIDATE_STATES),
  memoryId: v.optional(Id),
  rev: v.optional(v.number()),
  how: v.optional(openEnum(['candidate', 'auto'] as const)),
  undoable: v.optional(v.boolean()),
  blocked: v.optional(openEnum(MEMORY_CANDIDATE_BLOCKED)),
  autoSkipped: v.optional(openEnum(MEMORY_AUTO_SKIPPED)),
  removed: v.optional(v.literal(true)),
  shownText: v.optional(v.string()),
  edited: v.optional(openEnum(MEMORY_CANDIDATE_EDITED)),
  /** PC-computed expiration flag for pending candidates. Omission means unexpired. */
  expired: v.optional(v.literal(true)),
});
/** PC rejection within a successful call. stale supplies current memory, limit supplies usage in characters and sensitive supplies the reason. */
export const CommonMemoryFailed = v.object({
  ok: v.literal(false),
  code: openEnum(MEMORY_FAIL_CODES),
  error: v.string(),
  errorI18n: v.optional(WireTextShape),
  current: v.optional(CommonMemoryItem),
  usage: v.optional(v.number()),
  sensitive: v.optional(v.string()),
});
export const CommonMemoryListResult = v.object({
  ok: v.literal(true),
  kind: v.literal('list'),
  memories: v.array(CommonMemoryItem),
  projects: v.array(v.object({ id: Id, name: v.string(), registered: v.boolean() })),
  usage: v.object({ global: v.number(), projects: v.record(v.string(), v.number()) }),
  /** Session-scoped usage only for lists requested by sessionId for a regular saved session. */
  session: v.optional(v.object({ id: Id, usage: v.number() })),
  limits: v.object({ item: v.number(), scope: v.number() }),
  autoSave: v.boolean(),
  currentProjectId: v.optional(Id),
});
export const CommonMemoryChangedResult = v.object({ ok: v.literal(true), kind: v.literal('changed'), memory: v.optional(CommonMemoryItem), removedId: v.optional(Id) });

/**
 * Optional asynchronous question from the AI during work (async-questions). Parse PC AsyncQuestion
 * as {id,at,text?,questions:{title,options?}[]}. Field order determines question index.
 * Send answers as ordinary messages as on the PC. No structured answer field is needed.
 */
export const AsyncQuestionItem = v.object({
  id: Id,
  at: IsoTime,
  text: v.optional(v.string()),
  questions: v.array(v.object({ title: v.string(), options: v.optional(v.array(v.string())) })),
});
export type AsyncQuestionItem = v.InferOutput<typeof AsyncQuestionItem>;

const StartChoiceAccount = v.object({ id: v.optional(Id), name: v.optional(v.string()) });

const StartChoiceShape = v.object({
  engine: v.picklist(ENGINE_IDS),
  toEngine: v.optional(v.picklist(ENGINE_IDS)),
  toModel: v.optional(v.string()),
  fromAccount: v.optional(StartChoiceAccount),
  toAccount: v.optional(StartChoiceAccount),
  reason: v.picklist(['limit', 'model-limit', 'no-model']),
  credit: v.optional(v.literal(true)),
  scope: v.optional(v.string()),
  allBlocked: v.optional(v.literal(true)),
  resetAt: v.optional(v.string()),
  chatSwitched: v.optional(v.literal(true)),
});

export const Turn = v.object({
  id: Id,
  prompt: v.string(),
  attachments: v.optional(readList(Attachment)),
  merged: v.optional(v.array(v.object({ id: Id, text: v.string(), createdAt: IsoTime }))),
  createdAt: IsoTime,
  steers: v.optional(readList(Steer)),
  activity: v.optional(readList(Activity)),
  activityDropped: v.optional(v.number()),
  reply: v.string(),
  progress: v.string(),
  /** Wire key and arguments for app-defined progress only. Fall back to progress text. */
  progressI18n: v.optional(WireTextShape),
  status: openEnum(TURN_STATUSES),
  completedAt: v.optional(IsoTime),
  error: v.optional(v.string()),
  failure: v.optional(openEnum(FAILURE_KINDS)),
  changes: v.optional(v.array(FileChangeSummary)),
  changesDropped: v.optional(v.number()),
  resultFiles: v.optional(v.array(v.object({ path: v.string(), source: openEnum(RESULT_FILE_SOURCES) }))),
  suggestions: v.optional(v.array(v.string())),
  report: v.optional(AgentReport),
  approvals: v.optional(readList(Approval)),
  execution: v.optional(TurnExecution),
  /** Reason this turn alone started on another account (same-session schedule or new user request, same-chat-start-pick). */
  startChoice: v.optional(StartChoiceShape),
  engineModels: v.optional(v.array(v.string())),
  usage: v.nullable(Usage),
  costUsd: v.optional(v.number()),
  context: v.optional(v.object({ tokens: v.number(), max: v.number() })),
  handoff: v.optional(HandoffTurn),
  relocated: v.optional(v.object({ from: v.string(), to: v.string() })),
  /** Optional childIds subset of delegationIds identifying child session results (PC Turn.delivery.childIds). */
  delivery: v.optional(v.object({ delegationIds: v.array(Id), chars: v.number(), childIds: v.optional(v.array(Id)) })),
  rules: v.optional(AppliedRules),
  dispatch: v.optional(openEnum(DISPATCH_STATES)),
  interruption: v.optional(openEnum(INTERRUPTION_REASONS)),
  unknownResolvedAt: v.optional(IsoTime),
  persistenceError: v.optional(v.string()),
  restartAsk: v.optional(RestartAsk),
  /** Effective response language (answer-language). changedFrom records the previous turn's language code when different. */
  answerLanguage: v.optional(v.object({ code: openEnum(ANSWER_LANGUAGE_CODES), name: v.string(), reason: openEnum(ANSWER_LANGUAGE_REASONS), changedFrom: v.optional(openEnum(ANSWER_LANGUAGE_CODES)) })),
  /** Original session and turn for branch copies. Hide approval, close, edit and rewind controls for copied turns (rewind). */
  copiedFrom: v.optional(v.object({ sessionId: v.optional(Id), turnId: Id })),
  /** Engine for read-only turns imported from a terminal. Hide approval, close, edit and rewind controls as for copiedFrom. */
  imported: v.optional(v.object({
    engine: openEnum(['claude', 'codex', 'grok', 'opencode', 'qwen', 'agy']),
    /** Imported reply tool count, omitted when zero. */
    tools: v.optional(v.number()),
    /** User text or reply truncated at the limit. */
    clipped: v.optional(v.literal(true)),
  })),
  /** Request origin (turn-sent-from, PC Turn.sentFrom). via ai identifies another session using an app tool by sessionId and sessionTitle. remote includes deviceName. Missing means unknown, including older records. Only chainCount is shared, excluding chainId and root. */
  sentFrom: v.optional(v.object({
    via: openEnum(['local', 'remote', 'ai'] as const),
    deviceName: v.optional(v.string()),
    sessionId: v.optional(Id),
    sessionTitle: v.optional(v.string()),
    /** sent-from-chain gives the position of a via ai instruction (PC SentFrom.chainCount). Display only positions above 1 as on the PC. */
    chainCount: v.optional(v.number()),
  })),
  /** Prefer files changed since checkpoint over changes when present (rewind). */
  changedFiles: v.optional(v.array(ChangedFile)),
  changedFilesDropped: v.optional(v.number()),
  changedFilesPartial: v.optional(v.boolean()),
  overlaps: v.optional(v.array(TurnOverlap)),
  rewind: v.optional(TurnRewind),
  // Optional documents, web-sources and common-memory fields.
  evidence: v.optional(TurnEvidenceView),
  memory: v.optional(TurnMemoryView),
  memoryCandidates: v.optional(v.array(MemoryCandidateTurnView)),
  /** Result with candidates while automatic saving is enabled (common-memory). */
  memoryAuto: v.optional(v.literal(true)),
  /** Questions raised during work (async-questions). Omission means unreported, so questions may still exist. */
  asyncQuestions: v.optional(readList(AsyncQuestionItem)),
  /** Tabs awaiting browser handback (browser-approvals). Answer via turn.send{waitId}. */
  browserWaits: v.optional(v.array(BrowserWaitItem)),
  /** Optional AI app tool actions below a PC reply, up to 50 per turn. Omit window-local undo data. */
  appActions: v.optional(readList(AppActionLine)),
  /** activity-more Codex subagent records. Fetch full text via record.delegation{delegationId: 'native:<turnId>:<agentId>'}. */
  nativeAgents: v.optional(readList(NativeAgentItem)),
  /** activity-more automatic app approvals by mode, separate from legacy Turn.approvals. */
  autoApprovals: v.optional(v.array(AutoApprovalItem)),
  /** activity-more restart record ID for requests created from AI follow-up instructions. */
  continuation: v.optional(v.string()),
  /** activity-more snapshots of referenced sessions. Send @[title](chat:id) directly in the body without extra fields. */
  chatRefs: v.optional(v.array(ChatRefItem)),
  summary: Summary,
});
export type Turn = v.InferOutput<typeof Turn>;

export const Draft = v.object({ text: v.string(), revision: v.number() });
export type Draft = v.InferOutput<typeof Draft>;

export const QueueItem = v.object({
  id: Id,
  text: v.string(),
  attachments: v.optional(readList(Attachment)),
  createdAt: IsoTime,
  state: openEnum(QUEUE_STATES),
  heldReason: v.optional(v.string()),
  heldReasonI18n: v.optional(WireTextShape),
  delivery: v.optional(v.array(Id)),
  /** Only when waiting. Match desktop wait categories for folders, preparation and tasks. */
  waitKind: v.optional(openEnum(QUEUE_WAIT_KINDS)),
  waitTitle: v.optional(v.string()),
  waitTitleI18n: v.optional(WireTextShape),
  waitStuck: v.optional(v.string()),
  waitStuckI18n: v.optional(WireTextShape),
  /** take-over wait target while waiting. kind matches waitKind. prep uses worktree ID, children parent session ID, admin task name and folder occupying session ID. Preserve PC id when supplied. */
  waitingFor: v.optional(v.object({ kind: openEnum(QUEUE_WAIT_KINDS), id: v.optional(v.string()) })),
  /** activity-more restart record ID for AI follow-up instructions. */
  continuation: v.optional(v.string()),
  summary: Summary,
});

export const Compaction = v.object({
  id: Id,
  engine: openEnum(ENGINE_IDS),
  model: v.string(),
  status: openEnum(COMPACTION_STATUSES),
  trigger: v.optional(openEnum(COMPACTION_TRIGGERS)),
  kind: v.optional(openEnum(COMPACTION_KINDS)),
  source: v.optional(openEnum(COMPACTION_SOURCES)),
  createdAt: IsoTime,
  completedAt: v.optional(IsoTime),
  /** compaction-after-turn gives the last session turn when requested (PC Compaction.afterTurnId). Display immediately after that turn. */
  afterTurnId: v.optional(Id),
  preTokens: v.optional(v.number()),
  postTokens: v.optional(v.number()),
  hasSummary: v.optional(v.boolean()),
  summaryChars: v.optional(v.number()),
  error: v.optional(v.string()),
  /** compaction-line engine-reported duration in milliseconds (PC Compaction.durationMs). */
  durationMs: v.optional(v.number()),
  /** compaction-line key and arguments for localizing error (PC Compaction.errorI18n). Fall back to error for unknown keys. */
  errorI18n: v.optional(WireTextShape),
  restart: v.optional(v.object({
    documents: v.array(RestartDocument),
    /** compaction-line PC restart.auto identifies restarts initiated by AI tools. */
    auto: v.optional(v.boolean()),
    /** compaction-line PC restart.reason explains the restart. */
    reason: v.optional(v.string()),
    /** compaction-line PC restart.newWork suppresses the engine summary suffix for new work handoffs. Append it when absent. */
    newWork: v.optional(v.literal(true)),
  })),
  summary: Summary,
});

export const Relocation = v.object({
  id: Id,
  from: v.string(),
  to: v.string(),
  at: IsoTime,
  afterTurnId: v.optional(Id),
  deliveredTurnId: v.optional(Id),
});

/**
 * PC DelegateTargetInput includes only explicit fields. Leave omissions unfilled by actual selections or current defaults.
 * Omitted account can inherit the main account for the same engine. 'default' explicitly selects the engine default.
 */
export const DelegateTarget = v.object({
  engine: v.optional(openEnum(ENGINE_IDS)),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
  account: v.optional(v.string()),
});

/** Direct request record (PC Delegation.direct). Include folder and timeoutMinutes only if explicitly requested. */
export const DelegationDirect = v.object({
  requestId: v.string(),
  clientRequestId: v.string(),
  task: v.string(),
  at: IsoTime,
  approval: openEnum(APPROVAL_MODES),
  target: v.optional(DelegateTarget),
  role: v.optional(openEnum(DELEGATION_ROLES)),
  mode: v.optional(openEnum(WORKER_MODES)),
  folder: v.optional(v.string()),
  timeoutMinutes: v.optional(v.number()),
});

/** Explicit original tool input (PC Delegation.requested). Prefer these fields on retry and fill gaps only from explicit direct values. */
export const DelegationRequested = v.object({
  target: v.optional(DelegateTarget),
  role: v.optional(openEnum(DELEGATION_ROLES)),
  mode: v.optional(openEnum(WORKER_MODES)),
  folder: v.optional(v.string()),
  timeoutMinutes: v.optional(v.number()),
});

/** Display-only command approval in snapshots (PC pendingApproval). Omission means none pending. */
export const DelegationPendingApproval = v.object({
  id: Id,
  command: v.string(),
  cwd: v.string(),
  reason: v.string(),
  at: IsoTime,
});

// Read-only subset of PC write delegation attempts and actual applications. Older projections may omit these fields.
// Omission indicates unavailable data and leaves application status unknown. Preserve unknown enums as UNRECOGNIZED and malformed entries as Unreadable.
export const DELEGATION_WRITE_FILE_KINDS = ['added', 'modified', 'deleted', 'unknown'] as const;
export const DELEGATION_WRITE_OP_KINDS = ['apply', 'undo'] as const;
export const DELEGATION_WRITE_ACTORS = ['main', 'user'] as const;
export const DELEGATION_WRITE_STAGES = ['preparing', 'writing', 'done', 'partial', 'failed', 'interrupted'] as const;
export const DELEGATION_WRITE_ACTIONS = ['write', 'delete'] as const;
export const DELEGATION_WRITE_RESULTS = ['pending', 'written', 'deleted', 'skipped', 'failed'] as const;
export const DELEGATION_WRITE_OUTCOME_KINDS = ['applied', 'discarded'] as const;

/** Changed file in one attempt. Include counts, binary and reason only when recorded by the PC. */
export const DelegationWriteFile = v.object({
  path: v.string(),
  kind: openEnum(DELEGATION_WRITE_FILE_KINDS),
  added: v.optional(v.number()),
  removed: v.optional(v.number()),
  binary: v.optional(v.boolean()),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
});

/** Attempt with integer index starting at 1. Open status adds preparing to delegation states. blocked is text. Include resultUnknown only when true. */
export const DelegationWriteAttempt = v.object({
  id: Id,
  index: v.pipe(v.number(), v.integer(), v.minValue(1)),
  engine: openEnum(ENGINE_IDS),
  model: v.string(),
  status: openEnum([...DELEGATION_STATUSES, 'preparing'] as const),
  startedAt: IsoTime,
  completedAt: v.optional(IsoTime),
  files: v.optional(readList(DelegationWriteFile)),
  filesError: v.optional(v.string()),
  filesErrorI18n: v.optional(WireTextShape),
  blocked: v.optional(v.string()),
  blockedI18n: v.optional(WireTextShape),
  resultUnknown: v.optional(v.literal(true)),
  reply: v.optional(v.string()),
  partialReply: v.optional(v.string()),
  error: v.optional(v.string()),
  /** PC record indicates a retained copy without checking disk on every read. */
  hasPlace: v.optional(v.boolean()),
  /** Repository-relative '/' paths retained when a worker created files in ignored folders despite no tracked changes. Present only for such files. */
  ignoredNew: v.optional(v.array(v.string())),
});

/**
 * record.delegationFile compares the baseline before an attempt with its output, independently of the current original folder.
 * When viewable is false (binary, over 2 MiB, etc.), empty before and after do not imply empty files. See reason. path must match the request exactly.
 * The PC adapter flattens the { baseFile: {...} } wrapper returned by branch-view delegation-file.
 */
export const DelegationFileRead = v.object({
  path: v.string(),
  kind: openEnum(DELEGATION_WRITE_FILE_KINDS),
  before: v.string(),
  after: v.string(),
  viewable: v.boolean(),
  reason: v.optional(v.string()),
});

// file-versions flattens PC FileVersionList and FileVersionView from src/shared/file-version-types.ts for phone reads.
// Read unknown kind, state and flag via openEnum. Treat PC checkpoint IDs as opaque. 'now' identifies the current version.
// These five canonical lists generate src/shared/schedule-lists.ts for PC file-version-types.ts without importing shared here.
// FILE_VERSION_KINDS supplies PC FileVersionKind.
export const FILE_VERSION_KINDS = ['ai', 'app', 'outside', 'op', 'overlap', 'first', 'now'] as const;
/** Canonical source for PC FileVersionState. */
export const FILE_VERSION_STATES = ['present', 'absent', 'unknown', 'gone'] as const;
/** Canonical source for PC FileVersionFlag. */
export const FILE_VERSION_FLAGS = ['mixed', 'incomplete', 'unrecorded', 'app', 'unconfirmed'] as const;
/** Canonical source for PC FileVersionLine['fileKind']. */
export const FILE_VERSION_FILE_KINDS = ['file', 'exec', 'link'] as const;
/** Canonical source for PC FileVersionNow['state']. */
export const FILE_VERSION_NOW_STATES = ['present', 'absent', 'link', 'other'] as const;
/** Type metadata replaces title for requests without user text. The phone supplies display text. */
const FileVersionUntitled = v.object({ delegations: v.number(), children: v.number(), attachments: v.number() });
export const FileVersionSource = v.object({
  id: Id,
  at: IsoTime,
  sessionId: v.optional(Id),
  turnId: v.optional(Id),
  title: v.optional(v.string()),
  untitled: v.optional(FileVersionUntitled),
  deleted: v.optional(v.literal(true)),
});
export const FileVersionLine = v.object({
  id: Id,
  kind: openEnum(FILE_VERSION_KINDS),
  at: IsoTime,
  state: openEnum(FILE_VERSION_STATES),
  fileKind: v.optional(openEnum(FILE_VERSION_FILE_KINDS)),
  size: v.optional(v.number()),
  sha256: v.optional(v.string()),
  sessionId: v.optional(Id),
  turnId: v.optional(Id),
  title: v.optional(v.string()),
  untitled: v.optional(FileVersionUntitled),
  engine: v.optional(v.string()),
  model: v.optional(v.string()),
  deleted: v.optional(v.literal(true)),
  added: v.optional(v.number()),
  removed: v.optional(v.number()),
  sources: v.optional(readList(FileVersionSource)),
  flags: v.array(openEnum(FILE_VERSION_FLAGS)),
});
export const FileVersionList = v.object({
  name: v.string(),
  versions: readList(FileVersionLine),
  more: v.optional(v.literal(true)),
  now: v.object({
    state: openEnum(FILE_VERSION_NOW_STATES),
    size: v.optional(v.number()),
    sha256: v.optional(v.string()),
    unrecorded: v.boolean(),
    app: v.boolean(),
  }),
});
/** When viewable is false, omit text and baseText and explain via reason and reasonI18n. image only identifies image headers. Reading image versions is unsupported. */
export const FileVersionView = v.object({
  id: Id,
  baseId: v.string(),
  state: openEnum(FILE_VERSION_STATES),
  baseState: openEnum(FILE_VERSION_STATES),
  viewable: v.boolean(),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
  text: v.optional(v.string()),
  baseText: v.optional(v.string()),
  image: v.optional(v.literal(true)),
});

export const DelegationWriteOpFile = v.object({
  path: v.string(),
  action: openEnum(DELEGATION_WRITE_ACTIONS),
  result: openEnum(DELEGATION_WRITE_RESULTS),
  reason: v.optional(v.string()),
  merged: v.optional(v.boolean()),
});

/** Actual apply or undo operation recorded independently of outcome. Each file result indicates write, deletion, skip or failure. */
export const DelegationWriteOp = v.object({
  id: Id,
  kind: openEnum(DELEGATION_WRITE_OP_KINDS),
  attemptId: Id,
  by: v.optional(openEnum(DELEGATION_WRITE_ACTORS)),
  stage: openEnum(DELEGATION_WRITE_STAGES),
  files: readList(DelegationWriteOpFile),
  undoOf: v.optional(v.string()),
  error: v.optional(v.string()),
  startedAt: IsoTime,
  completedAt: v.optional(IsoTime),
});

/** Decision outcome. applied requires attemptId and opId or the item is unreadable. discarded carries only at. Unknown kinds become unrecognized. */
export const DelegationWriteOutcome = v.pipe(
  v.object({
    kind: openEnum(DELEGATION_WRITE_OUTCOME_KINDS),
    at: IsoTime,
    attemptId: v.optional(Id),
    opId: v.optional(Id),
    by: v.optional(openEnum(DELEGATION_WRITE_ACTORS)),
  }),
  v.check((outcome) => outcome.kind !== 'applied' || (outcome.attemptId !== undefined && outcome.opId !== undefined)),
);

export const DelegationWrite = v.object({
  attempts: readList(DelegationWriteAttempt),
  ops: v.optional(readList(DelegationWriteOp)),
  outcome: v.optional(v.pipe(v.unknown(), v.transform((raw) => readItem(DelegationWriteOutcome, raw)))),
});

// Delegation extensions
// delegation-apply, delegation-state and delegation-lineage add only optional fields and new actions for compatibility.
// Canonical lists generate src/shared/schedule-lists.ts for PC src/shared/delegation-types.ts without importing shared here.
/** DelegationChangeResult.outcome maps unknown values to unrecognized. */
export const DELEGATION_CHANGE_OUTCOMES = ['applied', 'partial', 'failed', 'stale', 'blocked', 'undone', 'discarded', 'nothing', 'scheduled'] as const;
/** DelegationApplyPreview.items[].action·state. */
export const DELEGATION_PREVIEW_ACTIONS = ['write', 'delete'] as const;
export const DELEGATION_PREVIEW_STATES = ['apply', 'same', 'conflict'] as const;
/** Delegation.mainApply.state·by. */
export const DELEGATION_MAIN_APPLY_STATES = ['scheduled', 'done', 'conflict', 'stale', 'failed', 'partial'] as const;
export const DELEGATION_MAIN_APPLY_BY = ['user', 'auto'] as const;
/** DelegationHandoffEvent.cause. */
export const DELEGATION_HANDOFF_CAUSES = ['usage-limit', 'overloaded'] as const;

/** PC DelegationApplyPreview preserves PC fields. Pass version, a hash of the full decision, unchanged to delegation.apply. */
export const DelegationApplyPreviewShape = v.object({
  version: v.string(),
  items: readList(v.object({
    path: v.string(),
    action: openEnum(DELEGATION_PREVIEW_ACTIONS),
    state: openEnum(DELEGATION_PREVIEW_STATES),
    reason: v.optional(v.string()),
    reasonI18n: v.optional(WireTextShape),
  })),
  write: v.number(),
  remove: v.number(),
  same: v.number(),
  conflicts: v.number(),
  error: v.optional(v.string()),
  /** Reason application is unavailable. Disable the apply button when present. */
  blocked: v.optional(v.string()),
  blockedI18n: v.optional(WireTextShape),
});

/** PC DelegationChangeResult omits internal checkpoint and copy paths. op uses the existing DelegationWriteOp projection. */
export const DelegationChangeShape = v.object({
  outcome: openEnum(DELEGATION_CHANGE_OUTCOMES),
  message: v.optional(v.string()),
  messageI18n: v.optional(WireTextShape),
  op: v.optional(v.pipe(v.unknown(), v.transform((raw) => readItem(DelegationWriteOp, raw)))),
});

/** Scheduled or applied by the main agent (PC Delegation.mainApply). attempt is one-based. */
export const DelegationMainApply = v.object({
  attempt: v.number(),
  at: IsoTime,
  state: openEnum(DELEGATION_MAIN_APPLY_STATES),
  conflicts: v.optional(v.number()),
  detail: v.optional(v.string()),
  by: v.optional(openEnum(DELEGATION_MAIN_APPLY_BY)),
});

/** Failover due to limits or overload (PC DelegationHandoffEvent). from and to use 'engine model · account name'. */
export const DelegationHandoff = v.object({
  from: v.string(),
  to: v.string(),
  reason: v.string(),
  cause: v.optional(openEnum(DELEGATION_HANDOFF_CAUSES)),
  id: v.optional(v.string()),
  at: v.optional(IsoTime),
});


export const Delegation = v.object({
  id: Id,
  turnId: Id,
  engine: openEnum(ENGINE_IDS),
  model: v.string(),
  /** v2 PCs send original research, generate, command, write and check modes. v1 downgraded modes to research. */
  mode: openEnum(DELEGATION_MODES),
  /** Optional shell or worker discriminator. For shell, engine and model are compatibility fields only. Skip the secondary model label. */
  executor: v.optional(v.object({ kind: openEnum(DELEGATION_EXECUTORS) })),
  directory: v.string(),
  status: openEnum(DELEGATION_STATUSES),
  createdAt: IsoTime,
  completedAt: v.optional(IsoTime),
  hasResult: v.optional(v.boolean()),
  resultTruncated: v.optional(v.boolean()),
  error: v.optional(v.string()),
  /** Wire key and arguments for app-generated error text only. */
  errorI18n: v.optional(WireTextShape),
  /** Optional one-line reason and wire key with arguments for unknown status. Older PCs and records may omit them. */
  unknownReason: v.optional(v.string()),
  unknownReasonI18n: v.optional(WireTextShape),
  /** Process check for unknown results. alive indicates running, gone absent and unchecked unverifiable. Preserve unknown values as unrecognized. */
  unknownProcess: v.optional(openEnum(['alive', 'gone', 'unchecked'] as const)),
  /** Time the user confirmed completion. Status remains unknown. */
  unknownReleasedAt: v.optional(IsoTime),
  /** Optional worker report classification (done, partial, blocked, empty or unstructured). Older records may omit it. Map unknown values to unrecognized. */
  outcome: v.optional(openEnum(['done', 'partial', 'blocked', 'empty', 'unstructured'] as const)),
  usage: v.nullable(Usage),
  costUsd: v.optional(v.number()),
  deliveredTurnId: v.optional(Id),
  // Optional request, execution and approval metadata from PC Delegation in shared/contracts.ts.
  /** Instruction or one-line command card label. Fetch full text via record.delegation. */
  task: v.optional(v.string()),
  /** Command mode only. Command text, description and shell exit code (null on signal or unknown). */
  command: v.optional(v.string()),
  description: v.optional(v.string()),
  exitCode: v.optional(v.nullable(v.number())),
  /** Effective timeout in minutes. requested and direct retain explicit input separately. */
  timeoutMinutes: v.optional(v.number()),
  /** Role, policy layer, effort and reason with wire key for skipping the first choice, selected at startup by the main agent. */
  role: v.optional(openEnum(DELEGATION_ROLES)),
  policySource: v.optional(openEnum(POLICY_LAYERS)),
  effort: v.optional(v.string()),
  fallback: v.optional(v.string()),
  fallbackI18n: v.optional(WireTextShape),
  startChoice: v.optional(StartChoiceShape),
  /** Worker account ID and name only. Absent for engine default accounts. */
  account: v.optional(v.object({ id: v.string(), name: v.string() })),
  /** Original tool input (requested), direct request (direct) and target resolution basis, separate from execution values. */
  origin: v.optional(openEnum(DELEGATION_ORIGINS)),
  direct: v.optional(DelegationDirect),
  requested: v.optional(DelegationRequested),
  resolved: v.optional(v.object({ by: openEnum(DELEGATION_RESOLVED_BY), filled: v.optional(v.array(v.string())) })),
  /** Retry lineage. retryOf identifies the first delegation and attempt defaults to 1. Each retry gets a new delegation ID. */
  retryOf: v.optional(v.string()),
  attempt: v.optional(v.number()),
  /** Current command approval. Omission in a detailed snapshot clears pending status. Replace the entire delegation to remove old cards. */
  pendingApproval: v.optional(DelegationPendingApproval),
  /** Optional attempts and application records. Mark just this field Unreadable on failure to preserve the delegation. */
  write: v.optional(v.pipe(v.unknown(), v.transform((raw) => readItem(DelegationWrite, raw)))),
  /** Optional worker tool totals (PC activitySummary). See record.delegation activity for details. */
  activitySummary: v.optional(v.object({
    total: v.number(), read: v.number(), search: v.number(), list: v.number(), command: v.number(), web: v.number(), edit: v.number(), other: v.number(),
    failed: v.number(), unconfirmed: v.number(), capped: v.optional(v.literal(true)),
  })),
  // Optional delegation-state fields from PC Delegation in shared/delegation-types.ts. Send only available values.
  /** Application scheduled or performed by the main agent. */
  mainApply: v.optional(DelegationMainApply),
  /** Single ISO deadline. */
  deadlineAt: v.optional(IsoTime),
  /** Failovers to another target due to limits or overload. */
  handoffs: v.optional(v.array(DelegationHandoff)),
  /** Completed but awaiting the result batch before queueing. */
  deliveryWait: v.optional(v.boolean()),
  /** Message cancellation prevents delivery of this result to the model. */
  deliveryCanceled: v.optional(v.boolean()),
  /** Time a late completion required corrective delivery after an unknown result, and the turn carrying that correction. */
  correctedAt: v.optional(IsoTime),
  correctionDeliveredTurnId: v.optional(Id),
  // Optional delegation-lineage fields exclude followupTarget.
  /** Previous delegation ID and follow-up position in the lineage. */
  followupOf: v.optional(Id),
  followupCount: v.optional(v.number()),
  /** Previous delegation ID supplied by a direct request (PC Delegation.direct.continueOf). */
  continueOf: v.optional(Id),
  /** PC currently allows follow-up. Omission means unknown or unavailable. */
  followupAllowed: v.optional(v.boolean()),
  summary: Summary,
});

// Optional file fields and actions (file-rename, file-trash, project-search-filters, project-replace, document-view, phone-source-upload, file-provenance, host-editor).
// Canonical lists generate src/shared/schedule-lists.ts for PC types without importing shared here.
/** ProjectFilesResult.disabled identifies features disabled for broad folders. PC src/shared/project-files-types.ts derives this type. Unknown values become unrecognized. */
export const PROJECT_FILES_DISABLED = ['broad'] as const;
/** SessionFileItem.via records provenance and supplies the PC type in src/shared/contracts.ts. */
export const SESSION_FILE_VIAS = ['steer', 'queue', 'pending', 'generated'] as const;
/** file.openOnPc source determines resolution (changes for changed files, files for file tree, path for absolute paths). Supplies Source in src/renderer/file-open-actions.ts. */
export const OPEN_ON_PC_SOURCES = ['changes', 'files', 'path'] as const;

/** file.rename result (PC ProjectFilesResult.renamed). */
export const FileRenameResult = v.object({ renamed: v.object({ from: v.string(), to: v.string() }) });
/** file.trash returns trashed on success or false with a reason on failure. Omit PC approval data such as abs and ino. */
export const FileTrashResult = v.object({ trashed: v.boolean(), reason: v.optional(v.string()) });

/** Search fields shared by replace-all preview and application (PC project-files replace). Preserve comma-separated include and exclude strings. */
const ReplaceQuery = {
  folder: v.pipe(v.string(), v.minLength(1)),
  query: v.pipe(v.string(), v.minLength(1)),
  replacement: v.string(),
  regex: v.optional(v.boolean()),
  caseSensitive: v.optional(v.boolean()),
  include: v.optional(v.string()),
  exclude: v.optional(v.string()),
};
/** Preserve per-file versions and matches from preview (PC ProjectReplaceTarget). Strip preview-only match fields such as lineText and after before forwarding. */
export const ProjectReplaceTargetShape = v.object({
  path: v.string(),
  version: v.string(),
  matches: v.array(v.object({ line: v.number(), start: v.number(), end: v.number(), text: v.string() })),
});
/** project.replacePreview arguments. */
export const ProjectReplacePreviewArgs = v.object(ReplaceQuery);
/** project.replaceApply arguments with targets selected from preview. */
export const ProjectReplaceApplyArgs = v.object({ ...ReplaceQuery, targets: v.array(ProjectReplaceTargetShape), confirmed: Confirmed });
/** PC ProjectFilesResult.replacePreview clips lineText to about 300 characters. lineOffset counts omitted leading characters. */
export const ProjectReplacePreviewResult = v.object({
  files: v.array(v.object({
    path: v.string(),
    version: v.string(),
    matches: v.array(v.object({ line: v.number(), start: v.number(), end: v.number(), text: v.string(), after: v.string(), lineText: v.string(), lineOffset: v.optional(v.number()) })),
  })),
  skipped: v.array(v.object({ path: v.string(), reason: v.string(), reasonI18n: v.optional(WireTextShape) })),
  truncated: v.boolean(),
  truncatedReason: v.optional(v.string()),
  truncatedReasonI18n: v.optional(WireTextShape),
  /** PC disabled this feature for a broad folder. Distinguish from empty results and map unknown values to unrecognized. */
  disabled: v.optional(openEnum(PROJECT_FILES_DISABLED)),
});
/** PC ProjectFilesResult.replaced gives per-file replacement counts and skipped locations. */
export const ProjectReplaceApplyResult = v.object({
  files: v.array(v.object({ path: v.string(), count: v.number() })),
  skipped: v.array(v.object({ path: v.string(), line: v.optional(v.number()), reason: v.string(), reasonI18n: v.optional(WireTextShape) })),
  /** PC disabled this feature for a broad folder. Distinguish from an empty result. */
  disabled: v.optional(openEnum(PROJECT_FILES_DISABLED)),
});

/**
 * PC DocTarget uses FileTargetBase for session attachments, result files and workspace files (workspacePath).
 * Project sources use {projectId, sourceId}. The PC checks remote viewing settings and audits access outside the workspace.
 */
export const DocTargetShape = v.union([v.lazy(() => FileTargetBase), v.object({ projectId: Id, sourceId: Id })]);
/** PC DocViewSpec uses docx for read-only previews, sheet for table windows and text for lines around the target. */
export const DocViewSpecShape = v.union([
  v.object({ kind: v.literal('docx') }),
  v.object({ kind: v.literal('sheet'), sheet: v.optional(v.string()), row: v.optional(v.number()), col: v.optional(v.number()), rows: v.optional(v.number()), cols: v.optional(v.number()) }),
  v.object({ kind: v.literal('text'), line: v.number(), before: v.optional(v.number()), after: v.optional(v.number()) }),
]);
/** PC DocumentView supplies reason on failure ('changed' means a source version mismatch with expectSource). Remaining fields may be empty. */
export const DocumentViewResult = v.union([
  v.object({ kind: v.literal('docx'), ok: v.boolean(), reason: v.optional(v.string()), reasonI18n: v.optional(WireTextShape), name: v.string(), html: v.string(), blocks: v.number() }),
  v.object({
    kind: v.literal('sheet'), ok: v.boolean(), reason: v.optional(v.string()), reasonI18n: v.optional(WireTextShape), name: v.string(), sourceVersion: v.optional(v.string()),
    sheets: v.array(v.object({ name: v.string(), rows: v.number(), cols: v.number() })), sheet: v.string(), row: v.number(), col: v.number(), rowCount: v.number(), colCount: v.number(),
    totalRows: v.number(), totalCols: v.number(), cells: v.array(v.array(v.string())), cut: v.array(v.tuple([v.number(), v.number()])),
  }),
  v.object({
    kind: v.literal('text'), ok: v.boolean(), reason: v.optional(v.string()), reasonI18n: v.optional(WireTextShape), name: v.string(), sourceVersion: v.optional(v.string()),
    totalLines: v.number(), from: v.number(), to: v.number(), target: v.number(), text: v.string(), truncated: v.boolean(), targetTruncated: v.optional(v.boolean()),
  }),
]);

/** Start phone-source-upload via POST /lair/upload without sessionId. Confirmation returns the updated ProjectSourceListView in place of attachmentId. */
export const UploadStartSourceRequest = v.object({
  purpose: v.literal('source'),
  projectId: Id,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  size: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256: v.optional(v.string()),
});

/** host.editors entry (PC ExternalEditor). name is for display and line indicates line number support. */
export const HostEditor = v.object({ id: Id, name: v.string(), line: v.boolean() });

// Optional Git fields and actions (git-branches, git-sync, git-history, git-worktrees, github-read).
// Canonical lists generate src/shared/schedule-lists.ts for PC types. github-types.ts checks union parity for GithubStatus and GithubCheckLogResult. Unknown values become unrecognized.
/** git.history scope supplies HistoryAction (list-history) in src/shared/contracts.ts. */
export const GIT_HISTORY_SCOPES = ['head', 'related', 'all'] as const;
/** HistoryList.git from src/shared/git-history-types.ts. */
export const GIT_HISTORY_STATES = ['missing', 'none', 'empty', 'ok'] as const;
/** HistoryRef.kind from git-history-types.ts. */
export const GIT_HISTORY_REF_KINDS = ['branch', 'remote', 'tag', 'head'] as const;
/** CommitFile.kind from git-history-types.ts. */
export const GIT_COMMIT_FILE_KINDS = ['added', 'deleted', 'modified', 'renamed'] as const;
/** BaseChangeEntry.kind and BaseFileView.kind from src/shared/contracts.ts. */
export const GIT_BASE_CHANGE_KINDS = ['added', 'deleted', 'modified'] as const;
/** gitFailure.code from GitFailureCode in src/shared/git-remote-types.ts. */
export const GIT_FAILURE_CODES = ['auth', 'host-key', 'network', 'timeout', 'rejected-non-ff', 'dirty', 'conflict', 'diverged', 'no-upstream', 'detached', 'target-changed', 'overwrite-untracked', 'other'] as const;
/** worktree.merge method from WorktreeMergeMethod in src/shared/worktree-types.ts. */
export const WORKTREE_MERGE_METHODS = ['squash', 'merge'] as const;
/** WorktreeMergeResult.outcome from worktree-types.ts. Phone actions receive merged, conflict, blocked, failed, recovery-needed and cleaned. Other outcomes belong to separate PC requests. */
export const WORKTREE_MERGE_OUTCOMES = ['merged', 'conflict', 'blocked', 'failed', 'recovery-needed', 'synced', 'sync-conflict', 'cleaned', 'rechecked'] as const;
/** GithubStatus.kind, GithubPrRecord.state, GithubCheck fields and GithubCheckLogResult.kind from src/shared/github-types.ts. */
export const GITHUB_STATUS_KINDS = ['not-github', 'no-git', 'detached', 'gh-missing', 'gh-old', 'logged-out', 'no-access', 'error', 'unchecked', 'connected'] as const;
export const GITHUB_PR_STATES = ['OPEN', 'CLOSED', 'MERGED'] as const;
export const GITHUB_CHECK_KINDS = ['check-run', 'status-context'] as const;
export const GITHUB_CHECK_BUCKETS = ['pass', 'fail', 'pending', 'cancel', 'skip', 'unknown'] as const;
export const GITHUB_CHECKS_SUMMARIES = ['unknown', 'none', 'fail', 'pending', 'cancel', 'pass', 'skip-only'] as const;
export const GITHUB_CHECK_LOG_KINDS = ['log', 'in-progress', 'unavailable'] as const;

/** Git actions use the same absolute workspace folder and PC validation as git.list. */
const GitFolder = v.pipe(v.string(), v.minLength(1));
/** The PC revalidates 40- or 64-character hexadecimal hashes. */
const GitOid = v.pipe(v.string(), v.minLength(1));

/** git.branches and git.switchBranch return PC BranchResult branch, commit, branches and done. usedBy contains only the basename of another worktree's folder. */
export const GitBranchResult = v.object({
  branch: v.optional(v.string()),
  commit: v.optional(v.string()),
  branches: v.optional(v.array(v.object({
    name: v.string(),
    current: v.optional(v.literal(true)),
    usedBy: v.optional(v.string()),
    time: v.optional(v.string()),
    subject: v.optional(v.string()),
  }))),
  done: v.optional(v.string()),
});

/** Fetch or pull failure (PC ChangesResult.gitFailure). output contains the tail of Git output with user information removed by the PC. */
export const GitFailureShape = v.object({ code: openEnum(GIT_FAILURE_CODES), output: v.string() });
/** git.fetch returns exactly one of the two results. */
export const GitFetchResult = v.object({
  fetched: v.optional(v.object({ remotes: v.array(v.string()), at: v.number() })),
  gitFailure: v.optional(GitFailureShape),
});
/** git.pull expect carries the displayed HEAD and tracking hashes from git.history scope 'related' (head and the matching tracking ref's tips oid). The PC verifies both. */
export const GitPullArgs = v.object({
  folder: GitFolder,
  expect: v.object({ head: GitOid, upstream: GitOid }),
  confirmed: Confirmed,
});
export const GitPullResult = v.object({
  pulled: v.optional(v.object({ from: v.string(), count: v.number(), head: v.string() })),
  gitFailure: v.optional(GitFailureShape),
});

/** git.history arguments (PC list-history). Without oid the PC pins and returns HEAD. Pass that oid on subsequent pages. tips accepts hex hashes only. */
export const GitHistoryArgs = v.object({
  folder: GitFolder,
  skip: v.pipe(v.number(), v.integer(), v.minValue(0)),
  oid: v.optional(GitOid),
  scope: v.optional(v.picklist(GIT_HISTORY_SCOPES)),
  tips: v.optional(v.array(GitOid)),
  base: v.optional(v.string()),
  probe: v.optional(v.boolean()),
});
/** PC HistoryList page. Draw the graph from commit oid and parents. at is author time in seconds. */
export const GitHistoryList = v.object({
  git: openEnum(GIT_HISTORY_STATES),
  note: v.optional(v.string()),
  noteI18n: v.optional(WireTextShape),
  start: v.optional(v.string()),
  head: v.optional(v.string()),
  newer: v.number(),
  commits: v.array(v.object({
    oid: v.string(),
    short: v.string(),
    parents: v.array(v.string()),
    author: v.string(),
    at: v.number(),
    subject: v.string(),
    refs: v.array(v.object({ name: v.string(), kind: openEnum(GIT_HISTORY_REF_KINDS), head: v.optional(v.boolean()) })),
  })),
  more: v.boolean(),
  incomplete: v.optional(v.string()),
  incompleteI18n: v.optional(WireTextShape),
  tips: v.optional(v.array(v.object({ name: v.string(), oid: v.string() }))),
  refsMoved: v.optional(v.boolean()),
  marks: v.optional(v.object({ unpushed: v.array(v.string()), incoming: v.array(v.string()), truncated: v.optional(v.boolean()) })),
  ahead: v.optional(v.number()),
  behind: v.optional(v.number()),
  unpushed: v.optional(v.number()),
});
/** git.commitDetail result (PC CommitDetail). */
export const GitCommitDetail = v.object({
  oid: v.string(),
  short: v.string(),
  parents: v.array(v.string()),
  subject: v.string(),
  body: v.string(),
  bodyTruncated: v.optional(v.boolean()),
  author: v.string(),
  authorAt: v.number(),
  committer: v.string(),
  committerAt: v.number(),
  parent: v.optional(v.string()),
  files: v.array(v.object({ path: v.string(), oldPath: v.optional(v.string()), kind: openEnum(GIT_COMMIT_FILE_KINDS) })),
  incomplete: v.optional(v.string()),
  incompleteI18n: v.optional(WireTextShape),
});
/** git.commitFile result (PC BaseFileView plus oldPath and incomplete). */
export const GitCommitFileResult = v.object({
  path: v.string(),
  kind: openEnum(GIT_BASE_CHANGE_KINDS),
  before: v.string(),
  after: v.string(),
  viewable: v.boolean(),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
  oldPath: v.optional(v.string()),
  incomplete: v.optional(v.string()),
  incompleteI18n: v.optional(WireTextShape),
});

/**
 * worktrees.list retains PC history.list-worktrees pagination fields items, total, offset, nextOffset and matched. Read kind and stage as strings for future stages.
 * The PC excludes temporary sessions. Mask potential paths and URLs in error and setup.command. errorKey localizes the PC message.
 */
export const WorktreeListShape = v.object({
  items: v.array(v.object({
    worktreeId: Id,
    kind: v.string(),
    stage: v.string(),
    branch: v.optional(v.string()),
    folder: v.string(),
    sourceRoot: v.optional(v.string()),
    sessionCount: v.number(),
    sessions: v.array(v.object({ id: Id, title: v.string() })),
    outOfRoot: v.optional(v.literal(true)),
    setup: v.optional(v.object({ command: v.string(), startedAt: IsoTime, finishedAt: v.optional(IsoTime), exitCode: v.optional(v.number()), skipped: v.optional(v.literal(true)) })),
    error: v.optional(v.string()),
    errorKey: v.optional(v.string()),
    pr: v.optional(v.object({ number: v.number(), state: v.string() })),
  })),
  total: v.number(),
  offset: v.number(),
  nextOffset: v.optional(v.number()),
  /** Total after filtering. */
  matched: v.number(),
});
/** PC WorktreeMergePreview head passes unchanged to worktree.merge expectHead. error means no merge destination. Any problems block execution. */
export const WorktreeMergePreviewShape = v.object({
  error: v.optional(v.string()),
  errorI18n: v.optional(WireTextShape),
  base: v.string(),
  head: v.string(),
  files: v.array(v.object({ path: v.string(), kind: openEnum(GIT_BASE_CHANGE_KINDS), added: v.optional(v.number()), removed: v.optional(v.number()), binary: v.optional(v.boolean()) })),
  dropped: v.number(),
  dirty: v.number(),
  behind: v.number(),
  ahead: v.number(),
  sourceBranch: v.optional(v.string()),
  problems: v.array(v.string()),
  problemsI18n: v.optional(WireTextsShape),
  /** Suggested commit message. */
  message: v.string(),
});
/** PC WorktreeCleanPreview lose reports the number and first 10 names of items cleanup would discard. */
export const WorktreeCleanPreviewShape = v.object({
  error: v.optional(v.string()),
  errorI18n: v.optional(WireTextShape),
  missing: v.optional(v.literal(true)),
  head: v.string(),
  unmerged: v.number(),
  remoteMerged: v.optional(v.object({ number: v.number(), url: v.string() })),
  tracked: v.number(),
  untracked: v.number(),
  ignored: v.number(),
  submodules: v.number(),
  lose: v.object({ count: v.number(), names: v.array(v.string()), namesI18n: v.optional(WireTextsShape) }),
  branch: v.object({ name: v.string(), exists: v.boolean(), autoDelete: v.boolean() }),
});
/** worktree.merge and worktree.clean return PC WorktreeMergeResult. For recovery-needed, status contains the first 30 lines of git status --short from the original repository. */
export const WorktreeMergeResultShape = v.object({
  outcome: openEnum(WORKTREE_MERGE_OUTCOMES),
  message: v.optional(v.string()),
  messageI18n: v.optional(WireTextShape),
  conflicts: v.optional(v.array(v.string())),
  resultOid: v.optional(v.string()),
  status: v.optional(v.array(v.string())),
});

/** PC GithubStatus excludes GitHub login and token. */
export const GithubStatusShape = v.object({
  kind: openEnum(GITHUB_STATUS_KINDS),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
  host: v.optional(v.string()),
  repo: v.optional(v.string()),
  version: v.optional(v.string()),
  headRepo: v.optional(v.string()),
  headBranch: v.optional(v.string()),
  baseRepo: v.optional(v.string()),
  defaultBranch: v.optional(v.string()),
  sameAsBase: v.optional(v.boolean()),
});
/** PC GithubCheck preserves GitHub status, conclusion and state. */
export const GithubCheckShape = v.object({
  kind: openEnum(GITHUB_CHECK_KINDS),
  name: v.string(),
  workflow: v.optional(v.string()),
  status: v.optional(v.string()),
  conclusion: v.optional(v.string()),
  state: v.optional(v.string()),
  url: v.optional(v.string()),
  startedAt: v.optional(IsoTime),
  completedAt: v.optional(IsoTime),
  runId: v.optional(v.string()),
  jobId: v.optional(v.string()),
  headOid: v.optional(v.string()),
  required: v.union([v.boolean(), v.literal('unknown')]),
  bucket: openEnum(GITHUB_CHECK_BUCKETS),
});
/** PC GithubPrRecord excludes local folder paths, the creating session ID and check history. */
export const GithubPrShape = v.object({
  host: v.string(),
  baseRepo: v.string(),
  number: v.number(),
  url: v.string(),
  title: v.string(),
  state: openEnum(GITHUB_PR_STATES),
  isDraft: v.boolean(),
  headRepo: v.string(),
  headBranch: v.string(),
  baseBranch: v.string(),
  headOid: v.string(),
  reviewDecision: v.string(),
  mergeable: v.string(),
  mergeStateStatus: v.string(),
  mergedAt: v.optional(IsoTime),
  closedAt: v.optional(IsoTime),
  updatedAt: IsoTime,
  checks: v.array(GithubCheckShape),
  checksSummary: openEnum(GITHUB_CHECKS_SUMMARIES),
  checksCounts: v.record(v.string(), v.number()),
  lastCheckedAt: IsoTime,
});
/** github.prs result (PC GithubReadResult). */
export const GithubReadResultShape = v.object({
  status: GithubStatusShape,
  prs: v.array(GithubPrShape),
  lastCheckedAt: v.optional(IsoTime),
  refreshError: v.optional(v.string()),
  refreshErrorI18n: v.optional(WireTextShape),
});
/** github.issues result (PC GithubIssuesResult). issues stays empty unless status is connected. */
export const GithubIssuesResultShape = v.object({
  status: GithubStatusShape,
  issues: v.array(v.object({ number: v.number(), title: v.string(), labels: v.array(v.string()), assignees: v.array(v.string()), author: v.string(), updatedAt: IsoTime, url: v.string() })),
  readError: v.optional(v.string()),
  readErrorI18n: v.optional(WireTextShape),
});
/** github.issue result (PC GithubIssueResult). Set truncated for bodies exceeding 10,000 characters. */
export const GithubIssueResultShape = v.object({
  status: GithubStatusShape,
  issue: v.optional(v.object({ number: v.number(), title: v.string(), body: v.string(), truncated: v.boolean(), author: v.string(), url: v.string(), state: v.string() })),
  readError: v.optional(v.string()),
  readErrorI18n: v.optional(WireTextShape),
});
/** github.checkLog result (PC GithubCheckLogResult). kind 'log' returns the final 20,000 characters with known secret patterns masked. Detection is incomplete. */
export const GithubCheckLogShape = v.object({
  kind: openEnum(GITHUB_CHECK_LOG_KINDS),
  check: GithubCheckShape,
  text: v.optional(v.string()),
  droppedChars: v.optional(v.number()),
  redactions: v.optional(v.number()),
  truncatedByLimit: v.optional(v.boolean()),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
});

export const SessionTerminalRow = v.object({
  /** Working directory of the engine terminal session, omitted when missing. */
  cwd: v.optional(v.string()),
  state: v.optional(openEnum(ENGINE_TERMINAL_STATES)),
  started: v.optional(v.boolean()),
  doneAt: v.optional(IsoTime),
});

export const SessionTerminal = v.object({
  state: v.optional(openEnum(ENGINE_TERMINAL_STATES)),
  started: v.optional(v.boolean()),
  stateAt: v.optional(IsoTime),
  lastPrompt: v.optional(v.string()),
  doneAt: v.optional(IsoTime),
  launchedAt: v.optional(IsoTime),
});

export const SessionUsage = v.object({
  engines: v.array(v.object({
    engine: openEnum(ENGINE_IDS),
    requests: v.number(),
    known: v.number(),
    inputTokens: v.number(),
    cachedInputTokens: v.number(),
    outputTokens: v.number(),
    costUsd: v.optional(v.number()),
    costKnown: v.optional(v.number()),
  })),
  compactions: v.number(),
  summaries: v.optional(v.object({
    count: v.number(),
    known: v.number(),
    inputTokens: v.number(),
    cachedInputTokens: v.number(),
    outputTokens: v.number(),
    costUsd: v.optional(v.number()),
    costKnown: v.optional(v.number()),
  })),
  delegations: v.optional(v.array(v.object({
    engine: openEnum(ENGINE_IDS),
    count: v.number(),
    known: v.number(),
    inputTokens: v.number(),
    cachedInputTokens: v.number(),
    outputTokens: v.number(),
    costUsd: v.optional(v.number()),
    costKnown: v.optional(v.number()),
  }))),
});

export const HandoffPlan = v.object({
  to: openEnum(ENGINE_IDS),
  by: openEnum(ENGINE_IDS),
  omitted: v.number(),
  covered: v.number(),
  source: openEnum(HANDOFF_SOURCES),
});

/** Canonical list preview types, separate from file PREVIEW_KINDS. The backend uses only PreviewKind from remote/shared.ts. */
export const ROW_PREVIEW_KINDS = ['reply', 'approval', 'question', 'sub', 'tool', 'progress', 'working', 'failed', 'stopping', 'interrupted', 'unknown', 'prompt'] as const;
/** Schedule row marks (row-marks). same resumes the linked session and new marks the latest session created by a schedule. */
export const SCHEDULE_MARK_KINDS = ['same', 'new'] as const;

// Three row-marks fields shared by SessionRow and SessionView. Only older PCs omit them.
const ROW_MARK_ENTRIES = {
  /** Schedules represented by this session, matching the PC sidebar clock. same resumes it and new marks the latest created session. nextAt gives the next run and paused indicates suspension. Default to an empty list. */
  scheduleMarks: v.optional(v.array(v.object({ id: Id, name: v.string(), kind: openEnum(SCHEDULE_MARK_KINDS), nextAt: v.optional(IsoTime), paused: v.optional(v.boolean()) }))),
  /** Root session ID shared by all nested branches as in the PC sidebar, or null for non-branches. */
  branchRootId: v.optional(v.nullable(Id)),
};

/** Session list row. */
export const SessionRow = v.object({
  id: Id,
  title: v.string(),
  pinned: v.optional(v.boolean()),
  folderId: v.optional(Id),
  /** Project membership (session-project). Missing or null means none. A null patch clears membership. */
  projectId: v.optional(v.nullable(Id)),
  projectName: v.optional(v.nullable(v.string())),
  /** Session tag ID. null or an ID missing from tags means untagged. Only older PCs omit this field. */
  tagId: v.optional(v.nullable(Id)),
  /** sub-sessions markers reset to null or false to clear stale patch values. Only older PCs omit them. Remote lists exclude temporary sessions and need no temporary field. */
  parentId: v.optional(v.nullable(Id)),
  /** An open question awaits a user reply after the last turn ended (sub-sessions). */
  openQuestion: v.optional(v.boolean()),
  /** A browser tab awaits handback (browser-wait attention item, sub-sessions). */
  browserWait: v.optional(v.boolean()),
  // Four list-marks fields. Only older PCs omit them.
  /** PC-determined original project for a worktree session (null projectId if unregistered), otherwise null. */
  worktree: v.optional(v.nullable(v.object({ projectId: v.nullable(Id), projectName: v.optional(v.string()) }))),
  /** Active command delegations included in delegating. */
  delegatingCommands: v.optional(v.number()),
  /** Folder created by this session (PC SessionSummary.chatFolderPath), or null if absent. Ask before deleting empty sessions when older PCs omit this field. */
  chatFolderPath: v.optional(v.nullable(v.string())),
  ...ROW_MARK_ENTRIES,
  projectPath: v.string(),
  /** Session without a workspace. Reset to false when assigned a folder. Older PCs omit it. */
  noFolder: v.optional(v.boolean()),
  engine: v.optional(openEnum(ENGINE_IDS)),
  model: v.string(),
  account: v.optional(Id),
  updatedAt: IsoTime,
  /** Creation time determines list order. Fall back to updatedAt on older PCs. */
  createdAt: v.optional(IsoTime),
  status: openEnum(SESSION_ROW_STATUSES),
  lockedReason: v.optional(v.string()),
  lockedReasonI18n: v.optional(WireTextShape),
  unread: v.optional(v.boolean()),
  /**
   * Unread result (PC SessionSummary.unreadOutcome with ai-instructions). at gives its time. answerOnly means reading this reply resolves the sole attention item.
   * Send null to clear stale values during patch merging. Only older PCs omit this field.
   */
  unreadOutcome: v.optional(v.nullable(v.object({ at: IsoTime, answerOnly: v.boolean() }))),
  queued: v.optional(v.number()),
  held: v.optional(v.number()),
  compacting: v.optional(v.boolean()),
  summarizing: v.optional(v.boolean()),
  asking: v.optional(v.boolean()),
  delegating: v.optional(v.number()),
  terminal: v.optional(SessionTerminalRow),
  /** Current PC approval mode across sessions. Missing or null means unreported. */
  approval: v.optional(v.nullable(v.string())),
  /** Next turn effort. null uses engine defaults. Omission means unreported. */
  effort: v.optional(v.nullable(v.string())),
  preview: v.string(),
  /** Earliest active request, compaction or delegation start for phone elapsed time. Omit when only approvals remain pending. */
  workingSince: v.optional(IsoTime),
  /** Preview type code. Fall back to preview text for unknown values. */
  previewKind: v.optional(openEnum(ROW_PREVIEW_KINDS)),
  /** Wire key and arguments for preview (wireWork.rowPreview.*). Fall back to preview for unknown keys. */
  previewI18n: v.optional(WireTextShape),
  rev: Rev,
  summary: Summary,
});
export type SessionRow = v.InferOutput<typeof SessionRow>;

/**
 * Session tag color accepts one of 16 names, legacy names or #rrggbb. Unknown values use the phone default.
 * When name is absent, localize the color's default name on the phone.
 */
export const ConversationTag = v.object({ id: Id, color: v.string(), name: v.optional(v.string()) });
/** Display the 16 tag creation colors in order. phone.ts checks parity with PC CONVERSATION_COLORS at compile time. */
export const TAG_PRESET_COLORS = ['red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'sky', 'blue', 'indigo', 'violet', 'purple', 'pink', 'brown', 'gray'] as const;
/** Maximum tag name length. phone.ts checks parity with PC CONVERSATION_TAG_NAME_MAX at compile time. */
export const TAG_NAME_MAX = 24;
/** Reply detail levels. phone.ts checks parity with ANSWER_DETAILS in src/shared/requests/answer-detail.ts at compile time. */
export const ANSWER_DETAILS_PHONE = ['simple', 'standard', 'full'] as const;
/** One disconnection recovery step matching PC RecoveryStep. */
const RecoveryStepShape = v.object({ engine: openEnum(ENGINE_IDS), model: v.string(), account: v.optional(v.string()) });
const RECOVERY_ON_LIMIT = ['stop', 'wait', 'fallback'] as const;

// settings-assistant proposal cards (SessionView.settingsProposals) and topic state (SessionView.settingsTopics).
// Send only codes and values. The phone localizes names, descriptions, values and topics. Preserve PC risk, status and application method.
/** Questionnaire answer choices. phone.ts checks parity with ANSWER_LANGUAGE_VALUES in src/shared/settings-catalog.ts at compile time. */
export const ANSWER_LANGUAGE_PHONE = ['screen', 'written', 'ko', 'en', 'ja', 'zh'] as const;
/** Delegation presets. phone.ts checks parity with PC PRESET_VALUES at compile time. */
export const DELEGATION_PRESET_PHONE = ['none', 'save', 'balanced', 'best', 'lair-dev'] as const;
const SettingValueShape = v.union([v.string(), v.boolean()]);
export const SettingsProposalItemView = v.object({
  /** PC SETTING_IDS entry. Display unknown IDs without a name. */
  id: v.string(),
  target: v.optional(v.object({ sessionId: v.optional(v.string()), projectId: v.optional(v.string()) })),
  /** Current and proposed values at proposal time. Both absent for 'open'. */
  from: v.optional(SettingValueShape),
  to: v.optional(SettingValueShape),
  risk: openEnum(['normal', 'caution'] as const),
  /** Model-provided reason. */
  reason: v.string(),
  state: openEnum(['pending', 'applied', 'failed', 'declined', 'reverted', 'stale'] as const),
  /** PC SETTINGS[id].apply method. 'request' uses settingsProposal.respond. For 'open', the phone opens the indicated settings location without PC changes. */
  apply: openEnum(['request', 'open'] as const),
  /** PC settings location codes (SETTINGS[id].page and row) for apply 'open'. */
  open: v.optional(v.object({ page: v.string(), row: v.optional(v.string()) })),
  /** Actual value read back after application. */
  actual: v.optional(SettingValueShape),
  needs: v.optional(openEnum(['recovery-order'] as const)),
  problem: v.optional(openEnum(['changed', 'rejected', 'mismatch', 'target', 'unavailable'] as const)),
  /** Original error text for a rejected settings request with paths masked. */
  detail: v.optional(v.string()),
  at: v.optional(IsoTime),
});
export const SettingsProposalView = v.object({
  id: Id,
  turnId: Id,
  createdAt: IsoTime,
  items: v.array(SettingsProposalItemView),
  note: v.optional(v.string()),
  /** Topic ID associated with this proposal. */
  topic: v.optional(v.string()),
  revertedAt: v.optional(IsoTime),
});
/** Topic codes and values from PC src/logic/settingsTopicsView. See SETTINGS_TOPICS in src/shared/settings-topics.ts. */
export const SettingsTopicsView = v.object({
  items: v.array(v.object({ id: v.string(), done: v.boolean(), current: v.boolean() })),
  /** Whether to show settings to resume at the end of the session. */
  showEnd: v.boolean(),
});

export const SessionFolder = v.object({
  id: Id,
  name: v.string(),
  createdAt: IsoTime,
  /** Physical directory linked to this organizational folder (list-marks). Omission means grouping only. */
  path: v.optional(v.string()),
});
export const Project = v.object({
  id: Id, name: v.string(), path: v.string(), createdAt: IsoTime,
  /** Additional project paths from PC Project.folders (project-folders). Omission means none or an older PC. */
  folders: v.optional(v.array(v.string())),
  /** PC Project.groupId (project-groups). Missing or null means ungrouped. */
  groupId: v.optional(v.nullable(Id)),
});
export const FolderStatus = v.object({
  missing: v.optional(v.boolean()),
  branch: v.optional(v.string()),
  commit: v.optional(v.string()),
  worktree: v.optional(v.boolean()),
});

/** Rewind operation summary (rewind). */
export const RestoreMarkView = v.object({
  opId: Id,
  kind: openEnum(RESTORE_KINDS),
  turnId: v.optional(Id),
  stage: openEnum(RESTORE_STAGES),
  wrote: v.number(),
  trashed: v.number(),
  skipped: v.number(),
  unknown: v.optional(v.number()),
  at: v.optional(IsoTime),
  resolved: v.optional(openEnum(['undone', 'redone'] as const)),
});
/** Branch link (rewind). Temporary sessions cannot branch. */
export const SessionBranchView = v.object({
  rootId: Id,
  fromSessionId: Id,
  atTurnId: Id,
  kind: openEnum(BRANCH_KINDS),
  startOp: v.optional(Id),
});

/** Session header and view state. */
export const SessionView = v.object({
  startChoice: v.optional(StartChoiceShape),
  id: Id,
  title: v.string(),
  pinned: v.optional(v.boolean()),
  folderId: v.optional(Id),
  /** Project membership (session-project). Missing or null means none. A null patch clears membership. */
  projectId: v.optional(v.nullable(Id)),
  projectName: v.optional(v.nullable(v.string())),
  ...ROW_MARK_ENTRIES,
  projectPath: v.string(),
  engine: v.optional(openEnum(ENGINE_IDS)),
  model: v.string(),
  account: v.optional(Id),
  updatedAt: IsoTime,
  status: openEnum(SESSION_ROW_STATUSES),
  lockedReason: v.optional(v.string()),
  lockedReasonI18n: v.optional(WireTextShape),
  unread: v.optional(v.boolean()),
  queued: v.optional(v.number()),
  held: v.optional(v.number()),
  compacting: v.optional(v.boolean()),
  summarizing: v.optional(v.boolean()),
  asking: v.optional(v.boolean()),
  delegating: v.optional(v.number()),
  approval: v.optional(v.nullable(v.string())),
  effort: v.optional(v.nullable(v.string())),
  preview: v.string(),
  /** Same semantics as the corresponding SessionRow field. */
  workingSince: v.optional(IsoTime),
  previewKind: v.optional(openEnum(ROW_PREVIEW_KINDS)),
  previewI18n: v.optional(WireTextShape),
  rev: Rev,
  summary: Summary,
  customTitle: v.optional(v.boolean()),
  createdAt: IsoTime,
  seenAt: v.optional(IsoTime),
  lockReason: v.optional(v.string()),
  relocatable: v.optional(v.boolean()),
  steerable: v.optional(v.boolean()),
  handoffPlan: v.optional(HandoffPlan),
  draft: Draft,
  pendingAttachments: readList(Attachment),
  /** Video scenes removed from input (attachment-scenes). Omit when empty and clear via null patches. Use pendingAttachments file and thumbnail routes. */
  excludedScenes: v.optional(v.nullable(readList(Attachment))),
  /** User-selected session approval mode (session-approval-mode). Missing or null inherits app settings. */
  approvalOverride: v.optional(v.nullable(openEnum(APPROVAL_MODES))),
  /** Fixed approval mode such as in settings assistant sessions (session-approval-mode). */
  approvalFixed: v.optional(v.boolean()),
  /** Next request speed tier ID (session-settings-more), null for engine default. Choose from EngineModel.speeds via session.setSpeed. */
  speed: v.optional(v.nullable(v.string())),
  /** Disabled app MCP server IDs (session-settings-more), always included even when empty. Use session.setMcp to change and session.mcpServers to list. */
  mcpOff: v.optional(v.array(v.string())),
  /** Last canceled sent message (send-cancel). Clear via a null patch. */
  lastCanceled: v.optional(v.nullable(LastCanceledView)),
  /** Latest cancellable request or steer (send-cancel-target). Omit when absent and clear via a null patch. */
  sendCancelTarget: v.optional(v.nullable(v.object({ turnId: Id, steerId: v.optional(Id) }))),
  /** Request budget (budget). Clear via a null patch on closure. Respond to halted budgets via budget.decide. */
  budget: v.optional(v.nullable(BudgetView)),
  queue: readList(QueueItem),
  compactions: v.optional(readList(Compaction)),
  relocations: v.optional(readList(Relocation)),
  delegations: v.optional(readList(Delegation)),
  // Totals present only when delegations and compactions contain partial ranges.
  recordScope: v.optional(v.object({ delegations: v.pipe(v.number(), v.integer(), v.minValue(0)), compactions: v.pipe(v.number(), v.integer(), v.minValue(0)) })),
  terminal: v.optional(SessionTerminal),
  usage: v.optional(SessionUsage),
  folderStatus: v.optional(FolderStatus),
  turns: readList(Turn),
  olderTurnIds: v.array(v.string()),
  olderHasFiles: v.boolean(),
  /** Last 20 session rewind summaries (rewind). */
  restores: v.optional(readList(RestoreMarkView)),
  /** Original session, branch turn and type for branched sessions (rewind). */
  branch: v.optional(SessionBranchView),
  // Document, web and memory settings clear via null patches like projectId.
  /** Exclude project materials from this session (documents). Include by default. */
  sourcesOff: v.optional(v.nullable(v.literal(true))),
  /** Session web search policy (web-sources). Inherit engine defaults when absent. */
  web: v.optional(v.nullable(SessionWeb)),
  /** Disable common memory use and candidate creation for this session (common-memory). Enabled by default. */
  memoryOff: v.optional(v.nullable(v.literal(true))),
  /** PC-visible request work card. Omit for missing or closed budgets and clear via null patches. pending counts unfinished items and halted indicates a budget limit. */
  workCard: v.optional(v.nullable(WorkCardView)),
  /** v2 progress by delegation ID includes tool count, latest tool and update time. Separate updates at most once per second per delegation avoid resending the entire list. Omit when inactive and clear with null. */
  delegationProgress: v.optional(v.nullable(v.record(Id, v.object({ tools: v.number(), last: v.optional(v.string()), at: IsoTime })))),
  /** Latest 30 settings-assistant proposals. Older PCs omit them. Answer via settingsProposal.respond and refresh via session.patch. Clear with null. */
  settingsProposals: v.optional(v.nullable(readList(SettingsProposalView))),
  /** Topic state only for settings-assistant sessions. Clear with null. */
  settingsTopics: v.optional(v.nullable(SettingsTopicsView)),
});
export type SessionView = v.InferOutput<typeof SessionView>;

/** Attention item. */
export const AttentionItem = v.object({
  key: v.string(),
  kind: openEnum(ATTENTION_KINDS),
  sessionId: Id,
  sessionTitle: v.string(),
  turnId: v.optional(Id),
  queueItemId: v.optional(Id),
  request: v.optional(v.string()),
  detail: v.string(),
  /** Wire key and arguments for app-generated detail only. */
  detailI18n: v.optional(WireTextShape),
  // Key only for default request labels (delegation result count, attachments only or delegation).
  requestI18n: v.optional(WireTextShape),
  at: IsoTime,
  count: v.optional(v.number()),
  approval: v.optional(v.object({
    id: Id,
    attemptId: Id,
    kind: openEnum(APPROVAL_KINDS),
    command: v.optional(v.string()),
    cwd: v.string(),
    reason: v.optional(v.string()),
    /** External browser-origin approval address in scheme://host[:port] form. */
    origin: v.optional(v.string()),
  })),
  approvalId: v.optional(Id),
  delegationId: v.optional(Id),
  /** Only the checks item number and outcome. Exclude title, folder and URL. */
  checks: v.optional(v.object({ number: v.number(), outcome: openEnum(['pass', 'fail'] as const) })),
  summary: Summary,
});
export type AttentionItem = v.InferOutput<typeof AttentionItem>;

const AttentionProblemCommon = {
  key: v.string(),
  at: IsoTime,
  detail: v.string(),
  /** Wire key and arguments for app-generated detail only. */
  detailI18n: v.optional(WireTextShape),
  /** Unread schedule failure count. */
  count: v.optional(v.number()),
  /** Schedule name, conflict copy session title or PC-assigned name for consecutive failures. */
  sessionTitle: v.string(),
};
/**
 * attention-problems rows may lack sessions, so keep them separate from AttentionItem which requires sessionId.
 * Preserve PC attention order. readList marks only rows of unknown types unreadable.
 */
export const AttentionProblem = v.variant('kind', [
  v.object({ ...AttentionProblemCommon, kind: v.literal('schedule'), scheduleId: Id }),
]);
export type AttentionProblem = v.InferOutput<typeof AttentionProblem>;

/** Schedule repeat kinds (schedules). phone-shapes.ts checks parity with ScheduleRepeat.kind in src/shared/schedules.ts at compile time. */
export const SCHEDULE_REPEAT_KINDS = ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'github', 'every'] as const;
/** GitHub events triggering schedules (ScheduleGithubEvent). */
export const SCHEDULE_GITHUB_EVENTS = ['pr-opened', 'checks-failed', 'issue-labeled'] as const;
/** Schedule completion reasons (ScheduleDoneReason). */
export const SCHEDULE_DONE_REASONS = ['once', 'count', 'until', 'condition'] as const;
/** Run log phase (ScheduleRun.phase). */
export const SCHEDULE_RUN_PHASES = ['starting', 'started', 'skipped', 'failed'] as const;
/** Skip reasons (ScheduleSkipReason). */
export const SCHEDULE_SKIP_REASONS = ['app-off', 'not-checked', 'too-old', 'previous-running', 'other-schedules', 'too-many', 'changed', 'no-permission', 'partial', 'precheck-empty'] as const;
/** Legacy schedules.action mutations. schedule-edit uses schedules.run for immediate execution and schedules.seen for acknowledging failures. */
export const SCHEDULE_PHONE_ACTIONS = ['pause', 'resume', 'delete'] as const;
/** ScheduleRun.trigger (schedule-details) covers scheduled time, missed runs (catch-up), manual runs and GitHub events. PC types derive from generated src/shared/schedule-lists.ts. */
export const SCHEDULE_RUN_TRIGGERS = ['time', 'catch-up', 'manual', 'event'] as const;
/** Precheck failures (SchedulePrecheckFail, schedule-details). PC types derive from generated src/shared/schedule-lists.ts. */
export const SCHEDULE_PRECHECK_FAILS = ['exit', 'signal', 'timeout', 'spawn', 'no-folder'] as const;
/** Persistent GitHub watch failures (ScheduleGithubError, schedule-details). PC types derive from generated src/shared/schedule-lists.ts. */
export const SCHEDULE_GITHUB_ERRORS = ['not-github', 'no-git', 'detached', 'gh-missing', 'gh-old', 'logged-out', 'no-access'] as const;
/** Last local or script result (AutoRunResult, schedule-details). empty means nothing to process. PC types derive from generated src/shared/schedule-lists.ts. */
export const SCHEDULE_AUTO_RESULTS = ['ok', 'empty', 'fail', 'timeout'] as const;
/** Monitoring gap causes (AutoGapCause, schedule-details). PC types derive from generated src/shared/schedule-lists.ts. */
export const SCHEDULE_AUTO_GAP_CAUSES = ['sleep', 'app-off', 'stall', 'busy'] as const;

/** Run log event (schedule-details). Include only PC-visible number, title prefix, readiness transition and added label for issue-labeled. */
export const ScheduleRunEvent = v.object({
  kind: openEnum(SCHEDULE_GITHUB_EVENTS),
  number: v.number(),
  title: v.string(),
  ready: v.optional(v.literal(true)),
  label: v.optional(v.string()),
});

/** Run log entry (schedules). Include skip reason and session ID when available. Older PCs omit optional schedule-details fields below. */
const ScheduleEngineAny = v.strictObject({ tier: v.picklist(SCHEDULE_MODEL_TIERS) });
const ScheduleDefaultShape = v.strictObject({ engine: v.optional(v.picklist(ENGINE_IDS)), any: v.optional(v.picklist(SCHEDULE_MODEL_TIERS)) });

export const ScheduleRunLine = v.object({
  start: v.optional(v.object({
    engine: openEnum(ENGINE_IDS), model: v.string(), effort: v.optional(v.string()), account: v.optional(Id),
    choice: v.optional(StartChoiceShape),
    remedies: v.optional(v.array(v.object({ engine: openEnum(ENGINE_IDS), account: v.optional(Id), code: openEnum(SCHEDULE_LIMIT_REMEDIES) }))),
  })),
  phase: openEnum(SCHEDULE_RUN_PHASES),
  at: IsoTime,
  skip: v.optional(openEnum(SCHEDULE_SKIP_REASONS)),
  sessionId: v.optional(Id),
  /** Result turn for navigation, only when phase is 'started' with sessionId. */
  turnId: v.optional(Id),
  trigger: v.optional(openEnum(SCHEDULE_RUN_TRIGGERS)),
  /** Count of runs grouped by matching skip reason or limit stop. */
  count: v.optional(v.number()),
  /** Triggering event, including manual selections. */
  event: v.optional(ScheduleRunEvent),
  /** Error code for persistent monitoring failures. */
  errorCode: v.optional(openEnum(SCHEDULE_GITHUB_ERRORS)),
  /** Precheck failure type only for phase 'failed'. */
  precheckFail: v.optional(openEnum(SCHEDULE_PRECHECK_FAILS)),
  /** First 200 characters of failure text for phase 'failed'. Precheck failures include the stderr tail as on the PC. */
  error: v.optional(v.string()),
  /** Wire key and arguments for app-generated errors only. Fall back to error. */
  errorI18n: v.optional(WireTextShape),
});
export type ScheduleRunLine = v.InferOutput<typeof ScheduleRunLine>;

/**
 * Schedule entry (schedules). Interpret repeat at and time, nextAt and other times in the list response scheduleZone (PC time zone).
 * Omit raw precheck commands and internal GitHub watch state.
 */
export const ScheduleItem = v.object({
  id: Id,
  name: v.string(),
  /** Prefix only. */
  prompt: v.string(),
  repeat: v.object({
    kind: openEnum(SCHEDULE_REPEAT_KINDS),
    /** once: 'YYYY-MM-DDTHH:MM' */
    at: v.optional(v.string()),
    /** hourly: 0~59 */
    minute: v.optional(v.number()),
    /** daily·weekdays·weekly: 'HH:MM' */
    time: v.optional(v.string()),
    /** weekly counts Sunday as 0 through Saturday as 6. */
    day: v.optional(v.number()),
    /** github */
    event: v.optional(openEnum(SCHEDULE_GITHUB_EVENTS)),
    branch: v.optional(v.string()),
    labels: v.optional(v.array(v.string())),
    /** every runs at N-second intervals for local and script tasks. */
    seconds: v.optional(v.number()),
  }),
  /** Local command-only task without AI. Omit command text. The PC rejects phone edits and link creation. */
  local: v.optional(v.object({ timeoutSeconds: v.number() })),
  /**
   * Script task without AI (schedule-task). waiting means awaiting user input. Omit raw commands and URLs and disable phone edits.
   * View waiting tabs only on the PC. Resume via schedules.resumeTask.
   */
  script: v.optional(v.object({ waiting: v.optional(v.boolean()) })),
  /**
   * Local and script run summary (schedule-details). repeat.seconds gives the interval and localState.running indicates current activity.
   * gapCount counts monitoring gaps and lastGap gives the latest.
   */
  localState: v.optional(v.object({
    running: v.boolean(),
    lastAt: v.optional(IsoTime),
    lastResult: v.optional(openEnum(SCHEDULE_AUTO_RESULTS)),
    gapCount: v.number(),
    lastGap: v.optional(v.object({ from: IsoTime, to: IsoTime, cause: openEnum(SCHEDULE_AUTO_GAP_CAUSES) })),
  })),
  engine: openEnum(ENGINE_IDS),
  engineAny: v.optional(ScheduleEngineAny),
  account: v.optional(v.string()),
  startFallback: v.optional(v.boolean()),
  model: v.string(),
  projectPath: v.string(),
  paused: v.boolean(),
  done: v.boolean(),
  doneReason: v.optional(openEnum(SCHEDULE_DONE_REASONS)),
  doneAt: v.optional(IsoTime),
  doneNote: v.optional(v.string()),
  stop: v.optional(v.object({ maxRuns: v.optional(v.number()), until: v.optional(IsoTime), when: v.optional(v.string()) })),
  startedRuns: v.number(),
  nextAt: v.optional(IsoTime),
  running: v.boolean(),
  /** Recent runs, newest first. */
  runs: readList(ScheduleRunLine),
  summary: Summary,
  /**
   * Manual event runs match PC selection (schedule-details). Prefer the first pending event (pending true), then the latest match (pending false).
   * Run without an event if absent. Pass key as schedules.run eventKey. Include only the title prefix.
   */
  runEvent: v.optional(v.object({ key: v.string(), number: v.number(), title: v.string(), at: IsoTime, pending: v.boolean() })),
  /** PC failure filter (schedule-details). Regular schedules match unread failures. Local and script tasks match last-run failures or timeouts. Acknowledge via schedules.seen. */
  matchesFailureFilter: v.optional(v.boolean()),
});
export type ScheduleItem = v.InferOutput<typeof ScheduleItem>;

/**
 * Editable schedule (schedule-edit). Assignment checks in phone.ts enforce parity with PC ScheduleInput.
 * Check shape only. PC schedule-save computes next runs and validates repeats, lengths, folders and accounts. Use wall time in scheduleZone.
 */
export const ScheduleRepeatInput = v.variant('kind', [
  v.strictObject({ kind: v.literal('once'), at: v.string() }),
  v.strictObject({ kind: v.literal('hourly'), minute: v.number() }),
  v.strictObject({ kind: v.literal('daily'), time: v.string() }),
  v.strictObject({ kind: v.literal('weekdays'), time: v.string() }),
  v.strictObject({ kind: v.literal('weekly'), day: v.number(), time: v.string() }),
  v.strictObject({
    kind: v.literal('github'),
    event: v.picklist(SCHEDULE_GITHUB_EVENTS),
    branch: v.optional(v.string()),
    labels: v.optional(v.array(v.string())),
    authors: v.optional(v.array(v.string())),
    drafts: v.optional(v.literal(true)),
    anyone: v.optional(v.literal(true)),
  }),
  // Local interval for read compatibility. PC validation rejects phone saves because the command field is missing.
  v.strictObject({ kind: v.literal('every'), seconds: v.number() }),
]);
export const ScheduleChatInput = v.variant('kind', [
  v.strictObject({ kind: v.literal('new') }),
  v.strictObject({ kind: v.literal('same'), sessionId: v.optional(Id) }),
  v.strictObject({ kind: v.literal('none') }),
]);
export const SchedulePrecheckInput = v.strictObject({ command: v.string(), attachOutput: v.optional(v.literal(true)) });
export const ScheduleInputShape = v.strictObject({
  name: v.string(),
  prompt: v.string(),
  repeat: ScheduleRepeatInput,
  engine: v.picklist(ENGINE_IDS),
  engineAny: v.optional(v.nullable(ScheduleEngineAny)),
  startFallback: v.optional(v.nullable(v.boolean())),
  model: v.string(),
  effort: v.optional(v.string()),
  account: v.optional(v.string()),
  projectPath: v.string(),
  projectId: v.optional(v.string()),
  isolation: v.optional(v.variant('kind', [v.strictObject({ kind: v.literal('worktree') }), v.strictObject({ kind: v.literal('copy') })])),
  /** Save this value unchanged. Omission clears the precheck. Reads include the original command here when present, matching result precheck. */
  precheck: v.optional(SchedulePrecheckInput),
  stop: v.optional(v.strictObject({ maxRuns: v.optional(v.number()), until: v.optional(v.string()), when: v.optional(v.string()) })),
  chat: v.optional(ScheduleChatInput),
  notifyParent: v.optional(v.boolean()),
});

/** Strictly validate outgoing phone file references. */
export const FileTargetAttachment = v.object({
  sessionId: Id,
  turnId: v.optional(Id),
  attachmentId: Id,
  loose: v.optional(v.boolean()),
});
export const FileTargetResult = v.object({ sessionId: Id, turnId: Id, resultPath: v.string() });
export const FileTargetWorkspace = v.object({ workspacePath: v.string() });
const FileTargetBase = v.union([FileTargetAttachment, FileTargetResult, FileTargetWorkspace, FileTargetReplyImage]);
/**
 * Reply file links (reply-path). Decode Markdown targets once including %20 and remove queries, anchors, line numbers and other position markers.
 * Send relative paths unchanged. The PC resolves paths and checks access.
 */
export const FileTargetReplyPath = v.object({ sessionId: Id, turnId: Id, replyPath: v.string() });
/** File target for file.preview target and GET /lair/file or /lair/thumb t. */
export const FileTarget = v.union([...FileTargetBase.options, FileTargetReplyPath]);
export type FileTarget = v.InferOutput<typeof FileTarget>;

/** t argument for GET /lair/file and similar requests. */
export const FileQuery = v.object({ t: v.string() });

export const SessionFileItem = v.object({
  sessionId: Id,
  sessionTitle: v.string(),
  turnId: v.optional(Id),
  kind: openEnum(SESSION_FILE_KINDS),
  attachmentId: v.optional(Id),
  name: v.string(),
  path: v.string(),
  mode: v.optional(openEnum(ATTACHMENT_MODES)),
  resultSource: v.optional(openEnum(RESULT_FILE_SOURCES)),
  size: v.nullable(v.number()),
  createdAt: IsoTime,
  available: v.boolean(),
  note: v.optional(v.string()),
  noteI18n: v.optional(WireTextShape),
  prompt: v.optional(v.string()),
  loose: v.optional(v.boolean()),
  // file-provenance copies PC SessionFileItem values when present. via indicates provenance and turnIndex is the one-based position in the session.
  via: v.optional(openEnum(SESSION_FILE_VIAS)),
  steerId: v.optional(v.string()),
  queueId: v.optional(v.string()),
  turnIndex: v.optional(v.number()),
  /** Restart dialog grouping for session files only. temporary means inside OS temp. For inside, folder is workspace-relative ('' for direct children), otherwise absolute. realPath resolves links. */
  place: v.optional(v.object({ temporary: v.boolean(), inside: v.boolean(), folder: v.string(), realPath: v.string() })),
});

export const WorkspaceFile = v.object({
  path: v.string(),
  relative: v.string(),
  name: v.string(),
  size: v.number(),
  modifiedAt: IsoTime,
});

export const SessionFileCount = v.object({
  sessionId: Id,
  title: v.string(),
  count: v.number(),
  lastAt: IsoTime,
});

export const RestoreLeftover = v.object({
  name: v.string(),
  kind: openEnum(RESTORE_LEFTOVER_KINDS),
  createdAt: IsoTime,
  bytes: v.number(),
  contains: v.array(v.string()),
});

export const SearchHit = v.object({
  turnId: Id,
  where: openEnum(SEARCH_WHERE),
  snippet: v.string(),
  at: IsoTime,
});

export const SearchSessionResult = v.object({
  sessionId: Id,
  title: v.string(),
  engine: openEnum(ENGINE_IDS),
  updatedAt: IsoTime,
  titleMatch: v.boolean(),
  hits: v.array(SearchHit),
  more: v.number(),
});

export const PcBrowseEntry = v.object({
  name: v.string(),
  path: v.string(),
  kind: openEnum(PC_ENTRY_KINDS),
  size: v.optional(v.number()),
});

export const FilePreview = v.object({
  name: v.string(),
  path: v.string(),
  size: v.number(),
  kind: openEnum(PREVIEW_KINDS),
  text: v.optional(v.string()),
  notice: v.optional(v.string()),
  /** Optional file modification time from the open file's metadata. Omit if unreadable. No feature flag required. */
  modifiedAt: v.optional(IsoTime),
});

export const FileExport = v.object({ path: v.string(), size: v.number(), sha256: v.string() });
export const DownloadInfo = v.object({ downloadId: Id, name: v.string(), size: v.number() });

export const Diagnostics = v.object({
  id: Id,
  text: v.string(),
  sections: v.array(openEnum(DIAGNOSTICS_SECTIONS)),
  redactions: v.object({ secrets: v.number(), emails: v.number(), paths: v.number() }),
});

export const LogEntry = v.object({ name: v.string(), size: v.number(), modifiedAt: IsoTime });

export const SpeechStatus = v.object({
  available: v.boolean(),
  unavailable: v.optional(v.string()),
  state: openEnum(SPEECH_STATES),
  path: v.string(),
  bytes: v.number(),
  received: v.number(),
  error: v.optional(v.string()),
  language: openEnum(SPEECH_LANGUAGES),
});

export const LimitWindow = v.object({
  id: v.string(),
  scope: v.optional(v.string()),
  minutes: v.optional(v.number()),
  usedPercent: v.number(),
  resetsAt: v.optional(IsoTime),
  resetsText: v.optional(v.string()),
  checkedAt: IsoTime,
});

export const EngineLimits = v.object({
  windows: v.array(LimitWindow),
  checkedAt: v.optional(IsoTime),
  attemptedAt: v.optional(IsoTime),
  checking: v.optional(v.boolean()),
  error: v.optional(v.string()),
  /** Limit reset credits (account-reset-credits). Absence means unknown, distinct from zero. */
  resetCredits: v.optional(v.object({ available: v.number(), earliestExpiresAt: v.optional(IsoTime) })),
  /** Codex credits from PC EngineLimits.credits (limits-credits). Omission means unknown. balance is numeric text and may be negative. Show credit usage for usage-limit with unlimited or hasCredits true. */
  credits: v.optional(v.object({ hasCredits: v.boolean(), unlimited: v.boolean(), balance: v.optional(v.string()) })),
});

export const EngineCapabilities = v.object({
  images: v.boolean(),
  approvals: v.boolean(),
  steer: v.boolean(),
  stop: v.boolean(),
  resume: v.boolean(),
  sandbox: openEnum(SANDBOX_MODES),
  compaction: v.boolean(),
  summary: v.boolean(),
  questions: v.boolean(),
  worker: v.boolean(),
  /**
   * Optional worker modes (PC WorkerMode in shared/contracts.ts).
   * Omission means unreported support. [] means no modes. worker false rules out support.
   * Preserve unknown modes as unrecognized to retain order and length. Exclude them from supported modes.
   */
  workerModes: v.optional(v.array(openEnum(WORKER_MODES))),
  /** Reason for blocked worker modes when the engine cannot enforce approval or read-only access. Omit if none blocked. */
  workerNote: v.optional(v.string()),
  accounts: v.boolean(),
});

export const EngineLoginView = v.object({
  state: openEnum(LOGIN_STATES),
  input: v.optional(openEnum(LOGIN_INPUTS)),
  url: v.optional(v.string()),
  code: v.optional(v.string()),
  expiresAt: v.optional(IsoTime),
  error: v.optional(v.string()),
  errorI18n: v.optional(WireTextShape),
  failure: v.optional(openEnum(LOGIN_FAILURES)),
});

export const EngineModel = v.object({ id: v.string(), label: v.string(), note: v.optional(v.string()),
  resolvedModel: v.optional(v.string()),
  /** Wire keys and arguments for label and note. */
  labelI18n: v.optional(WireTextShape), noteI18n: v.optional(WireTextShape),
  /** Engine effort levels in reported order. Hide the selector when missing or empty. */
  efforts: v.optional(v.array(v.object({ value: v.string(), description: v.optional(v.string()) }))),
  /** Engine-reported default effort for this model. */
  defaultEffort: v.optional(v.string()),
  /** Engine account speed tiers in PC order (session-settings-more). session.setSpeed accepts only these IDs. Hide the selector when absent. */
  speeds: v.optional(v.array(v.object({ id: v.string(), label: v.string(), description: v.optional(v.string()), descriptionI18n: v.optional(WireTextShape) }))) });

export const EngineInfo = v.object({
  available: v.boolean(),
  state: openEnum(ENGINE_STATES),
  detail: v.string(),
  /** Wire key and arguments for detail. logoutNote reports logout separately. */
  detailI18n: v.optional(WireTextShape),
  /** Latest logout result line, also appended to detail. */
  logoutNote: v.optional(v.string()),
  logoutNoteI18n: v.optional(WireTextShape),
  version: v.optional(v.string()),
  minimumVersion: v.string(),
  account: v.optional(v.object({
    kind: openEnum(ACCOUNT_KINDS),
    email: v.optional(v.string()),
    plan: v.optional(v.string()),
  })),
  models: v.optional(v.array(EngineModel)),
  defaultModel: v.optional(v.string()),
  capabilities: v.optional(EngineCapabilities),
  limitResetsAt: v.optional(IsoTime),
  checkedAt: v.optional(IsoTime),
  limits: v.optional(EngineLimits),
  appLogin: v.optional(v.boolean()),
  login: v.optional(EngineLoginView),
  accounts: v.optional(v.array(v.object({
    id: Id,
    engine: openEnum(ENGINE_IDS),
    name: v.string(),
    createdAt: IsoTime,
    available: v.boolean(),
    state: openEnum(ENGINE_STATES),
    detail: v.string(),
    detailI18n: v.optional(WireTextShape),
    logoutNote: v.optional(v.string()),
    logoutNoteI18n: v.optional(WireTextShape),
    email: v.optional(v.string()),
    plan: v.optional(v.string()),
    models: v.optional(v.array(EngineModel)),
    limits: v.optional(EngineLimits),
    limitResetsAt: v.optional(IsoTime),
    checkedAt: v.optional(IsoTime),
    login: v.optional(EngineLoginView),
    usedBy: v.number(),
    /** Allow credit use after reaching a limit (PC EngineAccount.creditUse, continue-account). */
    creditUse: v.optional(v.literal(true)),
    /** Linked provider account configuration without key values (accounts-more). Omission means no provider connection. */
    provider: v.optional(v.object({
      kind: openEnum(['api-key', 'custom', 'local'] as const),
      baseUrl: v.optional(v.string()),
      auth: v.optional(openEnum(['bearer', 'x-api-key'] as const)),
      api: v.optional(openEnum(['chat_completions', 'responses', 'messages'] as const)),
      models: v.array(v.string()),
      needsKey: v.boolean(),
    })),
    /** Stored key indicator for a linked account (accounts-more). Omit the key value. */
    hasKey: v.optional(v.boolean()),
  }))),
  // Optional engine-versions fields exclude commands, paths and logs.
  /** Original version including suffixes. version contains only three numeric components. */
  versionFull: v.optional(v.string()),
  channel: v.optional(openEnum(ENGINE_CHANNELS)),
  /** Latest version lookup. newer is true only for a higher version. */
  latest: v.optional(v.object({ version: v.optional(v.string()), newer: v.optional(v.boolean()), checkedAt: v.optional(IsoTime), problem: v.optional(v.string()), problemI18n: v.optional(WireTextShape) })),
  /** Latest update result summary. */
  update: v.optional(v.object({ ok: v.boolean(), text: v.string(), textI18n: v.optional(WireTextShape), from: v.optional(v.string()), to: v.optional(v.string()) })),
  /** Installation type and update manager. Phone engine.update requires by set to app. */
  source: v.optional(v.object({ kind: openEnum(ENGINE_SOURCE_KINDS), label: v.optional(v.string()), labelI18n: v.optional(WireTextShape), by: v.optional(openEnum(['app', 'guide'] as const)) })),
  /** Active installation or update. */
  install: v.optional(v.object({ phase: openEnum(ENGINE_INSTALL_PHASES), action: v.optional(openEnum(['update'] as const)), jobId: v.string() })),
  /** Linux Codex sandbox guidance includes only cause and text. Omit recovery commands. */
  sandbox: v.optional(v.object({
    state: openEnum(['blocked', 'unchecked'] as const),
    cause: openEnum(['apparmor-userns', 'apparmor-userns-maybe', 'bwrap-missing', 'bwrap-path', 'existing-policy', 'other'] as const),
    text: v.string(),
    textI18n: v.optional(WireTextShape),
  })),
  /** Optional executable path (engine-path). Check available and state for usability. Paths from env cannot be overridden. */
  binaryPath: v.optional(v.object({ path: v.string(), from: openEnum(['auto', 'setting', 'env'] as const) })),
});

/** engine.setPath result. rejected indicates failure and warning indicates a successful save with a caveat. */
export const EngineSetPathResult = v.union([
  v.object({ rejected: v.literal(true), engine: openEnum(ENGINE_IDS), reason: v.string(), text: v.string(), textI18n: v.optional(WireTextShape) }),
  v.object({
    engines: v.record(v.string(), EngineInfo),
    warning: v.optional(v.object({ reason: v.string(), text: v.string(), textI18n: v.optional(WireTextShape) })),
  }),
]);

export const TerminalShell = v.object({ id: v.string(), label: v.string() });
export const TerminalInfo = v.object({
  terminalId: Id,
  kind: openEnum(TERMINAL_KINDS),
  sessionId: v.optional(Id),
  engine: v.optional(openEnum(ENGINE_IDS)),
  shellId: v.optional(v.string()),
  label: v.string(),
  cwd: v.string(),
  state: openEnum(TERMINAL_STATES),
  exitCode: v.optional(v.number()),
  program: v.optional(v.string()),
  busy: v.optional(v.nullable(v.boolean())),
  cols: v.number(),
  rows: v.number(),
});

export const ProjectFileEntry = v.object({
  name: v.string(),
  path: v.string(),
  kind: openEnum(PC_ENTRY_KINDS),
});

export const ProjectTextView = v.object({
  path: v.string(),
  abs: v.string(),
  text: v.string(),
  version: v.string(),
  size: v.number(),
  editable: v.boolean(),
  reason: v.optional(v.string()),
});

export const ProjectSearchHit = v.object({
  path: v.string(),
  line: v.number(),
  column: v.number(),
  text: v.string(),
});

export const ProjectScript = v.object({
  source: openEnum(PROJECT_SCRIPT_SOURCES),
  name: v.string(),
  detail: v.string(),
  command: v.optional(v.string()),
});

export const ChangeEntry = v.object({
  path: v.string(),
  rel: v.string(),
  group: openEnum(CHANGE_GROUPS),
  kind: openEnum(CHANGE_ENTRY_KINDS),
  added: v.optional(v.number()),
  removed: v.optional(v.number()),
  binary: v.optional(v.boolean()),
  untracked: v.optional(v.boolean()),
  submodule: v.optional(v.boolean()),
  mark: v.optional(openEnum(CHANGE_MARKS)),
  oldPath: v.optional(v.string()),
  oldRel: v.optional(v.string()),
});

export const ChangesList = v.object({
  git: openEnum(GIT_REPO_STATES),
  branch: v.optional(v.string()),
  upstream: v.optional(v.string()),
  ahead: v.optional(v.number()),
  behind: v.optional(v.number()),
  remotes: v.optional(v.array(v.string())),
  entries: v.array(ChangeEntry),
  dropped: v.number(),
});

export const ChangeView = v.object({
  path: v.string(),
  abs: v.string(),
  group: openEnum(CHANGE_GROUPS),
  kind: openEnum(CHANGE_ENTRY_KINDS),
  oldPath: v.optional(v.string()),
  original: v.string(),
  current: v.string(),
  indexVersion: v.string(),
  fileVersion: v.string(),
  viewable: v.boolean(),
  chunkable: v.boolean(),
  reason: v.optional(v.string()),
  reasonI18n: v.optional(WireTextShape),
});

export const RuleFileView = v.object({
  path: v.string(),
  realPath: v.string(),
  size: v.number(),
  text: v.optional(v.string()),
  notice: v.optional(v.string()),
  version: v.optional(v.string()),
  editable: v.optional(v.boolean()),
  lock: v.optional(v.string()),
});

export const RuleFileSave = v.object({ kind: openEnum(RULE_SAVE_KINDS), view: RuleFileView });

export const CommonRulesTarget = v.object({
  engine: openEnum(ENGINE_IDS),
  path: v.string(),
  realPath: v.string(),
  exists: v.boolean(),
  state: openEnum(COMMON_RULES_TARGET_STATES),
  consented: v.boolean(),
  note: v.optional(v.string()),
  blockBody: v.optional(v.string()),
});

/**
 * AI instruction block (PC CommonRuleBlock, ai-instructions). imported marks migrated blocks and sourceSessionId identifies the session that added an AI block.
 * The PC omits sourceSessionId for inaccessible sessions such as temporary or deleted ones.
 */
export const CommonRuleBlock = v.object({
  title: v.optional(v.string()),
  text: v.string(),
  engines: v.array(openEnum(ENGINE_IDS)),
  enabled: v.boolean(),
  imported: v.optional(v.boolean()),
  sourceSessionId: v.optional(Id),
  projectId: v.optional(v.string()),
});

/**
 * PC InstructionFile (ai-instructions). text goes to the engine. fileText preserves the original when engine limits truncate text or other accounts' sections are removed.
 * marked holds the Lair region and outside the remainder. outsideFolder includes files above the workspace even when discovered in workspace scope.
 * With remote viewing outside the workspace disabled, omit user-scope and outsideFolder file contents and mark them withheld.
 */
export const InstructionFile = v.object({
  path: v.string(),
  realPath: v.string(),
  text: v.string(),
  version: v.string(),
  scope: openEnum(RULE_SCOPES),
  linked: v.optional(v.boolean()),
  fileText: v.optional(v.string()),
  canTidy: v.optional(v.boolean()),
  marked: v.optional(v.string()),
  outside: v.optional(v.string()),
  omitted: v.optional(v.boolean()),
  outsideFolder: v.optional(v.literal(true)),
  /** PC restrictions withheld external instruction contents. text is empty and marked, outside and fileText are absent. Exclude linked file contents from preview.text too. */
  withheld: v.optional(v.literal(true)),
});

/** commonRules.read new session preview (PC NewChatPreview). Send selections from the new session dialog unchanged. */
export const NewChatPreview = v.object({
  webOff: v.optional(v.boolean()),
  projectId: v.optional(v.string()),
  projectPath: v.optional(v.string()),
  temporary: v.optional(v.boolean()),
  memoryOff: v.optional(v.boolean()),
  account: v.optional(v.string()),
  model: v.optional(v.string()),
});

/**
 * Six instruction layers for one engine (PC InstructionPreview, ai-instructions). Include when commonRules.read specifies engine.
 * base and answer hold Lair defaults, ruleText user rules, sources engine files, memoryText and memories common memory, and text the combined instructions.
 * duplicates and included contain zero-based block indices per scope. files lists paths read directly by the engine.
 */
export const InstructionPreview = v.object({
  base: v.string(),
  answer: v.optional(v.string()),
  memoryText: v.optional(v.string()),
  ruleText: v.optional(v.string()),
  sources: v.array(InstructionFile),
  globalPath: v.string(),
  creationPath: v.optional(v.string()),
  defaultPath: v.string(),
  link: v.optional(v.string()),
  linkEngines: v.optional(v.array(openEnum(ENGINE_IDS))),
  duplicates: v.object({ user: v.array(v.number()), workspace: v.array(v.number()) }),
  text: v.string(),
  included: v.object({ user: v.array(v.number()), workspace: v.array(v.number()) }),
  files: v.array(v.string()),
  memories: v.array(v.object({ scope: openEnum(MEMORY_SCOPES), text: v.string(), expiresAt: v.optional(v.nullable(IsoTime)) })),
  reused: v.boolean(),
  memoryExcluded: v.boolean(),
  withdrawal: v.optional(v.string()),
});

export const CommonRulesScopeView = v.object({
  /** First block text and engine for older views. blocks contains the full list. */
  text: v.string(),
  engines: v.array(openEnum(ENGINE_IDS)),
  /** Blocks in scope (ai-instructions). Older PCs without this feature omit them. */
  blocks: v.optional(v.array(CommonRuleBlock)),
  /** Global file paths linked per engine (user scope only, ai-instructions). */
  links: v.optional(v.record(v.string(), v.string())),
  updatedAt: v.optional(IsoTime),
  pending: v.optional(v.boolean()),
  /** Revision increments on every write. Return as expectedRevision in save and resolve. Optional on read because v1 PCs omit it. v2 always includes it. */
  revision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  targets: v.array(CommonRulesTarget),
});

export const CommonRulesResult = v.object({
  engine: openEnum(ENGINE_IDS),
  path: v.string(),
  action: openEnum(COMMON_RULES_ACTIONS),
  note: v.optional(v.string()),
});

export const CommonRulesConsent = v.object({
  engine: openEnum(ENGINE_IDS),
  path: v.string(),
  realPath: v.string(),
  create: v.boolean(),
  block: v.string(),
});

export const CommonRulesView = v.object({
  /** Include only when commonRules.read specifies engine (ai-instructions). */
  preview: v.optional(InstructionPreview),
  scopes: v.object({
    user: CommonRulesScopeView,
    workspace: CommonRulesScopeView,
  }),
  results: v.optional(v.array(CommonRulesResult)),
  consent: v.optional(v.array(CommonRulesConsent)),
});

export const MemoryFileItem = v.object({
  name: v.string(),
  size: v.number(),
  modifiedAt: IsoTime,
  type: v.optional(v.string()),
  description: v.optional(v.string()),
});

export const MemoryFolderView = v.object({
  dir: v.string(),
  exists: v.boolean(),
  files: v.array(MemoryFileItem),
});

export const ProjectRuleItem = v.object({
  name: openEnum(PROJECT_RULE_NAMES),
  engine: openEnum(ENGINE_IDS),
  exists: v.boolean(),
  size: v.optional(v.number()),
  link: v.optional(v.string()),
  problem: v.optional(v.string()),
});

export const ScreenTerminalSettings = v.object({
  shellId: v.optional(v.string()),
  look: openEnum(TERMINAL_LOOKS),
  theme: openEnum(TERMINAL_THEMES),
  fontSize: v.number(),
  composer: v.boolean(),
});

// Parse mcp-manage, skills-manage and git-settings results leniently using PC types in src/shared/mcp-types.ts, skill-translate-types.ts and contracts.ts.
// Never return secret values, OAuth tokens or client secrets. Use only secret, hasSecret and hasClientSecret indicators.
const McpDefaultPolicyShape = openEnum(['allow', 'ask', 'deny'] as const);
const McpPolicyShape = openEnum(['allow', 'ask', 'deny'] as const);
const McpScopeShape = v.object({ kind: openEnum(['all', 'project'] as const), projectId: v.optional(v.string()) });
const McpEngineSetShape = v.record(v.string(), v.boolean());
const McpToolInfoShape = v.object({ name: v.string(), title: v.optional(v.string()), description: v.optional(v.string()), readOnly: v.optional(v.boolean()), destructive: v.optional(v.boolean()), fingerprint: v.string() });
const McpToolRulesShape = v.record(v.string(), v.object({ policy: McpPolicyShape, fingerprint: v.optional(v.string()) }));
const McpCheckShape = v.object({
  at: v.string(), ok: v.boolean(), stage: openEnum(['start', 'connect', 'list'] as const), message: v.optional(v.string()), messageI18n: v.optional(WireTextShape),
  revision: v.number(), tools: v.array(McpToolInfoShape),
});
const McpSourceShape = v.object({ kind: v.string(), name: v.string(), path: v.optional(v.string()), reconnect: v.optional(v.array(v.string())) });
const McpServerSummaryShape = v.object({
  id: Id, label: v.string(), slug: v.string(), enabled: v.boolean(), revision: v.number(),
  transportKind: openEnum(['stdio', 'http'] as const),
  scope: McpScopeShape, scopeLabel: v.optional(v.string()), engines: McpEngineSetShape, defaultPolicy: McpDefaultPolicyShape, tools: McpToolRulesShape,
  lastCheck: v.optional(McpCheckShape), needsSecret: v.boolean(), source: v.optional(McpSourceShape),
  duplicateNote: v.optional(v.string()), duplicateNoteI18n: v.optional(WireTextShape),
  auth: v.optional(v.object({
    state: openEnum(['signed-out', 'signing-in', 'signed-in', 'needs-login'] as const), issuerHost: v.optional(v.string()), expiresAt: v.optional(v.string()),
    message: v.optional(v.string()), messageI18n: v.optional(WireTextShape), needScopes: v.optional(v.array(v.string())), at: v.optional(v.string()),
  })),
  preset: v.optional(v.string()), confirmWrites: v.optional(v.literal(true)),
});
/** Match PC snapshot mcp server summaries and Codex user MCP switch. Omit commands, URLs, environment, headers and secrets. */
const McpViewShape = v.object({ servers: v.array(McpServerSummaryShape), codexUserMcp: v.boolean(), secretsAvailable: v.optional(v.boolean()), oauthPort: v.optional(v.number()) });
const McpFieldShape = v.object({ name: v.string(), value: v.optional(v.string()), secret: v.boolean(), hasSecret: v.optional(v.boolean()) });
/** mcp.get and mcp.test results (PC McpServerConfig). Secret fields expose only hasSecret. */
const McpServerConfigShape = v.object({
  id: Id, label: v.string(), slug: v.string(), enabled: v.boolean(), revision: v.number(),
  transport: v.object({ kind: openEnum(['stdio', 'http'] as const), command: v.optional(v.string()), args: v.optional(v.array(v.string())), cwd: v.optional(v.string()), url: v.optional(v.string()) }),
  env: v.array(McpFieldShape), headers: v.array(McpFieldShape),
  scope: McpScopeShape, engines: McpEngineSetShape, defaultPolicy: McpDefaultPolicyShape, tools: McpToolRulesShape,
  lastCheck: v.optional(McpCheckShape), source: v.optional(McpSourceShape),
  auth: v.optional(v.object({
    clientId: v.optional(v.string()), hasClientSecret: v.optional(v.boolean()), scopes: v.optional(v.array(v.string())),
    redirectHost: v.optional(openEnum(['127.0.0.1', 'localhost'] as const)), preset: v.optional(v.string()), authServer: v.optional(v.string()),
  })),
  authGen: v.optional(v.number()),
  lastAuth: v.optional(v.object({
    at: v.string(), ok: v.boolean(), message: v.optional(v.string()), messageI18n: v.optional(WireTextShape), issuer: v.optional(v.string()), scopes: v.optional(v.array(v.string())),
    expiresAt: v.optional(v.string()), needScopes: v.optional(v.array(v.string())),
  })),
  confirmWrites: v.optional(v.literal(true)), engineApplied: v.optional(v.literal(true)),
});
const McpImportCandidatesShape = v.object({
  candidates: v.array(v.object({
    key: v.string(), source: McpSourceShape,
    transport: v.object({ kind: openEnum(['stdio', 'http'] as const), command: v.optional(v.string()), args: v.optional(v.array(v.string())), cwd: v.optional(v.string()), url: v.optional(v.string()) }),
    envNames: v.array(v.string()), headerNames: v.array(v.string()), conflict: v.optional(v.string()), conflictI18n: v.optional(v.array(WireTextShape)),
    refused: v.optional(openEnum(['sse', 'url', 'shape'] as const)), blankNames: v.optional(v.array(v.string())), reconnect: v.optional(v.array(v.string())),
    notes: v.optional(v.array(v.string())), imported: v.optional(v.literal(true)),
  })),
  problems: v.array(v.string()), problemsI18n: v.optional(v.array(WireTextShape)),
});
/** mcp.login returns an authorization URL to open on the phone. Finish via mcp.loginFinish with the callback URL. Leave the PC browser closed. */
const McpLoginStartShape = v.object({ id: Id, url: v.string(), redirectUri: v.string() });
const McpCallListShape = v.object({
  serverId: Id,
  calls: v.array(v.object({
    seq: v.number(), at: v.string(), serverId: v.string(), tool: v.string(), sessionId: v.optional(v.string()), turnId: v.optional(v.string()), sessionTitle: v.optional(v.string()),
    decision: openEnum(['allowed', 'auto', 'approved', 'refused', 'blocked'] as const), result: openEnum(['not-run', 'ok', 'failed', 'unknown'] as const),
    ms: v.optional(v.number()), inputBytes: v.optional(v.number()), errorKind: v.optional(openEnum(['auth', 'connect', 'rpc', 'timeout', 'denied', 'cancelled', 'changed'] as const)),
    message: v.optional(v.string()), messageI18n: v.optional(WireTextShape),
  })),
});
const SKILL_ENGINES = ['claude', 'codex', 'grok'] as const;
/** skills.list and skills.setOff results (PC SkillsView). */
const SkillsViewShape = v.object({
  listId: Id, at: v.string(), projectId: v.optional(v.string()), cwd: v.optional(v.string()), account: v.string(),
  engines: v.record(v.string(), v.object({ ok: v.boolean(), count: v.number(), message: v.optional(v.string()), messageI18n: v.optional(WireTextShape), note: v.optional(v.string()), noteI18n: v.optional(WireTextShape) })),
  skills: v.array(v.object({
    id: Id, name: v.string(), path: v.optional(v.string()),
    engines: v.record(v.string(), v.object({
      name: v.string(), description: v.string(),
      source: v.object({ kind: openEnum(['personal', 'project', 'synced', 'plugin', 'system', 'admin', 'other'] as const), label: v.optional(v.string()) }),
      state: openEnum(['on', 'off-lair', 'off-engine'] as const), canDisable: v.boolean(), why: v.optional(v.string()), userInvocable: v.optional(v.boolean()),
    })),
    translated: v.optional(v.string()), translatedBy: v.optional(openEnum(['official-catalog', 'user-translation'] as const)),
  })),
  cached: v.optional(v.boolean()),
});
const SkillOffListShape = v.array(v.object({ engine: openEnum(SKILL_ENGINES), key: v.string(), label: v.string() }));
const LairCustomSkillsViewShape = v.object({
  projectId: v.optional(Id),
  skills: v.array(v.object({ id: Id, displayName: v.string(), folderName: v.string(), engines: v.array(openEnum(['claude', 'codex'] as const)), enabled: v.boolean(), scope: openEnum(['project', 'global'] as const) })),
  copiesPreserved: v.optional(v.boolean()), notice: v.optional(v.string()), noticeI18n: v.optional(WireTextShape),
});
const GitSettingsAuthorShape = v.object({
  global: v.object({ name: v.optional(v.string()), email: v.optional(v.string()) }),
  project: v.optional(v.object({ folder: v.string(), name: v.optional(v.string()), email: v.optional(v.string()), localName: v.optional(v.boolean()), localEmail: v.optional(v.boolean()) })),
});
const GitSettingsGhShape = v.object({
  accounts: v.array(v.object({ user: v.string(), active: v.boolean(), source: openEnum(['gh', 'env'] as const), plaintext: v.optional(v.boolean()) })),
  state: openEnum(['ok', 'login', 'error'] as const),
});
// mcp.save arguments (PC McpServerInput). Store secrets separately via secret.store with target 'mcp'. PC input validation and access checks enforce restrictions.
const McpPolicyArg = v.picklist(['allow', 'ask', 'deny']);
const McpFieldArg = v.strictObject({ name: v.string(), value: v.optional(v.string()), secret: v.boolean() });
const McpServerInputArg = v.strictObject({
  id: v.optional(Id), label: v.string(), slug: v.optional(v.string()), enabled: v.boolean(),
  transport: v.union([
    v.strictObject({ kind: v.literal('stdio'), command: v.string(), args: v.array(v.string()), cwd: v.optional(v.string()) }),
    v.strictObject({ kind: v.literal('http'), url: v.string() }),
  ]),
  env: v.array(McpFieldArg), headers: v.array(McpFieldArg),
  scope: v.union([v.strictObject({ kind: v.literal('all') }), v.strictObject({ kind: v.literal('project'), projectId: Id })]),
  engines: v.record(v.picklist(ENGINE_IDS), v.boolean()),
  defaultPolicy: McpPolicyArg,
  auth: v.optional(v.nullable(v.strictObject({
    clientId: v.optional(v.string()), scopes: v.optional(v.array(v.string())), redirectHost: v.optional(v.picklist(['127.0.0.1', 'localhost'])),
    preset: v.optional(v.string()), authServer: v.optional(v.string()),
  }))),
  confirmWrites: v.optional(v.boolean()),
});

// ---------------------------------------------------------------------------
/** Phone PC UpdateStatus (app-update-view). Optional app-update-control fields include canApply, failed, waiting, startupUpdate, available.changes and available.linkReason. Omit paths, download URLs and signatures. */
const AppUpdateViewShape = v.object({
  phase: openEnum(APP_UPDATE_PHASES),
  disabledReason: v.optional(v.string()),
  disabledReasonI18n: v.optional(WireTextShape),
  autoCheck: v.boolean(),
  /** Whether this OS supports replacement. False permits download only. */
  canApply: v.optional(v.boolean()),
  current: v.object({ build: v.string(), release: v.nullable(v.number()) }),
  lastCheckedAt: v.optional(IsoTime),
  lastError: v.optional(v.string()),
  /** Failed operation during error phase. Retry repeats that operation. */
  failed: v.optional(openEnum(['check', 'download'] as const)),
  available: v.optional(v.object({
    release: v.number(), build: v.string(), version: v.string(), publishedAt: v.string(), notes: v.string(), size: v.number(), storeChanges: v.boolean(),
    /** Structured release changes with notes as fallback. */
    changes: v.optional(v.object({ version: v.string(), items: v.array(v.object({ kind: openEnum(['notice', 'new', 'improved', 'fixed'] as const), ko: v.string(), en: v.string() })) })),
    /** Link mode requires manual reinstallation after download. deb and rpm indicate system packages. sandbox means chrome-sandbox cannot be preserved. */
    linkReason: v.optional(openEnum(['deb', 'rpm', 'sandbox'] as const)),
  })),
  progress: v.optional(v.object({ received: v.number(), total: v.number() })),
  lastResult: v.optional(v.object({ jobId: v.string(), outcome: openEnum(APP_UPDATE_OUTCOMES), fromBuild: v.string(), toBuild: v.string(), at: IsoTime, reason: v.optional(v.string()) })),
  /** Only for launches immediately after replacement by the update helper. */
  startupUpdate: v.optional(openEnum(['observing', 'confirmed'] as const)),
  /** Only while a lock postpones checks. install identifies the update helper and other another Lair instance. */
  waiting: v.optional(openEnum(['install', 'other'] as const)),
});

export const Settings = v.object({
  workspace: v.object({
    path: v.nullable(v.string()),
    suggestedPath: v.string(),
    pendingPath: v.nullable(v.string()),
    restartRequired: v.boolean(),
    problem: v.optional(v.string()),
  }),
  scheduleDefault: v.optional(ScheduleDefaultShape),
  newChatDefault: v.object({
    engine: openEnum(ENGINE_IDS),
    model: v.string(),
    models: v.record(v.string(), v.string()),
    saved: v.boolean(),
    /** Default additional account per engine for new sessions (accounts-v2). Missing means engine login and null means no default. v1 omits the key for null. */
    accounts: v.record(v.string(), v.nullable(v.string())),
    /** Current PC approval mode for all sessions. Defaults to full without a stored value. */
    approval: v.optional(v.string()),
    /** New session effort per engine. Missing entries use engine defaults. */
    efforts: v.optional(v.record(v.string(), v.string())),
    /** New session speed per engine from model or account speeds IDs. Missing entries use default speed. */
    speeds: v.optional(v.record(v.string(), v.string())),
  }),
  /** Engine login aliases and removal flags (accounts-v2). Missing entries indicate no alias or removal. */
  engineLogins: v.optional(v.record(v.string(), v.object({ name: v.optional(v.string()), removed: v.optional(v.boolean()), creditUse: v.optional(v.literal(true)) }))),
  /** Initial full access consent. Omission means unreported. */
  approvalConsented: v.optional(v.boolean()),
  /** approval-apply-all count of sessions with stricter overrides affected by selecting full access with applyAll. Matches the PC confirmation. */
  approvalOverriddenChats: v.optional(v.number()),
  autoCompact: v.nullable(openEnum(AUTO_COMPACT_VALUES)),
  /** Global PC default for the next send (budget-parts), 'unlimited' when configured or 1 otherwise. */
  budgetDefaultSize: v.optional(v.picklist(BUDGET_SIZES)),
  /**
   * Default PC budget unit (request-budget-settings). With defaultUnlimited the numeric values apply only to extensions, matching PC settings.
   * Change via settings.setRequestBudget. Older PCs omit this field.
   */
  budgetUnit: v.optional(v.object({ timeMinutes: v.number(), delegations: v.number(), commands: v.number(), reviews: v.number(), checks: v.number(), defaultUnlimited: v.optional(v.literal(true)) })),
  /**
   * settings-quick-setup includes unanswered questions in PC order via src/logic/quick-setup.ts. Send only localization keys and values.
   * Answer via settingsAssistant.quickSetup. A true remote answer records completion without enabling remote access. items is empty when no questions remain.
   */
  quickSetup: v.optional(v.object({ items: v.array(v.object({
    id: v.string(),
    answerKey: v.string(),
    questionKey: v.string(),
    descriptionKey: v.optional(v.string()),
    /** For engine options the phone supplies the engine name. Otherwise use labelKey. descriptionKey gives the trailing explanation. */
    options: v.array(v.object({ value: v.union([v.string(), v.boolean()]), labelKey: v.optional(v.string()), engine: v.optional(openEnum(ENGINE_IDS)), descriptionKey: v.optional(v.string()) })),
    /** No selectable options are available to answer this question. */
    disabled: v.optional(v.literal(true)),
    /** Guidance key below the question for unavailable engines or disabled delegation. */
    noteKey: v.optional(v.string()),
  })) })),
  claudeUserMcp: v.boolean(),
  delegation: v.object({ enabled: v.boolean(), engine: openEnum(ENGINE_IDS), model: v.string() }),
  notifications: v.object({ os: v.boolean(), problem: v.optional(v.string()) }),
  appInstructions: v.object({ version: v.string(), chars: v.number() }),
  /**
   * When this common-memory snapshot changes, refresh the memory panel and commonMemory.candidates for the open session.
   * Saving or dismissing candidates leaves Turn.memoryCandidates unchanged, so no session.patch arrives. Omit until memory first changes.
   */
  commonMemoryStamp: v.optional(v.number()),
  /** Starts at launch time and increments for app changes to common rules, instruction files or memory files. Refresh commonRules.read and open rules views on change. */
  rulesStamp: v.optional(v.number()),
  /** Response language (answer-language). screen follows the PC display language independently of phone settings. */
  answerLanguage: v.optional(v.object({
    setting: openEnum(ANSWER_LANGUAGE_SETTINGS),
    screen: v.object({ code: v.string(), name: v.string() }),
    current: v.object({ code: v.string(), name: v.string() }),
  })),
  about: v.object({
    version: v.string(),
    packaged: v.boolean(),
    storeVersion: v.number(),
    dataDir: v.string(),
    upgradeBackups: v.string(),
    upgradeBackup: v.nullable(v.object({
      name: v.string(),
      path: v.string(),
      from: v.number(),
      to: v.number(),
    })),
    /** Read-only desktop update status (app-update-view). Omit paths, download URLs and signatures. Absent on server hosts. */
    update: v.optional(AppUpdateViewShape),
  }),
  storage: v.object({ error: v.string(), errorI18n: v.optional(WireTextShape), pendingResults: v.number() }),
  // Optional common-settings fields for older PC compatibility. Preserve PC values and ranges.
  /** Reply detail level, defaulting to standard. */
  answerDetail: v.optional(v.picklist(ANSWER_DETAILS_PHONE)),
  /** AI app features enabled by this PC. Use PC defaults if unset. */
  appActionsEnabled: v.optional(v.boolean()),
  /** Concurrent child sessions per parent and PC-supported range. unlimited means no limit, and value and max then only fill older readers. */
  subSessionRunning: v.optional(v.object({ value: v.number(), min: v.number(), max: v.number(), unlimited: v.optional(v.boolean()) })),
  /** Use an output folder for source folder sessions (inverse of PC outputFolderOff). */
  outputFolderEnabled: v.optional(v.boolean()),
  /** Interruption recovery settings. Select engines, accounts and models for order via engines.status. */
  recovery: v.optional(v.object({
    autoResume: v.boolean(),
    onLimit: openEnum(RECOVERY_ON_LIMIT),
    overloadFallback: v.boolean(),
    startFallback: v.optional(v.boolean()),
    /** Switch a blocked session account to another available account on the same engine for new requests. Older PCs omit this field. */
    chatAccountSwitch: v.optional(v.boolean()),
    order: v.array(RecoveryStepShape),
  })),
  /** Engine toggles match PC settings and include disabled engines. */
  engineEnabled: v.optional(v.array(v.object({ engine: openEnum(ENGINE_IDS), enabled: v.boolean() }))),
  /** MCP connection summary (mcp-manage) matching PC snapshot mcp. Exclude commands, URLs, environment, headers and secrets. Use mcp.* to read or edit. */
  mcp: v.optional(McpViewShape),
  /** Release note tracking (release-notes). seen is the viewed version x.y.z, empty on fresh installs or null without a record. showAfterUpdate controls post-update display. */
  releaseNotes: v.optional(v.object({ seen: v.nullable(v.string()), showAfterUpdate: v.boolean() })),
  screen: v.object({
    terminal: ScreenTerminalSettings,
    sidebarMode: openEnum(SIDEBAR_MODES),
  }),
});
export type Settings = v.InferOutput<typeof Settings>;

export const LairImportPreview = v.object({
  folder: v.string(),
  files: v.number(),
  conversations: v.number(),
  messages: v.number(),
  fresh: v.number(),
  already: v.number(),
  removed: v.number(),
  unreadable: v.array(v.object({ file: v.string(), reason: v.string() })),
  folders: v.object({ created: v.array(v.string()), merged: v.array(v.string()), filed: v.number() }),
  favorites: v.number(),
  attachments: v.object({
    total: v.number(),
    found: v.nullable(v.number()),
    uploads: v.nullable(v.string()),
  }),
});

export const LairImportResult = v.object({
  imported: v.number(),
  turns: v.number(),
  skipped: v.number(),
  removed: v.number(),
  failed: v.array(v.object({ file: v.string(), reason: v.string() })),
  folderName: v.string(),
  folders: v.object({ created: v.array(v.string()), merged: v.array(v.string()), filed: v.number() }),
  favorites: v.number(),
  attachmentCopies: v.number(),
  attachmentNotes: v.number(),
  toolEvents: v.number(),
  steers: v.number(),
  hiddenInputs: v.number(),
  notices: v.number(),
});

export const RecordsBackup = v.object({
  path: v.string(),
  ok: v.boolean(),
  integrity: v.string(),
  matchesSource: v.boolean(),
  sessions: v.number(),
  drafts: v.number(),
  folders: v.number(),
  files: v.number(),
  bytes: v.number(),
  attachmentCopies: v.number(),
  attachmentsMissing: v.number(),
  excluded: v.array(v.string()),
  excludedI18n: v.optional(v.array(WireTextShape)),
});

/** PC blockers. */
export const Blocker = v.union([
  v.object({ kind: v.literal('active-work'), count: v.number() }),
  v.object({ kind: v.literal('storage-error'), message: v.string() }),
  v.object({ kind: v.literal('copy-saving') }),
  v.object({ kind: v.literal('send-pending') }),
  v.object({
    kind: v.literal('busy-terminals'),
    items: v.array(v.object({ terminalId: Id, program: v.string() })),
  }),
  v.object({
    kind: v.literal('unsaved'),
    items: v.array(v.object({ kind: openEnum(UNSAVED_KINDS), name: v.string() })),
  }),
]);
export type Blocker = v.InferOutput<typeof Blocker>;

export const Blockers = v.object({ blockers: readList(Blocker) });
export type Blockers = v.InferOutput<typeof Blockers>;

/** Arguments for resolving blockers. */
export const BlockerResolve = v.optional(v.object({
  closeTerminals: v.optional(v.literal(true)),
  discardUnsaved: v.optional(v.literal(true)),
}));

/** Turn patch. */
export const TurnPatch = v.object({
  turnId: Id,
  turn: v.optional(Turn),
  fields: v.optional(v.record(v.string(), v.unknown())),
  activity: v.optional(readList(Activity)),
  reply: v.optional(v.string()),
  replyAppend: v.optional(v.string()),
});
export type TurnPatch = v.InferOutput<typeof TurnPatch>;

/** Session patch. */
export const SessionPatch = v.object({
  sessionId: Id,
  rev: Rev,
  row: v.optional(SessionRow),
  view: v.optional(v.record(v.string(), v.unknown())),
  draft: v.optional(Draft),
  queue: v.optional(readList(QueueItem)),
  turns: v.optional(readList(TurnPatch)),
  olderTurnIds: v.optional(v.array(v.string())),
});
export type SessionPatch = v.InferOutput<typeof SessionPatch>;

// ---------------------------------------------------------------------------
// Routes outside /lair/call
// ---------------------------------------------------------------------------

export const UploadStartRequest = v.object({
  sessionId: Id,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  size: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256: v.optional(v.string()),
});

export const UploadStartResponse = v.object({
  uploadId: Id,
  chunkSize: v.number(),
  expiresAt: IsoTime,
});

export const UploadStatusResponse = v.object({ received: v.number(), size: v.number() });
export const UploadCommitResponse = v.object({ attachmentId: Id });
/** UploadStartSourceRequest confirmation returns the updated sources.list projection. Repeated confirmations return the first result. */
export const UploadCommitSourceResponse = ProjectSourceListView;
/**
 * With dictationAppend=1 send a unique Lair-Chunk ([A-Za-z0-9_-], 1–64 characters) and Lair-Offset (acknowledged byte total, initially 0) per segment.
 * Lair-Preview: 1 keeps one segment open per device for 60 seconds. Append only new PCM and omit Preview on confirmation.
 * Offset 0 restarts. Otherwise truncate stored data to Offset before appending. With Offset > 0 an empty confirmation commits through that position.
 * Missing segments or offsets beyond stored bytes return JSON 409 invalid-args before streaming. Retry once with the same chunk, Offset 0 and full PCM. Limit total audio to 30 seconds.
 * Previews also support Lair-Partial: 1. Each partial accumulates text from segment start. final ends this request.
 */
export const DictationResponse = v.object({ text: v.string(), ms: v.number() });

// ---------------------------------------------------------------------------
// Action argument components
// ---------------------------------------------------------------------------

const WorkspaceScope = v.union([
  v.object({ sessionId: Id }),
  v.object({ projectPath: v.pipe(v.string(), v.minLength(1)) }),
]);

const FilesChangedScope = v.union([
  v.object({ sessionId: Id }),
  v.object({ projectPath: v.pipe(v.string(), v.minLength(1)) }),
]);

const ScreenTerminalArgs = v.object({
  shellId: v.optional(v.string()),
  look: v.optional(v.picklist(TERMINAL_LOOKS)),
  theme: v.optional(v.picklist(TERMINAL_THEMES)),
  fontSize: v.optional(v.pipe(v.number(), v.integer(), v.minValue(10), v.maxValue(24))),
  composer: v.optional(v.boolean()),
});


/** restore.run and restore.undo results (rewind). Return the first 300 results with resultsDropped for overflow. Report only final results after the PC trash step. */
function RestoreRunResult() {
  return v.object({
    opId: Id,
    kind: openEnum(RESTORE_KINDS),
    stage: openEnum(RESTORE_STAGES),
    wrote: v.number(),
    trashed: v.number(),
    skipped: v.number(),
    unknown: v.optional(v.number()),
    error: v.optional(v.string()),
    results: v.array(v.object({ path: v.string(), action: openEnum(['write', 'trash'] as const), outcome: openEnum(RESTORE_OUTCOMES), reason: v.optional(v.string()) })),
    resultsDropped: v.optional(v.number()),
  });
}

// ---------------------------------------------------------------------------
// Prior work migration schemas (migrate-work)
// ---------------------------------------------------------------------------
// Parse results from src/shared/requests/migrate.ts leniently with openEnum for unknown values and readList for rows.
// Use one optional-field schema for start, apply and undo results. Distinguish success from rejection via run or refused.
// src/remote/phone.ts checks parity via migrateArgsSame and migrateResultsSame at compile time. PC validation and access checks enforce values and limits.
/** External history engine matching PC EngineImportEngine. */
const MigrateEngineShape = openEnum(['claude', 'codex', 'grok', 'opencode', 'qwen', 'agy'] as const);
/** External rule source matching PC RuleToolId. */
const MigrateRuleToolShape = openEnum(['cursor', 'windsurf', 'devin', 'gemini', 'copilot', 'aider', 'cline', 'roo'] as const);
/** External memory file source matching PC MemoryToolId. */
const MigrateMemoryToolShape = openEnum(['claude', 'codex', 'qwen', 'gemini', 'grok', 'windsurf'] as const);
/** Paste source apps match PC MEMORY_PASTE_APPS. Restrict arguments to these values. phone.ts checks parity. */
export const MEMORY_PASTE_APPS_PHONE = ['chatgpt', 'claude', 'gemini', 'copilot', 'perplexity', 'other'] as const;
const MigrateScopeShape = openEnum(['project', 'user'] as const);
const MigrateRuleWriteActionShape = openEnum(['create', 'append', 'link-create', 'link-append', 'replace-link', 'strip'] as const);
const MigrateMcpCodes = ['mcp-already', 'mcp-limit', 'mcp-overlap', 'mcp-invalid', 'mcp-refused', 'mcp-not-found', 'mcp-secret-failed'] as const;
const MigrateRuleRefuseCodes = [
  'too-large', 'not-utf8', 'unreadable', 'sensitive', 'target-broken', 'target-outside', 'target-other-tool', 'target-unwritable', 'target-too-large', 'marker', 'common-too-large', 'off',
] as const;
const MigrateRuleCodes = [...MigrateRuleRefuseCodes, 'rule-stale', 'common-not-applied', 'write-failed', 'conflict'] as const;
const MigrateMemoryCodes = ['memory-stale', 'sensitive', 'limit', 'too-long', 'empty', 'project-unregistered', 'write-failed'] as const;
const MigrateItemCodes = [
  ...MigrateMcpCodes, ...MigrateRuleCodes, ...MigrateMemoryCodes,
  'folder-missing', 'folder-refused', 'folder-broad', 'folder-outside', 'project-limit', 'no-workspace',
  'engine-missing', 'codex-unsupported', 'not-found', 'read-failed', 'timeout', 'grok-exists', 'grok-load-failed', 'busy', 'open-failed',
  'interrupted', 'cancelled',
] as const;
const MigrateUndoCodes = [
  'gone', 'running', 'thread-requests', 'thread-draft', 'thread-attachments', 'thread-changed', 'thread-linked',
  'project-existed', 'project-chats', 'project-sources', 'project-folders', 'project-rules', 'project-changed', 'project-linked',
  'mcp-applied', 'mcp-called', 'mcp-changed', 'rule-changed', 'common-changed', 'memory-changed', 'unknown',
] as const;
const MigrateItemKinds = ['project', 'thread', 'mcp', 'rule-file', 'common-rule', 'memory'] as const;
const MigrateLiteralTrue = v.optional(v.literal(true));

// Scan workspace rows, progress and scanned list
const WorkScanRowShape = v.object({
  id: v.string(), folder: v.string(), name: v.string(), lastAt: v.optional(v.string()),
  engines: v.array(v.object({ engine: MigrateEngineShape, count: v.number(), approx: v.boolean() })),
  lairCount: v.number(), branch: v.optional(v.string()),
  repo: v.optional(v.object({ key: v.string(), root: v.string(), name: v.string() })),
  other: v.optional(openEnum(['temporary', 'missing', 'automated', 'unknown'] as const)),
  broad: MigrateLiteralTrue,
});
const WorkScanStateShape = openEnum(['running', 'paused', 'done', 'cancelled', 'gone'] as const);
const WorkScanGuideShape = v.array(openEnum(['kiro'] as const));
export const MigrateWorkScanViewShape = v.object({
  id: v.string(), state: WorkScanStateShape, rows: readList(WorkScanRowShape), nextOffset: v.number(), more: v.boolean(), folders: v.number(), conversations: v.number(),
  engineStates: v.array(v.object({ engine: MigrateEngineShape, state: openEnum(['scanning', 'done', 'failed'] as const), installed: v.boolean(), probed: MigrateLiteralTrue })),
  wslNote: v.boolean(), guideEngines: WorkScanGuideShape, suggestFolders: v.optional(v.array(v.string())),
});
export const MigrateWorkScanMainViewShape = v.object({
  id: v.string(), state: WorkScanStateShape,
  rows: readList(v.object({
    id: v.string(), folder: v.string(), name: v.string(), lastAt: v.optional(v.string()),
    engines: v.array(v.object({ engine: MigrateEngineShape, count: v.number(), approx: v.boolean() })),
    lairCount: v.number(), branch: v.optional(v.string()),
  })),
  nextOffset: v.number(), more: v.boolean(), total: v.number(), folded: v.number(), conversations: v.number(), guideEngines: WorkScanGuideShape,
});

// Sessions in one folder
export const MigrateThreadsViewShape = v.object({
  gone: MigrateLiteralTrue, rowId: v.string(), folder: v.string(),
  threads: readList(v.object({
    source: v.string(), engine: MigrateEngineShape, accountName: v.optional(v.string()), thread: v.string(), title: v.string(),
    updatedAt: v.optional(v.string()), messages: v.optional(v.number()), boundSessionId: v.optional(v.string()), maybeOpen: MigrateLiteralTrue,
  })),
  nextOffset: v.number(), more: v.boolean(),
  engines: v.array(v.object({ engine: MigrateEngineShape, state: openEnum(['ok', 'missing', 'failed'] as const) })),
});

// Inspect rule files, MCP, dependencies (skills, commands, subagents and hooks), rule and memory summaries. Omit bodies, commands and setting values.
export const MigrateCheckupViewShape = v.object({
  rowId: v.string(), gone: MigrateLiteralTrue, folder: v.string(), folderProblem: v.optional(openEnum(['missing', 'unreadable', 'sensitive'] as const)),
  files: readList(v.object({
    key: v.string(), scope: MigrateScopeShape, path: v.string(), display: v.string(), above: MigrateLiteralTrue, inFolder: MigrateLiteralTrue, link: MigrateLiteralTrue,
    problem: v.optional(openEnum(['broken', 'too-large'] as const)), size: v.optional(v.number()),
    verdict: openEnum(['used', 'only', 'shadowed', 'unknown', 'unread'] as const),
    engines: v.array(v.object({ engine: MigrateEngineShape, state: openEnum(['reads', 'default', 'shadowed', 'unknown', 'unread'] as const) })),
  })),
  filesMore: v.number(),
  engines: v.array(v.object({ engine: MigrateEngineShape, verdict: openEnum(['reads', 'unread', 'unknown', 'none'] as const) })),
  mcp: v.array(v.object({ engine: MigrateEngineShape, verdict: openEnum(['used', 'off', 'none', 'unknown', 'app-only'] as const), enabled: v.optional(v.boolean()), servers: v.optional(v.number()) })),
  mcpOther: readList(v.object({
    key: v.string(), sourceKind: v.string(), path: v.string(), display: v.string(), count: v.number(), names: v.array(v.string()), imported: v.number(),
    problem: v.optional(openEnum(['unreadable', 'sensitive'] as const)),
  })),
  extras: readList(v.object({
    key: v.string(), kind: openEnum(['skill', 'command', 'agent', 'hook'] as const), scope: MigrateScopeShape, path: v.string(), display: v.string(),
    above: MigrateLiteralTrue, link: MigrateLiteralTrue, count: v.number(), countMore: MigrateLiteralTrue, names: v.array(v.string()),
    problem: v.optional(openEnum(['unreadable', 'sensitive'] as const)), accountBound: v.optional(MigrateEngineShape),
    verdict: openEnum(['used', 'only', 'off', 'unknown', 'unread'] as const),
    engines: v.array(v.object({
      engine: MigrateEngineShape, state: openEnum(['reads', 'off', 'unknown', 'unread'] as const),
      why: v.optional(openEnum(['trust', 'app-home', 'legacy', 'settings', 'parent', 'app-off'] as const)),
    })),
  })),
  extrasMore: v.number(), extraAccounts: v.array(MigrateEngineShape),
  rulesMove: v.optional(v.object({
    pending: v.number(),
    tools: v.array(v.object({ tool: MigrateRuleToolShape, count: v.number(), always: v.number(), conditional: v.number() })),
    bridge: v.number(), user: v.number(), problems: v.number(),
  })),
  memoryMove: v.optional(v.object({
    pending: v.number(), inUse: v.number(),
    tools: v.array(v.object({ tool: MigrateMemoryToolShape, count: v.number(), ready: v.number(), inUse: v.number() })),
    guides: v.array(v.object({ tool: MigrateMemoryToolShape, reason: openEnum(['unreadable-format'] as const) })),
    problems: v.number(),
  })),
});
export const MigrateRuleViewShape = v.object({
  gone: MigrateLiteralTrue, refused: v.optional(openEnum(['missing', 'sensitive', 'too-large', 'not-text'] as const)),
  key: v.string(), size: v.optional(v.number()), text: v.string(), nextOffset: v.number(), more: v.boolean(),
});

// Execution, history and undo
const MigrateCommonRulesResultShape = v.object({ ...CommonRulesResult.entries, noteI18n: v.optional(WireTextShape) });
const MigrateItemViewShape = v.object({
  seq: v.number(), kind: openEnum(MigrateItemKinds), folder: v.string(), state: openEnum(['planned', 'done'] as const),
  outcome: v.optional(openEnum(['imported', 'already', 'needs_action', 'failed', 'skipped'] as const)), code: v.optional(openEnum(MigrateItemCodes)),
  engine: v.optional(MigrateEngineShape), title: v.optional(v.string()), sourceKind: v.optional(v.string()), projectId: v.optional(v.string()), sessionId: v.optional(v.string()),
  targetGone: MigrateLiteralTrue, omittedBefore: MigrateLiteralTrue,
  undo: v.optional(openEnum(['undone', 'skipped'] as const)), undoCode: v.optional(openEnum(MigrateUndoCodes)), copyLeft: MigrateLiteralTrue,
  display: v.optional(v.string()), action: v.optional(MigrateRuleWriteActionShape),
  sources: v.optional(v.array(v.object({ display: v.string(), tool: v.optional(MigrateRuleToolShape), conditionLost: MigrateLiteralTrue }))),
  applied: v.optional(v.array(MigrateCommonRulesResultShape)),
  memoryId: v.optional(v.string()), memoryScope: v.optional(openEnum(['global', 'project'] as const)),
  origin: v.optional(v.object({
    tool: v.optional(MigrateMemoryToolShape), app: v.optional(openEnum(MEMORY_PASTE_APPS_PHONE)), display: v.optional(v.string()), section: v.optional(v.string()),
  })),
  edited: MigrateLiteralTrue,
});
const MigrateRunSummaryShape = v.object({
  id: v.string(), kind: openEnum(['work', 'mcp', 'rules', 'memory'] as const), startedAt: v.string(), endedAt: v.optional(v.string()),
  state: openEnum(['running', 'done', 'failed', 'cancelled', 'undone'] as const), folders: v.number(),
  counts: v.object({ imported: v.number(), already: v.number(), needsAction: v.number(), failed: v.number(), planned: v.number(), undone: v.number(), undoable: v.number() }),
});
export const MigrateRunViewShape = v.object({
  ...MigrateRunSummaryShape.entries, gone: MigrateLiteralTrue, items: readList(MigrateItemViewShape), nextOffset: v.number(), more: v.boolean(),
});
/** run indicates startup. refused indicates busy for an active run or scan-gone for a missing scan or row ID. */
export const MigrateWorkRunResultShape = v.object({ run: v.optional(MigrateRunViewShape), refused: v.optional(openEnum(['busy', 'scan-gone'] as const)) });
/** On initial setup, trusted means trust succeeded but migration startup was refused. */
export const MigrateFirstWorkResultShape = v.object({
  run: v.optional(MigrateRunViewShape), refused: v.optional(openEnum(['busy', 'scan-gone', 'has-workspace'] as const)), trusted: MigrateLiteralTrue,
});
export const MigrateSuggestAddResultShape = v.array(v.object({
  path: v.string(), outcome: openEnum(['added', 'already', 'refused', 'failed'] as const), reason: v.optional(v.string()), reasonI18n: v.optional(WireTextShape),
}));
export const MigrateHistoryViewShape = v.object({ runs: readList(MigrateRunSummaryShape), nextOffset: v.number(), more: v.boolean() });
const MigrateUndoCounts = v.object({ projects: v.number(), threads: v.number(), mcps: v.number(), rules: v.number(), memories: v.number() });
export const MigrateUndoPreviewShape = v.object({
  runId: v.string(), gone: MigrateLiteralTrue, refused: v.optional(openEnum(['running', 'busy'] as const)),
  undo: MigrateUndoCounts, skip: MigrateUndoCounts, alreadyKept: v.number(),
  items: readList(v.object({
    seq: v.number(), kind: openEnum(MigrateItemKinds), folder: v.string(), title: v.optional(v.string()), engine: v.optional(MigrateEngineShape),
    verdict: openEnum(['undo', 'skip'] as const), code: v.optional(openEnum(MigrateUndoCodes)),
  })),
  nextOffset: v.number(), more: v.boolean(),
});
/** Undo returns run, undone and skipped unless refused for gone (unknown run), running (active run), busy (other work) or nothing (no changes to undo). */
export const MigrateUndoResultShape = v.object({
  refused: v.optional(openEnum(['gone', 'running', 'busy', 'nothing'] as const)), run: v.optional(MigrateRunViewShape), undone: v.optional(v.number()), skipped: v.optional(v.number()),
});

// MCP import adds only gone to McpImportCandidatesShape from mcp.importScan.
export const MigrateMcpScanViewShape = v.object({ ...McpImportCandidatesShape.entries, gone: MigrateLiteralTrue });
export const MigrateMcpImportResultShape = v.object({
  run: v.optional(MigrateRunViewShape),
  results: v.optional(v.array(v.object({
    key: v.string(), name: v.string(), result: openEnum(['imported', 'already', 'failed'] as const), code: v.optional(openEnum(MigrateMcpCodes)),
    reason: v.optional(v.string()), reasonI18n: v.optional(WireTextShape), serverId: v.optional(v.string()), label: v.optional(v.string()), secretKeys: v.optional(v.array(v.string())),
  }))),
  refused: v.optional(openEnum(['busy', 'scan-gone', 'none'] as const)),
});

// Rule migration candidates include only paths, line counts and the first 200 characters as excerpt.
export const MigrateRulesScanViewShape = v.object({
  gone: MigrateLiteralTrue,
  candidates: readList(v.object({
    key: v.string(), kind: openEnum(['tool', 'link', 'copy', 'move', 'user-move', 'user-copy'] as const), tool: v.optional(MigrateRuleToolShape), scope: MigrateScopeShape,
    display: v.string(), verdict: openEnum(['ready', 'already', 'refused'] as const), refused: v.optional(openEnum(MigrateRuleRefuseCodes)),
    condition: openEnum(['always', 'glob', 'model', 'manual', 'mode', 'off', 'unknown'] as const), conditionDetail: v.optional(v.string()),
    size: v.number(), lines: v.number(), excerpt: v.string(),
    notes: v.array(v.object({
      code: openEnum(['hidden-chars', 'at-reference', 'codex-limit', 'condition-lost', 'same-body', 'source-kept', 'overlap', 'already-reads', 'link-unknown'] as const),
      count: v.optional(v.number()),
    })),
    writes: v.array(v.object({ path: v.string(), display: v.string(), action: MigrateRuleWriteActionShape, addedLines: v.number(), removedLines: v.number() })),
    common: v.optional(v.object({ addedLines: v.number() })), group: v.optional(v.string()), sourceEngine: v.optional(openEnum(['claude', 'codex'] as const)),
  })),
  problems: v.array(v.object({ tool: MigrateRuleToolShape, display: v.string(), code: openEnum(['unreadable'] as const) })),
  more: v.boolean(),
  common: v.optional(v.object({
    revision: v.number(), engines: v.array(openEnum(['claude', 'codex'] as const)),
    targets: v.array(v.object({
      engine: openEnum(ENGINE_IDS), path: v.string(), realPath: v.string(), exists: v.boolean(), state: openEnum(COMMON_RULES_TARGET_STATES), consented: v.boolean(),
    })),
  })),
});
export const MigrateRulesPreviewViewShape = v.object({
  gone: MigrateLiteralTrue, stale: MigrateLiteralTrue,
  writes: v.array(v.object({ path: v.string(), display: v.string(), action: MigrateRuleWriteActionShape, before: v.string(), after: v.string() })),
  common: v.optional(v.object({ before: v.string(), after: v.string() })),
});
export const MigrateRulesApplyResultShape = v.object({
  run: v.optional(MigrateRunViewShape),
  results: v.optional(v.array(v.object({
    key: v.string(), result: openEnum(['written', 'already', 'failed', 'needs_action'] as const), code: v.optional(openEnum(MigrateRuleCodes)),
    conditionLost: MigrateLiteralTrue, writes: v.optional(v.array(v.string())),
  }))),
  applied: v.optional(v.array(MigrateCommonRulesResultShape)),
  refused: v.optional(openEnum(['busy', 'scan-gone', 'none'] as const)),
});

// Treat memory candidate text as external data. Display it as plain text and never follow it as instructions.
export const MigrateMemoryScanViewShape = v.object({
  gone: MigrateLiteralTrue,
  candidates: readList(v.object({
    key: v.string(), text: v.string(), chars: v.number(),
    origin: v.object({ tool: v.optional(MigrateMemoryToolShape), app: v.optional(openEnum(MEMORY_PASTE_APPS_PHONE)), display: v.optional(v.string()), section: v.optional(v.string()) }),
    state: openEnum(['ready', 'already', 'too-long'] as const), group: openEnum(['candidate', 'in-use', 'noise'] as const),
    usedBy: v.optional(v.array(MigrateEngineShape)), usedUnknown: v.optional(v.array(MigrateEngineShape)),
    notes: v.array(openEnum(['sensitive', 'hidden-chars', 'has-link'] as const)), scopeHint: openEnum(['global', 'project'] as const),
  })),
  total: v.number(), offset: v.number(), nextOffset: v.number(), more: v.boolean(), truncated: MigrateLiteralTrue,
  guides: v.array(v.object({ tool: MigrateMemoryToolShape, reason: openEnum(['unreadable-format'] as const) })),
  scopes: v.array(v.object({ scope: openEnum(['global', 'project'] as const), projectId: v.optional(v.string()), name: v.optional(v.string()), used: v.number() })),
  limits: v.object({ item: v.number(), scope: v.number() }), projectId: v.optional(v.string()),
});
export const MigrateMemoryPasteViewShape = v.object({ ...MigrateMemoryScanViewShape.entries, dropped: v.number() });
export const MigrateMemoryApplyResultShape = v.object({
  run: v.optional(MigrateRunViewShape),
  results: v.optional(v.array(v.object({
    key: v.string(), result: openEnum(['written', 'already', 'failed', 'needs_action'] as const), code: v.optional(openEnum(MigrateMemoryCodes)), memoryId: v.optional(v.string()),
  }))),
  refused: v.optional(openEnum(['busy', 'scan-gone', 'none'] as const)),
});

// Copy PC request fields except kind. IDs and keys are opaque strings. The PC validates values and limits.
const MigrateOffsetArg = v.pipe(v.number(), v.integer(), v.minValue(0));

// ---------------------------------------------------------------------------
// New session schemas (issue-start, engine-import, project-folders, project-relocate)
// ---------------------------------------------------------------------------
// Parse PC results leniently from src/shared/github-types.ts, engine-import.ts, requests/project-folders.ts and project-relocate.ts.
// src/remote/phone.ts checks parity via newChatArgsSame and newChatResultsSame at compile time. The PC enforces validation, limits and access.
const EngineImportSourcesShape = v.object({
  sources: v.array(v.object({ source: v.string(), engine: MigrateEngineShape, account: v.optional(v.string()), label: v.string() })),
});
const EngineImportListShape = v.object({
  items: v.array(v.object({
    thread: v.string(),
    title: v.string(),
    updatedAt: v.optional(v.string()),
    size: v.optional(v.number()),
    messages: v.optional(v.number()),
    path: v.optional(v.string()),
    boundSessionId: v.optional(v.string()),
    maybeOpen: v.optional(v.literal(true)),
  })),
});
const EngineImportOpenShape = v.object({ sessionId: v.string(), existing: v.optional(v.literal(true)) });
/** PC FolderScopeInfo identifies broad folders. Use only kind to select confirmation text. The PC determines scope. */
const FolderScopeInfoShape = v.object({
  path: v.string(),
  kind: v.nullable(openEnum(['drive', 'home', 'system', 'secret'] as const)),
  holdsData: v.boolean(),
  blocked: v.boolean(),
});
/** PC RelocateBlockCode copy checked by relocateCodesSame in phone.ts at compile time. */
export const RelocateBlockCodes = [
  'no-workspace', 'restart-pending', 'running', 'terminal', 'delegation', 'apply', 'restore', 'worktree-busy', 'schedule-precheck', 'pr-create',
  'old-alive-worktrees', 'source-read', 'github-read',
] as const;
/** Project move preview (PC RelocatePlan). Confirmation returns no value. */
const RelocatePlanShape = v.object({
  kind: v.literal('relocate-plan'),
  projectId: v.string(),
  from: v.string(),
  to: v.string(),
  planId: v.string(),
  oldExists: v.boolean(),
  /** Only for rename plans (PC RelocatePlan.rename). */
  rename: v.optional(v.object({ fromName: v.string(), toName: v.string() })),
  counts: v.object({
    sessions: v.number(), sessionFolders: v.number(), worktrees: v.number(), schedules: v.number(), sources: v.number(), browserKeys: v.number(),
    checkpoints: v.number(), delegations: v.number(), githubPrs: v.number(), ruleTargets: v.number(), extraFolders: v.number(),
  }),
  sessionIds: v.array(v.string()),
  unmanagedWorktrees: v.array(v.object({ root: v.string(), path: v.string() })),
  unmanagedUnknown: v.array(v.string()),
  blocks: v.array(v.object({ code: openEnum(RelocateBlockCodes), sessionIds: v.optional(v.array(v.string())), path: v.optional(v.string()) })),
});
/** Shared project.relocate arguments (PC RelocateProjectRequest excluding paths). trust, broad and dryRun accept only true. */
const RelocateArgEntries = {
  projectId: Id,
  trust: v.optional(v.literal(true)),
  broad: v.optional(v.literal(true)),
  dryRun: v.optional(v.literal(true)),
  expectFrom: v.optional(v.string()),
  planId: v.optional(v.string()),
};
/** Folder location via pc.pick ID or path text. The PC gateway validates paths and selection evidence. */
const PlacePickArg = v.union([v.strictObject({ pickId: Id }), v.strictObject({ path: v.pipe(v.string(), v.minLength(1)) })]);

// ---------------------------------------------------------------------------
// Project group and saved filter schemas (project-groups)
// ---------------------------------------------------------------------------
// Copy request fields except kind from src/shared/requests/project-groups.ts. phone.ts checks projectGroupArgsSame at compile time.
// Copy PC PROJECT_FILTER_STATES and ACTIVITIES for phone use without importing the PC catalog. phone.ts checks projectFilterValuesSame. The PC validates name length, uniqueness, counts and at least one condition.
export const PROJECT_FILTER_STATES_PHONE = ['attention', 'running', 'unread', 'failed'] as const;
export const PROJECT_FILTER_ACTIVITIES_PHONE = ['today', '7d', '30d'] as const;
/** Strict outgoing filter criteria (PC ProjectFilterRule). */
const ProjectFilterRuleArg = v.strictObject({
  states: v.optional(v.array(v.picklist(PROJECT_FILTER_STATES_PHONE))),
  activity: v.optional(v.picklist(PROJECT_FILTER_ACTIVITIES_PHONE)),
  groupIds: v.optional(v.array(Id)),
});
/** Read filter criteria leniently. Map unknown states and activities to UNRECOGNIZED. */
const ProjectFilterRuleShape = v.object({
  states: v.optional(v.array(openEnum(PROJECT_FILTER_STATES_PHONE))),
  activity: v.optional(openEnum(PROJECT_FILTER_ACTIVITIES_PHONE)),
  groupIds: v.optional(v.array(v.string())),
});
/** Per-project totals (PC ProjectStat). lastActive is in ms. */
const ProjectStatShape = v.object({
  count: v.number(), attention: v.number(), running: v.number(), unread: v.number(), failed: v.number(), lastActive: v.number(),
});

// ---------------------------------------------------------------------------
// Notes and capture board schemas (notes, boards)
// ---------------------------------------------------------------------------
// Parse PC results from src/shared/contracts.ts and board-types.ts leniently. Wrap PC arguments as objects. The main process supplies actor from the request origin.
// phone.ts checks panelArgsSame, panelViewResultsSame and panelEventsSame at compile time. The PC checks lengths, limits, conflicts and permissions.
/** PC NoteSummary with times in ms. */
const NoteSummaryShape = v.object({ id: v.string(), title: v.string(), createdAt: v.number(), updatedAt: v.number(), revision: v.number(), size: v.number() });
/** Single note (PC Note). */
const NoteShape = v.object({ ...NoteSummaryShape.entries, body: v.string() });
/** Saving returns the saved note or conflict with the current note when changed elsewhere. */
const NoteSaveResultShape = v.union([NoteShape, v.object({ conflict: v.literal(true), current: NoteShape })]);
/** PC NoteChange includes note for saved and id for deleted. */
const NoteChangeShape = v.object({ kind: openEnum(['saved', 'deleted'] as const), note: v.optional(NoteSummaryShape), id: v.optional(v.string()) });

// ---------------------------------------------------------------------------
// Pane set list schemas (pane-sets)
// ---------------------------------------------------------------------------
// The PC preserves layout nodes, panes, terminals and destinations. Use looseObject to validate required fields while retaining future PC fields through tablet edits.
// The PC stores only id, name, layout, auto and copy at the top level. Reject unreadable layouts with invalid-args for duplicate IDs, ratios outside 0–1, excessive panes and other PC view violations.
// phone.ts checks parity via paneSetRecordSame and related assignments with PaneSetRecord and PaneSetResult in src/shared/requests/pane-sets.ts and SavedLayout in src/renderer/pane-tree.ts.
/** Recursive PC TreeNode. Leaves hold pane IDs. Splits hold direction, two branches and the first branch ratio. */
export type PaneSetTree =
  | { type: 'leaf'; paneId: string; [key: string]: unknown }
  | { type: 'split'; dir: 'h' | 'v'; a: PaneSetTree; b: PaneSetTree; sizeA: number; path?: ('a' | 'b')[] | undefined; keep?: [number, number] | undefined; [key: string]: unknown };
export const PaneSetTreeShape: v.GenericSchema<PaneSetTree> = v.lazy(() => v.union([
  v.looseObject({ type: v.literal('leaf'), paneId: v.string() }),
  v.looseObject({
    type: v.literal('split'),
    dir: v.picklist(['h', 'v']),
    a: PaneSetTreeShape,
    b: PaneSetTreeShape,
    sizeA: v.number(),
    path: v.optional(v.array(v.picklist(['a', 'b']))),
    keep: v.optional(v.tuple([v.number(), v.number()])),
  }),
]));
/** PC SavedLayout preserves terminal and dest when present. */
export const PaneSetLayoutShape = v.looseObject({
  v: v.literal(1),
  tree: PaneSetTreeShape,
  focusedPaneId: v.string(),
  panes: v.record(v.string(), v.looseObject({
    sessionId: v.nullable(v.string()),
    terminal: v.optional(v.looseObject({ shellId: v.string(), cwd: v.string() })),
    dest: v.optional(v.looseObject({ path: v.string() })),
  })),
});
/** PC PaneSetRecord. The desktop UI interprets auto and copy. */
export const PaneSetRecordShape = v.looseObject({
  id: v.string(),
  name: v.string(),
  layout: PaneSetLayoutShape,
  manual: v.optional(v.boolean()),
  auto: v.optional(v.number()),
  copy: v.optional(v.looseObject({ base: v.union([v.number(), v.string()]), depth: v.number() })),
});
/**
 * Parse PC PaneSetResult per set with readList. Preserve malformed sets as Unreadable and display only those sets as text.
 * Omit malformed sets from upsert to retain their PC copies. Updates operate on individual sets.
 */
// Save-only conflict indicates revision mismatch and no writes. Return current sets and revision with empty overflow.
const PaneSetResultShape = v.object({ sets: readList(PaneSetRecordShape), revision: v.number(), overflow: readList(PaneSetRecordShape), conflict: v.optional(v.literal(true)) });

const BoardCardKinds = ['image', 'text', 'video'] as const;
const BoardCardSources = ['browser', 'screen', 'window', 'display', 'paste', 'file', 'text'] as const;
/** Board summary (PC BoardSummary). */
const BoardSummaryShape = v.object({ id: v.string(), name: v.string(), position: v.number(), cardCount: v.number(), revision: v.number(), createdAt: v.number(), updatedAt: v.number() });
/** PC BoardCard omits image bytes. Only video cards include clip. */
const BoardCardShape = v.object({
  id: v.string(), boardId: v.string(), kind: openEnum(BoardCardKinds),
  x: v.number(), y: v.number(), w: v.number(), h: v.number(), z: v.number(),
  text: v.string(), version: v.number(), pxW: v.number(), pxH: v.number(), bytes: v.number(), hasThumb: v.boolean(),
  source: openEnum(BoardCardSources), rev: v.number(), createdAt: v.number(), updatedAt: v.number(),
  clip: v.optional(v.object({ mime: v.string(), durationMs: v.number(), frames: v.array(v.object({ ms: v.number(), kind: v.string(), score: v.number(), bytes: v.number() })) })),
});
/** Board header and cards (PC Board). */
const BoardShape = v.object({ ...BoardSummaryShape.entries, cards: v.array(BoardCardShape) });
/** PC BoardMoveResult returns current cards in conflicts when revision mismatches prevent moves. */
const BoardMoveResultShape = v.object({ revision: v.number(), applied: v.array(v.object({ id: v.string(), rev: v.number() })), conflicts: v.array(BoardCardShape) });
/** PC BoardChange with null boardId indicates a board list change. */
const BoardChangeShape = v.object({
  boardId: v.nullable(v.string()), revision: v.number(), cardIds: v.optional(v.array(v.string())),
  needThumb: v.optional(v.object({ version: v.number(), pxW: v.number(), pxH: v.number() })),
});
/** Text card input (PC BoardTextInput). */
const BoardTextInputArg = v.strictObject({ text: v.string(), x: v.number(), y: v.number(), w: v.number(), h: v.number() });
/** Card position, size and stacking order (PC BoardPlacement). Use rev from board.read. */
const BoardPlacementArg = v.strictObject({ id: Id, x: v.number(), y: v.number(), w: v.number(), h: v.number(), z: v.number(), rev: v.number() });


// ---------------------------------------------------------------------------
// Capture board media (board-media) and browser panel (browser-panel) schemas
// ---------------------------------------------------------------------------
// Parse PC results and events leniently and mirror PC action arguments. phone.ts checks boardMediaSame, browserPanelArgsSame and browserPanelResultsSame. The PC checks values, permissions and limits.

/** Board image variants from BOARD_FILE_VARIANTS keys in src/shared/board-video.ts. GET PATHS.board/<cardId>/<version>/<variant>. */
export const BOARD_FILE_VARIANTS_PHONE = ['thumb', 'original', 'clip-webm', 'clip-mp4', 'frame-0', 'frame-1', 'frame-2', 'frame-3', 'frame-4', 'frame-5', 'frame-6', 'frame-7'] as const;
/** Board upload sources matching BOARD_WEB_UPLOAD_SOURCES in src/shared/board-types.ts. */
export const BOARD_UPLOAD_SOURCES_PHONE = ['paste', 'file', 'screen', 'window', 'display', 'browser'] as const;
/**
 * Start board-media uploads via POST PATHS.upload. Upload images separately as original (PNG) and thumb (WebP). Upload video once as clip.
 * Omit name because the PC assigns filenames. part defaults to original. The PC enforces length and size limits.
 */
export const UploadStartBoardRequest = v.object({
  purpose: v.literal('board'),
  part: v.optional(v.picklist(['original', 'thumb', 'clip'] as const)),
  size: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256: v.optional(v.string()),
});
/** Original image confirmation. thumbUploadId identifies a confirmed thumbnail. If missing or null the PC generates one. Optional x, y, w and h override PC placement. */
export const UploadCommitBoardImageRequest = v.object({
  boardId: Id, pxW: v.number(), pxH: v.number(), source: v.picklist(BOARD_UPLOAD_SOURCES_PHONE),
  thumbUploadId: v.optional(v.nullable(Id)), x: v.optional(v.number()), y: v.optional(v.number()), w: v.optional(v.number()), h: v.optional(v.number()),
});
/** Video bundle confirmation body (part clip). */
export const UploadCommitBoardClipRequest = v.object({ boardId: Id });
/** Original and video confirmation returns the created PC BoardCard. Retries return the first card. Thumbnail confirmation returns an empty object. */
export const UploadCommitBoardResponse = BoardCardShape;


/** Browser panel tab matching PC PreviewTab. Use a data URL for the favicon. Omit the local download.path. */
const BrowserTabShape = v.object({
  id: v.string(), projectKey: v.string(), folder: v.string(), url: v.string(), title: v.string(), loading: v.boolean(),
  canGoBack: v.boolean(), canGoForward: v.boolean(), errors: v.number(), consoleSeq: v.optional(v.number()),
  ownerSessionId: v.optional(v.string()), sharedSessionId: v.optional(v.string()),
  dialog: v.optional(v.object({ type: openEnum(['alert', 'confirm', 'prompt', 'beforeunload'] as const), message: v.string(), defaultPrompt: v.optional(v.string()) })),
  certificate: v.optional(v.object({ url: v.string(), error: v.string() })),
  notice: v.optional(v.string()),
  blocked: v.optional(v.object({
    id: v.number(), origin: v.string(), kind: openEnum(['navigate', 'redirect', 'popup'] as const), canAllow: v.optional(v.boolean()), file: v.optional(openEnum(['outside', 'popup'] as const)),
  })),
  lastUsed: v.number(), agentActive: v.optional(v.boolean()),
  tunnel: v.optional(v.object({ port: v.number(), process: v.optional(v.string()), refused: v.optional(v.string()) })),
  width: v.optional(v.number()),
  handoff: v.optional(v.object({ sessionId: v.string(), reason: v.string(), approval: v.optional(v.object({ id: v.string(), turnId: v.string(), attemptId: v.string() })) })),
  download: v.optional(v.object({
    id: v.string(), name: v.string(), received: v.number(), total: v.optional(v.number()),
    state: openEnum(['progress', 'done', 'failed', 'cancelled', 'limit'] as const), agent: v.optional(v.boolean()), halted: v.optional(openEnum(['paused', 'interrupted'] as const)),
  })),
  agentOp: v.optional(v.object({
    sessionId: v.string(), op: v.string(), label: v.string(), outcome: openEnum(['done', 'failed', 'refused'] as const),
    point: v.optional(v.object({ x: v.number(), y: v.number() })), to: v.optional(v.object({ x: v.number(), y: v.number() })), moved: v.optional(v.boolean()),
    seq: v.number(), at: v.number(), doc: v.optional(v.number()), viewKey: v.optional(v.string()), step: v.optional(v.number()),
  })),
  agentNow: v.optional(v.object({ sessionId: v.string(), op: v.string(), at: v.number(), step: v.optional(v.number()) })),
  userTurn: v.optional(v.boolean()),
  takeover: v.optional(v.object({ sessionId: v.string(), state: openEnum(['starting', 'held'] as const) })),
  giveBackAt: v.optional(v.number()), keep: v.optional(v.boolean()), order: v.optional(v.number()), pinned: v.optional(v.boolean()), muted: v.optional(v.boolean()),
  audible: v.optional(v.boolean()), favicon: v.optional(v.string()), suspended: v.optional(v.boolean()), zoom: v.optional(v.number()),
  permission: v.optional(v.object({ id: v.string(), origin: v.string(), kinds: v.array(v.string()) })),
});
/** PC RemoteBrowserCapture returns same for an image matching since, otherwise image (data:image/jpeg;base64) and dimensions. Both include the current tab and findEpoch. */
const BrowserCaptureShape = v.union([
  v.object({ same: v.literal(true), etag: v.string(), tab: BrowserTabShape, findEpoch: v.optional(v.number()) }),
  v.object({
    same: v.optional(v.literal(false)), etag: v.string(), image: v.string(), width: v.number(), height: v.number(), tab: BrowserTabShape,
    doc: v.optional(v.number()), viewKey: v.optional(v.string()), findEpoch: v.optional(v.number()),
  }),
]);

// ---------------------------------------------------------------------------
// Archive (migrate-archive) and imported session summary (import-summary) schemas
// ---------------------------------------------------------------------------
// Parse PC results from src/shared/requests/migrate-archive.ts and migrate.ts leniently. phone.ts checks parity at compile time.
const ArchiveErrorCodes = [
  'format-unknown', 'format-later', 'origin-missing', 'disk-full', 'zip-invalid', 'zip-limit', 'zip-encrypted', 'too-many-files', 'not-file', 'sensitive', 'read-failed', 'worker-failed', 'newer',
] as const;
const ArchiveErrorCodeShape = openEnum(ArchiveErrorCodes);
const ArchiveStateShape = openEnum(['absent', 'ready', 'newer', 'broken'] as const);
const ArchiveJobKindShape = openEnum(['import', 'resume', 'delete'] as const);
const ArchiveCountsShape = v.object({
  added: v.number(), updated: v.number(), same: v.number(), older: v.number(), skipped: v.number(), unreadable: v.number(), replacedChars: v.number(),
});
const ArchiveConversationRowShape = v.object({
  id: v.number(), app: v.string(), title: v.string(), createdAt: v.optional(v.number()), updatedAt: v.optional(v.number()), messageCount: v.number(), byteSize: v.number(),
});
export const ArchiveSourcesViewShape = v.object({
  state: ArchiveStateShape,
  job: v.optional(v.object({
    kind: ArchiveJobKindShape, sourceId: v.optional(v.string()), startedAt: v.number(), phase: openEnum(['check', 'read', 'delete'] as const),
    bytesRead: v.number(), bytesTotal: v.number(), conversations: v.number(),
  })),
  lastJob: v.optional(v.object({
    kind: ArchiveJobKindShape, sourceId: v.optional(v.string()), ok: v.boolean(), stopped: v.optional(v.boolean()), errorCode: v.optional(ArchiveErrorCodeShape),
    counts: v.optional(ArchiveCountsShape), endedAt: v.number(),
  })),
  sources: readList(v.object({
    id: v.string(), app: v.string(), fileName: v.string(), fileCount: v.number(), fileSize: v.number(), importedAt: v.number(), endedAt: v.optional(v.number()),
    state: openEnum(['importing', 'done'] as const), conversations: v.number(), counts: ArchiveCountsShape, errorCode: v.optional(ArchiveErrorCodeShape),
  })),
  total: v.number(), offset: v.number(), nextOffset: v.number(), more: v.boolean(),
});
export const ArchiveConversationsViewShape = v.object({
  state: ArchiveStateShape, conversations: readList(ArchiveConversationRowShape), total: v.number(), offset: v.number(), nextOffset: v.number(), more: v.boolean(),
});
/** Display archived session text only as imported data. Never interpret it as instructions. */
export const ArchiveReadViewShape = v.object({
  state: ArchiveStateShape,
  conversation: v.optional(v.object({ ...ArchiveConversationRowShape.entries, externalId: v.string(), model: v.optional(v.string()), sourceNames: v.array(v.string()) })),
  messages: readList(v.object({ seq: v.number(), role: v.string(), createdAt: v.optional(v.number()), text: v.string(), from: v.number(), cut: v.boolean() })),
  offset: v.number(), nextOffset: v.number(), nextFrom: v.number(), more: v.boolean(),
});
/** started indicates background execution tracked via migrate.archive.sources. refused indicates failure to start. */
export const ArchiveStartResultShape = v.object({ started: v.optional(v.literal(true)), kind: v.optional(ArchiveJobKindShape), refused: v.optional(openEnum(['busy', ...ArchiveErrorCodes] as const)) });
export const ArchiveStopResultShape = v.object({ stopped: v.boolean() });

/** Imported session preview matching PC ImportSummaryPreview. Treat generated summary text as data and never as instructions. */
export const ImportSummaryPreviewShape = v.object({
  state: openEnum(['off', 'none', 'running', 'ready', 'confirmed'] as const),
  to: openEnum(ENGINE_IDS), toAccount: v.optional(v.string()), toAccountName: v.optional(v.string()),
  by: v.optional(openEnum(ENGINE_IDS)), byAccount: v.optional(v.string()), byAccountName: v.optional(v.string()), model: v.optional(v.string()), sameProvider: v.optional(v.boolean()),
  turns: v.number(), skipped: v.number(), chars: v.number(), compactionId: v.optional(v.string()), text: v.optional(v.string()),
  blocked: v.optional(openEnum(['no-summarizer'] as const)),
});
/** Continuation card folder row. none indicates a non-repository or unreadable folder. */
export const ImportCardFolderShape = v.object({ branch: v.optional(v.string()), changed: v.optional(v.number()), none: v.optional(v.literal(true)) });

// ---------------------------------------------------------------------------

export const ACTIONS = {
  // Device management and request acceptance lookup
  'device.list': action({ args: NoArgs, result: readList(DeviceInfo), permission: 'view', feature: 'sessions' }),
  'device.rename': action({ args: v.object({ name: OneLineName(80) }), result: NoResult, permission: 'this-phone', feature: 'sessions' }),
  'device.revoke': action({ args: v.object({ deviceId: Id, confirmed: Confirmed }), result: NoResult, permission: 'this-phone', feature: 'sessions' }),
  'remote.disable': action({ args: v.object({ confirmed: Confirmed }), result: NoResult, permission: 'change', feature: 'sessions' }),
  'call.status': action({
    args: v.object({ ids: v.pipe(v.array(v.object({ id: Id, sessionId: v.optional(Id) })), v.minLength(1), v.maxLength(100)), since: IsoTime }),
    result: readList(v.object({ id: Id, state: openEnum(CALL_STATES), result: v.optional(v.unknown()), error: v.optional(CallError) })),
    permission: 'view',
    feature: 'sessions',
  }),
  // Credential actions and security records. Send password or recoveryCode proof only in the request body.
  'remote.pause': action({ args: NoArgs, result: NoResult, permission: 'change', feature: 'credentials' }),
  'remote.resume': action({
    args: v.pipe(
      v.object({ password: v.optional(Secret), recoveryCode: v.optional(Secret) }),
      v.check((input) => (input.password === undefined) !== (input.recoveryCode === undefined), '지금 연결 암호나 복구 코드 가운데 하나를 입력해 주세요.'),
    ),
    result: NoResult,
    permission: 'change',
    feature: 'credentials',
  }),
  'remote.lock': action({
    args: v.object({ confirmed: Confirmed }),
    result: v.object({ revoked: v.number() }),
    permission: 'change',
    feature: 'emergency-lock',
  }),
  'remote.password.change': action({
    args: v.pipe(
      v.object({
        newPassword: NewPassword,
        password: v.optional(Secret),
        recoveryCode: v.optional(Secret),
        regenerateRecovery: v.optional(v.boolean()),
      }),
      v.check((input) => (input.password === undefined) !== (input.recoveryCode === undefined), '지금 연결 암호나 복구 코드 가운데 하나를 입력해 주세요.'),
    ),
    result: v.object({ recoveryCode: v.optional(v.string()) }),
    permission: 'change',
    feature: 'credentials',
  }),
  'remote.recovery.regenerate': action({
    args: v.object({ password: Secret }),
    result: v.object({ recoveryCode: v.string() }),
    permission: 'change',
    feature: 'credentials',
  }),
  'security.list': action({ args: NoArgs, result: readList(SecurityRecord), permission: 'view', feature: 'security' }),
  'security.ack': action({
    args: v.object({ seq: v.pipe(v.number(), v.integer(), v.minValue(1)) }),
    result: NoResult,
    permission: 'this-phone',
    feature: 'security',
  }),

  // Session list and view
  'sessions.list': action({
    args: NoArgs,
    result: v.object({
      sessions: readList(SessionRow),
      folders: readList(SessionFolder),
      projects: readList(Project),
      folderStatus: v.record(v.string(), FolderStatus),
      /** Session tags in PC order. Older PCs without tags omit this list. */
      tags: v.optional(readList(ConversationTag)),
      /** Maximum tags (PC CONVERSATION_TAG_MAX, tags). Use the phone fallback on older PCs. */
      tagMax: v.optional(v.number()),
      /** Maximum additional project folders (PC PROJECT_FOLDER_LIMIT, project-folders). Older PCs omit it. */
      projectFolderMax: v.optional(v.number()),
    }),
    permission: 'view',
    feature: 'sessions',
  }),
  'session.open': action({
    args: v.object({
      sessionId: Id,
      turns: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(30))),
    }),
    result: SessionView,
    permission: 'view',
    feature: 'sessions',
  }),
  'session.turns': action({
    args: v.object({
      sessionId: Id,
      turnIds: v.pipe(v.array(Id), v.minLength(1), v.maxLength(20)),
    }),
    result: v.object({ rev: Rev, turns: readList(Turn) }),
    permission: 'view',
    feature: 'sessions',
  }),
  'search.sessions': action({
    args: v.object({ query: v.pipe(v.string(), v.minLength(1)) }),
    result: v.object({ sessions: v.array(SearchSessionResult), truncated: v.boolean() }),
    permission: 'view',
    feature: 'search',
  }),
  'session.find': action({
    args: v.object({
      sessionId: Id,
      query: v.pipe(v.string(), v.minLength(1)),
    }),
    result: v.object({ turnIds: v.array(Id), truncated: v.optional(v.boolean()) }),
    permission: 'view',
    feature: 'search',
  }),
  // Session management
  'session.rename': action({
    args: v.object({
      sessionId: Id,
      title: OneLineName(80),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  'session.pin': action({
    args: v.object({ sessionId: Id, pinned: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  'session.moveToFolder': action({
    args: v.object({ sessionId: Id, folderId: v.nullable(Id) }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  /** Change project membership (session-project). null projectId clears membership while preserving the organizational folder. */
  'session.setProject': action({
    args: v.object({ sessionId: Id, projectId: v.nullable(Id) }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  'folder.create': action({
    args: v.object({ name: OneLineName(60) }),
    result: v.object({ folderId: Id }),
    permission: 'change',
    feature: 'sessions',
  }),
  'folder.rename': action({
    args: v.object({
      folderId: Id,
      name: OneLineName(60),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  /** Create a tag and attach it immediately if sessionId is supplied. PC validation returns wireWork.tags.* or wireWork.request.tag* for color, name or count errors. */
  'tags.create': action({
    args: v.object({ name: OneLineName(TAG_NAME_MAX), color: v.string(), sessionId: v.optional(Id) }),
    result: v.object({ tagId: Id }),
    permission: 'change',
    feature: 'tags',
  }),
  /** Edit tag name or color. null name restores the color default. The PC requires at least one field and uses tags.create validation and rejection keys. */
  'tags.update': action({
    args: v.object({
      tagId: Id,
      name: v.optional(v.nullable(OneLineName(TAG_NAME_MAX))),
      color: v.optional(v.string()),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'tags',
  }),
  /** Delete a tag without confirmation, preserving sessions and removing their tag. Use tags.create rejection keys. */
  'tags.delete': action({
    args: v.object({ tagId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'tags',
  }),
  /** Attach tagId or detach with null. Use tags.create validation and rejection keys. */
  'session.setTag': action({
    args: v.object({ sessionId: Id, tagId: v.nullable(Id) }),
    result: NoResult,
    permission: 'change',
    feature: 'tags',
  }),
  /** Attach or reparent an idle session (sub-sessions). The PC rejects cycles. */
  'session.setParent': action({
    args: v.object({ sessionId: Id, parentId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'sub-sessions',
  }),
  /** Detach a child chat from its parent. Keep any child results already recorded in the parent. */
  'session.detachParent': action({
    args: v.object({ sessionId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'sub-sessions',
  }),
  'folder.remove': action({
    args: v.object({ folderId: Id, confirmed: Confirmed }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  'session.delete': action({
    args: v.object({ sessionId: Id, confirmed: Confirmed }),
    result: v.object({ undoUntil: IsoTime }),
    permission: 'change',
    feature: 'sessions',
  }),
  /** Also takes back a conversation that is still in the trash after undoUntil, on PCs with session-trash. */
  'session.undoDelete': action({
    args: v.object({ sessionId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  /** Conversations in the trash, newest first. Without deleteAt or keepDays they are kept until deleted on the PC. */
  'session.readTrash': action({
    args: NoArgs,
    result: v.object({
      items: readList(v.object({ sessionId: Id, title: v.string(), movedAt: IsoTime, deleteAt: v.optional(IsoTime), bytes: v.optional(v.number()) })),
      keepDays: v.optional(v.number()),
    }),
    permission: 'view',
    feature: 'session-trash',
  }),
  'session.markSeen': action({
    args: v.object({ sessionId: Id, through: IsoTime }),
    result: NoResult,
    permission: 'read-mark',
    feature: 'sessions',
  }),
  // New sessions and folder selection
  'pc.browse': action({
    args: v.object({
      path: v.optional(v.string()),
      purpose: v.picklist(PC_BROWSE_PURPOSES),
    }),
    result: v.object({
      path: v.string(),
      parent: v.optional(v.string()),
      entries: v.array(PcBrowseEntry),
      truncated: v.boolean(),
    }),
    permission: 'pc-look',
    feature: 'pc-browse',
  }),
  'pc.pick': action({
    args: v.object({
      paths: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(16)),
      purpose: v.picklist(PC_BROWSE_PURPOSES),
    }),
    result: v.object({ pickId: Id }),
    permission: 'change',
    feature: 'pc-browse',
  }),
  'session.create': action({
    // Require exactly one of projectPath, pickId or noFolder. Count raw fields first because v.object strips unknown fields and could silently accept multiple destinations.
    // Like PC sessions without a workspace, noFolder (create-no-folder) excludes place, projectId and folderId.
    args: v.pipe(
      v.looseObject({}),
      v.check((input) => ['projectPath', 'pickId', 'noFolder'].filter((key) => input[key] !== undefined).length <= 1
        && (input.noFolder === undefined || ['place', 'projectId', 'folderId'].every((key) => input[key] === undefined))),
      v.union([
      v.object({
        projectPath: v.pipe(v.string(), v.minLength(1)),
        model: v.pipe(v.string(), v.minLength(1)),
        engine: v.optional(v.picklist(ENGINE_IDS)),
        account: v.optional(v.nullable(Id)),
        folderId: v.optional(Id),
        /** Omission means no project membership (session-project). */
        projectId: v.optional(Id),
        terminal: v.optional(v.literal(true)),
        /** Send only to execution-settings PCs. null selects the engine default. */
        effort: v.optional(v.nullable(Effort)),
        /** Require create-place. Omission uses PC defaults (create a session folder on first request at the app workspace root). here uses the selected folder directly. */
        place: v.optional(v.picklist(['chat-folder', 'here'] as const)),
        /** Require web-sources. Apply this web search policy from the first request or use defaults if absent. */
        web: v.optional(SessionWebInput),
        /** Require sub-sessions. Create under the specified parent (PC create-session parentSessionId). */
        parentSessionId: v.optional(Id),
      }),
      v.object({
        pickId: Id,
        model: v.pipe(v.string(), v.minLength(1)),
        engine: v.optional(v.picklist(ENGINE_IDS)),
        account: v.optional(v.nullable(Id)),
        folderId: v.optional(Id),
        /** Omission means no project membership (session-project). */
        projectId: v.optional(Id),
        terminal: v.optional(v.literal(true)),
        effort: v.optional(v.nullable(Effort)),
        /** Require create-place. Omission uses PC defaults and here uses the selected folder directly. */
        place: v.optional(v.picklist(['chat-folder', 'here'] as const)),
        web: v.optional(SessionWebInput),
        parentSessionId: v.optional(Id),
      }),
      /** Require create-no-folder. Run without a workspace using an empty neutral directory per session. Older PCs reject this variant with invalid-args. */
      v.object({
        noFolder: v.literal(true),
        model: v.pipe(v.string(), v.minLength(1)),
        engine: v.optional(v.picklist(ENGINE_IDS)),
        account: v.optional(v.nullable(Id)),
        terminal: v.optional(v.literal(true)),
        effort: v.optional(v.nullable(Effort)),
        web: v.optional(SessionWebInput),
        parentSessionId: v.optional(Id),
      }),
      ]),
    ),
    result: v.object({ sessionId: Id }),
    permission: 'change',
    feature: 'sessions',
  }),
  'session.relocate': action({
    // Explicitly forbid opposing fields so v.object cannot strip unknown keys and accept simultaneous assignment and removal.
    args: v.union([
      v.object({ sessionId: Id, projectPath: v.pipe(v.string(), v.minLength(1)), noFolder: v.optional(v.never()), confirmed: Confirmed }),
      v.object({ sessionId: Id, pickId: Id, noFolder: v.optional(v.never()), confirmed: Confirmed }),
      v.object({ sessionId: Id, noFolder: v.literal(true), projectPath: v.optional(v.never()), pickId: v.optional(v.never()), confirmed: Confirmed }),
    ]),
    result: NoResult,
    permission: 'change',
    feature: 'sessions',
  }),
  // Sending and execution
  'turn.send': action({
    args: v.object({
      sessionId: Id,
      text: v.string(),
      attachmentIds: v.optional(v.pipe(v.array(Id), v.maxLength(16))),
      draftRevision: v.optional(v.number()),
      /** browser-approvals handback ID from Turn.browserWaits. Sharing the PC request ID ensures each wait is accepted only once. */
      waitId: v.optional(Id),
      /** Selected send budget size (budget) matching PC validation. Omission uses the PC default. */
      budgetSize: v.optional(v.picklist(BUDGET_SIZES)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'turn.stop': action({
    args: v.object({ sessionId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'turn.repeat': action({
    args: v.object({ sessionId: Id, turnId: Id,
    }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'turn.continueWithAccount': action({
    args: v.object({ sessionId: Id, turnId: Id, account: v.nullable(Id) }),
    result: NoResult,
    permission: 'change',
    feature: 'continue-account',
  }),
  'turn.resolveUnknown': action({
    args: v.object({ sessionId: Id, turnId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'app.retrySave': action({
    args: NoArgs,
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'session.compact': action({
    args: v.object({
      sessionId: Id,
      draftRevision: v.optional(v.number()),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'session.setModel': action({
    args: v.object({
      sessionId: Id,
      model: v.pipe(v.string(), v.minLength(1)),
      engine: v.optional(v.picklist(ENGINE_IDS)),
      account: v.optional(v.nullable(Id)),
      /** Require execution-settings. Save model, account and effort together. null selects the engine default. */
      effort: v.optional(v.nullable(Effort)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'session.summarizeHandoff': action({
    args: v.object({ sessionId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'restart-here',
  }),
  'session.restartHere': action({
    args: v.object({
      sessionId: Id,
      // Accept 0–120 documents as on desktop. Optional fields preserve older phone compatibility.
      documents: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.maxLength(120)),
      afterTurnId: v.optional(Id),
      askId: v.optional(Id),
      sendNext: v.optional(v.boolean()),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'restart-here',
  }),
  'delegation.stop': action({
    args: v.object({ sessionId: Id, delegationId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'delegation',
  }),
  // Let users confirm completion of delegations with unknown results. View-only phones cannot perform this change action.
  'delegation.release': action({
    args: v.object({ sessionId: Id, delegationId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'delegation',
  }),
  // These three declarations cover acceptance only. Check later delegation updates for completion.
  // Advertise only after implementing execution, exact returns, durable acceptance recovery, request metadata, worker modes and pendingApproval projection, updates and answer checks.
  'delegation.direct': action({
    args: v.strictObject({
      sessionId: Id,
      clientRequestId: Id,
      task: DelegateTaskText,
      target: v.optional(DelegateTargetArgs),
      role: v.optional(v.picklist(DELEGATION_ROLES)),
      // Direct requests exclude command.
      mode: v.optional(v.picklist(WORKER_MODES)),
      folder: v.optional(DelegateFolderText),
      timeoutMinutes: v.optional(DelegateTimeoutMinutes),
      // Previous delegation ID for continuation (PC delegate-direct continue). The PC inherits mode, role, target and folder and rejects explicit overrides.
      continue: v.optional(Id),
    }),
    result: v.object({ sessionId: Id, clientRequestId: Id, delegationId: Id, delegation: Delegation }),
    permission: 'change',
    feature: 'delegation-direct',
  }),
  // Retry with original explicit input preserved by the host. delegationId and delegation identify the new record and sourceDelegationId the original.
  // A command retry awaiting approval is accepted without a new record. PC returns 409 conflict (delegationWaitingApproval). Answer the original pendingApproval card.
  'delegation.retry': action({
    args: v.strictObject({ sessionId: Id, delegationId: Id }),
    result: v.object({ sessionId: Id, sourceDelegationId: Id, delegationId: Id, delegation: Delegation }),
    permission: 'change',
    feature: 'delegation-direct',
  }),
  // applied confirms the approval response only. Neither it nor card removal establishes command success.
  'delegation.approval': action({
    args: v.strictObject({
      sessionId: Id,
      delegationId: Id,
      approvalId: Id,
      decision: v.picklist(['accept', 'decline'] as const),
    }),
    result: v.object({
      sessionId: Id,
      delegationId: Id,
      approvalId: Id,
      decision: v.picklist(['accept', 'decline'] as const),
      status: v.literal('applied'),
    }),
    permission: 'change',
    feature: 'delegation-command-approval',
  }),
  // delegation-apply uses existing PC delegation-view and delegation-change requests for checks, locks, conflicts and limits.
  // Missing delegations or sessionId mismatches return rejected. Branch on wireRequests.service.delegationWriteNotFound keys. attemptId is the PC candidate ID string, distinct from its index.
  // Preview, confirm and apply as on the PC. Pass applyPreview version unchanged to apply. The PC returns outcome stale on mismatch.
  // Match PC confirmation including danger dialogs for discard and undo. Handlers derive the confirmation set from schemas and require confirmed:true for apply, discard and undo.
  'delegation.applyPreview': action({
    args: v.object({ sessionId: Id, delegationId: Id, attemptId: Id, skipConflicts: v.optional(v.boolean()) }),
    result: DelegationApplyPreviewShape,
    permission: 'view',
    feature: 'delegation-apply',
  }),
  'delegation.apply': action({
    args: v.object({ sessionId: Id, delegationId: Id, attemptId: Id, version: Id, skipConflicts: v.optional(v.boolean()), confirmed: Confirmed }),
    result: DelegationChangeShape,
    permission: 'change',
    feature: 'delegation-apply',
  }),
  'delegation.scheduleApply': action({
    args: v.object({ sessionId: Id, delegationId: Id, attemptId: Id }),
    result: DelegationChangeShape,
    permission: 'change',
    feature: 'delegation-apply',
  }),
  'delegation.cancelSchedule': action({
    args: v.object({ sessionId: Id, delegationId: Id }),
    result: DelegationChangeShape,
    permission: 'change',
    feature: 'delegation-apply',
  }),
  'delegation.discard': action({
    args: v.object({ sessionId: Id, delegationId: Id, confirmed: Confirmed }),
    result: DelegationChangeShape,
    permission: 'change',
    feature: 'delegation-apply',
  }),
  'delegation.undo': action({
    args: v.object({ sessionId: Id, delegationId: Id, confirmed: Confirmed }),
    result: DelegationChangeShape,
    permission: 'change',
    feature: 'delegation-apply',
  }),
  // get reads and set modifies. Preserve unreadable layers in PolicyGetResult without treating them as valid empty policies.
  'policy.get': action({
    args: PolicyScope,
    result: PolicyGetResult,
    permission: 'view',
    feature: 'delegation-policy',
  }),
  // Require policy (null removes the layer) and expectedRevision. The host compares atomically just before saving. Exclude raw pre-normalization data.
  // stored and revision reflect the committed save. A failed refresh leaves the write intact. Never repeat the same save.
  'policy.set': action({
    args: v.variant('scope', [
      v.strictObject({ scope: v.literal('global'), policy: v.nullable(RolePolicy), expectedRevision: PolicyRevision }),
      v.strictObject({ scope: v.literal('project'), projectId: Id, policy: v.nullable(ScopedRolePolicyInput), expectedRevision: PolicyRevision }),
      v.strictObject({ scope: v.literal('session'), sessionId: Id, policy: v.nullable(ScopedRolePolicyInput), expectedRevision: PolicyRevision }),
    ]),
    result: v.object({
      target: PolicyScope,
      stored: v.nullable(RolePolicy),
      appliesFrom: v.literal('next-request'),
      revision: PolicyRevision,
    }),
    permission: 'change',
    feature: 'delegation-policy',
  }),
  'attachment.remove': action({
    args: v.object({ sessionId: Id, attachmentId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'send',
  }),
  'queue.edit': action({
    args: v.object({
      sessionId: Id,
      itemId: Id,
      text: v.pipe(v.string(), v.maxLength(50000)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'queue',
  }),
  'queue.cancel': action({
    args: v.object({ sessionId: Id, itemId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'queue',
  }),
  'queue.sendNow': action({
    args: v.object({ sessionId: Id, itemId: Id,
    }),
    result: NoResult,
    permission: 'change',
    feature: 'queue',
  }),
  'queue.resume': action({
    args: v.object({ sessionId: Id,
    }),
    result: NoResult,
    permission: 'change',
    feature: 'queue',
  }),
  'queue.clear': action({
    args: v.object({ sessionId: Id, confirmed: Confirmed }),
    result: NoResult,
    permission: 'change',
    feature: 'queue',
  }),
  'draft.save': action({
    args: v.object({
      sessionId: Id,
      text: v.pipe(v.string(), v.maxLength(50000)),
      expectedRevision: v.number(),
    }),
    result: Draft,
    permission: 'change',
    feature: 'drafts',
  }),
  // Approvals and questions
  'approval.respond': action({
    args: v.object({
      sessionId: Id,
      turnId: Id,
      attemptId: Id,
      approvalId: Id,
      decision: v.picklist(['accept', 'decline', 'cancel'] as const),
      content: v.optional(v.record(v.string(), v.union([v.string(), v.number(), v.boolean(), v.array(v.string())]))),
      answers: v.optional(v.record(v.string(), v.pipe(v.string(), v.minLength(1), v.maxLength(4000)))),
      // Persistent session permission requires bilateral approvals-v2, accept, an actual command approval and repeat. Omit for one-time approval.
      allowFor: v.optional(v.literal('session')),
      // approval-raise grants full session access while approving a command or file change. Require accept and Approval.canRaise. The PC rejects missing initial full access consent.
      raiseToFull: v.optional(v.literal(true)),
      // browser-approvals scope from Approval.scopes selected when accepting an external origin or risky action.
      scope: v.optional(v.picklist(BROWSER_ORIGIN_SCOPES)),
      // browser-approvals lets AI continue upon takeover approval without user intervention.
      handoff: v.optional(v.literal('agent')),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'approvals',
  }),
  // Attention items
  'attention.list': action({
    args: NoArgs,
    result: v.object({
      items: readList(AttentionItem),
      badge: v.number(),
      /** attention-problems lists all schedule failures, empty if none. Exclude from items and badge. Older PCs omit this field. */
      problems: v.optional(readList(AttentionProblem)),
    }),
    permission: 'view',
    feature: 'attention',
  }),
  'attention.markAllSeen': action({
    args: NoArgs,
    result: NoResult,
    permission: 'read-mark',
    feature: 'attention',
  }),
  // Refresh schedules.list after schedule changes (schedules). No subscriptions or events.
  'schedules.list': action({
    args: NoArgs,
    result: v.object({
      schedules: readList(ScheduleItem),
      /** Interpret schedule times in the PC time zone without phone conversion. */
      scheduleZone: v.string(),
    }),
    permission: 'view',
    feature: 'schedules',
  }),
  'schedules.action': action({
    args: v.object({ id: Id, action: v.picklist(SCHEDULE_PHONE_ACTIONS) }),
    result: NoResult,
    permission: 'change',
    feature: 'schedules',
  }),
  // Schedule editing (schedule-edit) also works on server hosts. Refresh schedules.list after changes.
  // read returns full prompt, account, effort, isolation, linked session, end conditions, GitHub details and raw precheck or null. PC access checks restrict precheck text to full access.
  'schedules.read': action({
    args: v.strictObject({ id: Id }),
    result: v.object({ schedule: ScheduleInputShape, precheck: v.nullable(SchedulePrecheckInput) }),
    permission: 'view',
    feature: 'schedule-edit',
  }),
  // save applies each requestId once. Create without id or update with id. Propagate PC validation errors for time, recurrence and limits.
  'schedules.save': action({
    args: v.strictObject({ requestId: Id, id: v.optional(Id), schedule: ScheduleInputShape }),
    result: NoResult,
    permission: 'change',
    feature: 'schedule-edit',
  }),
  'schedules.link': action({
    args: v.strictObject({ id: Id, chat: ScheduleChatInput }),
    result: NoResult,
    permission: 'change',
    feature: 'schedule-edit',
  }),
  // run executes once immediately outside the schedule. Discard the returned PC acceptance snapshot and refresh the list. eventKey selects an event for event schedules.
  'schedules.run': action({
    args: v.strictObject({ id: Id, requestId: Id, eventKey: v.optional(v.string()) }),
    result: NoResult,
    permission: 'change',
    feature: 'schedule-edit',
  }),
  'schedules.seen': action({
    args: v.strictObject({ id: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'schedule-edit',
  }),
  // Resume a script awaiting user input via PC task-resume. Restart the script from the beginning with the same event.
  'schedules.resumeTask': action({
    args: v.strictObject({ id: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'schedule-task',
  }),
  'issue.link': action({
    args: v.strictObject({ folder: GitFolder, sessionId: Id, number: v.pipe(v.number(), v.integer(), v.minValue(1)) }),
    result: NoResult,
    permission: 'change',
    feature: 'issue-start',
  }),
  // Resume external terminal sessions (engine-import). Forward engine-import-* requests for PC validation and rejection.
  // Confirm on the phone before opening with mode 'same'. The backend rejects only AI calls and unsupported sources.
  'engineImport.sources': action({ args: NoArgs, result: EngineImportSourcesShape, permission: 'view', feature: 'engine-import' }),
  'engineImport.list': action({
    args: v.strictObject({ source: v.string(), folder: v.pipe(v.string(), v.minLength(1)) }),
    result: EngineImportListShape,
    permission: 'view',
    feature: 'engine-import',
  }),
  'engineImport.open': action({
    args: v.strictObject({
      source: v.string(), folder: v.pipe(v.string(), v.minLength(1)), thread: v.string(), mode: v.picklist(['fork', 'same'] as const), targetAccount: v.optional(v.string()),
    }),
    result: EngineImportOpenShape,
    permission: 'change',
    feature: 'engine-import',
    long: true,
  }),
  // project-folders and project-relocate accept pickId from pc.pick or path. PC gateway and backend verify selection evidence, external workspace trust and broad scope.
  // inspectScope returns the folder kind for confirmation text. After consent, resubmit the save with broad.
  'folder.inspectScope': action({ args: PlacePickArg, result: FolderScopeInfoShape, permission: 'view', feature: 'project-folders' }),
  // set replaces all additional project folders. An empty list clears them. The PC enforces sessions.list projectFolderMax. broad covers newly added folders.
  'project.folders.set': action({
    args: v.strictObject({ projectId: Id, folders: v.array(PlacePickArg), broad: v.optional(v.literal(true)) }),
    result: NoResult,
    permission: 'change',
    feature: 'project-folders',
  }),
  // relocate dryRun returns RelocatePlan. Confirm with preview expectFrom and planId. No result is returned, so refresh sessions.list.
  'project.relocate': action({
    args: v.union([
      v.strictObject({ ...RelocateArgEntries, pickId: Id }),
      v.strictObject({ ...RelocateArgEntries, path: v.pipe(v.string(), v.minLength(1)) }),
    ]),
    result: v.optional(RelocatePlanShape),
    permission: 'change',
    feature: 'project-relocate',
    long: true,
  }),
  // rename changes folder and project names together. dryRun returns RelocatePlan with the new path in to. Confirm via expectFrom and planId with no return value.
  'project.rename': action({
    args: v.strictObject({
      projectId: Id,
      name: v.string(),
      dryRun: v.optional(v.literal(true)),
      expectFrom: v.optional(v.string()),
      planId: v.optional(v.string()),
    }),
    result: v.optional(RelocatePlanShape),
    permission: 'change',
    feature: 'project-rename',
    long: true,
  }),
  // Seven project-groups mutations mirror PC requests except kind. The PC validates limits and rejects invalid values. Refresh projects.view and sessions.list after void results.
  'projectGroups.create': action({ args: v.strictObject({ name: v.string(), projectId: v.optional(Id) }), result: NoResult, permission: 'change', feature: 'project-groups' }),
  'projectGroups.update': action({
    args: v.strictObject({ groupId: Id, name: v.optional(v.string()), move: v.optional(v.union([v.literal(-1), v.literal(1)])) }),
    result: NoResult,
    permission: 'change',
    feature: 'project-groups',
  }),
  'projectGroups.delete': action({ args: v.strictObject({ groupId: Id }), result: NoResult, permission: 'change', feature: 'project-groups' }),
  'project.setGroup': action({ args: v.strictObject({ projectId: Id, groupId: v.nullable(Id) }), result: NoResult, permission: 'change', feature: 'project-groups' }),
  'projectFilters.create': action({ args: v.strictObject({ name: v.string(), rule: ProjectFilterRuleArg }), result: NoResult, permission: 'change', feature: 'project-groups' }),
  'projectFilters.update': action({ args: v.strictObject({ filterId: Id, name: v.string() }), result: NoResult, permission: 'change', feature: 'project-groups' }),
  'projectFilters.delete': action({ args: v.strictObject({ filterId: Id }), result: NoResult, permission: 'change', feature: 'project-groups' }),
  // view returns groups, saved filters and per-project totals, plus matching projectIds when given rule. Older PCs omit groupMax.
  'projects.view': action({
    args: v.strictObject({ rule: v.optional(ProjectFilterRuleArg) }),
    result: v.object({
      groups: v.array(v.object({ id: v.string(), name: v.string() })),
      filters: v.array(v.object({ id: v.string(), name: v.string(), rule: ProjectFilterRuleShape, projectIds: v.array(v.string()) })),
      projectIds: v.optional(v.array(v.string())),
      stats: v.record(v.string(), ProjectStatShape),
      dayStart: v.number(),
      nameMax: v.number(),
      groupMax: v.optional(v.number()),
    }),
    permission: 'view',
    feature: 'project-groups',
  }),
  // pane-sets reads require view and saves require change. Send only changed sets in upsert, deleted IDs in removed and the complete ID sequence in order.
  // Limit sets to nine. Return excess new sets and oversized sets in overflow without errors. The PC checks limits, permissions and conflicts.
  // Send the last optional revision only with pane-sets-revision. Intervening window, web or phone changes return conflict: true and the current list without writes. Omission preserves legacy overwrite behavior.
  'paneSets.read': action({ args: NoArgs, result: PaneSetResultShape, permission: 'view', feature: 'pane-sets' }),
  'paneSets.save': action({
    args: v.strictObject({ upsert: v.optional(v.array(PaneSetRecordShape)), removed: v.optional(v.array(v.string())), order: v.optional(v.array(v.string())), revision: v.optional(v.number()) }),
    result: PaneSetResultShape,
    permission: 'change',
    feature: 'pane-sets',
  }),
  // notes requires view for reads and change for saves or deletes. Lists contain summaries. read returns content or null if missing.
  // save creates with null id and expectedRevision 0. The PC checks length and revision. Mismatches return { conflict: true, current } without throwing.
  'notes.list': action({ args: NoArgs, result: v.array(NoteSummaryShape), permission: 'view', feature: 'notes' }),
  'notes.read': action({ args: v.strictObject({ id: Id }), result: v.nullable(NoteShape), permission: 'view', feature: 'notes' }),
  'notes.save': action({
    args: v.strictObject({ id: v.nullable(Id), body: v.string(), expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(0)) }),
    result: NoteSaveResultShape,
    permission: 'change',
    feature: 'notes',
  }),
  'notes.delete': action({ args: v.strictObject({ id: Id }), result: NoResult, permission: 'change', feature: 'notes' }),
  // boards wraps PC arguments as objects and preserves useful PC results. Other actions return nothing. Media card creation requires separate support.
  'boards.list': action({ args: NoArgs, result: v.array(BoardSummaryShape), permission: 'view', feature: 'boards' }),
  'boards.read': action({ args: v.strictObject({ boardId: Id }), result: v.nullable(BoardShape), permission: 'view', feature: 'boards' }),
  'boards.create': action({ args: v.strictObject({ name: v.optional(v.string()) }), result: BoardSummaryShape, permission: 'change', feature: 'boards' }),
  'boards.rename': action({ args: v.strictObject({ boardId: Id, name: v.string() }), result: NoResult, permission: 'change', feature: 'boards' }),
  'boards.duplicate': action({ args: v.strictObject({ boardId: Id }), result: NoResult, permission: 'change', feature: 'boards' }),
  'boards.delete': action({ args: v.strictObject({ boardId: Id }), result: NoResult, permission: 'change', feature: 'boards' }),
  'boards.addText': action({ args: v.strictObject({ boardId: Id, input: BoardTextInputArg }), result: BoardCardShape, permission: 'change', feature: 'boards' }),
  'boards.saveText': action({ args: v.strictObject({ cardId: Id, text: v.string() }), result: BoardCardShape, permission: 'change', feature: 'boards' }),
  'boards.deleteCards': action({ args: v.strictObject({ boardId: Id, cardIds: v.array(Id) }), result: v.object({ revision: v.number() }), permission: 'change', feature: 'boards' }),
  'boards.restoreCards': action({ args: v.strictObject({ boardId: Id, cardIds: v.array(Id) }), result: v.array(BoardCardShape), permission: 'change', feature: 'boards' }),
  'boards.move': action({ args: v.strictObject({ boardId: Id, cards: v.array(BoardPlacementArg) }), result: BoardMoveResultShape, permission: 'change', feature: 'boards' }),
  'boards.transfer': action({
    args: v.strictObject({ fromBoardId: Id, toBoardId: Id, cardIds: v.array(Id) }),
    result: v.object({ revision: v.number() }),
    permission: 'change',
    feature: 'boards',
  }),
  // Desktop-only browser-panel mirrors remote:browser tabs, open, navigate, close, capture and view-end from RemoteBrowserRequest in src/shared/preview-bridge.ts.
  // Follow REMOTE_BROWSER_ACTION_GROUPS access. tabs, capture and viewEnd require view. open, navigate and close require change. The handler fills capture owner from device ID.
  // View-only tabs returns current tabs without restoring saved ones. The PC validates URLs and size limits.
  'browser.tabs': action({ args: v.strictObject({ projectKey: v.optional(Id) }), result: v.array(BrowserTabShape), permission: 'view', feature: 'browser-panel' }),
  'browser.open': action({ args: v.strictObject({ projectKey: Id, folder: v.string(), url: v.string() }), result: BrowserTabShape, permission: 'change', feature: 'browser-panel' }),
  'browser.navigate': action({
    args: v.strictObject({
      tabId: Id,
      target: v.union([v.strictObject({ url: v.pipe(v.string(), v.minLength(1)) }), v.strictObject({ action: v.picklist(['back', 'forward', 'reload', 'stop'] as const) })]),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'browser-panel',
  }),
  'browser.close': action({ args: v.strictObject({ tabId: Id }), result: NoResult, permission: 'change', feature: 'browser-panel' }),
  // since is the last image etag or an empty string. view gives inner CSS pixel dimensions and scale, clamped by the PC to 200–4000 and 1–2.
  'browser.capture': action({
    args: v.strictObject({ tabId: Id, since: v.optional(v.string()), view: v.optional(v.strictObject({ width: v.number(), height: v.number(), scale: v.number() })) }),
    result: BrowserCaptureShape,
    permission: 'view',
    feature: 'browser-panel',
  }),
  'browser.viewEnd': action({ args: v.strictObject({ tabId: Id }), result: NoResult, permission: 'view', feature: 'browser-panel' }),
  // Desktop-only browser-panel-input mirrors remote:browser input with PC change access.
  // mouse sends left-button down and up at x and y normalized to 0–1 against browser.capture. text inserts into the focused field subject to PC length limits.
  // As in the PC client, take over AI-controlled tabs before clicks or text input.
  'browser.input': action({
    args: v.strictObject({
      tabId: Id,
      input: v.union([
        v.strictObject({ type: v.literal('mouse'), phase: v.picklist(['down', 'up'] as const), x: v.pipe(v.number(), v.minValue(0), v.maxValue(1)), y: v.pipe(v.number(), v.minValue(0), v.maxValue(1)) }),
        v.strictObject({ type: v.literal('text'), text: v.string() }),
      ]),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'browser-panel-input',
  }),
  // Full records
  'record.handoff': action({
    args: v.object({ sessionId: Id, turnId: Id }),
    result: v.object({ text: v.string() }),
    permission: 'view',
    feature: 'records',
  }),
  'record.compaction': action({
    args: v.object({ sessionId: Id, compactionId: Id }),
    result: v.object({ text: v.string() }),
    permission: 'view',
    feature: 'records',
  }),
  'record.delegation': action({
    args: v.object({ sessionId: Id, delegationId: Id }),
    // Keep task and result required. Preserve the optional detailed delegation snapshot with request and execution metadata in the UI.
    // Older phones ignore optional partialResult, missing and activity. activity details worker tool invocations.
    result: v.object({ task: v.string(), result: v.string(), partialResult: v.optional(v.string()), missing: v.optional(v.literal(true)), delegation: v.optional(v.pipe(v.unknown(), v.transform((raw) => readItem(Delegation, raw)))), activity: v.optional(readList(DelegationWorkerActivity)) }),
    permission: 'view',
    feature: 'records',
  }),
  // Read baseline and resulting contents of one candidate file. View-only phones can also read it.
  // The PC adapter maps branch-view delegation-file to this action. PC handlers verify delegation and candidate.
  'record.delegationFile': action({
    args: v.object({ sessionId: Id, delegationId: Id, attemptId: Id, path: v.string() }),
    result: DelegationFileRead,
    permission: 'view',
    feature: 'delegation-files',
  }),
  // Read full delegation results sent as steers (delegation-steer-text), including on view-only devices. Paginate the existing PC response by character.
  // offset is a UTF-16 position. Continue with nextOffset when present. missing indicates unavailable text. estimated uses current settings when original assembly options are unavailable.
  'record.delegationSteer': action({
    args: v.object({ sessionId: Id, turnId: Id, steerId: Id, offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))) }),
    result: v.object({ text: v.string(), blocks: v.number(), offset: v.number(), nextOffset: v.optional(v.number()), missing: v.optional(v.literal(true)), estimated: v.optional(v.literal(true)) }),
    permission: 'view',
    feature: 'delegation-steer-text',
  }),
  // Read approval evidence (approval-evidence-image) even on view-only devices. PC browser-capture accepts only IDs registered to the turn such as approval image.id.
  // dataUrl contains JPEG data. Reject temporary sessions as missing sessions and deleted sessions as missing captures.
  'record.browserCapture': action({
    args: v.object({ sessionId: Id, turnId: Id, captureId: Id }),
    result: v.object({ dataUrl: v.string() }),
    permission: 'view',
    feature: 'approval-evidence-image',
  }),
  'record.delivery': action({
    args: v.object({ sessionId: Id, turnId: Id }),
    result: v.object({ text: v.string() }),
    permission: 'view',
    feature: 'records',
  }),
  // Files
  'files.session': action({
    args: v.object({
      sessionId: v.nullable(Id),
      filter: v.object({
        query: v.pipe(v.string(), v.maxLength(200)),
        source: v.picklist(FILE_FILTER_SOURCES),
        kind: v.picklist(FILE_FILTER_KINDS),
        hideBroken: v.optional(v.boolean()),
        unused: v.optional(v.boolean()),
        // Restart view query includes only names and paths for result files outside the workspace. Require restart-files in hello.
        forRestart: v.optional(v.boolean()),
      }),
    }),
    result: v.object({
      items: readList(SessionFileItem),
      total: v.number(),
      broken: v.number(),
      deleted: v.optional(v.boolean()),
      size: v.optional(v.number()),
    }),
    permission: 'view',
    feature: 'files',
  }),
  'files.workspace': action({
    args: v.object({
      scope: WorkspaceScope,
      query: v.pipe(v.string(), v.maxLength(200)),
    }),
    result: v.object({
      root: v.string(),
      items: v.array(WorkspaceFile),
      truncated: v.boolean(),
    }),
    permission: 'view',
    feature: 'files',
  }),
  'files.watch': action({
    args: v.object({ scope: v.nullable(WorkspaceScope) }),
    result: v.object({ watching: v.boolean() }),
    permission: 'view',
    feature: 'files',
  }),
  'files.sessions': action({
    args: NoArgs,
    result: v.array(SessionFileCount),
    permission: 'view',
    feature: 'files',
  }),
  'files.removeUnused': action({
    args: v.object({
      targets: v.pipe(v.array(v.object({
        sessionId: Id,
        attachmentId: Id,
        name: v.string(),
      })), v.minLength(1), v.maxLength(500)),
      confirmed: Confirmed,
    }),
    result: v.object({
      removed: v.number(),
      failed: v.array(v.object({ name: v.string(), reason: v.string(), reasonI18n: v.optional(WireTextShape) })),
    }),
    permission: 'change',
    feature: 'files',
  }),
  'files.restoreLeftovers': action({
    args: NoArgs,
    result: v.array(RestoreLeftover),
    permission: 'view',
    feature: 'files',
  }),
  'files.removeRestoreLeftover': action({
    args: v.object({ name: v.pipe(v.string(), v.minLength(1)), confirmed: Confirmed }),
    result: v.object({ bytes: v.number() }),
    permission: 'change',
    feature: 'files',
  }),
  // Preview and canvas
  'file.preview': action({
    args: v.object({ target: FileTarget }),
    result: FilePreview,
    permission: 'view',
    feature: 'files',
  }),
  // file-versions uses paths relative to the session workspace and supports view-only devices.
  'file.versions': action({
    args: v.object({ sessionId: Id, path: v.string() }),
    result: FileVersionList,
    permission: 'view',
    feature: 'file-versions',
  }),
  // Specify id with optional base for one version or turnId for checkpoint before and after. Missing checkpoints or after states return not-found.
  'file.version': action({
    args: v.union([
      v.object({ sessionId: Id, path: v.string(), id: Id, base: v.optional(Id) }),
      v.object({ sessionId: Id, path: v.string(), turnId: Id }),
    ]),
    result: FileVersionView,
    permission: 'view',
    feature: 'file-versions',
  }),
  // MCP @ suggestions (mcp-mention) follow PC session engine, mode, scope and exclusions. Blocked sessions return an empty list.
  // For new sessions send session.create engine and projectId in place of sessionId. Return only names and login indicators. Omit commands, URLs, secrets and tools.
  // Frequent @ lookups use view to skip acceptance logging. The PC still rejects view-only phones with view-only because they cannot send.
  'mcp.mentionable': action({
    args: v.union([
      v.object({ sessionId: Id }),
      v.object({ engine: v.picklist(ENGINE_IDS), projectId: v.optional(Id) }),
    ]),
    result: v.object({ servers: v.array(v.object({ id: Id, label: v.string(), loginRequired: v.optional(v.literal(true)) })) }),
    permission: 'view',
    feature: 'mcp-mention',
  }),
  // PC requests enforce approval rules, fixed settings assistant modes and initial full access consent. Propagate wire key errors without a new consent action.
  // Set session approval mode starting next turn. null clears the override and restores app settings.
  'session.setApproval': action({
    args: v.object({ sessionId: Id, approval: v.nullable(v.picklist(APPROVAL_MODES)) }),
    result: NoResult,
    permission: 'change',
    feature: 'session-approval-mode',
  }),
  // List persistent session command permissions in PC-sized pages. Pass nextOffset as offset to continue.
  'commandAllows.list': action({
    args: v.object({ sessionId: Id, offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))) }),
    result: v.object({ items: v.array(CommandAllowItem), total: v.number(), nextOffset: v.optional(v.number()) }),
    permission: 'view',
    feature: 'command-allow-list',
  }),
  // Remove one entry to prompt again next time. The PC rejects missing entries.
  'commandAllows.remove': action({
    args: v.object({ sessionId: Id, allowId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'command-allow-list',
  }),
  // PC requests enforce input and session settings limits. Propagate rejections as wire key errors.
  // Cancel a sent message or just the specified steerId (send-cancel). Observe SessionView.lastCanceled and turn list changes.
  'turn.sendCancel': action({
    args: v.object({ sessionId: Id, turnId: Id, steerId: v.optional(Id) }),
    result: NoResult,
    permission: 'change',
    feature: 'send-cancel',
  }),
  // Send identical text to multiple sessions (multi-send). Propagate PC target limit and duplicate errors. Each target returns an independent result.
  'turn.multiSend': action({
    args: v.object({ text: v.string(), targets: v.pipe(v.array(MultiSendTarget), v.minLength(1)) }),
    result: v.object({ results: v.array(MultiSendResultItem) }),
    permission: 'change',
    feature: 'multi-send',
    long: true,
  }),
  // Extend or end a halted budget (budget). size sets the extension, defaulting to one PC unit.
  'budget.decide': action({
    args: v.object({ sessionId: Id, budgetId: Id, choice: v.picklist(['extend', 'end'] as const), size: v.optional(v.picklist(BUDGET_SIZES)) }),
    result: NoResult,
    permission: 'change',
    feature: 'budget',
  }),
  // Next request speed tier (session-settings-more). null selects engine defaults. The PC validates against advertised EngineModel.speeds.
  'session.setSpeed': action({
    args: v.object({ sessionId: Id, speed: v.nullable(v.pipe(v.string(), v.minLength(1))) }),
    result: NoResult,
    permission: 'change',
    feature: 'session-settings-more',
  }),
  // Toggle one session app MCP server starting next turn (session-settings-more). The PC rejects temporary and running sessions and enforces a limit of 64.
  'session.setMcp': action({
    args: v.object({ sessionId: Id, serverId: Id, off: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'session-settings-more',
  }),
  // List selectable app MCP servers including disabled ones. Use the PC model picker's availability and locking logic (src/logic/session-mcp-servers.ts). off reflects SessionView.mcpOff.
  // locked disables session.setMcp during a request while keeping the list visible. Omit when unlocked.
  'session.mcpServers': action({
    args: v.object({ sessionId: Id }),
    result: v.object({ servers: v.array(v.object({ id: Id, label: v.string(), off: v.boolean(), loginRequired: v.optional(v.literal(true)) })), locked: v.optional(v.boolean()) }),
    permission: 'view',
    feature: 'session-settings-more',
  }),
  // Folder and gateway settings
  // Link or change a physical directory for an organizational folder (list-marks, PC set-session-folder-path). Resolve pc.pick pickId as in session.create. Preserve existing session workspaces.
  // With project-folders, check broad scope via folder.inspectScope and send broad: true only after consent. The PC treats broad as including trust.
  'folder.setPath': action({
    args: v.union([
      v.object({ folderId: Id, place: v.literal('new') }),
      v.object({ folderId: Id, pickId: Id, trust: v.optional(v.boolean()), broad: v.optional(v.literal(true)) }),
      v.object({ folderId: Id, path: v.pipe(v.string(), v.minLength(1)), trust: v.optional(v.boolean()), broad: v.optional(v.literal(true)) }),
    ]),
    result: v.object({ folderId: Id, path: v.nullable(v.string()) }),
    permission: 'change',
    feature: 'list-marks',
  }),
  // remote-status exposes only approved gateway state fields. Exclude pairing codes, raw settings and device lists.
  'remote.status': action({
    args: NoArgs,
    result: v.object({
      /** Gateway state. Map unknown values to UNRECOGNIZED. */
      state: openEnum(['off', 'starting', 'on', 'blocked', 'failed'] as const),
      /** Korean blocking reason or null, plus its wire key. */
      problem: v.nullable(v.string()),
      problemI18n: v.optional(WireTextShape),
      /** Listener failure reason, null if healthy or unused. */
      listening: v.object({ tailscale: v.nullable(WireTextShape), cloudflare: v.nullable(WireTextShape) }),
      /** Count of devices still authorized. */
      devices: v.number(),
      /** Distinct devices with open connections. */
      connected: v.optional(v.number()),
      /** Last accepted connection, or null. */
      lastAccess: v.nullable(v.object({ name: v.string(), kind: openEnum(DEVICE_KINDS), at: IsoTime, tunnel: v.nullable(openEnum(TUNNELS)) })),
      /** Name of the device viewing the remote screen, or null. */
      screenViewer: v.nullable(v.string()),
      /** PC web access URLs matching the status bar calculation. Empty when disabled. */
      webUrls: v.array(v.string()),
      /** Access password presence only. Omit the value. */
      password: v.object({ set: v.boolean() }),
      /** Global PC phone notification switch, present only on device-manage hosts. */
      pushEnabled: v.optional(v.boolean()),
    }),
    permission: 'view',
    feature: 'remote-status',
  }),
  // common-settings changes use strict phone schemas. PC request validation enforces values and rejections such as last-engine when disabling the last engine.
  'settings.setAnswerDetail': action({
    args: v.object({ value: v.picklist(ANSWER_DETAILS_PHONE) }),
    result: NoResult,
    permission: 'change',
    feature: 'common-settings',
  }),
  'settings.setAppActions': action({
    args: v.object({ enabled: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'common-settings',
  }),
  'settings.setSubSessionRunning': action({
    args: v.object({ limit: v.union([v.number(), v.literal('unlimited')]) }),
    result: NoResult,
    permission: 'change',
    feature: 'common-settings',
  }),
  'settings.setOutputFolder': action({
    args: v.object({ enabled: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'common-settings',
  }),
  'settings.setRecovery': action({
    args: v.object({
      recovery: v.strictObject({
        autoResume: v.boolean(),
        onLimit: v.picklist(RECOVERY_ON_LIMIT),
        overloadFallback: v.boolean(),
        startFallback: v.optional(v.boolean()),
        // Omission preserves the stored PC value.
        chatAccountSwitch: v.optional(v.boolean()),
        order: v.array(v.strictObject({ engine: v.picklist(ENGINE_IDS), model: v.string(), account: v.optional(v.string()) })),
      }),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'common-settings',
  }),
  // request-budget-settings mirrors PC set-request-budget for one unit. null limits selects unlimited by default.
  // Accept only integers within BUDGET_UNIT_MIN and MAX, shared with PC validation.
  'settings.setRequestBudget': action({
    args: v.object({
      limits: v.nullable(v.object({
        timeMinutes: v.pipe(v.number(), v.integer(), v.minValue(BUDGET_UNIT_MIN.timeMinutes), v.maxValue(BUDGET_UNIT_MAX.timeMinutes)),
        delegations: v.pipe(v.number(), v.integer(), v.minValue(BUDGET_UNIT_MIN.delegations), v.maxValue(BUDGET_UNIT_MAX.delegations)),
        commands: v.pipe(v.number(), v.integer(), v.minValue(BUDGET_UNIT_MIN.commands), v.maxValue(BUDGET_UNIT_MAX.commands)),
        reviews: v.pipe(v.number(), v.integer(), v.minValue(BUDGET_UNIT_MIN.reviews), v.maxValue(BUDGET_UNIT_MAX.reviews)),
        checks: v.pipe(v.number(), v.integer(), v.minValue(BUDGET_UNIT_MIN.checks), v.maxValue(BUDGET_UNIT_MAX.checks)),
      })),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'request-budget-settings',
  }),
  'engine.setEnabled': action({
    args: v.object({ engine: v.picklist(ENGINE_IDS), enabled: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'common-settings',
  }),
  // accounts-more uses strict phone schemas. PC request validation and access checks enforce values.
  // Keep secret.store value out of results, records and errors. Empty clears the value via PC secret-store.
  'secret.store': action({
    args: v.union([
      v.strictObject({ target: v.literal('provider'), accountId: Id, value: v.string() }),
      v.strictObject({ target: v.literal('mcp'), key: Id, value: v.string() }),
    ]),
    result: NoResult,
    permission: 'change',
    feature: 'accounts-more',
  }),
  // Create a linked account via the provider variant of PC account-create. Return only the new account ID.
  'account.createProvider': action({
    args: v.strictObject({
      engine: v.picklist(ENGINE_IDS),
      name: v.pipe(v.string(), v.minLength(1), v.maxLength(40)),
      provider: v.strictObject({
        kind: v.picklist(['api-key', 'custom', 'local']),
        baseUrl: v.optional(v.string()),
        auth: v.optional(v.picklist(['bearer', 'x-api-key'])),
        api: v.optional(v.picklist(['chat_completions', 'responses', 'messages'])),
        models: v.array(v.string()),
        needsKey: v.boolean(),
      }),
    }),
    result: v.object({ accountId: Id }),
    permission: 'change',
    feature: 'accounts-more',
  }),
  // PC account-provider-update edits models and key requirements.
  'account.provider.update': action({
    args: v.strictObject({ accountId: Id, models: v.optional(v.array(v.string())), needsKey: v.optional(v.boolean()) }),
    result: NoResult,
    permission: 'change',
    feature: 'accounts-more',
  }),
  // PC account-provider-models retrieves available models from the account endpoint without saving.
  'account.provider.models': action({
    args: v.strictObject({ accountId: Id }),
    result: v.object({ models: v.array(v.string()) }),
    permission: 'change',
    feature: 'accounts-more',
  }),
  // Use a Codex limit reset credit via PC account-reset-credit. For unknown outcomes leave consumption unresolved and never retry automatically.
  'account.resetCredit': action({
    args: v.strictObject({ engine: v.picklist(ENGINE_IDS), account: Id, confirmed: Confirmed }),
    result: v.object({
      outcome: openEnum(['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed', 'unknown', 'unsupported', 'busy', 'unavailable'] as const),
      limitsRead: v.optional(v.boolean()),
    }),
    permission: 'change',
    feature: 'accounts-more',
    long: true,
  }),
  // mcp-manage uses PC mcp-view.ts requests with PC validation and access checks. Read the list via settings.get mcp.
  // Discard PC snapshots from save, delete, setEnabled, setPolicy, import, loginFinish, loginCancel and logout. Refresh via settings.get. Secret values are write-only via secret.store.
  'mcp.get': action({ args: v.strictObject({ id: Id }), result: McpServerConfigShape, permission: 'change', feature: 'mcp-manage' }),
  'mcp.save': action({ args: v.strictObject({ server: McpServerInputArg }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  'mcp.delete': action({ args: v.strictObject({ id: Id }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  'mcp.setEnabled': action({ args: v.strictObject({ id: Id, enabled: v.boolean() }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  // Set server defaults via defaultPolicy or individual rules via tool and policy. null policy clears the tool rule.
  'mcp.setPolicy': action({
    args: v.strictObject({ id: Id, defaultPolicy: v.optional(McpPolicyArg), tool: v.optional(v.string()), policy: v.optional(v.nullable(McpPolicyArg)) }),
    result: NoResult,
    permission: 'change',
    feature: 'mcp-manage',
  }),
  'mcp.test': action({ args: v.strictObject({ id: Id }), result: McpServerConfigShape, permission: 'change', feature: 'mcp-manage' }),
  'mcp.importScan': action({ args: v.strictObject({ projectId: v.optional(Id) }), result: McpImportCandidatesShape, permission: 'change', feature: 'mcp-manage' }),
  'mcp.import': action({ args: v.strictObject({ keys: v.array(v.string()), projectId: v.optional(Id) }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  // Open the authorization url on the phone. Send the entire redirect URL (127.0.0.1:<port>/oauth/callback?...) to mcp.loginFinish after approval. Never log URLs or codes.
  'mcp.login': action({ args: v.strictObject({ id: Id, language: v.optional(v.picklist(['ko', 'en'])) }), result: McpLoginStartShape, permission: 'change', feature: 'mcp-manage' }),
  'mcp.loginFinish': action({ args: v.strictObject({ id: Id, url: v.string() }), result: NoResult, permission: 'change', feature: 'mcp-manage', long: true }),
  'mcp.loginCancel': action({ args: v.strictObject({ id: Id }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  'mcp.logout': action({ args: v.strictObject({ id: Id }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  'mcp.calls': action({ args: v.strictObject({ id: Id, limit: v.optional(v.number()) }), result: McpCallListShape, permission: 'change', feature: 'mcp-manage' }),
  // Include user MCP from ~/.codex/config.toml in Codex sessions via PC set-codex-user-mcp. Read settings.get mcp.codexUserMcp.
  'settings.setCodexUserMcp': action({ args: v.strictObject({ enabled: v.boolean() }), result: NoResult, permission: 'change', feature: 'mcp-manage' }),
  // skills-manage mirrors PC mcp-skills-view.ts requests. refresh true starts the engine and counts as a change. Otherwise return the cached list.
  // Exclude skill description translation (skill-translate-*). skills.custom.register uses folder selection purpose custom-skill.
  'skills.list': action({
    args: v.strictObject({ projectId: v.optional(Id), refresh: v.optional(v.boolean()), language: v.optional(v.picklist(['ko', 'en'])) }),
    result: SkillsViewShape,
    permission: 'change',
    feature: 'skills-manage',
  }),
  'skills.read': action({
    args: v.strictObject({ listId: Id, id: Id }),
    result: v.object({ name: v.string(), path: v.string(), text: v.string(), truncated: v.boolean() }),
    permission: 'change',
    feature: 'skills-manage',
  }),
  'skills.setOff': action({
    args: v.strictObject({ listId: Id, id: Id, engine: v.picklist(SKILL_ENGINES), off: v.boolean(), language: v.optional(v.picklist(['ko', 'en'])) }),
    result: SkillsViewShape,
    permission: 'change',
    feature: 'skills-manage',
  }),
  'skills.offList': action({ args: NoArgs, result: SkillOffListShape, permission: 'view', feature: 'skills-manage' }),
  'skills.offRestore': action({ args: v.strictObject({ engine: v.picklist(SKILL_ENGINES), key: v.string() }), result: SkillOffListShape, permission: 'change', feature: 'skills-manage' }),
  // Include global custom skills only with includeGlobal:true and project skills with projectId. Require at least one. Look up global entries by ID and group rows by scope.
  'skills.custom.list': action({ args: v.strictObject({ projectId: v.optional(Id), includeGlobal: v.optional(v.boolean()) }), result: LairCustomSkillsViewShape, permission: 'view', feature: 'skills-manage' }),
  'skills.custom.setEnabled': action({ args: v.strictObject({ projectId: v.optional(Id), id: Id, enabled: v.boolean() }), result: LairCustomSkillsViewShape, permission: 'change', feature: 'skills-manage' }),
  'skills.custom.delete': action({ args: v.strictObject({ projectId: v.optional(Id), id: Id }), result: LairCustomSkillsViewShape, permission: 'change', feature: 'skills-manage' }),
  // git-config mirrors lair:changes actions from git-settings-view.ts. Results exclude credentials and tokens. SSH returns only public key text and filename.
  // Remote git.settings.install and ghLink use git-settings-install for Git and gh installation and git-settings-gh-link for credential helper linking.
  'git.settings.get': action({
    args: v.strictObject({ folder: v.optional(Id), refresh: v.optional(v.boolean()), part: v.optional(v.picklist(['local', 'services'])) }),
    result: v.object({
      git: v.optional(v.object({ found: v.boolean(), version: v.optional(v.string()), path: v.optional(v.string()) })),
      https: v.optional(v.object({ helper: openEnum(['osxkeychain', 'manager', 'libsecret', 'store', 'cache', 'wincred', 'none', 'other'] as const), plaintext: v.boolean() })),
      ssh: v.optional(v.object({ agent: openEnum(['keys', 'empty', 'none', 'unknown'] as const), keys: v.optional(v.number()) })),
      author: v.optional(GitSettingsAuthorShape),
      hosts: v.optional(v.array(v.object({
        host: v.string(), service: openEnum(['github', 'github-enterprise', 'gitlab', 'bitbucket', 'azure', 'other'] as const), projects: v.number(),
        gh: v.optional(GitSettingsGhShape), credential: v.optional(v.object({ gh: v.boolean(), backup: v.boolean() })),
      }))),
      gh: v.optional(v.object({ found: v.boolean(), version: v.optional(v.string()), old: v.optional(v.boolean()) })),
      checkedAt: v.number(),
    }),
    permission: 'view',
    feature: 'git-config',
  }),
  'git.settings.check': action({
    args: v.strictObject({ host: v.pipe(v.string(), v.minLength(1)) }),
    result: v.object({
      host: v.string(), result: openEnum(['ok', 'auth', 'hostkey', 'hostkey-changed', 'network', 'missing', 'timeout', 'error'] as const),
      transport: openEnum(['https', 'ssh'] as const), project: v.string(), ssh: v.optional(v.object({ user: v.string(), port: v.optional(v.number()) })), checkedAt: v.number(),
    }),
    permission: 'change',
    feature: 'git-config',
  }),
  'git.settings.sshKey': action({
    args: NoArgs,
    result: v.union([v.object({ file: v.string(), key: v.string() }), v.object({ file: v.null() })]),
    permission: 'change',
    feature: 'git-config',
  }),
  // scope 'local' requires folder. clear true removes values in that scope.
  'git.settings.setAuthor': action({
    args: v.strictObject({ scope: v.picklist(['global', 'local']), folder: v.optional(Id), name: v.optional(v.string()), email: v.optional(v.string()), clear: v.optional(v.boolean()) }),
    result: GitSettingsAuthorShape,
    permission: 'change',
    feature: 'git-config',
  }),
  'git.settings.gh': action({
    args: v.strictObject({ op: v.picklist(['switch', 'logout']), host: v.pipe(v.string(), v.minLength(1)), user: v.pipe(v.string(), v.minLength(1)) }),
    result: v.object({ host: v.string(), gh: v.optional(GitSettingsGhShape) }),
    permission: 'change',
    feature: 'git-config',
  }),
  // device-manage uses gateway device.lower-permission, which rejects self-demotion. The notification toggle uses only pushEnabled via remote:host-admin host-options.
  // Raising permissions requires PC_ONLY device.setPermission. Use revoke-all and pairing-code on the same channel for mass revocation and registration codes.
  'device.lowerPermission': action({ args: v.strictObject({ deviceId: Id }), result: NoResult, permission: 'change', feature: 'device-manage' }),
  'remote.setPushEnabled': action({ args: v.strictObject({ enabled: v.boolean() }), result: NoResult, permission: 'change', feature: 'device-manage' }),
  // browser-settings mirrors browser-origins list, remove and remove-grant for allowed origins and remembered actions. Exclude allow-blocked.
  // The PC verifies the folder is a known registered project, session workspace or worktree.
  'browser.origins.list': action({ args: v.strictObject({ folder: BrowserFolderArg }), result: BrowserOriginsViewShape, permission: 'change', feature: 'browser-settings' }),
  'browser.origins.remove': action({ args: v.strictObject({ folder: BrowserFolderArg, origin: v.pipe(v.string(), v.minLength(1)) }), result: BrowserOriginsViewShape, permission: 'change', feature: 'browser-settings' }),
  'browser.origins.removeGrant': action({
    args: v.strictObject({ folder: BrowserFolderArg, origin: v.pipe(v.string(), v.minLength(1)), risk: v.picklist(BROWSER_ACTION_RISKS) }),
    result: BrowserOriginsViewShape,
    permission: 'change',
    feature: 'browser-settings',
  }),
  // Only desktop app hosts advertise these actions for full-access devices.
  // Revoking all devices may disconnect this phone before the response. Return pairing code, link and expiry only in the result. Exclude them from state and events.
  'device.revokeAll': action({ args: v.object({ confirmed: Confirmed }), result: NoResult, permission: 'change', feature: 'device-manage' }),
  'remote.pairingCode.create': action({ args: NoArgs, result: v.object({ code: v.string(), link: v.string(), expiresAt: v.string() }), permission: 'change', feature: 'device-manage' }),
  // tailscale-serve requires confirmation to enable or disable because it changes local Tailscale settings. Preserve PC status results.
  'remote.tailscaleServe.get': action({ args: NoArgs, result: TailscaleServeStateShape, permission: 'view', feature: 'tailscale-serve' }),
  'remote.tailscaleServe.set': action({ args: v.object({ on: v.boolean(), port: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535))), force: v.optional(v.boolean()), confirmed: Confirmed }), result: TailscaleServeStateShape, permission: 'change', feature: 'tailscale-serve' }),
  // cli-manage status includes cli installation and read-only lair:// linkHandler status. Changing handlers requires a local OS dialog. install and uninstall return installation status.
  'cli.status': action({
    args: NoArgs,
    result: v.object({ cli: CliInstallStatusShape, linkHandler: v.object({ isDefault: v.boolean(), handlerName: v.optional(v.string()), canSet: v.boolean(), reason: v.optional(openEnum(['dev-run', 'failed', 'unsupported'] as const)) }) }),
    permission: 'view',
    feature: 'cli-manage',
  }),
  'cli.install': action({ args: v.object({ confirmed: Confirmed }), result: CliInstallStatusShape, permission: 'change', feature: 'cli-manage' }),
  'cli.uninstall': action({ args: v.object({ confirmed: Confirmed }), result: CliInstallStatusShape, permission: 'change', feature: 'cli-manage' }),
  // browser-data forwards storage-mode, set-storage-mode, clear-data, history and history-delete via remote:browser with unchanged PC request and result shapes.
  'browser.storage.get': action({ args: NoArgs, result: v.object({ mode: openEnum(BROWSER_STORAGE_MODES) }), permission: 'view', feature: 'browser-data' }),
  'browser.storage.set': action({
    args: v.object({ mode: v.picklist(BROWSER_STORAGE_MODES) }),
    result: v.object({ ok: v.boolean(), reason: v.optional(v.string()) }),
    permission: 'change',
    feature: 'browser-data',
  }),
  // expectedMode captures storage mode at confirmation. Skip deletion on mismatch. cleared reports whether the PC deleted data.
  'browser.data.clear': action({
    args: v.object({ projectKey: Id, expectedMode: v.optional(v.picklist(BROWSER_STORAGE_MODES)), confirmed: Confirmed }),
    result: v.object({ cleared: v.boolean() }),
    permission: 'change',
    feature: 'browser-data',
  }),
  'browser.history.list': action({
    args: v.object({ projectKey: Id, query: v.optional(v.object({ query: v.optional(v.string()), who: v.optional(v.picklist(BROWSER_HISTORY_WHO)), offset: v.optional(v.number()), limit: v.optional(v.number()), id: v.optional(v.string()) })) }),
    result: BrowserHistoryPageShape,
    permission: 'view',
    feature: 'browser-data',
  }),
  'browser.history.delete': action({
    args: v.object({ projectKey: Id, target: v.union([v.object({ ids: v.array(v.string()) }), v.object({ range: v.picklist(BROWSER_HISTORY_RANGES), who: v.picklist(BROWSER_HISTORY_WHO) })]) }),
    result: v.object({ ok: v.boolean(), removed: v.optional(v.number()), reason: v.optional(v.string()) }),
    permission: 'change',
    feature: 'browser-data',
  }),
  // git-config forwards git-settings-install and git-settings-gh-link. Installation opens local guidance. PC plan indicates dialog for existing installs, terminal for commands or page for URLs.
  'git.settings.install': action({
    args: v.object({ tool: v.picklist(['git', 'gh'] as const) }),
    result: v.object({ tool: openEnum(['git', 'gh'] as const), plan: v.object({ kind: openEnum(['dialog', 'terminal', 'page'] as const), installed: v.optional(v.boolean()), command: v.optional(v.string()), url: v.optional(v.string()) }) }),
    permission: 'change',
    feature: 'git-config',
  }),
  'git.settings.ghLink': action({
    args: v.object({ host: Id, undo: v.optional(v.boolean()) }),
    result: v.object({ host: v.string(), credential: v.object({ gh: v.boolean(), backup: v.boolean() }) }),
    permission: 'change',
    feature: 'git-config',
  }),
  // Register custom skills via PC lair-custom-skill-register (skills-manage). pickId selects one folder via pc.pick with purpose custom-skill.
  // scope 'global' covers all projects and Claude and Codex accounts without projectId. Omitted scope defaults to project and requires projectId for compatibility.
  'skills.custom.register': action({
    args: v.object({ scope: v.optional(v.picklist(['global', 'project'] as const)), projectId: v.optional(Id), pickId: Id, engines: v.pipe(v.array(v.picklist(['claude', 'codex'] as const)), v.minLength(1)) }),
    result: LairCustomSkillsViewShape,
    permission: 'change',
    feature: 'skills-manage',
  }),
  // migrate-work mirrors 24 PC migrate-* requests and arguments. Archive, imported summaries and settings assistance are separate.
  // request-gate.ts requires full-access owner devices. Match permission and long to src/shared/request-policy.ts access and long. Classify scan start, resume and cancel as changes despite PC view access because they modify state.
  // Refresh migrate.scanRead and migrate.runRead for progress as on the PC. No additional events.
  'migrate.scanStart': action({ args: NoArgs, result: MigrateWorkScanViewShape, permission: 'change', feature: 'migrate-work' }),
  'migrate.scanRead': action({ args: v.strictObject({ id: Id, offset: MigrateOffsetArg }), result: MigrateWorkScanViewShape, permission: 'view', feature: 'migrate-work' }),
  'migrate.scanContinue': action({ args: v.strictObject({ id: Id }), result: MigrateWorkScanViewShape, permission: 'change', feature: 'migrate-work' }),
  'migrate.scanCancel': action({ args: v.strictObject({ id: Id }), result: MigrateWorkScanViewShape, permission: 'change', feature: 'migrate-work' }),
  'migrate.scanMain': action({ args: v.strictObject({ id: Id, offset: MigrateOffsetArg }), result: MigrateWorkScanMainViewShape, permission: 'view', feature: 'migrate-work' }),
  'migrate.threads': action({
    args: v.strictObject({ id: Id, rowId: Id, offset: v.optional(MigrateOffsetArg) }),
    result: MigrateThreadsViewShape,
    permission: 'view',
    feature: 'migrate-work',
    long: true,
  }),
  'migrate.checkup': action({ args: v.strictObject({ id: Id, rowId: Id }), result: MigrateCheckupViewShape, permission: 'view', feature: 'migrate-work', long: true }),
  'migrate.rule': action({
    args: v.strictObject({ id: Id, rowId: Id, key: Id, offset: v.optional(MigrateOffsetArg) }),
    result: MigrateRuleViewShape,
    permission: 'view',
    feature: 'migrate-work',
    long: true,
  }),
  // Omitted threads selects the latest session only. An empty array registers just the project. Track background run via migrate.runRead.
  'migrate.run': action({
    args: v.strictObject({ id: Id, rows: v.array(v.strictObject({ rowId: Id, threads: v.optional(v.array(v.strictObject({ source: Id, thread: Id }))) })) }),
    result: MigrateWorkRunResultShape,
    permission: 'change',
    feature: 'migrate-work',
  }),
  'migrate.firstWork': action({ args: v.strictObject({ id: Id, rowId: Id }), result: MigrateFirstWorkResultShape, permission: 'change', feature: 'migrate-work' }),
  'migrate.suggestAdd': action({ args: v.strictObject({ folders: v.array(v.string()) }), result: MigrateSuggestAddResultShape, permission: 'change', feature: 'migrate-work' }),
  'migrate.runRead': action({ args: v.strictObject({ runId: Id, offset: MigrateOffsetArg }), result: MigrateRunViewShape, permission: 'view', feature: 'migrate-work' }),
  'migrate.runCancel': action({ args: v.strictObject({ runId: Id }), result: MigrateRunViewShape, permission: 'change', feature: 'migrate-work' }),
  'migrate.history': action({ args: v.strictObject({ offset: MigrateOffsetArg }), result: MigrateHistoryViewShape, permission: 'view', feature: 'migrate-work' }),
  'migrate.undoPreview': action({
    args: v.strictObject({ runId: Id, offset: MigrateOffsetArg }),
    result: MigrateUndoPreviewShape,
    permission: 'view',
    feature: 'migrate-work',
    long: true,
  }),
  'migrate.undoRun': action({ args: v.strictObject({ runId: Id }), result: MigrateUndoResultShape, permission: 'change', feature: 'migrate-work', long: true }),
  'migrate.mcpScan': action({ args: v.strictObject({ id: Id, rowId: Id }), result: MigrateMcpScanViewShape, permission: 'view', feature: 'migrate-work', long: true }),
  'migrate.mcpImport': action({
    args: v.strictObject({ id: Id, rowId: Id, keys: v.array(v.string()) }),
    result: MigrateMcpImportResultShape,
    permission: 'change',
    feature: 'migrate-work',
    long: true,
  }),
  'migrate.rulesScan': action({ args: v.strictObject({ id: Id, rowId: Id }), result: MigrateRulesScanViewShape, permission: 'view', feature: 'migrate-work', long: true }),
  'migrate.rulesPreview': action({
    args: v.strictObject({ id: Id, rowId: Id, key: Id }),
    result: MigrateRulesPreviewViewShape,
    permission: 'view',
    feature: 'migrate-work',
    long: true,
  }),
  // commonEngines specifies engines receiving common rules for user-* candidates.
  'migrate.rulesApply': action({
    args: v.strictObject({ id: Id, rowId: Id, keys: v.array(v.string()), commonEngines: v.optional(v.array(v.picklist(['claude', 'codex'] as const))) }),
    result: MigrateRulesApplyResultShape,
    permission: 'change',
    feature: 'migrate-work',
    long: true,
  }),
  'migrate.memoryScan': action({
    args: v.strictObject({ id: Id, rowId: Id, offset: v.optional(MigrateOffsetArg) }),
    result: MigrateMemoryScanViewShape,
    permission: 'view',
    feature: 'migrate-work',
    long: true,
  }),
  'migrate.memoryPaste': action({
    args: v.strictObject({ app: v.picklist(MEMORY_PASTE_APPS_PHONE), text: v.string(), offset: v.optional(MigrateOffsetArg) }),
    result: MigrateMemoryPasteViewShape,
    permission: 'view',
    feature: 'migrate-work',
  }),
  // source identifies a scanned memory file (row) or pasted text (paste). Resubmit identical text for splitting and key matching.
  'migrate.memoryApply': action({
    args: v.strictObject({
      source: v.union([
        v.strictObject({ kind: v.literal('row'), id: Id, rowId: Id }),
        v.strictObject({ kind: v.literal('paste'), app: v.picklist(MEMORY_PASTE_APPS_PHONE), text: v.string() }),
      ]),
      items: v.array(v.strictObject({
        key: Id, scope: v.picklist(['global', 'project'] as const), projectId: v.optional(Id), text: v.optional(v.string()), confirmSensitive: v.optional(v.boolean()),
      })),
    }),
    result: MigrateMemoryApplyResultShape,
    permission: 'change',
    feature: 'migrate-work',
  }),
  // migrate-archive mirrors seven PC migrate-archive-* requests. Identify input files by pickId from pc.pick with purpose archive. Omit phone paths.
  // Distinguish started and refused for start, resume and delete. Refresh migrate.archive.sources for progress. Deletion is irreversible.
  'migrate.archive.sources': action({ args: v.strictObject({ offset: v.optional(MigrateOffsetArg) }), result: ArchiveSourcesViewShape, permission: 'view', feature: 'migrate-archive' }),
  'migrate.archive.conversations': action({
    args: v.strictObject({ offset: v.optional(MigrateOffsetArg), sourceId: v.optional(Id) }),
    result: ArchiveConversationsViewShape,
    permission: 'view',
    feature: 'migrate-archive',
  }),
  'migrate.archive.read': action({
    args: v.strictObject({ conversationId: v.pipe(v.number(), v.integer(), v.minValue(0)), offset: v.optional(MigrateOffsetArg), from: v.optional(MigrateOffsetArg) }),
    result: ArchiveReadViewShape,
    permission: 'view',
    feature: 'migrate-archive',
  }),
  'migrate.archive.import': action({ args: v.strictObject({ pickId: Id }), result: ArchiveStartResultShape, permission: 'change', feature: 'migrate-archive' }),
  'migrate.archive.resume': action({ args: v.strictObject({ sourceId: Id }), result: ArchiveStartResultShape, permission: 'change', feature: 'migrate-archive' }),
  'migrate.archive.delete': action({ args: v.strictObject({ sourceId: Id }), result: ArchiveStartResultShape, permission: 'change', feature: 'migrate-archive' }),
  'migrate.archive.stop': action({ args: NoArgs, result: ArchiveStopResultShape, permission: 'change', feature: 'migrate-archive' }),
  // import-summary start and decide return PC session snapshots. Return nothing to the phone and refresh importSummary.preview.
  'importSummary.preview': action({ args: v.strictObject({ sessionId: Id }), result: ImportSummaryPreviewShape, permission: 'view', feature: 'import-summary' }),
  'importSummary.start': action({
    args: v.strictObject({
      sessionId: Id, requestId: Id, to: v.picklist(ENGINE_IDS), toAccount: v.optional(Id), summarizer: v.picklist(ENGINE_IDS), summarizerAccount: v.optional(Id),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'import-summary',
  }),
  'importSummary.decide': action({
    args: v.union([
      v.strictObject({ sessionId: Id, compactionId: Id, decision: v.literal('confirm'), to: v.picklist(ENGINE_IDS), toAccount: v.optional(Id) }),
      v.strictObject({ sessionId: Id, compactionId: Id, decision: v.picklist(['cancel', 'discard'] as const) }),
    ]),
    result: NoResult,
    permission: 'change',
    feature: 'import-summary',
  }),
  'importCard.folder': action({ args: v.strictObject({ sessionId: Id }), result: ImportCardFolderShape, permission: 'view', feature: 'import-summary' }),
  // settings-assistant mirrors PC arguments except kind and gateway-supplied by and remoteDevice. The PC validates and rejects requests.
  // Extract only session.id from the open snapshot. Discard snapshots for topic, closure, questionnaire and proposal responses. Refresh via session.patch.
  'settingsAssistant.open': action({ args: v.strictObject({ fromSessionId: v.optional(Id) }), result: v.object({ sessionId: Id }), permission: 'change', feature: 'settings-assistant' }),
  'settingsAssistant.topicStart': action({
    args: v.strictObject({ sessionId: Id, requestId: Id, topic: Id, text: v.string() }),
    result: NoResult,
    permission: 'change',
    feature: 'settings-assistant',
  }),
  'settingsAssistant.topicsClose': action({ args: v.strictObject({ sessionId: Id }), result: NoResult, permission: 'change', feature: 'settings-assistant' }),
  'settingsAssistant.quickSetup': action({
    args: v.union([
      v.strictObject({
        answers: v.strictObject({
          workStyle: v.optional(v.picklist(['review', 'autonomous'] as const)),
          engine: v.optional(v.picklist(ENGINE_IDS)),
          delegationPreset: v.optional(v.picklist(DELEGATION_PRESET_PHONE)),
          remote: v.optional(v.boolean()),
          answerLanguage: v.optional(v.picklist(ANSWER_LANGUAGE_PHONE)),
        }),
      }),
      v.strictObject({ skip: v.literal(true) }),
    ]),
    result: NoResult,
    permission: 'change',
    feature: 'settings-assistant',
  }),
  'settingsProposal.respond': action({
    args: v.strictObject({
      action: v.picklist(['apply', 'decline', 'revert'] as const), sessionId: Id, proposalId: Id,
      items: v.optional(v.array(v.pipe(v.number(), v.integer(), v.minValue(0)))),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'settings-assistant',
  }),
  // Desktop-only app-update-control uses remote:update (action) and remote:update-apply (resolve). Return the phone update state matching settings.get about.update.
  // Downloads wait for completion and use long timeouts. Apply restarts the app and disconnects after replying. Retry blocked operations with resolve from PC error details. update.folder stays local.
  'update.status': action({ args: NoArgs, result: AppUpdateViewShape, permission: 'view', feature: 'app-update-control' }),
  'update.check': action({ args: NoArgs, result: AppUpdateViewShape, permission: 'change', feature: 'app-update-control' }),
  'update.download': action({ args: NoArgs, result: AppUpdateViewShape, permission: 'change', feature: 'app-update-control', long: true }),
  'update.cancel': action({ args: NoArgs, result: AppUpdateViewShape, permission: 'change', feature: 'app-update-control' }),
  'update.auto': action({ args: v.strictObject({ on: v.boolean() }), result: AppUpdateViewShape, permission: 'change', feature: 'app-update-control' }),
  'update.apply': action({
    args: v.strictObject({ resolve: v.optional(v.strictObject({ closeTerminals: v.optional(v.literal(true)), discardUnsaved: v.optional(v.literal(true)), endTemporary: v.optional(v.literal(true)) })) }),
    result: v.object({ restarting: v.boolean() }),
    permission: 'change',
    feature: 'app-update-control',
  }),
  // release-notes tracks viewed versions and post-update display preferences. Server hosts support these backend calls.
  'release.seen': action({ args: v.strictObject({ version: v.pipe(v.string(), v.minLength(1)) }), result: NoResult, permission: 'change', feature: 'release-notes' }),
  'settings.setReleaseNotesAfterUpdate': action({ args: v.strictObject({ enabled: v.boolean() }), result: NoResult, permission: 'change', feature: 'release-notes' }),
  'file.canvas': action({
    args: v.object({ target: FileTargetBase }),
    result: v.object({ canvasId: Id, entry: v.string() }),
    permission: 'view',
    feature: 'canvas',
  }),
  // Saving, sending, diagnostics and logs
  'file.saveToPc': action({
    args: v.object({
      target: FileTargetBase,
      pickId: Id,
      name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    }),
    result: FileExport,
    permission: 'change',
    feature: 'files',
    long: true,
  }),
  'session.export': action({
    args: v.object({ sessionId: Id }),
    result: DownloadInfo,
    permission: 'view',
    feature: 'files',
    long: true,
  }),
  'session.exportToPc': action({
    args: v.object({ sessionId: Id, pickId: Id }),
    result: FileExport,
    permission: 'change',
    feature: 'files',
    long: true,
  }),
  'diagnostics.build': action({
    args: v.object({ sections: v.pipe(v.array(v.picklist(DIAGNOSTICS_SECTIONS)), v.minLength(1)) }),
    result: Diagnostics,
    permission: 'pc-look',
    feature: 'diagnostics',
  }),
  'diagnostics.saveToPc': action({
    args: v.object({ id: Id, pickId: Id }),
    result: FileExport,
    permission: 'change',
    feature: 'diagnostics',
    long: true,
  }),
  'logs.list': action({
    args: NoArgs,
    result: v.array(LogEntry),
    permission: 'pc-look',
    feature: 'logs',
  }),
  'logs.read': action({
    args: v.object({
      name: v.pipe(v.string(), v.minLength(1)),
      fromEnd: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
    }),
    result: v.object({ text: v.string(), size: v.number(), truncated: v.boolean() }),
    permission: 'pc-look',
    feature: 'logs',
  }),
  'logs.download': action({
    args: v.object({ name: v.pipe(v.string(), v.minLength(1)) }),
    result: DownloadInfo,
    permission: 'pc-look',
    feature: 'logs',
  }),
  // Uploads and attachments
  'attach.workspaceFiles': action({
    args: v.object({
      sessionId: Id,
      paths: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(16)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'upload',
  }),
  'attach.pcFiles': action({
    args: v.object({ sessionId: Id, pickId: Id }),
    result: NoResult,
    permission: 'change',
    feature: 'upload',
    long: true,
  }),
  'attach.text': action({
    args: v.object({
      sessionId: Id,
      name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      text: v.pipe(v.string(), v.maxLength(1024 * 1024)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'upload',
  }),
  // Dictation
  'dictation.status': action({
    args: NoArgs,
    result: SpeechStatus,
    permission: 'view',
    feature: 'dictation',
  }),
  'dictation.prepare': action({
    args: NoArgs,
    result: NoResult,
    permission: 'change',
    feature: 'dictation',
  }),
  'dictation.download': action({
    args: NoArgs,
    result: SpeechStatus,
    permission: 'change',
    feature: 'dictation',
  }),
  'dictation.cancelDownload': action({
    args: NoArgs,
    result: SpeechStatus,
    permission: 'change',
    feature: 'dictation',
  }),
  'dictation.delete': action({
    args: v.object({ confirmed: Confirmed }),
    result: SpeechStatus,
    permission: 'change',
    feature: 'dictation',
  }),
  'dictation.setLanguage': action({
    args: v.object({ language: v.picklist(SPEECH_LANGUAGES) }),
    result: SpeechStatus,
    permission: 'change',
    feature: 'dictation',
  }),
  // Notifications
  'device.push': action({
    args: v.object({
      token: v.nullable(v.string()),
      includeTitle: v.boolean(),
      security: v.optional(v.boolean()),
      prefs: v.optional(PushPrefs),
      language: v.optional(v.picklist(PUSH_LANGUAGES)),
    }),
    result: NoResult,
    permission: 'this-phone',
    feature: 'push',
  }),
  'device.pushTest': action({
    args: NoArgs,
    result: v.object({ sent: v.boolean() }),
    permission: 'this-phone',
    feature: 'push',
  }),
  // Engines, login and accounts
  'engines.status': action({
    args: NoArgs,
    result: v.record(v.string(), EngineInfo),
    permission: 'view',
    feature: 'login',
  }),
  'engine.check': action({
    args: v.object({ engine: v.optional(v.picklist(ENGINE_IDS)) }),
    result: NoResult,
    permission: 'view',
    feature: 'login',
  }),
  // engine-versions updates only app-managed installations (source.by app). engine-install is PC-only. Track progress via engines.changed.
  'engine.update': action({
    args: v.object({ engine: v.picklist(ENGINE_IDS), confirmed: Confirmed }),
    result: v.object({ jobId: v.string() }),
    permission: 'change',
    feature: 'engine-versions',
  }),
  'engine.updateCancel': action({
    args: v.object({ engine: v.picklist(ENGINE_IDS), jobId: v.string() }),
    result: NoResult,
    permission: 'change',
    feature: 'engine-versions',
  }),
  'engine.checkLimits': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      account: v.optional(Id),
    }),
    result: NoResult,
    permission: 'view',
    feature: 'login',
  }),
  'login.start': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      accountId: v.optional(Id),
    }),
    result: EngineLoginView,
    permission: 'change',
    feature: 'login',
  }),
  'login.submit': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      accountId: v.optional(Id),
      code: v.pipe(v.string(), v.minLength(1)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'login',
  }),
  'login.cancel': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      accountId: v.optional(Id),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'login',
  }),
  'login.dismiss': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      accountId: v.optional(Id),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'login',
  }),
  'login.logout': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      accountId: v.optional(Id),
      confirmed: Confirmed,
    }),
    result: NoResult,
    permission: 'change',
    feature: 'login',
  }),
  'account.create': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      name: v.pipe(v.string(), v.minLength(1), v.maxLength(40)),
    }),
    result: v.object({ accountId: Id }),
    permission: 'change',
    feature: 'accounts',
  }),
  'account.delete': action({
    // replacement accepts 'default' for engine login, another same-engine account ID or null for no default. Preserve omission. Check accounts-v2 only when supplied.
    args: v.object({ accountId: Id, confirmed: Confirmed, replacement: v.optional(v.nullable(Id)) }),
    result: NoResult,
    permission: 'change',
    feature: 'accounts',
  }),
  // v2 account management additions. Avoid emulating new actions with older operations.
  // For PC account-rename, account 'default' targets the engine login alias.
  'account.rename': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      account: Id,
      name: v.pipe(v.string(), v.minLength(1), v.maxLength(40)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'accounts-v2',
  }),
  // PC set-default-account requires account. Use 'default' for engine login, an ID for an additional account or null for no default.
  'account.setDefault': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      account: v.nullable(Id),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'accounts-v2',
  }),
  // PC engine-login-remove marks removal only in Lair, preserving authentication files, HOME and keychain. If login is the new session default, require replacement excluding 'default'.
  'login.remove': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      replacement: v.optional(v.nullable(v.pipe(Id, v.check(id => id !== 'default', 'replacement-default')))),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'accounts-v2',
  }),
  // PC engine-login-restore clears only the removal flag.
  'login.restore': action({
    args: v.object({ engine: v.picklist(ENGINE_IDS) }),
    result: NoResult,
    permission: 'change',
    feature: 'accounts-v2',
  }),
  // PC engine-path sets the executable override. Only null clears it. An empty string cannot reset it. Check rejected even after successful calls.
  'engine.setPath': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      path: v.nullable(v.string()),
    }),
    result: EngineSetPathResult,
    permission: 'change',
    feature: 'engine-path',
    long: true,
  }),
  // Terminal
  'terminal.shells': action({
    args: NoArgs,
    result: v.object({ shells: v.array(TerminalShell), defaultId: v.string() }),
    permission: 'view',
    feature: 'terminal',
  }),
  'terminal.list': action({
    args: NoArgs,
    result: readList(TerminalInfo),
    permission: 'view',
    feature: 'terminal',
  }),
  'terminal.open': action({
    args: v.union([
      v.object({
        kind: v.literal('shell'),
        shellId: v.optional(v.string()),
        cwd: v.optional(v.pipe(v.string(), v.minLength(1))),
        pickId: v.optional(Id),
      }),
      v.object({
        kind: v.literal('engine'),
        sessionId: Id,
      }),
    ]),
    result: v.object({ terminalId: Id, resumed: v.optional(v.boolean()) }),
    permission: 'change',
    feature: 'terminal',
  }),
  'terminal.close': action({
    args: v.object({
      terminalId: Id,
      confirmed: Confirmed,
      resolve: BlockerResolve,
    }),
    result: NoResult,
    permission: 'change',
    feature: 'terminal',
  }),
  // Projects
  // With project-folders, include broad only after user consent to broad scope. The PC treats broad as including trust.
  'project.add': action({
    args: v.union([
      v.object({ path: v.pipe(v.string(), v.minLength(1)), trust: v.optional(v.literal(true)), broad: v.optional(v.literal(true)) }),
      v.object({ pickId: Id, trust: v.optional(v.literal(true)), broad: v.optional(v.literal(true)) }),
    ]),
    result: v.object({ projectId: Id }),
    permission: 'change',
    feature: 'projects',
  }),
  'project.remove': action({
    args: v.object({ projectId: Id, confirmed: Confirmed, resolve: BlockerResolve }),
    result: NoResult,
    permission: 'change',
    feature: 'projects',
  }),
  // File tree, editor, search and scripts
  'tree.list': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.string(),
    }),
    result: v.object({ entries: v.array(ProjectFileEntry), dropped: v.optional(v.boolean()) }),
    permission: 'view',
    feature: 'editor',
  }),
  'file.readText': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
    }),
    result: ProjectTextView,
    permission: 'view',
    feature: 'editor',
  }),
  'file.writeText': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
      text: v.string(),
      version: v.string(),
    }),
    result: v.object({ conflict: v.boolean(), version: v.optional(v.string()) }),
    permission: 'change',
    feature: 'editor',
  }),
  'project.search': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      query: v.pipe(v.string(), v.minLength(1)),
      caseSensitive: v.optional(v.boolean()),
      regex: v.optional(v.boolean()),
      // project-search-filters preserves comma-separated PC input for parsing on the PC.
      include: v.optional(v.string()),
      exclude: v.optional(v.string()),
    }),
    result: v.object({
      hits: v.array(ProjectSearchHit),
      total: v.optional(v.number()),
      cut: v.optional(v.boolean()),
      ms: v.optional(v.number()),
      // project-search-filters indicates PC restrictions for broad folders such as 'broad'. Map unknown values to unrecognized.
      disabled: v.optional(openEnum(PROJECT_FILES_DISABLED)),
    }),
    permission: 'view',
    feature: 'editor',
  }),
  // File actions use the same absolute workspace folder as file.readText and PC lair:project-files folder checks.
  // Rename within the same parent (file-rename). from and to are folder-relative. The PC checks conflicts and missing files.
  'file.rename': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)), from: v.pipe(v.string(), v.minLength(1)), to: v.pipe(v.string(), v.minLength(1)) }),
    result: FileRenameResult,
    permission: 'change',
    feature: 'file-rename',
  }),
  // file-trash requires confirmed because reversal is difficult. The PC prepares approval data and the main process revalidates it immediately before moving.
  // Server hosts without Electron lack trash support and omit this feature.
  'file.trash': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)), path: v.pipe(v.string(), v.minLength(1)), confirmed: Confirmed }),
    result: FileTrashResult,
    permission: 'change',
    feature: 'file-trash',
  }),
  // project-replace preview performs no writes. Apply only previewed per-file version and match targets. The PC skips files changed in the interim.
  'project.replacePreview': action({
    args: ProjectReplacePreviewArgs,
    result: ProjectReplacePreviewResult,
    permission: 'view',
    feature: 'project-replace',
  }),
  'project.replaceApply': action({
    args: ProjectReplaceApplyArgs,
    result: ProjectReplaceApplyResult,
    permission: 'change',
    feature: 'project-replace',
  }),
  // document-view routes documents, tables, large text and original project sources to PC source-view document. The PC checks remote viewing settings and audits external workspace files.
  // expectSource identifies the version at evidence extraction. A mismatch returns ok false with reason 'changed'.
  'file.document': action({
    args: v.object({ target: DocTargetShape, view: DocViewSpecShape, expectSource: v.optional(v.string()) }),
    result: DocumentViewResult,
    permission: 'view',
    feature: 'document-view',
  }),
  // Installed PC editors (host-editor). Preserve PC display fields id, name and line.
  'host.editors': action({
    args: NoArgs,
    result: v.object({ editors: v.array(HostEditor) }),
    permission: 'view',
    feature: 'host-editor',
  }),
  // host-resource-summary samples system-resources once per call. Use PC status bar GPU selection, rounding and missing-value handling for integer percentages.
  // No periodic sampling. at gives sample time in ms. Return null for first CPU samples, unreadable GPUs or unknown usage, and unreadable disks.
  'host.resources': action({
    args: NoArgs,
    result: v.object({ at: v.number(), cpuPercent: v.nullable(v.number()), memoryPercent: v.number(), gpuPercent: v.nullable(v.number()), diskPercent: v.nullable(v.number()) }),
    permission: 'view',
    feature: 'host-resource-summary',
  }),
  // host-editor opens files on the PC using a host.editors ID. 'reveal' displays the file in Finder or Explorer.
  // Reject 'choose' because it requires a PC dialog. Empty path selects the folder. source resolves folder and path via files for tree paths, path for absolute paths or changes by default.
  'file.openOnPc': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.string(),
      editor: Id,
      source: v.optional(v.picklist(OPEN_ON_PC_SOURCES)),
      line: v.optional(v.pipe(v.number(), v.integer())),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'host-editor',
  }),
  'project.quickOpen': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      query: v.string(),
    }),
    result: v.object({ files: v.array(v.string()), total: v.optional(v.number()), cut: v.optional(v.boolean()) }),
    permission: 'view',
    feature: 'editor',
  }),
  'project.exists': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      paths: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1), v.maxLength(20)),
    }),
    result: v.object({ existing: v.array(v.string()) }),
    permission: 'view',
    feature: 'editor',
  }),
  'project.scripts': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)) }),
    result: v.object({
      packageManager: v.optional(v.picklist(PACKAGE_MANAGERS)),
      items: v.array(ProjectScript),
      problems: v.array(v.string()),
    }),
    permission: 'view',
    feature: 'scripts',
  }),
  'project.runScript': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      name: v.pipe(v.string(), v.minLength(1)),
    }),
    result: v.object({ terminalId: Id }),
    permission: 'change',
    feature: 'scripts',
  }),
  // Git changes
  'git.list': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)) }),
    result: ChangesList,
    permission: 'view',
    feature: 'git',
  }),
  'git.read': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
      group: v.picklist(CHANGE_GROUPS),
    }),
    result: ChangeView,
    permission: 'view',
    feature: 'git',
  }),
  'git.writeIndex': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
      text: v.string(),
      version: v.string(),
    }),
    result: v.object({
      conflict: v.boolean(),
      indexVersion: v.optional(v.string()),
      fileVersion: v.optional(v.string()),
    }),
    permission: 'change',
    feature: 'git',
  }),
  'git.writeFile': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
      text: v.string(),
      version: v.string(),
    }),
    result: v.object({
      conflict: v.boolean(),
      indexVersion: v.optional(v.string()),
      fileVersion: v.optional(v.string()),
    }),
    permission: 'change',
    feature: 'git',
  }),
  'git.stage': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'git',
  }),
  'git.unstage': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'git',
  }),
  'git.stageAll': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)) }),
    result: NoResult,
    permission: 'change',
    feature: 'git',
  }),
  'git.unstageAll': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)) }),
    result: NoResult,
    permission: 'change',
    feature: 'git',
  }),
  'git.revert': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      path: v.pipe(v.string(), v.minLength(1)),
      confirmed: Confirmed,
    }),
    result: NoResult,
    permission: 'change',
    feature: 'git',
  }),
  'git.commit': action({
    args: v.object({
      folder: v.pipe(v.string(), v.minLength(1)),
      message: v.pipe(v.string(), v.minLength(1)),
    }),
    result: v.union([
      v.object({ committed: v.object({ hash: v.string(), summary: v.string() }) }),
      v.object({ failed: v.object({
        reason: v.string(),
        output: v.string(),
        terminalCommand: v.optional(v.string()),
      }) }),
    ]),
    permission: 'change',
    feature: 'git',
  }),
  'git.push': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)) }),
    result: v.union([
      v.object({ pushed: v.object({ remote: v.string(), branch: v.string(), upstreamSet: v.boolean() }) }),
      v.object({ failed: v.object({
        reason: v.string(),
        output: v.string(),
        terminalCommand: v.optional(v.string()),
      }) }),
    ]),
    permission: 'change',
    feature: 'git',
  }),
  'git.runInTerminal': action({
    args: v.object({ folder: v.pipe(v.string(), v.minLength(1)) }),
    result: v.object({ terminalId: Id }),
    permission: 'change',
    feature: 'git',
  }),
  // Git actions share git.list folder arguments and PC validation. phone-git.ts forwards existing backend requests.
  // git-branches lists and switches branches via PC branch-view and branch-change. Switching needs no confirmation as on desktop. Exclude creation and renaming.
  'git.branches': action({ args: v.object({ folder: GitFolder }), result: GitBranchResult, permission: 'view', feature: 'git-branches' }),
  'git.switchBranch': action({ args: v.object({ folder: GitFolder, name: v.pipe(v.string(), v.minLength(1)) }), result: GitBranchResult, permission: 'change', feature: 'git-branches' }),
  // git-sync forwards PC lair:changes fetch and pull. Require confirmed after the pull dialog. The PC verifies expect.
  'git.fetch': action({ args: v.object({ folder: GitFolder }), result: GitFetchResult, permission: 'change', feature: 'git-sync' }),
  'git.pull': action({ args: GitPullArgs, result: GitPullResult, permission: 'change', feature: 'git-sync' }),
  // git-history uses PC lair:changes list-history, read-commit and read-commit-file. The phone computes graph coordinates.
  'git.history': action({ args: GitHistoryArgs, result: GitHistoryList, permission: 'view', feature: 'git-history' }),
  'git.commitDetail': action({ args: v.object({ folder: GitFolder, oid: GitOid, parent: v.optional(GitOid) }), result: GitCommitDetail, permission: 'view', feature: 'git-history' }),
  'git.commitFile': action({
    args: v.object({ folder: GitFolder, oid: GitOid, path: v.pipe(v.string(), v.minLength(1)), oldPath: v.optional(v.string()), parent: v.optional(GitOid) }),
    result: GitCommitFileResult,
    permission: 'view',
    feature: 'git-history',
  }),
  // git-worktrees merges and cleans via PC worktree-merge-view and worktree-merge. Send preview head unchanged as expectHead for PC verification.
  // Exclude isolated copies (copy-view and copy-change). Route worktrees.list to PC worktree-list, matching history.list-worktrees and excluding temporary sessions.
  'worktrees.list': action({
    args: v.object({ worktreeId: v.optional(Id), query: v.optional(v.pipe(v.string(), v.maxLength(200))), offset: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))) }),
    result: WorktreeListShape,
    permission: 'view',
    feature: 'git-worktrees',
  }),
  'worktree.mergePreview': action({ args: v.object({ worktreeId: Id }), result: WorktreeMergePreviewShape, permission: 'view', feature: 'git-worktrees' }),
  'worktree.merge': action({
    args: v.object({ worktreeId: Id, method: v.picklist(WORKTREE_MERGE_METHODS), message: v.string(), expectHead: GitOid, confirmed: Confirmed }),
    result: WorktreeMergeResultShape,
    permission: 'change',
    feature: 'git-worktrees',
  }),
  'worktree.cleanPreview': action({ args: v.object({ worktreeId: Id }), result: WorktreeCleanPreviewShape, permission: 'view', feature: 'git-worktrees' }),
  'worktree.clean': action({
    args: v.object({ worktreeId: Id, discard: v.boolean(), deleteBranch: v.boolean(), confirmed: Confirmed }),
    result: WorktreeMergeResultShape,
    permission: 'change',
    feature: 'git-worktrees',
  }),
  // github-read uses PC lair:changes read-issues, read-issue, read-github and read-check-log. Omit seen history and PR creation. Keep GitHub login information on the PC.
  'github.issues': action({ args: v.object({ folder: GitFolder, search: v.optional(v.pipe(v.string(), v.maxLength(200))) }), result: GithubIssuesResultShape, permission: 'view', feature: 'github-read' }),
  'github.issue': action({ args: v.object({ folder: GitFolder, number: v.pipe(v.number(), v.integer(), v.minValue(1)) }), result: GithubIssueResultShape, permission: 'view', feature: 'github-read' }),
  'github.prs': action({ args: v.object({ folder: GitFolder, refresh: v.optional(v.boolean()) }), result: GithubReadResultShape, permission: 'view', feature: 'github-read' }),
  'github.checkLog': action({
    args: v.object({ folder: GitFolder, number: v.pipe(v.number(), v.integer(), v.minValue(1)), runId: v.string(), jobId: v.string() }),
    result: GithubCheckLogShape,
    permission: 'view',
    feature: 'github-read',
  }),
  // Rules, common rules, memory and app instructions
  'rules.read': action({
    args: v.object({ sessionId: Id, turnId: Id, path: v.pipe(v.string(), v.minLength(1)) }),
    result: RuleFileView,
    permission: 'view',
    feature: 'rules',
  }),
  'rules.write': action({
    args: v.object({
      sessionId: Id,
      turnId: Id,
      path: v.pipe(v.string(), v.minLength(1)),
      version: v.string(),
      text: v.string(),
    }),
    result: RuleFileSave,
    permission: 'change',
    feature: 'rules',
  }),
  'projectRules.list': action({
    args: v.object({ projectId: Id }),
    result: v.object({ files: v.array(ProjectRuleItem) }),
    permission: 'view',
    feature: 'rules',
  }),
  'projectRules.read': action({
    args: v.object({
      projectId: Id,
      name: v.picklist(PROJECT_RULE_NAMES),
    }),
    result: RuleFileView,
    permission: 'view',
    feature: 'rules',
  }),
  'projectRules.write': action({
    args: v.object({
      projectId: Id,
      name: v.picklist(PROJECT_RULE_NAMES),
      version: v.string(),
      text: v.string(),
    }),
    result: RuleFileSave,
    permission: 'change',
    feature: 'rules',
  }),
  'commonRules.read': action({
    // Send these three fields only with ai-instructions. engine requests its preview. Scope via sessionId for an existing session or newChat for new session settings.
    // Inaccessible sessions return not-found. Older PCs discard unknown fields and omit preview.
    args: v.optional(v.object({
      engine: v.optional(v.picklist(ENGINE_IDS)),
      sessionId: v.optional(Id),
      newChat: v.optional(NewChatPreview),
    })),
    result: CommonRulesView,
    permission: 'view',
    feature: 'common-rules',
  }),
  'commonRules.save': action({
    args: v.object({
      scope: v.picklist(RULE_SCOPES),
      text: v.string(),
      engines: v.pipe(v.array(v.picklist(ENGINE_IDS)), v.minLength(1)),
      consent: v.optional(v.array(v.string())),
      // Send revision whenever available regardless of version. v2 PCs preserve rules-revision-required for omission and rules-conflict for mismatches. v1 PCs discard the field.
      expectedRevision: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
    }),
    result: CommonRulesView,
    permission: 'change',
    feature: 'common-rules',
  }),
  /**
   * Save AI instructions (ai-instructions) via the PC settings path. Send exactly one of blocks, link or file.
   * blocks replaces the ordered scope list. engines defaults to all and enabled to true. link connects a user-scope global file. Empty path disconnects it.
   * file creates (null version), edits (read version and text) or cleans up (keep and blockIndex without text). Workspace files support cleanup only.
   * Base edits on preview.sources fileText when available. Disabling remote access outside the workspace blocks user-scope file edits.
   * expectedRevision must match the scope view revision or the PC returns rules-conflict.
   */
  'commonRules.update': action({
    args: v.pipe(v.object({
      scope: v.picklist(RULE_SCOPES),
      blocks: v.optional(v.array(v.object({
        title: v.optional(v.pipe(v.string(), v.maxLength(COMMON_RULE_TITLE_MAX))),
        text: v.string(),
        engines: v.optional(v.array(v.picklist(ENGINE_IDS))),
        enabled: v.optional(v.boolean()),
        projectId: v.optional(RuleProjectId),
      }))),
      link: v.optional(v.object({ engines: v.pipe(v.array(v.picklist(ENGINE_IDS)), v.minLength(1)), path: v.pipe(v.string(), v.regex(/^$|\.md$/i)) })),
      file: v.optional(v.object({
        engine: v.picklist(ENGINE_IDS),
        account: v.optional(v.string()),
        path: v.pipe(v.string(), v.minLength(1)),
        realPath: v.optional(v.string()),
        projectId: v.optional(v.string()),
        version: v.nullable(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))),
        text: v.optional(v.string()),
        keep: v.optional(v.picklist(COMMON_RULE_FILE_KEEPS)),
        blockIndex: v.optional(RuleCount),
      })),
      expectedRevision: RuleCount,
    }), v.check(args => [args.blocks, args.link, args.file].filter(item => item !== undefined).length === 1),
    v.check(args => args.link === undefined || args.scope === 'user'),
    // Cleanup requires the read version and block index. Editing requires user scope and new text. Ignore text when keep is present.
    v.check(({ scope, file }) => file === undefined || (file.keep !== undefined ? file.version !== null && file.blockIndex !== undefined
      : scope === 'user' && file.text !== undefined && file.text.length <= COMMON_RULE_FILE_TEXT_MAX))),
    result: CommonRulesView,
    permission: 'change',
    feature: 'ai-instructions',
  }),
  'memory.list': action({
    args: v.object({ sessionId: Id, turnId: Id }),
    result: v.object({ folder: MemoryFolderView }),
    permission: 'view',
    feature: 'memory',
  }),
  'memory.read': action({
    args: v.object({ sessionId: Id, turnId: Id, name: v.pipe(v.string(), v.minLength(1)) }),
    result: v.object({ view: RuleFileView }),
    permission: 'view',
    feature: 'memory',
  }),
  'memory.write': action({
    args: v.object({
      sessionId: Id,
      turnId: Id,
      name: v.pipe(v.string(), v.minLength(1)),
      version: v.string(),
      text: v.string(),
    }),
    result: v.union([
      v.object({ save: RuleFileSave }),
      v.object({ conflict: RuleFileView }),
    ]),
    permission: 'change',
    feature: 'memory',
  }),
  'memory.forget': action({
    args: v.object({
      sessionId: Id,
      turnId: Id,
      name: v.pipe(v.string(), v.minLength(1)),
      version: v.string(),
      confirmed: Confirmed,
    }),
    result: v.union([
      v.object({ forgot: v.object({ name: v.string(), indexLines: v.number() }) }),
      v.object({ conflict: RuleFileView }),
    ]),
    permission: 'change',
    feature: 'memory',
  }),
  'appInstructions.read': action({
    args: NoArgs,
    result: v.object({ version: v.string(), chars: v.number(), text: v.string() }),
    permission: 'view',
    feature: 'rules',
  }),
  // Settings
  'settings.get': action({
    args: NoArgs,
    result: Settings,
    permission: 'view',
    feature: 'settings',
  }),
  'settings.setWorkspace': action({
    args: v.union([
      v.object({ path: v.pipe(v.string(), v.minLength(1)), confirmed: Confirmed }),
      v.object({ pickId: Id, confirmed: Confirmed }),
    ]),
    result: v.object({ restartRequired: v.boolean() }),
    permission: 'change',
    feature: 'settings',
  }),
  'settings.setNewChatDefault': action({
    args: v.object({
      engine: v.picklist(ENGINE_IDS),
      model: v.pipe(v.string(), v.minLength(1)),
      account: v.optional(v.nullable(Id)),
      /** Require execution-settings. Default effort for new sessions on this engine. null selects engine defaults. */
      effort: v.optional(v.nullable(Effort)),
      /** New session speed for this engine from model or account speeds IDs. null restores default speed. Omission retains the current speed only if supported. */
      speed: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(40)))),
      scheduleDefault: v.optional(v.nullable(ScheduleDefaultShape)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'settings',
  }),
  'settings.setApprovalMode': action({
    // Apply to all PC sessions. Require a confirmation dialog and confirmed for full.
    args: v.object({
      approval: v.picklist(APPROVAL_MODES),
      confirmed: v.optional(Confirmed),
      /** Require approval-apply-all. Clear per-session overrides only when approval is full. Omit when recording consent alone. */
      applyAll: v.optional(v.literal(true)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'execution-settings',
  }),
  'settings.setApprovalConsent': action({
    // Toggle app action consent (approval-consent). Require confirmation and send confirmed only for on:true. Disabling needs no confirmation and changes a full new-session default to ask.
    args: v.object({ on: v.boolean(), confirmed: v.optional(Confirmed) }),
    result: NoResult,
    permission: 'change',
    feature: 'approval-consent',
  }),
  'settings.setAnswerLanguage': action({
    args: v.object({ language: v.picklist(ANSWER_LANGUAGE_SETTINGS) }),
    result: NoResult,
    permission: 'change',
    feature: 'answer-language',
  }),
  'settings.setAutoCompact': action({
    args: v.object({ percent: v.nullable(v.picklist(AUTO_COMPACT_VALUES)) }),
    result: NoResult,
    permission: 'change',
    feature: 'settings',
  }),
  'settings.setClaudeUserMcp': action({
    args: v.object({ enabled: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'mcp',
  }),
  'settings.setDelegation': action({
    args: v.object({
      enabled: v.boolean(),
      engine: v.optional(v.picklist(ENGINE_IDS)),
      model: v.optional(v.pipe(v.string(), v.minLength(1))),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'delegation',
  }),
  'settings.setPcNotifications': action({
    args: v.object({ os: v.boolean() }),
    result: v.object({ problem: v.optional(v.string()) }),
    permission: 'change',
    feature: 'settings',
  }),
  'settings.setScreen': action({
    args: v.object({
      terminal: v.optional(ScreenTerminalArgs),
      sidebarMode: v.optional(v.picklist(SIDEBAR_MODES)),
    }),
    result: NoResult,
    permission: 'change',
    feature: 'screen-settings',
  }),
  // Backup, restore, import and restart
  'backup.create': action({
    args: v.object({ pickId: Id }),
    result: RecordsBackup,
    permission: 'change',
    feature: 'backup',
    long: true,
  }),
  'restore.start': action({
    args: v.object({ pickId: Id, confirmed: Confirmed, resolve: BlockerResolve }),
    result: v.object({ restarting: v.literal(true) }),
    permission: 'change',
    feature: 'restore',
  }),
  'import.preview': action({
    args: v.object({
      pickId: Id,
      uploadsPickId: v.optional(Id),
    }),
    result: LairImportPreview,
    permission: 'change',
    feature: 'import',
  }),
  'import.run': action({
    args: v.object({
      pickId: Id,
      uploadsPickId: v.optional(Id),
      confirmed: Confirmed,
    }),
    result: LairImportResult,
    permission: 'change',
    feature: 'import',
    long: true,
  }),
  'app.restart': action({
    args: v.object({ confirmed: Confirmed, resolve: BlockerResolve }),
    result: v.object({ restarting: v.literal(true) }),
    permission: 'change',
    feature: 'restart',
  }),
  'app.lastRestore': action({
    args: NoArgs,
    result: v.optional(v.object({ ok: v.boolean(), message: v.string(), messageI18n: v.optional(WireTextShape), at: IsoTime })),
    permission: 'view',
    feature: 'restore',
  }),
  // Rewind and branching (rewind). The envelope id becomes backend requestId. Repeated IDs return only the same operation's status.
  'restore.plan': action({
    args: v.object({ sessionId: Id, turnId: v.optional(Id), opId: v.optional(Id) }),
    /** More than 5,000 changed files returns ok false and a reason without items. */
    result: v.object({
      ok: v.boolean(),
      reason: v.optional(v.string()),
      kind: openEnum(RESTORE_KINDS),
      turnId: v.optional(Id),
      opId: v.optional(Id),
      title: v.string(),
      hash: v.string(),
      items: v.array(v.object({
        path: v.string(),
        group: openEnum(RESTORE_GROUPS),
        wouldDo: v.optional(openEnum(['write', 'trash'] as const)),
        reason: v.optional(openEnum(RESTORE_PROTECT_REASONS)),
        note: v.optional(v.string()),
        sessionTitle: v.optional(v.string()),
      })),
      otherSessions: v.array(v.object({ sessionId: v.optional(Id), title: v.string() })),
    }),
    permission: 'change',
    feature: 'rewind',
  }),
  'restore.run': action({
    args: v.object({
      sessionId: Id,
      turnId: Id,
      planHash: v.string(),
      overwrite: v.array(v.string()),
      confirmed: Confirmed,
      /** True for the first step of restoring files then branching. The PC rejects protected-only files unless overwrite is selected. */
      forBranch: v.optional(v.literal(true)),
    }),
    result: RestoreRunResult(),
    permission: 'change',
    feature: 'rewind',
  }),
  'restore.undo': action({
    args: v.object({ sessionId: Id, opId: Id, planHash: v.string(), overwrite: v.array(v.string()), confirmed: Confirmed }),
    result: RestoreRunResult(),
    permission: 'change',
    feature: 'rewind',
  }),
  'branch.create': action({
    args: v.pipe(v.object({
      sessionId: Id,
      atTurnId: Id,
      /** For both steps, use opId returned by restore.run. The PC requires that operation to be done. */
      startOp: v.optional(Id),
      /** Acknowledge skipped items in startOp before branching. Otherwise return confirm-required. */
      acceptSkipped: v.optional(v.literal(true)),
      /**
       * Edit and send (branch-edit-send) creates an edit branch with the edited first request. Run check, then restore.run and startOp if restoring files too, then create with send.
       * text and extra default to the original message and steers. attachmentIds selects retained attachments and defaults to all.
       * check validates attachment copying and inputs that cannot be resent before file restoration. It creates nothing.
       * allowMissing confirms sending without unavailable inputs. Otherwise such inputs trigger confirm-required.
       */
      send: v.optional(v.object({
        text: v.optional(v.string()),
        extra: v.optional(v.string()),
        attachmentIds: v.optional(v.array(Id)),
        allowMissing: v.optional(v.literal(true)),
        check: v.optional(v.literal(true)),
      })),
      /**
       * branch-whole-copy duplicates the entire session through atTurnId as in the PC session menu, leaving files unchanged.
       * Send the last completed turn ID as atTurnId only when PC hello advertises branch-whole-copy. Older PCs ignore whole and create a normal rewind branch.
       * Reject combinations with send, startOp or acceptSkipped.
       */
      whole: v.optional(v.literal(true)),
    }), v.check((input) => input.whole === undefined || (input.send === undefined && input.startOp === undefined && input.acceptSkipped === undefined))),
    /** check returns the original sessionId and checked:true without branching. Creation returns the new ID, firstError for first-send failure (branch.first.error) and missing for omitted input names (branch.missing). */
    result: v.object({ sessionId: Id, checked: v.optional(v.literal(true)), firstError: v.optional(v.string()), missing: v.optional(v.array(v.string())) }),
    permission: 'change',
    feature: 'rewind',
  }),
  // Document evidence and project materials (documents). Show stored excerpts only. Original document viewing is separate.
  // Return the list before background reads. Refresh sources.list every few seconds while any read.state is queued or reading. Stop when all finish.
  'sources.list': action({
    args: v.object({ projectId: Id }),
    result: ProjectSourceListView,
    permission: 'view',
    feature: 'documents',
  }),
  'sources.evidence': action({
    args: v.object({ sessionId: Id, turnId: Id, s: v.pipe(v.number(), v.integer(), v.minValue(1)), c: v.pipe(v.number(), v.integer(), v.minValue(1)) }),
    result: EvidenceOpenView,
    permission: 'view',
    feature: 'documents',
  }),
  /** Project-relative path. Absolute paths and .. return 400. Resolving outside the project returns 409. Return the updated list. */
  'sources.add': action({
    args: v.object({ projectId: Id, path: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)) }),
    result: ProjectSourceListView,
    permission: 'change',
    feature: 'documents',
  }),
  'sources.reread': action({
    args: v.object({ projectId: Id, sourceId: Id }),
    result: ProjectSourceListView,
    permission: 'change',
    feature: 'documents',
  }),
  /** Remove only app-managed copies and read results. Preserve originals. Re-adding restores the item. No confirmation required. */
  'sources.remove': action({
    args: v.object({ projectId: Id, sourceId: Id }),
    result: ProjectSourceListView,
    permission: 'change',
    feature: 'documents',
  }),
  /** Applies from the next request onward. */
  'session.setSources': action({
    args: v.object({ sessionId: Id, off: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'documents',
  }),
  // Cited web search (web-sources). null web defaults to enabled without scope restrictions. Propagate PC site list errors and engine scope rejections unchanged.
  'session.setWeb': action({
    args: v.object({ sessionId: Id, web: v.nullable(SessionWebInput) }),
    result: NoResult,
    permission: 'change',
    feature: 'web-sources',
  }),
  // commonRules.save requires the scope revision as expectedRevision. v2 preserves localized rules-conflict and rules-revision-required errors for changed or missing revisions. v1 mapped them to rejected. Refresh before retrying.
  // common-memory is separate from memory.*. PC rejections such as stale, limit and sensitive return ok false within successful calls.
  // For sensitive, ask again and resend with confirmSensitive: true. On settings commonMemoryStamp changes, refresh the memory panel and open session's commonMemory.candidates.
  'commonMemory.list': action({
    args: v.object({ sessionId: v.optional(Id) }),
    result: v.union([CommonMemoryListResult, CommonMemoryFailed]),
    permission: 'view',
    feature: 'common-memory',
  }),
  /** Newest first. limit defaults to 100 and caps at 500. */
  'commonMemory.log': action({
    args: v.object({ limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(500))) }),
    result: v.union([v.object({ ok: v.literal(true), kind: v.literal('list-log'), entries: v.array(CommonMemoryLogItem) }), CommonMemoryFailed]),
    permission: 'view',
    feature: 'common-memory',
  }),
  'commonMemory.candidates': action({
    args: v.object({ sessionId: Id }),
    result: v.union([v.object({ ok: v.literal(true), kind: v.literal('list-candidates'), items: v.array(MemoryCandidateStateView) }), CommonMemoryFailed]),
    permission: 'view',
    feature: 'common-memory',
  }),
  /** Check revision text or deleted before undo. The PC retains entries but omits text for memories owned by inaccessible sessions. Missing text alone cannot establish deletion. */
  'commonMemory.revisions': action({
    args: v.object({ items: v.pipe(v.array(v.object({ id: Id, rev: v.pipe(v.number(), v.integer(), v.minValue(1)) })), v.maxLength(500)) }),
    result: v.union([v.object({ ok: v.literal(true), kind: v.literal('read-revisions'),
      items: v.array(v.object({ id: Id, rev: v.number(), scope: v.optional(openEnum(MEMORY_SCOPES)), text: v.optional(v.string()), expiresAt: v.optional(IsoTime), deleted: v.optional(v.literal(true)) })) }), CommonMemoryFailed]),
    permission: 'view',
    feature: 'common-memory',
  }),
  'commonMemory.add': action({
    args: v.object({ scope: v.picklist(MEMORY_SCOPES), projectId: v.optional(Id), sessionId: v.optional(Id), text: v.pipe(v.string(), v.minLength(1), v.maxLength(20000)), confirmSensitive: v.optional(v.boolean()), expiresAt: v.optional(v.nullable(IsoTime)) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  'commonMemory.edit': action({
    args: v.object({ id: Id, rev: v.pipe(v.number(), v.integer(), v.minValue(1)), text: v.pipe(v.string(), v.minLength(1), v.maxLength(20000)), confirmSensitive: v.optional(v.boolean()), expiresAt: v.optional(v.nullable(IsoTime)) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  /** Expire now by advancing the revision without deleting. Apply edit revision checks and hidden-session restrictions. */
  'commonMemory.expire': action({
    args: v.object({ id: Id, rev: v.pipe(v.number(), v.integer(), v.minValue(1)) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory-expiry',
  }),
  'commonMemory.move': action({
    args: v.object({ id: Id, rev: v.pipe(v.number(), v.integer(), v.minValue(1)), scope: v.picklist(MEMORY_SCOPES), projectId: v.optional(Id), sessionId: v.optional(Id) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  /** Only deletion requires confirmation. Omit confirmed when forwarding to the PC. */
  'commonMemory.delete': action({
    args: v.object({ id: Id, rev: v.pipe(v.number(), v.integer(), v.minValue(1)), confirmed: Confirmed }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  'commonMemory.setAutoSave': action({
    args: v.object({ on: v.boolean() }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  /** Require scope. For project, the PC uses the candidate's project ID. Omitted text preserves candidate text. */
  'commonMemory.candidateSave': action({
    args: v.object({ sessionId: Id, turnId: Id, key: v.pipe(v.string(), v.minLength(1)), scope: v.picklist(MEMORY_SCOPES), text: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(20000))),
      confirmSensitive: v.optional(v.boolean()), expiresAt: v.optional(v.nullable(IsoTime)) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  'commonMemory.candidateDismiss': action({
    args: v.object({ sessionId: Id, turnId: Id, key: v.pipe(v.string(), v.minLength(1)) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  /** Undo only automatically saved candidates. Intervening memory changes return stale with current memory. */
  'commonMemory.candidateUndo': action({
    args: v.object({ sessionId: Id, turnId: Id, key: v.pipe(v.string(), v.minLength(1)) }),
    result: v.union([CommonMemoryChangedResult, CommonMemoryFailed]),
    permission: 'change',
    feature: 'common-memory',
  }),
  /** Applies from the next request onward. The PC rejects temporary chats. */
  'session.setMemory': action({
    args: v.object({ sessionId: Id, off: v.boolean() }),
    result: NoResult,
    permission: 'change',
    feature: 'common-memory',
  }),
} as const;

export type ActionName = keyof typeof ACTIONS;
export type ActionArgs<N extends ActionName> = v.InferInput<(typeof ACTIONS)[N]['args']>;
export type ActionResult<N extends ActionName> = v.InferOutput<(typeof ACTIONS)[N]['result']>;

// ---------------------------------------------------------------------------
// Events and outgoing phone WebSocket messages
// ---------------------------------------------------------------------------

/** Common event header. Parse remaining fields via EVENTS[type]. Discard unknown types. */
export const EventHead = v.looseObject({
  type: v.string(),
  epoch: v.optional(v.string()),
  seq: v.optional(v.number()),
});

export const EVENTS = {
  'notes.changed': NoteChangeShape,
  'boards.changed': BoardChangeShape,

  hello: v.object({ now: IsoTime }),
  resync: v.object({}),
  'sessions.changed': v.object({
    rows: readList(SessionRow),
    removed: v.array(Id),
    folders: v.optional(readList(SessionFolder)),
    projects: v.optional(readList(Project)),
    folderStatus: v.optional(v.record(v.string(), FolderStatus)),
    /** Send the full session tag list only on change. */
    tags: v.optional(readList(ConversationTag)),
    /** Include maximum tag count whenever an event carries tags. */
    tagMax: v.optional(v.number()),
  }),
  'session.patch': SessionPatch,
  'session.removed': v.object({ sessionId: Id }),
  'attention.changed': v.object({
    items: readList(AttentionItem),
    badge: v.number(),
    /** attention-problems includes the complete attention.list problems array, empty when none. Older PCs omit it. */
    problems: v.optional(readList(AttentionProblem)),
  }),
  'engines.changed': v.object({ engines: v.record(v.string(), EngineInfo) }),
  'settings.changed': v.partial(Settings),
  'files.changed': v.object({
    scope: FilesChangedScope,
    stopped: v.optional(v.boolean()),
  }),
  'dictation.status': SpeechStatus,
  'terminals.changed': v.object({ items: readList(TerminalInfo) }),
  'device.changed': v.object({ permission: openEnum(DEVICE_PERMISSIONS) }),
  'device.revoked': v.object({}),
  'app.status': v.object({
    available: v.boolean(),
    reason: v.optional(v.string()),
    reasonI18n: v.optional(WireTextShape),
  }),
  'app.notice': v.object({ message: v.string(), i18n: v.optional(WireTextShape) }),
  'app.restarting': v.object({ reason: openEnum(APP_RESTARTING_REASONS) }),
  'app.restored': v.object({
    ok: v.boolean(),
    message: v.string(),
    messageI18n: v.optional(WireTextShape),
    at: IsoTime,
  }),
  'terminal.screen': v.object({
    terminalId: Id,
    cols: v.number(),
    rows: v.number(),
    data: v.string(),
  }),
  'terminal.out': v.object({ terminalId: Id, data: v.string() }),
  /** terminal-resize reports size changes only to attached connections without sequence numbers. Older phones discard the unknown type. */
  'terminal.size': v.object({ terminalId: Id, cols: v.number(), rows: v.number() }),
  'terminal.exit': v.object({ terminalId: Id, exitCode: v.number() }),
  /** This unsequenced event uses seq as the rejected input ID in its payload. Strip seq only from events with epoch. */
  'terminal.inputRejected': v.object({
    terminalId: Id,
    seq: v.number(),
    reason: openEnum(TERMINAL_REJECT_REASONS),
  }),
  /** Older PCs retain the previous watch when rejecting an oversized list. Resubmit within max. */
  'watch.rejected': v.object({
    reason: openEnum(WATCH_REJECT_REASONS),
    max: v.number(),
    sessionIds: v.array(Id),
  }),
  /**
   * pane-sets changes carry no payload. Refresh via paneSets.read. The originating device also receives the event because PC notifications lack origin information.
   * Events have sequence numbers but skip replay even after successful resume. Refresh paneSets.read once on each reconnect hello. Older phones discard the unknown type.
   */
  'paneSets.changed': v.object({}),
  /** Nest new security records under item to avoid collisions between record numbers and envelope seq. */
  'security.recorded': v.object({ item: SecurityRecord }),
  pong: v.object({}),
} as const;

export type EventType = keyof typeof EVENTS;

export const CLIENT_MESSAGES = {

  resume: v.object({
    type: v.literal('resume'),
    epoch: v.optional(v.string()),
    after: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
    watch: v.optional(Id),
    // Require watch-many. This list overrides watch. Empty disables watching. Keep the first occurrence of each ID.
    // PCs advertising limits.watchManyMax accept the first unique entries up to that limit.
    watchMany: v.optional(v.array(Id)),
  }),
  watch: v.object({
    type: v.literal('watch'),
    sessionId: v.nullable(Id),
    // Require watch-many. This list overrides sessionId. Empty disables watching. Keep the first occurrence of each ID.
    // PCs advertising limits.watchManyMax accept the first unique entries up to that limit.
    sessionIds: v.optional(v.array(Id)),
  }),
  'terminal.attach': v.object({ type: v.literal('terminal.attach'), terminalId: Id }),
  'terminal.detach': v.object({ type: v.literal('terminal.detach'), terminalId: Id }),
  'terminal.input': v.object({
    type: v.literal('terminal.input'),
    terminalId: Id,
    seq: v.pipe(v.number(), v.integer(), v.minValue(1)),
    data: v.string(),
  }),
  /** terminal-resize reports phone terminal dimensions. Require full access and enforce PC terminal size limits. */
  'terminal.resize': v.object({ type: v.literal('terminal.resize'), terminalId: Id, cols: v.number(), rows: v.number() }),
  ping: v.object({ type: v.literal('ping') }),
} as const;

// ---------------------------------------------------------------------------
// remote-screen (PATHS.screen) shares the desktop client's video channel. PC src/remote/screen-protocol.ts uses these types directly.
// Each WebSocket is a viewing session without separate open or close requests. A new viewer replaces the sole previous viewer with kicked followed by close code 4002.
// Text messages use JSON as defined below. Binary video messages start with a REMOTE_SCREEN_FRAME_HEADER-byte header
// containing REMOTE_SCREEN_FRAME_KIND (1 byte), gen (big-endian u32, 4 bytes) and capture time in microseconds (big-endian f64, 8 bytes), followed by H.264 AVCC.
// config supplies codec (avc1.*) and description (base64 avcC). Acknowledge each config and video chunk before receiving the next chunk.
// Use frame:false for config and frame:true for video. Skip ack for other text messages. Echo rtt with the same id.
// On a new gen, release all older chunks before sending flushed. Ping every 20 seconds. The PC closes idle connections with 4008.
// ---------------------------------------------------------------------------

export type RemoteScreenWireText = v.InferOutput<typeof WireTextShape>;
/** Original quality preserves screen pixels. Other sizes scale down to fit. Recommend 720p for phones and 1080p for tablets. */
export type RemoteScreenQuality = 'original' | '1080p' | '720p';
/** One PC display with bounds in OS coordinates. */
export interface RemoteScreenDisplay { id: string; label: string; labelI18n?: RemoteScreenWireText; bounds: { x: number; y: number; width: number; height: number }; scale: number; primary: boolean }
/** PC screen state. Increment layout on monitor changes and include it with input to discard stale coordinates. */
export interface RemoteScreenState {
  displays: RemoteScreenDisplay[];
  layout: number;
  /** Display currently being captured. */
  displayId: string | null;
  quality: RemoteScreenQuality;
  /** Human-readable video failure reason (missing permission, locked screen or capture failure) with key problemI18n. */
  problem: string | null;
  problemI18n?: RemoteScreenWireText;
  /** Input restriction such as missing accessibility permission. Video remains available. */
  inputProblem: string | null;
  inputProblemI18n?: RemoteScreenWireText;
  encoder: 'hardware' | 'software' | 'unknown';
  encoderName: string | null;
  /** Current video dimensions. */
  size: { width: number; height: number } | null;
  hostOs: string;
}
export type RemoteScreenButton = 'left' | 'right' | 'middle';
/** Input event with x and y normalized to 0–1 within the display. */
export type RemoteScreenInput =
  | { kind: 'move'; x: number; y: number }
  /** For dragging, send down after moving several pixels and up on release. */
  | { kind: 'button'; x: number; y: number; button: RemoteScreenButton; down: boolean }
  /** Click without dragging. count gives consecutive clicks. */
  | { kind: 'click'; x: number; y: number; button: RemoteScreenButton; count: number }
  /** Preserve received pixel values. */
  | { kind: 'wheel'; x: number; y: number; dx: number; dy: number }
  /** Shortcuts and non-character keys use KeyboardEvent.code names. */
  | { kind: 'key'; code: string; down: boolean }
  /** Committed text including Korean, up to REMOTE_SCREEN_TEXT_MAX characters. */
  | { kind: 'text'; text: string }
  | { kind: 'release-all' };
/** PC to phone text messages. */
export type RemoteScreenServerMessage =
  | { t: 'hello'; state: RemoteScreenState | null; session: number; gen: number }
  | { t: 'state'; state: RemoteScreenState }
  /** layout and displayId identify the monitor configuration and display captured in this video. */
  | { t: 'config'; gen: number; codec: string; description: string | null; width: number; height: number; layout?: number; displayId?: string | null }
  /** New generation. Release all older chunks before sending flushed. */
  | { t: 'gen'; gen: number }
  | { t: 'cursor'; displayId: string; x: number; y: number; visible: boolean }
  | { t: 'clipboard'; text: string }
  | { t: 'kicked'; by: string }
  | { t: 'notice'; message: string; i18n?: RemoteScreenWireText }
  | { t: 'pong' }
  /** Round-trip probe. Immediately echo rtt with the same id. */
  | { t: 'rtt'; id: number };
/** Phone to PC text messages. */
export type RemoteScreenClientMessage =
  /** Acknowledge one released message whether rendered or dropped. frame indicates video. ts is the capture timestamp from the header. drawn is true only if rendered. */
  | { t: 'ack'; gen: number; bytes: number; frame: boolean; ts?: number; drawn?: boolean }
  | { t: 'rtt'; id: number }
  /** Decoder needs reconfiguration after an error or drop. The PC advances the generation. */
  | { t: 'keyframe' }
  | { t: 'flushed'; gen: number }
  | { t: 'select'; displayId: string }
  /** fallback marks a viewer that cannot decode original video: the PC limits this connection to 1080p without keeping the choice. Older PCs keep it. */
  | { t: 'quality'; quality: RemoteScreenQuality; fallback?: boolean }
  /** Use session from hello and layout and displayId from current state. */
  | { t: 'input'; session: number; layout: number; displayId: string; event: RemoteScreenInput }
  | { t: 'clipboard-get' }
  /** Text up to REMOTE_SCREEN_CLIPBOARD_MAX UTF-16 code units (JavaScript string length). */
  | { t: 'clipboard-set'; text: string }
  | { t: 'ping' };

/** Binary video message header length in bytes. */
export const REMOTE_SCREEN_FRAME_HEADER = 13;
/** First byte of binary video messages. */
export const REMOTE_SCREEN_FRAME_KIND = { key: 1, delta: 2 } as const;
/** Maximum text per input event. Use the clipboard for paste. */
export const REMOTE_SCREEN_TEXT_MAX = 4096;
/** Clipboard text limit in UTF-16 code units measured by string length on both ends. */
export const REMOTE_SCREEN_CLIPBOARD_MAX = 1048576;
/**
 * WebSocket close codes and reason strings. refused indicates rejection before joining with a reason from REASON_CODES.
 * view-only indicates insufficient device access, screen-off disabled PC remote viewing and feature-off a server host without a display.
 * Send one notice with an i18n key before refusal. Reject invalid device keys or contract versions over HTTP before upgrading.
 */
export const REMOTE_SCREEN_CLOSE = {
  /** Closed by the phone. */
  closed: 1000,
  /** PC app is exiting. */
  shutdown: 1001,
  /** Device revoked or registry rebuilt. */
  revoked: 4001,
  /** Another device started viewing after a kicked message. */
  taken: 4002,
  /** Generation flush timed out waiting for flushed. Reconnect to resume. */
  stale: 4003,
  /** Local disconnect or remote screen disabled after notice. Reasons are host-ended and screen-off. */
  ended: 4004,
  /** Device lost full access. */
  permission: 4005,
  /** Refused before joining with a reason from REASON_CODES. */
  refused: 4006,
  /** Idle timeout. */
  silent: 4008,
  /** PC screen unavailable. Reconnect to retry. */
  notReady: 4009,
} as const;
