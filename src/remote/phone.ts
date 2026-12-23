/**
 * Handle phone actions at /lair/call.
 * Validate arguments against src/remote/phone-contract.ts, enforce permission groups and confirmation, and track request IDs.
 * Route through the same main process checks as desktop clients or read directly from the runtime. Convert results to contract shapes.
 */
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import * as v from 'valibot';
import { ANSWER_DETAILS } from '../shared/requests/answer-detail';
import {
  MEMORY_PASTE_APPS, type MigrateCheckupView, type MigrateFirstWorkRequest, type MigrateFirstWorkResult, type MigrateHistoryRequest, type MigrateHistoryView,
  type MigrateMcpImportRequest, type MigrateMcpImportResult, type MigrateMcpScanRequest, type MigrateMcpScanView, type MigrateMemoryApplyRequest, type MigrateMemoryApplyResult,
  type MigrateMemoryPasteRequest, type MigrateMemoryPasteView, type MigrateMemoryScanRequest, type MigrateMemoryScanView, type MigrateRuleView,
  type MigrateRulesApplyRequest, type MigrateRulesApplyResult, type MigrateRulesPreviewRequest, type MigrateRulesPreviewView, type MigrateRulesScanRequest, type MigrateRulesScanView,
  type MigrateRunCancelRequest, type MigrateRunReadRequest, type MigrateRunView, type MigrateScanCancelRequest, type MigrateScanContinueRequest, type MigrateScanMainRequest,
  type MigrateScanReadRequest, type MigrateSuggestAddRequest, type MigrateSuggestAddRow, type MigrateThreadsView, type MigrateUndoPreview, type MigrateUndoPreviewRequest,
  type MigrateUndoResult, type MigrateUndoRunRequest, type MigrateWorkCheckupRequest, type MigrateWorkRunRequest, type MigrateWorkRunResult, type MigrateWorkRuleRequest,
  type MigrateWorkThreadsRequest, type WorkScanMainView, type WorkScanView,
  type ImportCardFolder, type ImportCardFolderRequest, type ImportSummaryDecideRequest, type ImportSummaryPreview, type ImportSummaryPreviewRequest, type ImportSummaryStartRequest,
  type MigrateArchiveConversationsRequest, type MigrateArchiveDeleteRequest, type MigrateArchiveReadRequest, type MigrateArchiveResumeRequest, type MigrateArchiveSourcesRequest,
} from '../shared/requests/migrate';
import type { ArchiveConversationsView, ArchiveReadView, ArchiveSourcesView, ArchiveStartResult } from '../shared/requests/migrate-archive';
import type { BoardAppAction } from '../shared/requests/board-actions';
import type { RemoteBrowserCapture, RemoteBrowserRequest } from '../shared/preview-bridge';
import { BOARD_WEB_UPLOAD_SOURCES } from '../shared/board-types';
import type { BoardFileVariant } from '../shared/board-video';
import { ACTIONS, EVENTS, BOARD_FILE_VARIANTS_PHONE, BOARD_UPLOAD_SOURCES_PHONE, type UploadCommitBoardResponse, ANSWER_DETAILS_PHONE, ANSWER_LANGUAGE_PHONE, DELEGATION_PRESET_PHONE, MEMORY_PASTE_APPS_PHONE, CONTRACT_ACCEPTS, BASE_FEATURES, TAG_NAME_MAX, TAG_PRESET_COLORS, RelocateBlockCodes, PROJECT_FILTER_ACTIVITIES_PHONE, PROJECT_FILTER_STATES_PHONE, Settings as PhoneSettings, SettingsProposalItemView, SettingsProposalView, SettingsTopicsView as SettingsTopicsPhoneView, type ActionName, type Feature, type PolicyScope, type PushPrefs } from './phone-contract';
import type { ReleaseNotesView } from '../shared/requests/release-notes';
import type { PaneSetRecord, PaneSetResult, PaneSetsSaveRequest } from '../shared/requests/pane-sets';
import type { TrashView } from '../shared/requests/trash';
import { parseLayout, type SavedLayout } from '../renderer/pane-tree';
import { COMMON_RULE_FILE_KEEPS, COMMON_RULE_TITLE_MAX, COMMON_RULE_FILE_TEXT_MAX } from './phone-contract';
import type { ActionArgs, ApprovalBrowserAction, PaneSetLayoutShape, PaneSetRecordShape } from './phone-contract';
import type { GithubAction } from '../shared/github-types';
import type { EngineImportListRequest, EngineImportListResult, EngineImportOpenRequest, EngineImportOpenResult, EngineImportSourcesResult } from '../shared/engine-import';
import type { FolderScopeInfo } from '../shared/requests/project-folders';
import type { RelocateBlockCode, RelocatePlan } from '../shared/requests/project-relocate';
import { PROJECT_FILTER_ACTIVITIES, PROJECT_FILTER_STATES, PROJECT_GROUP_MAX, PROJECT_GROUP_NAME_MAX, type ProjectFilterRule, type ProjectGroupRequest } from '../shared/requests/project-groups';
import { computeProjectStats, effectiveRule, projectMatches, viewClock } from '../logic/project-view';
import { PROJECT_FOLDER_LIMIT } from '../shared/project';
import { ANSWER_LANGUAGE_VALUES, PRESET_VALUES } from '../shared/settings-catalog';
import type { SettingsTopicsView } from '../logic/settings-topics';
import { policyGet, policySet, type PolicyHost, type PolicySetArgs } from './phone-policy';
import { commonRulesReadAction, commonRulesUpdateAction } from './phone-rules';
import { COMMON_RULE_TITLE_LIMIT, COMMON_RULE_FILE_TEXT_LIMIT, type CommonRulesAction, type CommonRulesView } from '../shared/rules-types';
import { delegationApplyPreview, delegationApproval, delegationChange, delegationDirect, delegationRetry, delegationSteerText, type DelegationApplyArgs, type DelegationApplyHost, type DelegationDirectArgs, type DelegationDirectHost } from './phone-delegation';
import { fileDocument, fileRename, fileTrash, filterFields, hostEditors, openOnPc, replaceApply, replacePreview, type DocumentHost, type EditorHost, type ProjectFilesHost, type ReplaceArgs } from './phone-files';
import { githubCheckLog, githubIssue, githubIssues, githubPrs, gitBranches, gitCommitDetail, gitCommitFile, gitFetch, gitHistory, gitPull, gitSwitchBranch, otherWorktreeHidden, worktreeClean, worktreeCleanPreview, worktreeMerge, worktreeMergePreview, worktreesList, type GitHistoryArgs, type GitHost } from './phone-git';
import { cancelSentSend, decideBudget, listCommandAllows, listSessionMcp, multiSendTargets, NO_MORE, removeCommandAllow, respondFields, sendRequestId, setSessionApproval, setSessionMcp, setSessionSpeed, type ChatMoreHost, type PhoneMore } from './phone-chat-more';
import type { BudgetSize, SetRequestBudgetRequest } from '../shared/request-budget';
import type { SystemResourcesSummary } from '../shared/requests/system-resources';
import type { ResourcePercents } from '../logic/resource-percents';
import { phoneResourcePercents } from '../backend/system-resources/wire-summary';
import { CONVERSATION_COLORS, CONVERSATION_TAG_MAX, CONVERSATION_TAG_NAME_MAX } from '../shared/conversation-color';
import type { ApprovalMode } from '../shared/core-types';
import { type Board, type BoardCard, type BoardChange, type BoardMoveResult, type BoardSummary, type Note, type NoteChange, type NoteSummary, type PreviewTab,
  BRANCH_MISSING_PREFIX, type AppRequest, type SettingsProposal, type SettingsProposalItem, type Approval, type BaseFileView, type FileVersionList, type FileVersionView, type Delegation, type Turn, type ChangesResult, type UpdateStatus, type CommonMemoryResult, type ElicitationValue, type EngineInfo, type EnginePathResult, type EvidenceOpen, type ResetCreditResult, type FilePreview, type ProjectSourceList, type MemoryResult, type ProjectFilesResult, type ProjectRulesResult, type RestorePlan, type RestoreRunResult, type SearchResult, type Snapshot } from '../shared/contracts';
import type { ProviderModelsResult } from '../shared/requests/account-credits';
import { checkElicitationResponse, sameElicitationContent } from '../logic/elicitation';
import { appInstructionsViewNote } from '../logic/app-instructions';
import { appInstructionsInfo, appRulesText } from '../backend/app-rules-delivery';
import { isExpired } from '../backend/expiry';
import type { IpcChannel } from '../shared/ipc-channels';
import type { DeviceRecord } from './registry';
import { REQUEST_POLICY, type RequestPolicy } from '../shared/request-policy';
import type { BrowserStorageMode } from '../shared/browser-origins';
import type { PreviewHistoryRange, PreviewHistoryWho } from '../shared/preview-tab';
import { maskIdentity, RUNTIME_SERVER_BLOCKED_PHONE_FEATURES, type RegistryAuthContext, type RemoteHostAction, type RemoteMeta, type RemoteOpen, type RemoteRows } from './shared';
import type { ScheduleInput, ScheduleListResult, SchedulePrecheck } from '../shared/schedules';
import type { DelegationBridge } from '../shared/delegation-bridge';
import { attentionOf, attentionProblemsOf, delegationFileOf, delegationOf, enginesOf, fileVersionListOf, fileVersionViewOf, phoneAttention, evidenceOpenOf, memoryResultOf, memorySessionIds, projectsOf, rowOf, scheduleOf, scrub, scrubWireArgs, settingsOf, sourceListOf, turnContextOf, turnOf, updateViewOf, viewOf, type ScreenSettings } from './phone-shapes';
import { deviceRefusal, lowerRulesCode, phoneRefusal } from './refusal';
import { isWireText, wire, wireKo, type WireText } from '../shared/i18n/wire';
import type { PhoneEvents } from './phone-events';

type Json = Record<string, unknown>;
type PhoneMainChannel = IpcChannel | `remote:${string}`;
type Result = { ok: true; value?: unknown } | { ok: false; error: { code: string; message: string; detail?: unknown; i18n?: WireText } };

export class PhoneRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail?: unknown, readonly i18n?: WireText) { super(message); }
}
const refuse =(status: number, code: string, message: string, detail?: unknown) => new PhoneRefusal(status, code, message, detail);
/** Add an i18n wire key to a refusal while preserving its message. */
const refuseWire = (status: number, code: string, i18n: WireText, message: string, detail?: unknown) => new PhoneRefusal(status, code, message, detail, i18n);

export interface PhoneHost {
  log(line: string): void;
  /** Main process endpoint with the same checks as desktop clients. */
  /** Tracked mutations run once per request ID without a gateway timeout. */
  askMain(device: DeviceRecord, channel: PhoneMainChannel, args: unknown[], tracked?: boolean): Promise<unknown>;
  /** Read directly from the runtime. */
  read<T>(request: Json, ctx?: RegistryAuthContext): Promise<T>;
  /** Registry context at authentication. Keep the captured epoch across awaits. */
  authContext(device: DeviceRecord): RegistryAuthContext;
  assertRegistryContext(ctx: RegistryAuthContext): DeviceRecord;
  /** Device and gateway administration. */
  runDoorAction(device: DeviceRecord, action: string, args: unknown): Promise<unknown>;
  /** Process once per request ID. */
  once(deviceId: string, requestId: string, content: string, run: () => Promise<unknown>, keepOffDisk?: boolean): Promise<Result | undefined>;
  /** Look up receipts in gateway memory. */
  receiptStatus(deviceId: string, ids: string[], since: unknown): Array<{ id: string; state: string; result?: Result }>;
  /** Notify the host window of hard-to-reverse actions. */
  notice(text: string): void;
  events: PhoneEvents;
  /** Notifications. */
  push: { set(device: DeviceRecord, token: string | null, includeTitle: boolean, ctx: RegistryAuthContext, security?: boolean, prefs?: PushPrefs, language?: unknown): Promise<void>;
    /** Record the device's participation when the PC accepts a session request. */
    participated(device: DeviceRecord, ctx: RegistryAuthContext, sessionId: string): Promise<void>;
    /** Remove deleted sessions from participation history. */
    sessionDeleted(sessionId: string): Promise<void>; test(device: DeviceRecord, ctx: RegistryAuthContext): Promise<boolean>; enabled(): boolean };
  /** Last connection shown in the device list. */
  seen(deviceId: string): { lastSeenAt?: string; lastTunnel?: string } | undefined;
  devices(): DeviceRecord[];
}

/**
 * Advertise supported features during handshake. Exclude credentials, emergency-lock and security.
 * Phones hide controls and screens for unadvertised features.
 */
/**
 * Adapt shared memory for phones and remote windows without common-memory-expiry. Usage already counts active memory only.
 * Omit expired memories from lists but retain candidate rows. Map expired pending candidates to discarded and expired saved memories to deleted.
 * Removing rows leaves older cards loading indefinitely, while unchanged rows suggest they will apply on the next request.
 */
export function withoutMemoryExpiry(raw: CommonMemoryResult): CommonMemoryResult {
  if (!raw.ok) return raw;
  if (raw.kind === 'list') return { ...raw, memories: raw.memories.filter(item => !item.expired) };
  if (raw.kind !== 'list-candidates') return raw;
  return { ...raw, items: raw.items.map(({ expired, changesAt: _next, ...item }) => !expired ? item : item.state === 'pending' ? { ...item, state: 'dismissed' as const } : { ...item, removed: true as const }) };
}

export const PHONE_FEATURES = [...BASE_FEATURES, 'files', 'upload', 'media', 'canvas', 'dictation', 'push', 'login', 'accounts', 'terminal', 'projects', 'git',
  'editor', 'scripts', 'rules', 'memory', 'common-rules', 'settings', 'screen-settings', 'mcp', 'delegation', 'backup', 'restore', 'import', 'restart', 'logs',
  'diagnostics', 'restart-here', 'pc-browse', 'execution-settings', 'push-prefs',
  'session-project', 'create-place',
  // Phones send files.session filter.forRestart only when the handshake advertises this feature.
  'restart-files',
  'rewind',
  'session-trash',
  // Answer language, engine versions and app update status.
  'answer-language', 'engine-versions', 'app-update-view',
  // Document evidence, project sources, web search with citations and shared memory. Servers also provide document workers and memory access.
  'documents', 'web-sources', 'common-memory', 'common-memory-expiry',
  // Account management, aliases, removal, no default account and engine executable selection.
  'accounts-v2', 'engine-path',
  // List, pause, resume and delete schedules using contract FEATURES names.
  'schedules',
  // Structured app approvals, stopping active plans and persistent per-session command grants require v2 and phone handshake support.
  'approvals-v2',
  // Notification preference for automated turn completions.
  'push-auto-turns',
  // Session tag UI and actions.
  'tags',
  // Watch multiple sessions simultaneously.
  'watch-many',
  // Video attachments include Attachment.scene, durationMs and SessionView.excludedScenes.
  'attachment-scenes',
  // Separate notification preferences for PushPrefs.approvals and questions.
  'push-split',
  // Child session fields SessionRow.parentId, openQuestion and browserWait, plus session.setParent and detachParent.
  'sub-sessions',
  // Servers can read checkpoint versions for file.versions and file.version too.
  'file-versions',
  // Asynchronous questions (Turn.asyncQuestions) and before/after candidate files (record.delegationFile).
  'async-questions', 'delegation-files',
  // phone-policy.ts connects policy.get and policy.set to PC policy resolution, revision checks and persistence.
  'delegation-policy',
  // Progress data pushes via PushPrefs.progress.
  'progress-push',
  // Servers support MCP server suggestions for composer @ mentions via mcp.mentionable.
  'mcp-mention',
  // Advertise the first three when supported. Accept answers and send structures for elicitation-answer and browser-approvals only when advertised by handshake or feature header.
  'approval-raise', 'session-approval-mode', 'command-allow-list', 'elicitation-answer', 'browser-approvals',
  // Backend activity history, input and session settings also work on servers.
  'activity-more', 'take-over', 'send-cancel', 'multi-send', 'budget', 'session-settings-more',
  'send-cancel-target',
  'reply-path',
  // SessionRow.worktree and delegatingCommands markers, SessionFolder.path and folder.setPath.
  'list-marks',
  // Read gateway status via remote.status.
  'remote-status',
  // Shared settings for auto-restart, reply context, AI app actions, child concurrency, artifact folder, disconnect recovery and engine enablement.
  'common-settings',
  'accounts-more',
  // MCP connection management, skills and Git settings use backend endpoints available on servers.
  'mcp-manage', 'skills-manage', 'git-config',
  // Permission downgrades, global phone alerts, revoking all devices and registration codes require desktop-only remote:host-admin.
  'device-manage',
  // Browser allowed addresses and risk settings use backend requests available on servers.
  'browser-settings',
  // Tailscale sharing, lair CLI installation, browser storage and history require desktop-only remote:host-admin or remote:browser.
  'tailscale-serve', 'cli-manage', 'browser-data',
  // All 24 migrate.* actions use server-compatible backend requests.
  'migrate-work',
  // Seven migrate.archive.* actions and four importSummary.* and importCard.folder actions also work on servers.
  'migrate-archive', 'import-summary',
  // Servers support five settingsAssistant.* and settingsProposal.respond actions plus SessionView.settingsProposals and settingsTopics.
  'settings-assistant',
  // phone-delegation.ts uses delegation-view and delegation-change for delegation actions, state and follow-up lineage on both host types.
  'delegation-apply', 'delegation-state', 'delegation-lineage',
  // Advertise delegation.direct, retry, continue and approval through phone-delegation.ts on servers too.
  'delegation-direct', 'delegation-command-approval',
  // File actions here and in phone-files.ts reuse PC requests. Servers lack trash and GUI apps, so file-trash and host-editor are Electron-only.
  'file-rename', 'file-trash', 'project-search-filters', 'project-replace', 'document-view', 'phone-source-upload', 'file-provenance', 'host-editor',
  // phone-git.ts reuses lair:changes and lair:request on servers too.
  'git-branches', 'git-sync', 'git-history', 'git-worktrees', 'github-read',
  // phone-events.ts routes terminal.resize and terminal.size through the terminal channel on both host types.
  'terminal-resize',
  // Six update.* actions and extended update status require desktop-only remote:update and remote:update-apply.
  'app-update-control',
  // Servers support releaseNotes in settings.get, release.seen and settings.setReleaseNotesAfterUpdate.
  'release-notes',
  // Schedule editing via schedules.read, save, link, run and seen works on servers.
  'schedule-edit',
  // Start from issues (issue.link), resume external terminals (engineImport.*), manage broad scope and folders (folder.inspectScope, project.folders.set, broad) and relocate projects (project.relocate).
  // All use backend requests or change endpoints available on servers.
  'issue-start', 'engine-import', 'project-folders', 'project-relocate', 'project-rename',
  // Project groups and saved filters use shared backend endpoints for projectGroups.*, project.setGroup, projectFilters.* and projects.view.
  'project-groups',
  // Notepad and capture board panels (notes.*, notes.changed, boards.*, boards.changed) use existing main process endpoints available on servers.
  'notes', 'boards',
  'board-media', 'board-media-play', 'browser-panel',
  // Seven server-compatible additions cover rowless automatic grants, budget increments and defaults, delegation candidate copies and full handoff text.
  'auto-approval-rowless', 'budget-parts', 'delegation-place', 'delegation-steer-text',
  // Existing server projections include Settings.quickSetup and EngineLimits.resetCredits.
  'settings-quick-setup', 'account-reset-credits',
  // Servers support Turn.sentFrom, editing and resending via branch.create send, EngineLimits.credits and Compaction.afterTurnId.
  'turn-sent-from', 'branch-edit-send', 'limits-credits', 'compaction-after-turn',
  // Existing server projections support compaction-line and sent-from-chain.
  'compaction-line', 'sent-from-chain',
  // Servers support turn.continueWithAccount after hitting limits and creditUse in account lists.
  'continue-account',
  // Pane sets use server-compatible paneSets.read, save and paneSets.changed.
  'pane-sets',
  // Advertise paneSets.save revision and conflict separately because older PCs reject revision with HTTP 400. Servers support this check.
  'pane-sets-revision',
  // Server projections include budget and work card autoContinue, work card turnId and imported reply tools and clipped fields.
  'work-card-link',
  // Apply full access across sessions via setApprovalMode applyAll and approvalOverriddenChats on servers too.
  'approval-apply-all',
  // Servers support toggling app action consent via settings.setApprovalConsent.
  'approval-consent',
  // Server-backed row markers include scheduleMarks and branchRootId in SessionRow and SessionView.
  'row-marks',
  // Servers support ScheduleItem.runEvent and matchesFailureFilter, ScheduleRunLine triggers, events, failure reasons and turnId, plus attention problems.
  'schedule-details', 'attention-problems',
  // Servers support approval evidence (ApprovalBrowserAction.image, rect, record.browserCapture), budget defaults (Settings.budgetUnit, settings.setRequestBudget), host.resources
  // and session.create noFolder. Exclude browser.input because it uses remote:browser and branch.create whole because it depends on rewind.
  'approval-evidence-image', 'request-budget-settings', 'host-resource-summary', 'create-no-folder', 'browser-panel-input', 'branch-whole-copy',
  // Servers support script tasks waiting for input (ScheduleItem.script) and resuming via schedules.resumeTask.
  'schedule-task',
  // Server schedule editing supports engineAny, automatic account selection and startFallback.
  'schedule-start-choices',
  // Same-session schedules support account 'auto' and startFallback on servers.
  'same-chat-start-pick',
  'relocate-no-folder',
  // Servers support AI instruction blocks, links, six-layer previews via commonRules.read and commonRules.update, and SessionRow.unreadOutcome.
  'ai-instructions'] satisfies readonly Feature[];
// tsc checks order and values against the PC contract. satisfies restricts PHONE_FEATURES to contract Feature names.
/** Machine-readable note conflict prefix from saveNote in src/backend/store.ts, followed by current note JSON. */
const NOTE_CONFLICT_PREFIX = 'LAIR_NOTE_CONFLICT:';
const tagColorsSame: [typeof TAG_PRESET_COLORS, typeof CONVERSATION_COLORS] = [CONVERSATION_COLORS, TAG_PRESET_COLORS]; void tagColorsSame;
const tagNameMaxSame: [typeof TAG_NAME_MAX, typeof CONVERSATION_TAG_NAME_MAX] = [CONVERSATION_TAG_NAME_MAX, TAG_NAME_MAX]; void tagNameMaxSame;
const answerDetailsSame: [typeof ANSWER_DETAILS_PHONE, typeof ANSWER_DETAILS] = [ANSWER_DETAILS, ANSWER_DETAILS_PHONE]; void answerDetailsSame;
// For migration, tsc checks paste app lists, action arguments against PC requests and PC result compatibility with phone shapes.
// Check results from PC to phone only because openEnum accepts additional values. Catch unsupported PC additions here.
const memoryPasteAppsSame: [typeof MEMORY_PASTE_APPS_PHONE, typeof MEMORY_PASTE_APPS] = [MEMORY_PASTE_APPS, MEMORY_PASTE_APPS_PHONE]; void memoryPasteAppsSame;
type MigrateArgsPc = {
  'migrate.scanRead': Omit<MigrateScanReadRequest, 'kind'>;
  'migrate.scanContinue': Omit<MigrateScanContinueRequest, 'kind'>;
  'migrate.scanCancel': Omit<MigrateScanCancelRequest, 'kind'>;
  'migrate.scanMain': Omit<MigrateScanMainRequest, 'kind'>;
  'migrate.threads': Omit<MigrateWorkThreadsRequest, 'kind'>;
  'migrate.checkup': Omit<MigrateWorkCheckupRequest, 'kind'>;
  'migrate.rule': Omit<MigrateWorkRuleRequest, 'kind'>;
  'migrate.run': Omit<MigrateWorkRunRequest, 'kind'>;
  'migrate.firstWork': Omit<MigrateFirstWorkRequest, 'kind'>;
  'migrate.suggestAdd': Omit<MigrateSuggestAddRequest, 'kind'>;
  'migrate.runRead': Omit<MigrateRunReadRequest, 'kind'>;
  'migrate.runCancel': Omit<MigrateRunCancelRequest, 'kind'>;
  'migrate.history': Omit<MigrateHistoryRequest, 'kind'>;
  'migrate.undoPreview': Omit<MigrateUndoPreviewRequest, 'kind'>;
  'migrate.undoRun': Omit<MigrateUndoRunRequest, 'kind'>;
  'migrate.mcpScan': Omit<MigrateMcpScanRequest, 'kind'>;
  'migrate.mcpImport': Omit<MigrateMcpImportRequest, 'kind'>;
  'migrate.rulesScan': Omit<MigrateRulesScanRequest, 'kind'>;
  'migrate.rulesPreview': Omit<MigrateRulesPreviewRequest, 'kind'>;
  'migrate.rulesApply': Omit<MigrateRulesApplyRequest, 'kind'>;
  'migrate.memoryScan': Omit<MigrateMemoryScanRequest, 'kind'>;
  'migrate.memoryPaste': Omit<MigrateMemoryPasteRequest, 'kind'>;
  'migrate.memoryApply': Omit<MigrateMemoryApplyRequest, 'kind'>;
  // Exclude migrate.archive.import because the phone uses pickId for paths. importSummary.start and decide use PC arguments unchanged.
  'migrate.archive.sources': Omit<MigrateArchiveSourcesRequest, 'kind'>;
  'migrate.archive.conversations': Omit<MigrateArchiveConversationsRequest, 'kind'>;
  'migrate.archive.read': Omit<MigrateArchiveReadRequest, 'kind'>;
  'migrate.archive.resume': Omit<MigrateArchiveResumeRequest, 'kind'>;
  'migrate.archive.delete': Omit<MigrateArchiveDeleteRequest, 'kind'>;
  'importSummary.preview': Omit<ImportSummaryPreviewRequest, 'kind'>;
  'importSummary.start': Omit<ImportSummaryStartRequest, 'kind'>;
  'importSummary.decide': ImportSummaryDecideRequest extends infer R ? R extends unknown ? Omit<R, 'kind'> : never : never;
  'importCard.folder': Omit<ImportCardFolderRequest, 'kind'>;
};
type MigrateResultsPc = {
  'migrate.scanStart': WorkScanView;
  'migrate.scanRead': WorkScanView;
  'migrate.scanContinue': WorkScanView;
  'migrate.scanCancel': WorkScanView;
  'migrate.scanMain': WorkScanMainView;
  'migrate.threads': MigrateThreadsView;
  'migrate.checkup': MigrateCheckupView;
  'migrate.rule': MigrateRuleView;
  'migrate.run': MigrateWorkRunResult;
  'migrate.firstWork': MigrateFirstWorkResult;
  'migrate.suggestAdd': MigrateSuggestAddRow[];
  'migrate.runRead': MigrateRunView;
  'migrate.runCancel': MigrateRunView;
  'migrate.history': MigrateHistoryView;
  'migrate.undoPreview': MigrateUndoPreview;
  'migrate.undoRun': MigrateUndoResult;
  'migrate.mcpScan': MigrateMcpScanView;
  'migrate.mcpImport': MigrateMcpImportResult;
  'migrate.rulesScan': MigrateRulesScanView;
  'migrate.rulesPreview': MigrateRulesPreviewView;
  'migrate.rulesApply': MigrateRulesApplyResult;
  'migrate.memoryScan': MigrateMemoryScanView;
  'migrate.memoryPaste': MigrateMemoryPasteView;
  'migrate.memoryApply': MigrateMemoryApplyResult;
  // Exclude importSummary.start and decide because PC Snapshot results have no phone payload.
  'migrate.archive.sources': ArchiveSourcesView;
  'migrate.archive.conversations': ArchiveConversationsView;
  'migrate.archive.read': ArchiveReadView;
  'migrate.archive.import': ArchiveStartResult;
  'migrate.archive.resume': ArchiveStartResult;
  'migrate.archive.delete': ArchiveStartResult;
  'migrate.archive.stop': { stopped: boolean };
  'importSummary.preview': ImportSummaryPreview;
  'importCard.folder': ImportCardFolder;
};
const migrateArgsSame: MigrateArgsPc = null as unknown as { [K in keyof MigrateArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void migrateArgsSame;
const migrateResultsSame: { [K in keyof MigrateResultsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['result']> } = null as unknown as MigrateResultsPc; void migrateResultsSame;
// Check settings assistant choices, request arguments excluding kind and gateway-supplied by and remoteDevice, and proposal and topic compatibility.
// Omit backend-only before, fromKey, actualKey, beforeRecord and applyingAt. viewOf adds apply and open from the catalog. Omit topic labelKey and textKey.
const answerLanguageSame: [typeof ANSWER_LANGUAGE_PHONE, typeof ANSWER_LANGUAGE_VALUES] = [ANSWER_LANGUAGE_VALUES, ANSWER_LANGUAGE_PHONE]; void answerLanguageSame;
const delegationPresetSame: [typeof DELEGATION_PRESET_PHONE, typeof PRESET_VALUES] = [PRESET_VALUES, DELEGATION_PRESET_PHONE]; void delegationPresetSame;
type SettingsArgsPc = {
  'settingsAssistant.open': Omit<Extract<AppRequest, { kind: 'open-settings-assistant' }>, 'kind'>;
  'settingsAssistant.topicStart': Omit<Extract<AppRequest, { kind: 'settings-topic-start' }>, 'kind'>;
  'settingsAssistant.topicsClose': Omit<Extract<AppRequest, { kind: 'settings-topics-close' }>, 'kind'>;
  'settingsAssistant.quickSetup': Omit<Extract<AppRequest, { kind: 'quick-setup' }>, 'kind' | 'by'>;
  'settingsProposal.respond': Omit<Extract<AppRequest, { kind: 'settings-proposal' }>, 'kind' | 'by' | 'remoteDevice'>;
};
// Check PC instruction blocks and previews against phone shapes in one direction and verify matching file cleanup options.
const aiInstructionsSame: [v.InferOutput<(typeof ACTIONS)['commonRules.read']['result']>['preview'], NonNullable<v.InferOutput<(typeof ACTIONS)['commonRules.read']['result']>['scopes']['user']['blocks']>]
  = null as unknown as [CommonRulesView['preview'], CommonRulesView['scopes']['user']['blocks']]; void aiInstructionsSame;
/** PC save request cleanup options define COMMON_RULE_FILE_KEEPS. */
type RuleFileKeep = NonNullable<NonNullable<Extract<CommonRulesAction, { kind: 'save' }>['file']>['keep']>;
const ruleKeepsSame: [(typeof COMMON_RULE_FILE_KEEPS)[number], RuleFileKeep] = null as unknown as [RuleFileKeep, (typeof COMMON_RULE_FILE_KEEPS)[number]]; void ruleKeepsSame;
const ruleTitleMaxSame: [typeof COMMON_RULE_TITLE_MAX, typeof COMMON_RULE_TITLE_LIMIT] = [COMMON_RULE_TITLE_LIMIT, COMMON_RULE_TITLE_MAX]; void ruleTitleMaxSame;
const ruleFileTextMaxSame: [typeof COMMON_RULE_FILE_TEXT_MAX, typeof COMMON_RULE_FILE_TEXT_LIMIT] = [COMMON_RULE_FILE_TEXT_LIMIT, COMMON_RULE_FILE_TEXT_MAX]; void ruleFileTextMaxSame;
const settingsArgsSame: SettingsArgsPc = null as unknown as { [K in keyof SettingsArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void settingsArgsSame;
const settingsProposalItemSame: Omit<v.InferOutput<typeof SettingsProposalItemView>, 'apply' | 'open'> =
  null as unknown as Omit<SettingsProposalItem, 'before' | 'beforeRecord' | 'fromKey' | 'actualKey' | 'applyingAt'>; void settingsProposalItemSame;
const settingsProposalSame: Omit<v.InferOutput<typeof SettingsProposalView>, 'items'> = null as unknown as Omit<SettingsProposal, 'items'>; void settingsProposalSame;
const settingsTopicsSame: v.InferOutput<typeof SettingsTopicsPhoneView> = null as unknown as { items: Array<{ id: SettingsTopicsView['items'][number]['id']; done: SettingsTopicsView['items'][number]['done']; current: SettingsTopicsView['items'][number]['current'] }>; showEnd: SettingsTopicsView['showEnd'] }; void settingsTopicsSame;
// For updates and release notes, check phone arguments against PC requests and PC results and status against phone shapes.
type ReleaseArgsPc = {
  'release.seen': { version: string };
};
type PanelResultsPc = {
  'update.status': UpdateStatus;
};
const releaseArgsSame: ReleaseArgsPc = null as unknown as { [K in keyof ReleaseArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void releaseArgsSame;
const panelResultsSame: { [K in keyof PanelResultsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['result']> } = null as unknown as PanelResultsPc; void panelResultsSame;
// Check phone schedule arguments against PC requests and read results against PC save inputs. Exclude kind and PC-dispatched action.
type ScheduleArgsPc = {
  'schedules.read': Omit<Extract<AppRequest, { kind: 'schedule-precheck-get' }>, 'kind'>;
  'schedules.save': Omit<Extract<AppRequest, { kind: 'schedule-save' }>, 'kind'>;
  'schedules.link': Omit<Extract<AppRequest, { kind: 'schedule-link' }>, 'kind'>;
  'schedules.run': Omit<Extract<AppRequest, { kind: 'schedule-action' }>, 'kind' | 'action'>;
  'schedules.seen': Omit<Extract<AppRequest, { kind: 'schedule-action' }>, 'kind' | 'action' | 'requestId' | 'eventKey'>;
  'schedules.resumeTask': Omit<Extract<AppRequest, { kind: 'task-resume' }>, 'kind'>;
};
const scheduleArgsSame: ScheduleArgsPc = null as unknown as { [K in keyof ScheduleArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void scheduleArgsSame;
const scheduleReadSame: v.InferOutput<(typeof ACTIONS)['schedules.read']['result']> = null as unknown as { schedule: ScheduleInput; precheck: SchedulePrecheck | null }; void scheduleReadSame;
// For new sessions, check phone arguments against PC requests and PC results against phone shapes.
// Skip argument checks for pickId operations with different path inputs (folder.inspectScope, project.folders.set, project.relocate, project.add and folder.setPath).
type NewChatArgsPc = {
  'issue.link': Omit<Extract<GithubAction, { kind: 'link-issue' }>, 'kind'>;
  'engineImport.list': Omit<EngineImportListRequest, 'kind'>;
  'engineImport.open': Omit<EngineImportOpenRequest, 'kind'>;
};
type NewChatResultsPc = {
  'engineImport.sources': EngineImportSourcesResult;
  'engineImport.list': EngineImportListResult;
  'engineImport.open': EngineImportOpenResult;
  'folder.inspectScope': FolderScopeInfo;
  'project.relocate': RelocatePlan | undefined;
  'project.rename': RelocatePlan | undefined;
};
const newChatArgsSame: NewChatArgsPc = null as unknown as { [K in keyof NewChatArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void newChatArgsSame;
const newChatResultsSame: { [K in keyof NewChatResultsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['result']> } = null as unknown as NewChatResultsPc; void newChatResultsSame;
const relocateCodesSame: [RelocateBlockCode, (typeof RelocateBlockCodes)[number]] = null as unknown as [(typeof RelocateBlockCodes)[number], RelocateBlockCode]; void relocateCodesSame;
// Check phone project group and saved filter arguments against PC requests. The contract imports PC value lists directly.
type ProjectGroupArgsPc = {
  'projectGroups.create': Omit<Extract<ProjectGroupRequest, { kind: 'create-project-group' }>, 'kind'>;
  'projectGroups.update': Omit<Extract<ProjectGroupRequest, { kind: 'update-project-group' }>, 'kind'>;
  'projectGroups.delete': Omit<Extract<ProjectGroupRequest, { kind: 'delete-project-group' }>, 'kind'>;
  'project.setGroup': Omit<Extract<ProjectGroupRequest, { kind: 'set-project-group' }>, 'kind'>;
  'projectFilters.create': Omit<Extract<ProjectGroupRequest, { kind: 'create-project-filter' }>, 'kind'>;
  'projectFilters.update': Omit<Extract<ProjectGroupRequest, { kind: 'update-project-filter' }>, 'kind'>;
  'projectFilters.delete': Omit<Extract<ProjectGroupRequest, { kind: 'delete-project-filter' }>, 'kind'>;
};
const projectGroupArgsSame: ProjectGroupArgsPc = null as unknown as { [K in keyof ProjectGroupArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void projectGroupArgsSame;
// For panels, check phone arguments against PC endpoints and PC results and events against phone shapes.
// Skip positional note arguments [id, body, expectedRevision] without a PC request type and boards.list because PC offset differs from phone NoArgs.
type PanelArgsPc = {
  'boards.read': Omit<Extract<BoardAppAction, { kind: 'board-read' }>, 'kind'>;
  'boards.create': Omit<Extract<BoardAppAction, { kind: 'board-create' }>, 'kind'>;
  'boards.rename': Omit<Extract<BoardAppAction, { kind: 'board-rename' }>, 'kind'>;
  'boards.duplicate': Omit<Extract<BoardAppAction, { kind: 'board-duplicate' }>, 'kind'>;
  'boards.delete': Omit<Extract<BoardAppAction, { kind: 'board-delete' }>, 'kind'>;
  'boards.addText': Omit<Extract<BoardAppAction, { kind: 'board-add-text' }>, 'kind'>;
  'boards.saveText': Omit<Extract<BoardAppAction, { kind: 'board-save-text' }>, 'kind'>;
  'boards.deleteCards': Omit<Extract<BoardAppAction, { kind: 'board-delete-cards' }>, 'kind'>;
  'boards.restoreCards': Omit<Extract<BoardAppAction, { kind: 'board-restore-cards' }>, 'kind'>;
  'boards.move': Omit<Extract<BoardAppAction, { kind: 'board-move' }>, 'kind'>;
  'boards.transfer': Omit<Extract<BoardAppAction, { kind: 'board-transfer' }>, 'kind'>;
};
type PanelViewResultsPc = {
  'notes.list': NoteSummary[];
  'notes.read': Note | null;
  'notes.save': Note | { conflict: true; current: Note };
  'boards.list': BoardSummary[];
  'boards.read': Board | null;
  'boards.create': BoardSummary;
  'boards.addText': BoardCard;
  'boards.saveText': BoardCard;
  'boards.deleteCards': { revision: number };
  'boards.restoreCards': BoardCard[];
  'boards.move': BoardMoveResult;
  'boards.transfer': { revision: number };
};
type PanelEventsPc = { 'notes.changed': NoteChange; 'boards.changed': BoardChange };
const panelArgsSame: PanelArgsPc = null as unknown as { [K in keyof PanelArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void panelArgsSame;
const panelViewResultsSame: { [K in keyof PanelViewResultsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['result']> } = null as unknown as PanelViewResultsPc; void panelViewResultsSame;
const panelEventsSame: { [K in keyof PanelEventsPc]: v.InferOutput<(typeof EVENTS)[K]> } = null as unknown as PanelEventsPc; void panelEventsSame;
// Check phone pane set schema output against PC set and layout types. Skip the reverse because looseObject preserves unknown fields beyond PC interfaces.
// readList can mix Unreadable items into sets and overflow. Use Extract to compare only readable sets with PC results.
type PaneSetReadOut = v.InferOutput<(typeof ACTIONS)['paneSets.read']['result']>;
type PaneSetSaveArgsOut = v.InferOutput<(typeof ACTIONS)['paneSets.save']['args']>;
const paneSetRecordSame: PaneSetRecord = null as unknown as v.InferOutput<typeof PaneSetRecordShape>; void paneSetRecordSame;
const paneSetLayoutSame: SavedLayout = null as unknown as v.InferOutput<typeof PaneSetLayoutShape>; void paneSetLayoutSame;
const paneSetResultSame: PaneSetResult = null as unknown as { sets: Extract<PaneSetReadOut['sets'][number], { id: string }>[]; revision: PaneSetReadOut['revision']; overflow: Extract<PaneSetReadOut['overflow'][number], { id: string }>[]; conflict?: PaneSetReadOut['conflict'] }; void paneSetResultSame;
const paneSetSaveArgsSame: Omit<PaneSetsSaveRequest, 'kind'> = null as unknown as PaneSetSaveArgsOut; void paneSetSaveArgsSame;
// For board media uploads, check variant names and card origins both ways and verify that commit responses accept the runtime BoardCard.
const boardVariantsSame: [BoardFileVariant, (typeof BOARD_FILE_VARIANTS_PHONE)[number]] = null as unknown as [(typeof BOARD_FILE_VARIANTS_PHONE)[number], BoardFileVariant]; void boardVariantsSame;
const boardSourcesSame: [(typeof BOARD_WEB_UPLOAD_SOURCES)[number], (typeof BOARD_UPLOAD_SOURCES_PHONE)[number]] = null as unknown as [(typeof BOARD_UPLOAD_SOURCES_PHONE)[number], (typeof BOARD_WEB_UPLOAD_SOURCES)[number]]; void boardSourcesSame;
const boardCommitSame: v.InferOutput<typeof UploadCommitBoardResponse> = null as unknown as BoardCard; void boardCommitSame;
// Check phone browser arguments against RemoteBrowserRequest without action, and PC tabs and captures against phone shapes.
// The handler fills capture owner from the device ID. Phone navigate targets exclude reload-hard.
type BrowserPanelArgsPc = {
  'browser.tabs': Omit<Extract<RemoteBrowserRequest, { action: 'tabs' }>, 'action'>;
  'browser.open': Omit<Extract<RemoteBrowserRequest, { action: 'open' }>, 'action'>;
  'browser.navigate': Omit<Extract<RemoteBrowserRequest, { action: 'navigate' }>, 'action'>;
  'browser.close': Omit<Extract<RemoteBrowserRequest, { action: 'close' }>, 'action'>;
  'browser.capture': Omit<Extract<RemoteBrowserRequest, { action: 'capture' }>, 'action' | 'owner'>;
  'browser.viewEnd': Omit<Extract<RemoteBrowserRequest, { action: 'view-end' }>, 'action'>;
  // Phone input supports a subset of RemoteBrowserInput covering pointer down, up and text insertion.
  'browser.input': Omit<Extract<RemoteBrowserRequest, { action: 'input' }>, 'action'>;
};
type BrowserPanelResultsPc = {
  'browser.tabs': PreviewTab[];
  'browser.open': PreviewTab;
  'browser.capture': RemoteBrowserCapture;
};
const browserPanelArgsSame: BrowserPanelArgsPc = null as unknown as { [K in keyof BrowserPanelArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void browserPanelArgsSame;
const browserPanelResultsSame: { [K in keyof BrowserPanelResultsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['result']> } = null as unknown as BrowserPanelResultsPc; void browserPanelResultsSame;
// For approval images, budget defaults and status resources, check phone arguments against PC requests and PC results and settings against phone shapes.
type AddedArgsPc = {
  'record.browserCapture': Omit<Extract<AppRequest, { kind: 'browser-capture' }>, 'kind' | 'thumb'>;
  'settings.setRequestBudget': Omit<SetRequestBudgetRequest, 'kind'>;
};
type AddedResultsPc = { 'record.browserCapture': { dataUrl: string }; 'host.resources': ResourcePercents & { at: SystemResourcesSummary['at'] } };
const addedArgsSame: AddedArgsPc = null as unknown as { [K in keyof AddedArgsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['args']> }; void addedArgsSame;
const addedResultsSame: { [K in keyof AddedResultsPc & ActionName]: v.InferOutput<(typeof ACTIONS)[K]['result']> } = null as unknown as AddedResultsPc; void addedResultsSame;
const browserActionImageSame: { [K in 'image' | 'rect']?: v.InferOutput<typeof ApprovalBrowserAction>[K] } = null as unknown as { [K in 'image' | 'rect']?: NonNullable<Approval['browserAction']>[K] }; void browserActionImageSame;
const projectFilterValuesSame: [typeof PROJECT_FILTER_STATES, typeof PROJECT_FILTER_STATES_PHONE, typeof PROJECT_FILTER_ACTIVITIES, typeof PROJECT_FILTER_ACTIVITIES_PHONE] = [PROJECT_FILTER_STATES_PHONE, PROJECT_FILTER_STATES, PROJECT_FILTER_ACTIVITIES_PHONE, PROJECT_FILTER_ACTIVITIES]; void projectFilterValuesSame;
// Check browser storage, history targets and time ranges both ways against browser-origins.ts and preview-tab.ts.
type BrowserChoicesPhoneSide = [
  v.InferOutput<(typeof ACTIONS)['browser.storage.set']['args']>['mode'],
  Extract<v.InferOutput<(typeof ACTIONS)['browser.history.delete']['args']>['target'], { range: unknown }>['who'],
  Extract<v.InferOutput<(typeof ACTIONS)['browser.history.delete']['args']>['target'], { range: unknown }>['range'],
];
type BrowserChoicesPcSide = [BrowserStorageMode, PreviewHistoryWho, PreviewHistoryRange];
const browserChoicesToPc: BrowserChoicesPcSide = null as unknown as BrowserChoicesPhoneSide; void browserChoicesToPc;
const browserChoicesToPhone: BrowserChoicesPhoneSide = null as unknown as BrowserChoicesPcSide; void browserChoicesToPhone;
// Keep sensitive mutation results off disk while retaining in-memory receipts and duplicate prevention.
const SECRET_RESULT_ACTIONS: ReadonlySet<string> = new Set(['remote.pairingCode.create']);
type PhoneSettingsOut = v.InferOutput<typeof PhoneSettings>;
const releaseNotesSame: NonNullable<PhoneSettingsOut['releaseNotes']> = null as unknown as ReleaseNotesView; void releaseNotesSame;
const budgetUnitSame: NonNullable<PhoneSettingsOut['budgetUnit']> = null as unknown as NonNullable<RemoteMeta['settings']['budgetUnit']>; void budgetUnitSame;
// RUNTIME_SERVER_BLOCKED_PHONE_FEATURES in shared.ts defines the features blocked on servers.
const ELECTRON_ONLY_FEATURES = new Set<string>(RUNTIME_SERVER_BLOCKED_PHONE_FEATURES);
const FEATURES = new Set<string>(PHONE_FEATURES.filter(item => process.versions.electron || !ELECTRON_ONLY_FEATURES.has(item)));
/** Reject PC-only actions from phones with pc-only. */
const PC_ONLY = new Set(['device.pair', 'device.register', 'device.setPermission', 'remote.enable', 'app.quit', 'firstRun.go', 'firstRun.trust', 'firstRun.finish']);
/** Derive actions with confirmed arguments from the contract. */
// Handlers check settings.setApprovalMode and setApprovalConsent separately because only full mode and enabling require confirmation.
const CONFIRMED = new Set(Object.entries(ACTIONS).filter(([name, spec]) => name !== 'settings.setApprovalMode' && name !== 'settings.setApprovalConsent' && hasConfirmed(spec.args)).map(([name]) => name));
// src/backend/app-rules-delivery.ts centralizes instruction view revision calculation.
const PICK_MS = 10 * 60_000;
/** Include every rewind plan item and block execution on phones above this limit. Return only the first 300 execution results. */
const RESTORE_ITEM_LIMIT = 5000;
const RESTORE_RESULT_LIMIT = 300;


function hasConfirmed(schema: unknown): boolean {
  const node = schema as { entries?: Record<string, unknown>; options?: unknown[]; wrapped?: unknown };
  if (node?.entries && 'confirmed' in node.entries) return true;
  if (Array.isArray(node?.options)) return node.options.some(hasConfirmed);
  if (node?.wrapped) return hasConfirmed(node.wrapped);
  return false;
}

/** Strip internal LAIR_...: prefixes from app refusal messages. */
function plain(message: string): string { return message.replace(/^LAIR_[A-Z_]+:/, '').trim(); }

interface Pick { deviceId: string; purpose: string; paths: string[]; expiresAt: number; registryEpoch: number; keyHash: string }
/** tracked indicates a mutation processed once per request ID. */
interface Ctx { device: DeviceRecord; args: Json; id: string; tracked?: boolean; auth: RegistryAuthContext; contract?: number;
  /** Send structured app approvals only for v2 or later with approvals-v2 advertised during handshake. */
  structuredApprovals?: boolean;
  /** record-scope in the handshake or header limits session.open to visible delegations and compactions. */
  recordScope?: boolean;
  /** Optional elicitation-answer and browser-approvals capabilities advertised in the handshake or header. */
  more?: PhoneMore }

/** For v1 common rules requests without revision, pass null to skip the save check. Preserve supplied values. */
function revisionOf(ctx: Ctx): unknown {
  return ctx.args.expectedRevision === undefined && ctx.contract === 1 ? null : ctx.args.expectedRevision;
}

/**
 * Heavy reads include search, file trees, PC browsing, logs and diagnostics. Gateway thumbnails share this queue.
 * Serialize per device. Pass a provisional five-second budget to runtime and main process work and report truncation.
 */
const HEAVY: ReadonlySet<string> = new Set(['search.sessions', 'session.find', 'project.search', 'project.replacePreview', 'project.quickOpen', 'files.workspace', 'tree.list',
  // Serialize document views because each large text page requires reading and hashing the entire file.
  'file.document',
  'pc.browse', 'logs.list', 'logs.read', 'diagnostics.build',
  // Queue history pages because topological git log reads with multiple refs for all or related scopes can be slow. Single commit, issue and PR reads are bounded.
  'git.history']);
const HEAVY_BUDGET_MS = 5000;
/** Return throttled above this per-device limit on running and queued heavy reads combined. */
const HEAVY_WAITING = 8;

/** Map phone purposes to host remote:pick grants. Backup folders also support restore.start. */
const PICK_PURPOSES: Record<string, string[]> = {
  'new-chat': ['new-chat'], project: ['project'], workspace: ['workspace'], relocate: ['relocate'], save: ['save'], backup: ['backup', 'restore'],
  import: ['import'], files: ['files'], 'custom-skill': ['custom-skill'], archive: ['archive'],
};

/**
 * Require the phone's contract header to match a supported version string exactly.
 * Use the same check for calls and gateway connection logs.
 */
export function contractAccepted(header: string | undefined): boolean {
  if (typeof header !== 'string') return false;
  for (let version = CONTRACT_ACCEPTS.min; version <= CONTRACT_ACCEPTS.max; version++) if (header === String(version)) return true;
  return false;
}

export function createPhone(host: PhoneHost) {
  const picks = new Map<string, Pick>();
  /** Last suggested Git failure command per folder for git.runInTerminal. */
  const gitFailures = new Map<string, string>();
  /** Cache screen settings reported by the host window. Retain the last values while the window is absent. */

  function guardCtx(ctx: Ctx): void {
    ctx.device = host.assertRegistryContext(ctx.auth);
  }
  const main = async (ctx: Ctx, channel: PhoneMainChannel, ...args: unknown[]) => {
    guardCtx(ctx);
    const result = await host.askMain(ctx.device, channel, args, ctx.tracked === true);
    if (!ctx.tracked) guardCtx(ctx);
    return result;
  };
  const readCtx = async <T>(ctx: Ctx, request: Json): Promise<T> => {
    guardCtx(ctx);
    const result = await host.read<T>(request, ctx.auth);
    if (!ctx.tracked) guardCtx(ctx);
    return result;
  };
  const lanes = new Map<string, { tail: Promise<unknown>; count: number }>();

  /**
   * Recheck registration, key, revocation and permissions immediately after queueing delays and before execution.
   * Stop if revoked, reissued with a different key or downgraded to read-only. Pass the current device record to the main process.
   */
  function recheck(ctx: Ctx, group: string): void {
    guardCtx(ctx);
    if (ctx.device.permission !== 'full' && (group === 'change' || group === 'read-mark' || group === 'pc-look')) throw refuseWire(403, 'view-only', wire('wireDoor.refuse.phoneViewOnly'), '이 폰은 보기만 할 수 있어.');
  }

  /** Serialize heavy reads per device even after failures. limit covers both running and queued reads. */
  function heavy<T>(deviceId: string, work: () => Promise<T>, limit = HEAVY_WAITING): Promise<T> {
    const lane = lanes.get(deviceId) ?? { tail: Promise.resolve(), count: 0 };
    if (lane.count >= limit) return Promise.reject(refuseWire(429, 'throttled', wire('wireDoor.refuse.phoneBusyLookup'), 'PC가 이 폰의 앞선 찾기·목록 요청을 아직 처리하고 있어. 잠시 뒤 다시 해 줘.', { retryAfter: 2 }));
    lane.count++;
    lanes.set(deviceId, lane);
    const next = lane.tail.catch(() => undefined).then(work);
    lane.tail = next;
    const done = () => { lane.count--; if (!lane.count && lanes.get(deviceId) === lane) lanes.delete(deviceId); };
    next.then(done, done);
    return next;
  }
  const request = (ctx: Ctx, kind: string, fields: Json = {}) => {
    guardCtx(ctx);
    // Read-only devices may call only requests with view access in src/shared/request-policy.ts.
    const policy = Object.hasOwn(REQUEST_POLICY, kind) ? (REQUEST_POLICY as Record<string, RequestPolicy>)[kind] : undefined;
    if (policy?.access !== 'view' && ctx.device.permission !== 'full') throw refuseWire(403, 'view-only', wire('wireDoor.refuse.phoneViewOnly'), '이 폰은 보기만 할 수 있어.');
    return host.askMain(ctx.device, 'lair:request', [{ kind, ...fields }], ctx.tracked === true) as Promise<Snapshot>;
  };
  /** Hide temporary session names and IDs based on the backend temporary flag, independent of the name. */
  const TEMPORARY_TITLE = '임시 대화';
  const TEMPORARY_NOTE = '함께 돈 임시 대화가 바꾼 파일이야.';
  /**
   * For rewind and undo with pendingTrash, move files to trash on the PC and report restore-trashed as in desktop restore-ui.ts runRestore.
   * Hide the trash step from phones. Report unknown on call failure or missing response. Set trashed false only on explicit refusal.
   */
  async function restoreOp(ctx: Ctx, kind: 'restore-run' | 'restore-undo', fields: Json): Promise<Json> {
    let result = await request(ctx, kind, { ...fields, requestId: ctx.id }) as unknown as RestoreRunResult;
    if (result.pendingTrash?.length) {
      const moved: Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }> = [];
      for (const item of result.pendingTrash) {
        try {
          const done = await main(ctx, 'lair:project-files', { kind: 'trash', folder: item.folder, path: item.path, restoreOp: result.opId }) as ProjectFilesResult;
          if (done.trashed === true) moved.push({ path: item.path, trashed: true });
          else if (done.trashed === false) moved.push({ path: item.path, trashed: false, reason: done.reason ?? '' });
          else moved.push({ path: item.path, trashed: false, unknown: true, reason: '이동 결과를 받지 못했어.' });
        } catch (error) {
          moved.push({ path: item.path, trashed: false, unknown: true, reason: plain(error instanceof Error ? error.message : String(error)) });
        }
      }
      try { result = await request(ctx, 'restore-trashed', { opId: result.opId, results: moved }) as unknown as RestoreRunResult; }
      catch (error) {
        // Recording the outcome failed after trash processing. Warn that files may already have moved.
        const text = plain(error instanceof Error ? error.message : String(error));
        const note = '파일은 이미 옮겼을 수 있어. 대화를 다시 열어 되돌리기 기록을 확인해 줘.';
        if (error instanceof PhoneRefusal) { error.message = `${text} ${note}`; throw error; }
        throw new Error(`${text} ${note}`);
      }
    }
    const out: Json = { opId: result.opId, kind: result.kind, stage: result.stage, wrote: result.wrote, trashed: result.trashed, skipped: result.skipped,
      results: result.results.slice(0, RESTORE_RESULT_LIMIT).map(item => { const entry: Json = { path: item.path, action: item.action, outcome: item.outcome }; if (item.reason) entry.reason = item.reason; return entry; }) };
    if (result.unknown) out.unknown = result.unknown;
    if (result.error) out.error = result.error;
    if (result.results.length > RESTORE_RESULT_LIMIT) out.resultsDropped = result.results.length - RESTORE_RESULT_LIMIT;
    return out;
  }
  const none = async (work: Promise<unknown>) => { await work; return undefined; };
  /** Read file versions from the session workspace. Return not-found for missing sessions. */
  const sessionFolder = async (ctx: Ctx): Promise<string> => {
    const open = await readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId: String(ctx.args.sessionId), turnLimit: 1 });
    if (!open.state.session || !open.row) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), /* i18n-keep: Fallback for legacy connections. */ '대화를 찾을 수 없어.');
    return open.state.session.projectPath;
  };
  const versionMissing = (): PhoneRefusal => refuseWire(404, 'not-found', wire('wireExtra.files.versionRecordMissing'), /* i18n-keep: Fallback for legacy connections. */ '버전 기록을 찾을 수 없어. 정리됐을 수 있어.');
  /** policy.get uses view access and policy.set uses request() mutation checks. */
  const policyHost = (ctx: Ctx): PolicyHost => ({
    meta: () => readCtx<RemoteMeta>(ctx, { kind: 'remote-meta' }),
    rows: () => readCtx<RemoteRows>(ctx, { kind: 'remote-rows' }),
    open: sessionId => readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId, turnLimit: 1 }),
    fatal: error => error instanceof PhoneRefusal,
    notFound: kind => kind === 'project'
      ? refuseWire(404, 'not-found', wire('wireDoor.refuse.projectNotFound'), /* i18n-keep: Fallback for legacy connections. */ '프로젝트를 찾을 수 없어.')
      : refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), /* i18n-keep: Fallback for legacy connections. */ '대화를 찾을 수 없어.'),
    conflict: () => refuseWire(409, 'conflict', wire('wireWork.request.policyConflict'), /* i18n-keep: Fallback for legacy connections. */ '다른 화면이나 기기에서 이 위임 정책이 바뀌었어. 새로 읽은 내용을 확인한 뒤 다시 저장해 줘.'),
    canChange: () => ctx.device.permission === 'full',
    save: fields => request(ctx, 'set-role-policy', fields) as Promise<Snapshot>,
  });
  /** Allow read-only delegation previews. Use request() mutation checks and request ID tracking for changes. */
  const delegationHost = (ctx: Ctx): DelegationApplyHost => ({
    view: fields => main(ctx, 'lair:request', fields),
    change: ({ kind: _kind, ...fields }) => request(ctx, 'delegation-change', fields),
  });
  /** Direct delegation, retry and command approval mutations use request() for read-only rejection and request ID tracking. */
  const delegationDirectHost = (ctx: Ctx): DelegationDirectHost => ({
    change: (kind, fields) => request(ctx, kind, fields),
    delegationIds: async sessionId => ((await readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId, turnLimit: 1 })).state.session?.delegations ?? []).map(item => item.id),
    contract: ctx.contract ?? 1,
    lost: () => refuseWire(404, 'not-found', wire('wireRequests.service.delegationNotFound'), /* i18n-keep: Fallback for legacy connections. */ '위임을 찾지 못했어.'),
    waiting: () => refuseWire(409, 'conflict', wire('wireRequests.service.delegationWaitingApproval'), /* i18n-keep: Fallback for legacy connections. */ '이 위임은 명령 승인을 기다리는 중이야.'),
  });
  /** phone-files.ts uses standard main() checks. PC endpoints lair:project-files, lair:request and remote:* validate folders. */
  const projectFilesHost = (ctx: Ctx): ProjectFilesHost => ({ files: action => main(ctx, 'lair:project-files', action) as Promise<ProjectFilesResult> });
  const documentHost = (ctx: Ctx): DocumentHost => ({ view: request => sourceCall(main(ctx, 'lair:request', request)) });
  const editorHost = (ctx: Ctx): EditorHost => ({ remote: (channel, ...args) => main(ctx, channel, ...args) });
  /** phone-git.ts reads use main() checks like git.list via lair:changes and lair:request. request() blocks read-only mutations. The PC validates folders. */
  const gitHost = (ctx: Ctx): GitHost => ({
    changes: action => main(ctx, 'lair:changes', action) as Promise<ChangesResult>,
    view: fields => main(ctx, 'lair:request', fields),
    change: (kind, fields) => request(ctx, kind, fields),
    lost: () => refuseWire(502, 'host-failed', wire('wireDoor.refuse.doorFailed'), /* i18n-keep: Fallback for legacy connections. */ '연결한 컴퓨터에서 결과를 받지 못했어.'),
  });
  /** Approval mutations use request() to reject read-only devices. Reads follow schedules.list via lair:request. */
  const chatMoreHost = (ctx: Ctx): ChatMoreHost => ({
    change: (kind, fields) => request(ctx, kind, fields),
    view: (kind, fields) => main(ctx, 'lair:request', { kind, ...fields }),
    session: async sessionId => {
      const open = await readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId, turnLimit: 1 });
      if (!open.state.session) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), /* i18n-keep: Fallback for legacy connections. */ '대화를 찾을 수 없어.');
      return open.state.session;
    },
    scrub,
  });
  /** Reject removed actions as unknown. */
  const gone = (): never => { throw refuseWire(404, 'unknown-action', wire('wireDoor.refuse.unknownAction'), '연결한 컴퓨터가 모르는 동작이야.'); };

  function pick(ctx: Ctx, pickId: unknown, purposes: string[]): string[] {
    guardCtx(ctx);
    const item = typeof pickId === 'string' ? picks.get(pickId) : undefined;
    if (!item || item.deviceId !== ctx.device.id || item.expiresAt <= Date.now()) {
      if (item && item.expiresAt <= Date.now()) picks.delete(pickId as string);
      throw refuseWire(404, 'not-found', wire('wireDoor.refuse.pickedFolderGone'), '고른 폴더가 없거나 10분이 지났어. 다시 골라 줘.');
    }
    if (item.registryEpoch !== ctx.auth.registryEpoch || item.keyHash !== ctx.auth.keyHash) {
      picks.delete(pickId as string);
      throw refuseWire(503, 'registry-blocked', wire('wireDoor.refuse.registryChanged'), '등록부가 바뀌었어. 잠시 뒤 다시 해 줘.');
    }
    if (!purposes.includes(item.purpose)) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.pickedFolderPurpose'), '다른 목적으로 고른 폴더야. 다시 골라 줘.');
    guardCtx(ctx);
    return item.paths;
  }
  const onePath = (ctx: Ctx, args: Json, purposes: string[]): string => typeof args.pickId === 'string' ? pick(ctx, args.pickId, purposes)[0] : String(args.projectPath ?? args.path ?? '');

  /** Resolve the terminal folder and add a terminal-purpose host grant for a pick ID. */
  async function terminalFolder(ctx: Ctx, args: Json): Promise<string | undefined> {
    if (typeof args.pickId !== 'string') return typeof args.cwd === 'string' ? args.cwd : undefined;
    const [path] = pick(ctx, args.pickId, ['new-chat', 'project', 'workspace', 'relocate']);
    await main(ctx, 'remote:pick', { path, purpose: 'terminal' });
    return path;
  }

  async function engines(ctx: Ctx): Promise<Record<string, EngineInfo>> { return (await readCtx<RemoteMeta>(ctx, { kind: 'remote-meta' })).engines as Record<string, EngineInfo>; }
  function loginOf(snapshot: Snapshot, engine: string, accountId?: string): Json {
    const info = snapshot.engines?.[engine as keyof Snapshot['engines']];
    const login = accountId ? info?.accounts?.find(item => item.id === accountId)?.login : info?.login;
    return login ? JSON.parse(JSON.stringify(login)) as Json : { state: 'starting' };
  }

  /** Add running programs to the app terminal list and convert to contract format. */
  async function terminalList(ctx: Ctx): Promise<Json[]> {
    guardCtx(ctx);
    const [list, status] = await Promise.all([
      host.askMain(ctx.device, 'lair:terminal-list', []) as Promise<Array<Json>>,
      host.askMain(ctx.device, 'lair:terminal-status', []).catch(() => []) as Promise<Array<{ id: string; program: string; busy: boolean | null }>>,
    ]);
    guardCtx(ctx);
    const busy = new Map(status.map(item => [item.id, item]));
    return list.map(item => {
      const out: Json = { terminalId: item.id, kind: item.kind, label: item.label, cwd: item.cwd, state: item.state, cols: item.cols, rows: item.rows,
        summary: `${item.label} · ${item.state === 'ended' ? '끝남' : '도는 중'}` };
      if (item.sessionId) out.sessionId = item.sessionId;
      if (item.engine) out.engine = item.engine;
      if (item.shellId) out.shellId = item.shellId;
      if (typeof item.exitCode === 'number') out.exitCode = item.exitCode;
      const state = busy.get(String(item.id));
      if (state) { out.program = state.program; out.busy = state.busy; }
      return out;
    });
  }

  /** Find terminals with running programs for busy-terminals. Restrict to shells in the specified folder when provided. */
  async function busyTerminals(ctx: Ctx, folder?: string): Promise<Array<{ terminalId: string; program: string }>> {
    const list = await terminalList(ctx);
    guardCtx(ctx);
    return list.filter(item => item.busy === true && item.state !== 'ended' && (!folder || String(item.cwd) === folder || String(item.cwd).startsWith(`${folder}/`) || String(item.cwd).startsWith(`${folder}\\`)))
      .map(item => ({ terminalId: String(item.terminalId), program: String(item.program ?? '') }));
  }

  /** For project.runScript and git.runInTerminal, open a shell and type after the prompt settles (150 ms of quiet output or at most 5 seconds). */
  async function runInNewShell(ctx: Ctx, folder: string, command: string): Promise<{ terminalId: string }> {
    const terminalId = `t-${randomUUID()}`;
    await main(ctx, 'remote:pick', { path: folder, purpose: 'terminal' }).catch(() => undefined);
    const created = await main(ctx, 'lair:terminal-create', terminalId, { cwd: folder }) as { id: string; shell: { id: string } };
    const line = await main(ctx, 'lair:terminal-command', created.shell.id, command) as string;
    host.events.typeWhenQuiet(created.id, typeof line === 'string' && line ? line : command, ctx.auth);
    return { terminalId: created.id };
  }

  /** Look up the saved project folder by registered ID, returning undefined if absent. */
  async function projectFolderOf(ctx: Ctx, projectId: unknown): Promise<string | undefined> {
    const rows = await readCtx<RemoteRows>(ctx, { kind: 'remote-rows' });
    return rows.projects?.find(item => item.id === projectId)?.path;
  }
  /**
   * Treat missing remote-rows IDs as temporary or deleted sessions. Identify them by ID independently of title.
   * Hide all sessions if the lookup fails.
   */
  async function hiddenSessions(ctx: Ctx, ids: string[]): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    const hidden = new Set<string>();
    for (let at = 0; at < unique.length; at += 500) {
      const chunk = unique.slice(at, at + 500);
      try { for (const id of (await readCtx<RemoteRows>(ctx, { kind: 'remote-rows', sessionIds: chunk })).missing) hidden.add(id); }
      catch { for (const id of chunk) hidden.add(id); }
    }
    return hidden;
  }
  /**
   * Before editing, moving or deleting current session memory, reject hidden owners as missing even with a known ID. Moves could expose text.
   * Pass stale revisions through for backend rejection. The projection hides current memory text.
   */
  async function refuseHiddenMemory(ctx: Ctx, id: unknown, rev: unknown): Promise<void> {
    const read = await main(ctx, 'lair:common-memory', { kind: 'read-revisions', items: [{ id, rev }] }) as CommonMemoryResult;
    const item = read.ok && read.kind === 'read-revisions' ? read.items[0] : undefined;
    const owner = item?.latest ? item.sessionId : undefined;
    if (owner !== undefined && (await hiddenSessions(ctx, [owner])).has(owner)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.memoryNotFound'), /* i18n-keep: Fallback for legacy connections. */ '그 기억을 찾을 수 없어.');
  }
  /** Project shared memory items, history, successful memory and conflicting current through the same function. */
  async function commonMemory(ctx: Ctx, action: Json): Promise<unknown> {
    // Older phones may treat expired memories as active. Reject edits and moves as missing, as in remote windows.
    const raw = await main(ctx, 'lair:common-memory', ctx.more?.memoryExpiry || action === null || typeof action !== 'object' ? action : { ...action, liveOnly: true }) as CommonMemoryResult;
    const result: CommonMemoryResult = ctx.more?.memoryExpiry ? raw : withoutMemoryExpiry(raw);
    // Conflict current bypasses markExpired. Populate expired using the same isExpired check as the list.
    const marked: CommonMemoryResult = !result.ok && result.current && result.current.expired === undefined
      ? { ...result, current: { ...result.current, expired: isExpired(result.current.expiresAt, Date.now()) } } : result;
    return memoryResultOf(marked, await hiddenSessions(ctx, memorySessionIds(marked)));
  }
  /** Return project source changes through the list projection. */
  /** Scrub actual project and file paths from backend source refusal messages before sending them to phones. */
  async function sourceCall<T>(work: Promise<T>): Promise<T> {
    try { return await work; }
    catch (error) {
      if (error instanceof PhoneRefusal) throw error;
      // Apply the same redaction to string arguments in localized errors.
      const wired = (value: unknown): unknown => isWireText(value) ? { key: value.key, ...(value.args ? { args: scrubWireArgs(value.args) } : {}) } : value;
      if (error instanceof Error) {
        error.message = scrub(error.message);
        const own = error as { i18n?: unknown };
        if (own.i18n !== undefined) own.i18n = wired(own.i18n);
        throw error;
      }
      const item = error as { message?: unknown; i18n?: unknown };
      if (item && typeof item === 'object' && typeof item.message === 'string') throw { ...item, message: scrub(item.message), ...(item.i18n === undefined ? {} : { i18n: wired(item.i18n) }) };
      throw error;
    }
  }
  async function sourceList(ctx: Ctx, list: ProjectSourceList): Promise<unknown> {
    return sourceListOf(list, await projectFolderOf(ctx, list.projectId));
  }
  const SOURCE_OUTSIDE = '프로젝트 폴더 안 파일만 자료로 넣을 수 있어.';

  const actions: Record<ActionName, (ctx: Ctx) => Promise<unknown>> = {
    // Device management and receipt lookup
    'device.list': async ctx => host.devices().filter(item => !item.revokedAt).map(item => {
      const seen = host.seen(item.id);
      const out: Json = { deviceId: item.id, name: item.name, os: item.os, registeredAt: item.registeredAt, permission: item.permission, current: item.id === ctx.device.id,
        // Include device kind, registration method and masked transport identity. Read-only devices can see this list too.
        // Report address-only Tailscale owner registrations with the open enum value tailscale.
        kind: item.kind, via: item.admission === 'tailscale' ? 'tailscale' : item.via, identity: item.identity ? maskIdentity(item.identity) : null };
      if (seen?.lastSeenAt) out.lastSeenAt = seen.lastSeenAt;
      const tunnel = seen?.lastTunnel ?? item.tunnel;
      if (tunnel) out.lastTunnel = tunnel;
      return out;
    }),
    'device.rename': async ctx => none(host.runDoorAction(ctx.device, 'device.rename', ctx.args)),
    'device.revoke': async ctx => none(host.runDoorAction(ctx.device, 'device.revoke', ctx.args)),
    'remote.disable': async ctx => none(host.runDoorAction(ctx.device, 'remote.disable', ctx.args)),
    // The gateway selects permitted fields for remote status.
    'remote.status': ctx => host.runDoorAction(ctx.device, 'remote.status', null),
    // Credential actions and security history were removed. The contract still requires a handler for each name,
    // so reject them as unknown and omit them from advertised features.
    // Likewise, reject newly declared phone actions as unknown until the PC implements them.
    // phone-policy.ts routes policy reads and writes to PC handlers. Phones call only hosts advertising delegation-policy.
    'policy.get': async ctx => policyGet(ctx.args as unknown as PolicyScope, policyHost(ctx)),
    'policy.set': async ctx => policySet(ctx.args as unknown as PolicySetArgs, policyHost(ctx)),
    'remote.pause': async () => gone(),
    'remote.resume': async () => gone(),
    'remote.lock': async () => gone(),
    'remote.password.change': async () => gone(),
    'remote.recovery.regenerate': async () => gone(),
    'security.list': async () => gone(),
    'security.ack': async () => gone(),
    'call.status': async ctx => {
      const ids = (ctx.args.ids as Array<{ id: string; sessionId?: string }>).map(item => ({ id: item.id.toLowerCase(), sessionId: item.sessionId }));
      const known = host.receiptStatus(ctx.device.id, ids.map(item => item.id), ctx.args.since);
      // If absent from gateway memory, look up the ID in session history. Actions recorded there have no result payload.
      const lookup = ids.filter((item, index) => item.sessionId && (known[index]?.state === 'not-received' || known[index]?.state === 'unknown'));
      const found = lookup.length ? new Set(await readCtx<string[]>(ctx, { kind: 'remote-find-requests', items: lookup.map(item => ({ sessionId: item.sessionId, requestId: item.id })) })) : new Set<string>();
      return known.map(item => {
        if (found.has(item.id)) return { id: item.id, state: 'done' };
        const out: Json = { id: item.id, state: item.state };
        if (item.result?.ok) out.result = item.result.value ?? null;
        else if (item.result && !item.result.ok) out.error = lowerRulesCode(item.result.error, ctx.contract);
        return out;
      });
    },

    // Session lists and views
    'sessions.list': async ctx => {
      const result = await readCtx<RemoteRows>(ctx, { kind: 'remote-rows' });
      host.events.noteProjects(result.projects ?? []);
      return { sessions: result.rows.map(row => rowOf(row, host.events.rev(row.id), host.events.projectNames())), folders: result.folders ?? [],
        // Use the same projectsOf projection in phone-shapes as events for additional folders. Use the PC limit constant.
        projects: projectsOf(result.projects),
        folderStatus: result.folderStatus ?? {}, tags: result.tags ?? [], tagMax: CONVERSATION_TAG_MAX, projectFolderMax: PROJECT_FOLDER_LIMIT };
    },
    'session.open': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      // Reread if a draft event or other update changed the baseline mid-read so a new open revision cannot overwrite a newer draft with stale text.
      let open: RemoteOpen;
      for (let attempt = 0; ; attempt++) {
        const generation = host.events.baseGeneration(sessionId);
        open = await readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId, turnLimit: Number(ctx.args.turns ?? 10), showsTurns: true, ...(ctx.recordScope ? { recordScope: 'view' } : {}) });
        if (host.events.baseGeneration(sessionId) === generation || attempt >= 2) break;
      }
      if (!open.state.session || !open.row) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
      const contract = ctx.contract ?? 1;
      const structured = ctx.structuredApprovals === true;
      const context = turnContextOf(open);
      const turnMore = { browser: ctx.more?.browser === true };
      const view = viewOf(open, host.events.bumpForOpen(sessionId), open.state.session.turns.map(turn => turnOf(turn, context, structured, turnMore)), host.events.projectNames(), contract);
      host.events.opened(ctx.device.id, sessionId, open, view, contract, structured, ctx.recordScope === true, turnMore.browser);
      return view;
    },
    'session.turns': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      const turns = await readCtx<Array<Parameters<typeof turnOf>[0]>>(ctx, { kind: 'session-turns', sessionId, turnIds: ctx.args.turnIds });
      // Fetch only the header with turnLimit 1 for the workspace and worktree context required by Turn.rewind.
      const context = turnContextOf(await readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId, turnLimit: 1 }));
      return { rev: host.events.rev(sessionId), turns: turns.map(turn => turnOf(turn, context, ctx.structuredApprovals === true, { browser: ctx.more?.browser === true })) };
    },
    'search.sessions': async ctx => {
      const result = await readCtx<SearchResult>(ctx, { kind: 'search-sessions', query: ctx.args.query, budgetMs: HEAVY_BUDGET_MS });
      return { truncated: result.truncated, sessions: result.sessions.map(item => ({ sessionId: item.sessionId, title: item.title, engine: item.engine,
        updatedAt: item.updatedAt, titleMatch: item.titleMatch, more: item.more, hits: item.hits.map(hit => ({ turnId: hit.turnId, where: hit.where, snippet: hit.snippet, at: hit.at })) })) };
    },
    'session.find': async ctx => {
      const result = await readCtx<{ turnIds: string[]; truncated?: boolean }>(ctx, { kind: 'find-in-session', sessionId: ctx.args.sessionId, query: ctx.args.query, budgetMs: HEAVY_BUDGET_MS });
      // Report partial search coverage when the time budget expires.
      return result.truncated ? { turnIds: result.turnIds, truncated: true } : { turnIds: result.turnIds };
    },

    // Session management
    'session.rename': async ctx => none(request(ctx, 'rename-session', { sessionId: ctx.args.sessionId, title: ctx.args.title })),
    'session.pin': async ctx => none(request(ctx, 'set-session-pinned', { sessionId: ctx.args.sessionId, pinned: ctx.args.pinned })),
    'session.moveToFolder': async ctx => none(request(ctx, 'move-session-folder', { sessionId: ctx.args.sessionId, folderId: ctx.args.folderId })),
    'session.setProject': async ctx => none(request(ctx, 'set-session-project', { sessionId: ctx.args.sessionId, projectId: ctx.args.projectId })),
    'folder.create': async ctx => {
      const name = String(ctx.args.name).normalize('NFC').trim();
      const snapshot = await request(ctx, 'create-session-folder', { name });
      const folder = [...snapshot.folders].filter(item => item.name === name).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!folder) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeFolderUnconfirmed'), '만든 폴더를 확인하지 못했어.');
      return { folderId: folder.id };
    },
    // Link or replace a session folder path. Resolve pickId as in session.create and pass broad consent as broad and trust in place for PC validation.
    'folder.setPath': async ctx => {
      const folderId = String(ctx.args.folderId);
      const place = ctx.args.place === 'new' ? 'new' as const
        : { path: typeof ctx.args.pickId === 'string' ? pick(ctx, ctx.args.pickId, ['new-chat'])[0] : String(ctx.args.path),
          ...(ctx.args.trust === true || ctx.args.broad === true ? { trust: true } : {}), ...(ctx.args.broad === true ? { broad: true as const } : {}) };
      const snapshot = await request(ctx, 'set-session-folder-path', { folderId, place });
      const folder = snapshot.folders.find(item => item.id === folderId);
      if (!folder) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeFolderUnconfirmed'), '만든 폴더를 확인하지 못했어.');
      return { folderId, path: folder.path ?? null };
    },
    'folder.rename': async ctx => none(request(ctx, 'rename-session-folder', { folderId: ctx.args.folderId, name: ctx.args.name })),
    // The PC validates session tag colors, names and counts.
    'tags.create': async ctx => {
      const name = String(ctx.args.name).normalize('NFC').trim();
      const sessionId = ctx.args.sessionId;
      const snapshot = await request(ctx, 'create-tag', { name, color: ctx.args.color, ...(sessionId ? { sessionId } : {}) });
      // PC uniqueness checks ensure a single case-insensitive name match.
      const tag = (snapshot.tags ?? []).find(item => item.name !== undefined && item.name.toLowerCase() === name.toLowerCase());
      if (!tag) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeTagUnconfirmed'), '만든 태그를 확인하지 못했어.');
      return { tagId: tag.id };
    },
    'tags.update': async ctx => none(request(ctx, 'update-tag', { tagId: ctx.args.tagId,
      // Normalize to NFC as in tags.create so the contract's NFC length matches the length received by the PC.
      ...(typeof ctx.args.name === 'string' ? { name: ctx.args.name.normalize('NFC').trim() } : ctx.args.name === null ? { name: null } : {}), ...(ctx.args.color !== undefined ? { color: ctx.args.color } : {}) })),
    'tags.delete': async ctx => none(request(ctx, 'delete-tag', { tagId: ctx.args.tagId })),
    'session.setTag': async ctx => none(request(ctx, 'set-session-tag', { sessionId: ctx.args.sessionId, tagId: ctx.args.tagId })),
    // The PC enforces idle-only changes and prevents cycles in child session relationships.
    'session.setParent': async ctx => none(request(ctx, 'session-set-parent', { sessionId: ctx.args.sessionId, parentSessionId: ctx.args.parentId })),
    'session.detachParent': async ctx => none(request(ctx, 'session-detach-parent', { sessionId: ctx.args.sessionId })),
    'folder.remove': async ctx => {
      await request(ctx, 'remove-session-folder', { folderId: ctx.args.folderId });
      host.notice(`${ctx.device.name}에서 대화 폴더를 지웠어.`);
      return undefined;
    },
    'session.delete': async ctx => {
      await request(ctx, 'delete-session', { sessionId: ctx.args.sessionId });
      host.notice(`${ctx.device.name}에서 대화를 휴지통으로 옮겼어.`);
      return { undoUntil: new Date(Date.now() + 12_000).toISOString() };
    },
    'session.undoDelete': async ctx => none(request(ctx, 'undo-delete-session', { sessionId: ctx.args.sessionId })),
    'session.readTrash': async ctx => {
      const view = await request(ctx, 'read-trash') as unknown as TrashView;
      return { items: view.items.map(({ id, title, movedAt, deleteAt, bytes }) => ({ sessionId: id, title, movedAt: new Date(movedAt).toISOString(),
        ...(deleteAt === null ? {} : { deleteAt: new Date(deleteAt).toISOString() }), ...(bytes === undefined ? {} : { bytes }) })),
        ...(view.keepDays === null ? {} : { keepDays: view.keepDays }) };
    },
    'session.markSeen': async ctx => none(request(ctx, 'mark-seen', { sessionId: ctx.args.sessionId, through: ctx.args.through })),

    // New sessions and folder selection
    'pc.browse': async ctx => {
      const purpose = String(ctx.args.purpose);
      const hostPurpose = purpose === 'files' ? 'files' : purpose === 'save' ? 'save' : PICK_PURPOSES[purpose]?.[0] ?? purpose;
      const result = await main(ctx, 'remote:browse', { path: ctx.args.path, purpose: hostPurpose }) as { path: string; parent: string | null; entries: Json[]; truncated: boolean };
      const out: Json = { path: result.path, entries: result.entries, truncated: result.truncated };
      if (result.parent) out.parent = result.parent;
      return out;
    },
    'pc.pick': async ctx => {
      const purpose = String(ctx.args.purpose);
      const paths = ctx.args.paths as string[];
      if (purpose !== 'files' && purpose !== 'archive' && paths.length !== 1) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.pickOneFolder'), '폴더는 하나만 골라 줘.');
      const real: string[] = [];
      for (const path of paths) {
        let chosen = '';
        for (const hostPurpose of PICK_PURPOSES[purpose] ?? []) chosen = String(await main(ctx, 'remote:pick', { path, purpose: hostPurpose }));
        real.push(chosen);
      }
      const pickId = randomUUID();
      const result = { pickId };
      try {
        guardCtx(ctx);
        if (ctx.device.permission !== 'full') return result;
      } catch { return result; }
      const now = Date.now();
      for (const [id, item] of picks) if (item.expiresAt <= now) picks.delete(id);
      picks.set(pickId, { deviceId: ctx.device.id, purpose, paths: real, expiresAt: now + PICK_MS, registryEpoch: ctx.auth.registryEpoch, keyHash: ctx.auth.keyHash });
      return result;
    },
    'session.create': async ctx => {
      // Send only noFolder for sessions without a workspace, skipping folder resolution as on PC. The contract already rejects multiple destinations.
      const destination = ctx.args.noFolder === true ? { noFolder: true as const } : { projectPath: onePath(ctx, ctx.args, ['new-chat']) };
      const snapshot = await request(ctx, 'create-session', { ...destination, model: ctx.args.model, ...(ctx.args.engine ? { engine: ctx.args.engine } : {}),
        ...(typeof ctx.args.account === 'string' ? { account: ctx.args.account } : {}), ...(ctx.args.folderId ? { folderId: ctx.args.folderId } : {}),
        ...(typeof ctx.args.projectId === 'string' ? { projectId: ctx.args.projectId } : {}),
        ...(typeof ctx.args.parentSessionId === 'string' ? { parentSessionId: ctx.args.parentSessionId } : {}),
        ...(ctx.args.place === 'chat-folder' || ctx.args.place === 'here' ? { place: ctx.args.place } : {}),
        // Phones send web policy only to PCs advertising web-sources. The backend validates it and reports invalid site lists.
        ...(ctx.args.web ? { web: ctx.args.web } : {}),
        ...(ctx.args.terminal ? { terminal: true } : {}), ...(ctx.args.effort !== undefined ? { effort: ctx.args.effort } : {}), effortStrict: true });
      if (!snapshot.session) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeSessionUnconfirmed'), '만든 대화를 확인하지 못했어.');
      return { sessionId: snapshot.session.id };
    },

    // Rewind and branching use the envelope ID as backend requestId. Repeated IDs return the same operation's status.
    'restore.plan': async ctx => {
      const plan = await request(ctx, 'restore-plan', { sessionId: ctx.args.sessionId, ...(ctx.args.turnId ? { turnId: ctx.args.turnId } : {}),
        ...(ctx.args.opId ? { opId: ctx.args.opId } : {}) }) as unknown as RestorePlan;
      const out: Json = { ok: plan.ok, kind: plan.kind, title: plan.title, hash: plan.hash };
      if (plan.reason) out.reason = plan.reason;
      if (plan.turnId) out.turnId = plan.turnId;
      if (plan.opId) out.opId = plan.opId;
      if (plan.items.length > RESTORE_ITEM_LIMIT) {
        return { ...out, ok: false, reason: '바뀐 파일이 너무 많아 폰에서는 되돌릴 수 없어. PC 에서 해 줘.', hash: '', items: [], otherSessions: [] };
      }
      return { ...out,
        items: plan.items.map(item => {
          const entry: Json = { path: item.path, group: item.group };
          for (const key of ['wouldDo', 'reason', 'note'] as const) if (item[key] !== undefined) entry[key] = item[key];
          // Legacy records lack a temporary flag. Redact only marked plans and records of kind temporary.
          if (item.temporary) { if (item.note !== undefined) entry.note = TEMPORARY_NOTE; if (item.sessionTitle !== undefined) entry.sessionTitle = TEMPORARY_TITLE; }
          else if (item.sessionTitle !== undefined) entry.sessionTitle = item.sessionTitle;
          return entry;
        }),
        otherSessions: plan.otherSessions.map(item => item.temporary ? { title: TEMPORARY_TITLE } : { sessionId: item.sessionId, title: item.title }) };
    },
    'restore.run': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      const turnId = String(ctx.args.turnId);
      const overwrite = ctx.args.overwrite as string[];
      if (ctx.args.forBranch === true && !overwrite.length) {
        // As in desktop restore-ui.ts, reject combined restore when all files are protected and none selected for overwrite, since no files would be restored.
        const plan = await request(ctx, 'restore-plan', { sessionId, turnId }) as unknown as RestorePlan;
        const protect = plan.items.filter(item => item.group === 'protect').length;
        if (plan.ok && protect && protect === plan.items.length) throw refuseWire(409, 'conflict', wire('wireDoor.refuse.revertNothing'), '되돌릴 파일이 없어. 보호 중인 파일은 덮어쓰기를 골라야 해.');
      }
      return restoreOp(ctx, 'restore-run', { sessionId, turnId, planHash: ctx.args.planHash, overwrite });
    },
    'restore.undo': async ctx => restoreOp(ctx, 'restore-undo', { sessionId: ctx.args.sessionId, opId: ctx.args.opId, planHash: ctx.args.planHash, overwrite: ctx.args.overwrite }),
    'branch.create': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      const startOp = typeof ctx.args.startOp === 'string' ? ctx.args.startOp : undefined;
      if (startOp) {
        // For combined restore, skip branching if file restoration is incomplete or has skipped items.
        const open = await readCtx<RemoteOpen>(ctx, { kind: 'remote-open', sessionId, turnLimit: 1 });
        const mark = open.state.session?.restores?.find(item => item.id === startOp);
        if (!mark) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.revertRunNotFound'), '파일을 되돌린 작업을 찾을 수 없어. 갈래를 만들지 않았어.');
        if (mark.stage !== 'done') throw refuseWire(409, 'conflict', wire('wireDoor.refuse.revertIncomplete'), '파일 되돌리기가 아직 끝나지 않았거나 끝까지 하지 못했어. 갈래를 만들지 않았어.');
        if (mark.skipped > 0 && ctx.args.acceptSkipped !== true) throw refuseWire(400, 'confirm-required', wire('wireDoor.refuse.revertSkipped', { n: mark.skipped }), `파일 ${mark.skipped}개를 건너뛰었어. 그래도 대화 갈래를 만들려면 확인이 필요해.`);
      }
      // With send, create an edit branch as on PC and pass the supplied fields unchanged to input.send.
      const send = ctx.args.send as Json | undefined;
      // Duplicate sessions via a rewind branch with whole as in duplicate-chat.ts. The contract rejects combinations with send, startOp or acceptSkipped.
      const whole = ctx.args.whole === true;
      let snapshot: Snapshot;
      try {
        snapshot = await request(ctx, 'branch-create', { sessionId, atTurnId: ctx.args.atTurnId, branchKind: send ? 'edit' : 'rewind', requestId: ctx.id, ...(startOp ? { startOp } : {}), ...(send ? { input: { send } } : {}), ...(whole ? { whole: true } : {}) });
      } catch (error) {
        // Missing inputs produce BRANCH_MISSING_PREFIX followed by one name per line. Match only the prefix.
        const message = error instanceof Error ? error.message : '';
        const at = send ? message.indexOf(BRANCH_MISSING_PREFIX) : -1;
        if (at < 0) throw error;
        const list = message.slice(at + BRANCH_MISSING_PREFIX.length).split('\n').map(item => item.trim()).filter(Boolean).join(', ');
        throw refuseWire(400, 'confirm-required', wire('wireDoor.refuse.branchMissing', { list }), `다시 싣지 못하는 입력이 있어: ${list}. 빼고 보내려면 확인이 필요해.`);
      }
      if (!snapshot.session) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeBranchUnconfirmed'), '만든 갈래를 확인하지 못했어.');
      if (!send) return { sessionId: snapshot.session.id };
      // check creates nothing, so return the original session ID.
      if ((send as { check?: unknown }).check === true) return { sessionId: snapshot.session.id, checked: true };
      const branch = snapshot.session.branch;
      return { sessionId: snapshot.session.id, ...(branch?.first?.error ? { firstError: branch.first.error } : {}), ...(branch?.missing?.length ? { missing: branch.missing } : {}) };
    },
    'session.relocate': async ctx => {
      const destination = ctx.args.noFolder === true ? { noFolder: true } : { projectPath: onePath(ctx, ctx.args, ['relocate']) };
      await request(ctx, 'relocate-session', { sessionId: ctx.args.sessionId, ...destination });
      host.notice(`${ctx.device.name}에서 대화의 작업 폴더를 옮겼어.`);
      return undefined;
    },

    // Sending and execution. Forward the phone request ID as requestId for the five app actions supporting IDs.
    'turn.send': async ctx => none(request(ctx, 'send', { sessionId: ctx.args.sessionId, requestId: sendRequestId(ctx.args.waitId as string | undefined, ctx.more ?? NO_MORE, ctx.id), text: ctx.args.text,
      ...(ctx.args.attachmentIds ? { attachmentIds: ctx.args.attachmentIds } : {}), ...(ctx.args.draftRevision !== undefined ? { draftRevision: ctx.args.draftRevision } : {}),
      ...(ctx.args.budgetSize !== undefined ? { budgetSize: ctx.args.budgetSize as BudgetSize } : {}) })),
    'turn.stop': async ctx => none(request(ctx, 'stop', { sessionId: ctx.args.sessionId })),
    'turn.repeat': async ctx => none(request(ctx, 'repeat-turn', { sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, requestId: ctx.id })),
    'turn.continueWithAccount': async ctx => none(request(ctx, 'continue-with-account', { sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, account: ctx.args.account })),
    'turn.resolveUnknown': async ctx => none(request(ctx, 'resolve-unknown', { sessionId: ctx.args.sessionId, turnId: ctx.args.turnId })),
    'app.retrySave': async ctx => none(request(ctx, 'retry-save')),
    'session.compact': async ctx => none(request(ctx, 'compact', { sessionId: ctx.args.sessionId, requestId: ctx.id,
      ...(ctx.args.draftRevision !== undefined ? { draftRevision: ctx.args.draftRevision } : {}) })),
    'session.setModel': async ctx => none(request(ctx, 'set-session-model', { sessionId: ctx.args.sessionId, model: ctx.args.model,
      ...(ctx.args.engine ? { engine: ctx.args.engine } : {}), ...('account' in ctx.args ? { account: ctx.args.account } : {}),
      ...(ctx.args.effort !== undefined ? { effort: ctx.args.effort } : {}) })),
    'session.summarizeHandoff': async ctx => none(request(ctx, 'summarize-handoff', { sessionId: ctx.args.sessionId, requestId: ctx.id })),
    'session.restartHere': async ctx => none(request(ctx, 'restart-session', { sessionId: ctx.args.sessionId, requestId: ctx.id, documents: ctx.args.documents,
      afterTurnId: ctx.args.afterTurnId, askId: ctx.args.askId, sendNext: ctx.args.sendNext })),
    'delegation.stop': async ctx => none(request(ctx, 'stop-delegation', { sessionId: ctx.args.sessionId, delegationId: ctx.args.delegationId })),
    'delegation.release': async ctx => none(request(ctx, 'delegation-release', { sessionId: ctx.args.sessionId, delegationId: ctx.args.delegationId })),
    // phone-delegation.ts uses delegation-view for previews with view access and delegation-change with request() mutation checks.
    // The PC checks ownership by sessionId in service.ts writeItem. Propagate lookup failures unchanged.
    'delegation.applyPreview': async ctx => delegationApplyPreview(ctx.args as unknown as DelegationApplyArgs, delegationHost(ctx)),
    'delegation.apply': async ctx => delegationChange('delegation.apply', ctx.args as unknown as DelegationApplyArgs, delegationHost(ctx)),
    'delegation.scheduleApply': async ctx => delegationChange('delegation.scheduleApply', ctx.args as unknown as DelegationApplyArgs, delegationHost(ctx)),
    'delegation.cancelSchedule': async ctx => delegationChange('delegation.cancelSchedule', ctx.args as unknown as DelegationApplyArgs, delegationHost(ctx)),
    'delegation.discard': async ctx => delegationChange('delegation.discard', ctx.args as unknown as DelegationApplyArgs, delegationHost(ctx)),
    'delegation.undo': async ctx => delegationChange('delegation.undo', ctx.args as unknown as DelegationApplyArgs, delegationHost(ctx)),
    // phone-delegation.ts forwards delegate-direct, delegation-retry and delegation-approval. The PC checks delegation and approval ownership by sessionId.
    'delegation.direct': async ctx => delegationDirect(ctx.args as unknown as DelegationDirectArgs, delegationDirectHost(ctx)),
    'delegation.retry': async ctx => delegationRetry(ctx.args as unknown as { sessionId: string; delegationId: string }, delegationDirectHost(ctx)),
    'delegation.approval': async ctx => delegationApproval(ctx.args as unknown as { sessionId: string; delegationId: string; approvalId: string; decision: 'accept' | 'decline' }, delegationDirectHost(ctx)),
    'attachment.remove': async ctx => none(request(ctx, 'remove-attachment', { sessionId: ctx.args.sessionId, attachmentId: ctx.args.attachmentId })),
    'queue.edit': async ctx => none(request(ctx, 'queue-edit', { sessionId: ctx.args.sessionId, itemId: ctx.args.itemId, text: ctx.args.text })),
    'queue.cancel': async ctx => none(request(ctx, 'queue-cancel', { sessionId: ctx.args.sessionId, itemId: ctx.args.itemId })),
    'queue.sendNow': async ctx => none(request(ctx, 'queue-send', { sessionId: ctx.args.sessionId, itemId: ctx.args.itemId })),
    'queue.resume': async ctx => none(request(ctx, 'queue-resume', { sessionId: ctx.args.sessionId })),
    'queue.clear': async ctx => {
      await request(ctx, 'queue-clear', { sessionId: ctx.args.sessionId });
      host.notice(`${ctx.device.name}에서 멈춘 대기를 비웠어.`);
      return undefined;
    },
    'draft.save': async ctx => {
      try {
        return await main(ctx, 'lair:save-draft', ctx.args.sessionId, ctx.args.text, ctx.args.expectedRevision);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const match = /^LAIR_DRAFT_CONFLICT:(.*)$/s.exec(message);
        if (!match) throw error;
        const current = JSON.parse(match[1]) as { text: string; revision: number };
        // Treat identical text as saved even on revision mismatch. Return a conflict with the current draft if text differs.
        if (current.text === ctx.args.text) return current;
        throw refuseWire(200, 'conflict', wire('wireDoor.refuse.draftChangedElsewhere'), '그 사이 다른 곳에서 초안을 바꿨어.', { draft: current });
      }
    },

    // Approvals and questions
    'approval.respond': async ctx => {
      const { sessionId, turnId, approvalId } = ctx.args as { sessionId: string; turnId: string; approvalId: string };
      const decision = ctx.args.decision === 'accept' ? 'accepted' : 'declined';
      const answers = ctx.args.answers as Record<string, string> | undefined;
      const content = ctx.args.content as Record<string, unknown> | undefined;
      // The app accepts matching decisions without comparing answers. For resolved questions, reject answers differing from the saved one.
      const allowFor = ctx.args.allowFor === 'session' ? 'session' : undefined;
      const [turn] = await readCtx<Array<{ attemptId?: Turn['attemptId']; approvals?: Approval[] }>>(ctx, { kind: 'session-turns', sessionId, turnIds: [turnId] });
      const approval = turn?.approvals?.find(item => item.id === approvalId);
      // Match the target attempt as the backend does. On mismatch, skip early success and let the backend reject it.
      const sameRun = approval !== undefined && approval.attemptId === ctx.args.attemptId && turn?.attemptId === ctx.args.attemptId;
      // Stopping a running app plan resends cancel for an accepted approval. Skip the resolved check and let the backend revalidate.
      const stopsPlan = approval?.kind === 'app-action' && approval.appAction?.plan?.state === 'running' && ctx.args.decision === 'cancel' && content === undefined;
      // Accept special approval answers only from phones advertising elicitation-answer or browser-approvals because other phones lack the cards.
      // Legacy phones still handle browser-action through the standard path with one-time scope.
      const more = ctx.more ?? NO_MORE;
      if (approval?.kind === 'browser-origin' && !more.browser) throw refuseWire(200, 'rejected', wire('wireDoor.refuse.browserOutsideApproval'), '브라우저 바깥 주소 승인은 앱에서 답해 줘.');
      if (approval?.kind === 'browser-handoff' && !more.browser) throw refuseWire(200, 'rejected', wire('wireDoor.refuse.browserTakeoverPc'), '브라우저 넘겨받기는 이 컴퓨터의 Lair 앱에서 해 줘.');
      if (approval?.kind === 'elicitation' && !more.elicitation) throw refuseWire(200, 'rejected', wire('wireDoor.refuse.elicitationUnsupported'), '이 앱 버전은 도구가 묻는 것에 답할 수 없어. 앱을 새 버전으로 바꿔 줘.');
      const raiseToFull = ctx.args.raiseToFull === true;
      // Persistent session grants require structured negotiation, a real command approval, repeat, a nonempty command and accept. The backend rechecks all conditions.
      if (allowFor !== undefined && (ctx.structuredApprovals !== true
        || (approval && (approval.kind !== 'command' || !approval.repeat || !approval.command || ctx.args.decision !== 'accept')))) {
        const notAllowed = wire('wireWork.commandAllows.notAllowed');
        throw refuseWire(200, 'rejected', notAllowed, wireKo(notAllowed));
      }
      // Matching replies to resolved approvals succeed. Forward invalid cancel requests for backend rejection, including cancellation after decline.
      // Even on resolved approvals, let the backend compare full-access escalation history, session values and turn approval mode.
      if (approval && sameRun && approval.status !== 'pending' && !stopsPlan && !raiseToFull && (approval.kind === 'elicitation' || ctx.args.decision !== 'cancel')) {
        // Tool questions distinguish decline and cancel. Only identical replies succeed. Reject others as already answered.
        if (approval.kind === 'elicitation') {
          // Use the backend validation function and comparison rules.
          const checked = approval.elicitation ? checkElicitationResponse(approval.elicitation, ctx.args.decision, content) : undefined;
          if (!checked) throw refuseWire(200, 'rejected', wire('wireDoor.refuse.approvalSettled'), '이미 처리됐거나 끝난 실행의 승인이야. 현재 상태를 다시 확인해 줘.');
          if (!checked.ok) throw refuseWire(200, 'rejected', checked.error, wireKo(checked.error));
          const normalized = checked.content;
          if (approval.action !== ctx.args.decision || !sameElicitationContent(approval.content, normalized)) {
            throw refuseWire(200, 'rejected', wire(approval.action ? 'wireDoor.refuse.alreadyAnswered' : 'wireDoor.refuse.approvalSettled'), approval.action ? '이미 답했어.' : '이미 처리됐거나 끝난 실행의 승인이야. 현재 상태를 다시 확인해 줘.');
          }
          return undefined;
        }
        if (approval.status !== decision) throw refuseWire(200, 'rejected', wire('wireDoor.refuse.approvalSettled'), '이미 처리됐거나 끝난 실행의 승인이야. 현재 상태를 다시 확인해 줘.');
        // One-time and persistent approvals differ in either direction.
        if ((approval.allowedFor === 'session') !== (allowFor === 'session')) {
          const otherChoice = wire('wireWork.commandAllows.otherChoice');
          throw refuseWire(200, 'rejected', otherChoice, wireKo(otherChoice));
        }
        // For accepted takeovers, match the AI continuation choice as the backend does.
        if (approval.kind === 'browser-handoff' && decision === 'accepted' && (approval.handoffNext === 'agent') !== (ctx.args.handoff === 'agent')) {
          const otherChoice = wire('wireWork.commandAllows.otherChoice');
          throw refuseWire(200, 'rejected', otherChoice, wireKo(otherChoice));
        }
        if (approval.kind === 'question' && decision === 'accepted' && JSON.stringify(approval.answers ?? {}) !== JSON.stringify(answers ?? {})) {
          throw refuseWire(200, 'rejected', wire('wireDoor.refuse.answeredOther'), '이미 다른 답으로 처리됐어.');
        }
        return undefined;
      }
      guardCtx(ctx);
      if (ctx.device.permission !== 'full') throw refuseWire(403, 'view-only', wire('wireDoor.refuse.phoneViewOnly'), '이 폰은 보기만 할 수 있어.');
      // Forward decision unchanged, preserving tool cancellations separately from declines.
      await request(ctx, 'respond-approval', { sessionId, turnId, attemptId: ctx.args.attemptId, approvalId, decision: ctx.args.decision, ...respondFields({ raiseToFull: raiseToFull ? true : undefined, scope: ctx.args.scope as string | undefined, handoff: ctx.args.handoff as 'agent' | undefined }, more),
        ...(answers ? { answers } : {}), ...(content ? { content } : {}), ...(allowFor ? { allowFor } : {}) });
      return undefined;
    },

    // For per-session approval mode and persistent grants, the PC handles eligibility, fixed values and first full-access consent. Propagate refusals.
    'session.setApproval': async ctx => setSessionApproval(ctx.args as { sessionId: string; approval: ApprovalMode | null }, chatMoreHost(ctx)),
    'commandAllows.list': async ctx => listCommandAllows(ctx.args as { sessionId: string; offset?: number }, chatMoreHost(ctx)),
    'commandAllows.remove': async ctx => removeCommandAllow(ctx.args as { sessionId: string; allowId: string }, chatMoreHost(ctx)),

    // phone-chat-more.ts delegates takeover, send cancellation, multi-session sends, budget answers, speed and MCP checks and limits to the PC.
    'turn.sendCancel': async ctx => cancelSentSend(ctx.args as { sessionId: string; turnId: string; steerId?: string }, chatMoreHost(ctx)),
    'turn.multiSend': async ctx => {
      const result = await multiSendTargets(ctx.args as { text: string; targets: Array<{ sessionId: string; requestId: string; budgetSize?: BudgetSize }> }, chatMoreHost(ctx));
      // Count accepted target sessions as participation as in turn.send. Ignore tracking failures when returning results.
      for (const item of result.results as Array<{ sessionId: string; ok: boolean }>) if (item.ok) void host.push.participated(ctx.device, ctx.auth, item.sessionId).catch(() => undefined);
      return result;
    },
    'budget.decide': async ctx => decideBudget(ctx.args as { sessionId: string; budgetId: string; choice: 'extend' | 'end'; size?: BudgetSize }, chatMoreHost(ctx)),
    'session.setSpeed': async ctx => setSessionSpeed(ctx.args as { sessionId: string; speed: string | null }, chatMoreHost(ctx)),
    'session.setMcp': async ctx => setSessionMcp(ctx.args as { sessionId: string; serverId: string; off: boolean }, chatMoreHost(ctx)),
    'session.mcpServers': async ctx => listSessionMcp(ctx.args as { sessionId: string }, chatMoreHost(ctx)),

    // Attention
    'attention.list': async ctx => {
      const meta = await readCtx<RemoteMeta>(ctx, { kind: 'remote-meta' });
      const browser = ctx.more?.browser === true;
      const items = phoneAttention(meta.attention, browser);
      // Report scheduling failures separately in problems, excluding them from items and badge.
      return { items: items.map(item => attentionOf(item, ctx.structuredApprovals === true, browser)), badge: items.length, problems: attentionProblemsOf(meta.attention) };
    },
    'attention.markAllSeen': async ctx => none(request(ctx, 'mark-all-seen')),

    // Schedules
    // Use the backend machine's timezone as in service.ts snapshot scheduleZone. Phones reload the list after changes without a new subscription.
    'schedules.list': async ctx => {
      const result = await main(ctx, 'lair:request', { kind: 'schedule-list' }) as ScheduleListResult;
      return { schedules: result.schedules.map(scheduleOf), scheduleZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    },
    'schedules.action': async ctx => none(request(ctx, 'schedule-action', { id: ctx.args.id, action: ctx.args.action })),
    // The PC validates schedule times, recurrence, limits, folders and accounts. Forward refusals unchanged.
    // List views include all save fields but only indicate precheck presence. Fetch precheck text via schedule-precheck-get for full access. Read-only phones get null.
    'schedules.read': async ctx => {
      const result = await main(ctx, 'lair:request', { kind: 'schedule-list' }) as ScheduleListResult;
      const view = result.schedules.find(item => item.id === ctx.args.id);
      if (!view) throw refuseWire(404, 'not-found', wire('wireWork.schedule.notFound'), /* i18n-keep: Fallback for legacy connections. */ '예약을 찾을 수 없어.');
      const raw = view.precheck && ctx.device.permission === 'full' ? await request(ctx, 'schedule-precheck-get', { id: view.id }) as unknown as { precheck?: SchedulePrecheck } : undefined;
      const precheck: SchedulePrecheck | null = raw?.precheck ?? null;
      const schedule: ScheduleInput = {
        name: view.name, prompt: view.prompt, repeat: view.repeat, engine: view.engine, model: view.model, projectPath: view.projectPath,
        ...(view.engineAny ? { engineAny: view.engineAny } : {}),
        ...(view.startFallback !== undefined ? { startFallback: view.startFallback } : {}),
        ...(view.effort !== undefined ? { effort: view.effort } : {}),
        ...(view.account !== undefined ? { account: view.account } : {}),
        ...(view.projectId !== undefined ? { projectId: view.projectId } : {}),
        ...(view.isolation !== undefined ? { isolation: view.isolation } : {}),
        ...(precheck ? { precheck } : {}),
        ...(view.stop !== undefined ? { stop: view.stop } : {}),
        ...(view.chat !== undefined ? { chat: view.chat } : {}),
        ...(view.notifyParent !== undefined ? { notifyParent: view.notifyParent } : {}),
      };
      return { schedule, precheck };
    },
    // Phone saves lack script, local and taskForm. The PC backend rejects overwrites of existing tasks immediately before writing.
    'schedules.save': async ctx => none(request(ctx, 'schedule-save', ctx.args)),
    'schedules.link': async ctx => none(request(ctx, 'schedule-link', ctx.args)),
    'schedules.run': async ctx => none(request(ctx, 'schedule-action', { id: ctx.args.id, action: 'run', requestId: ctx.args.requestId, ...(ctx.args.eventKey !== undefined ? { eventKey: ctx.args.eventKey } : {}) })),
    'schedules.seen': async ctx => none(request(ctx, 'schedule-action', { id: ctx.args.id, action: 'seen' })),
    'schedules.resumeTask': async ctx => none(request(ctx, 'task-resume', ctx.args)),

    // Full records
    'record.handoff': async ctx => readCtx(ctx, { kind: 'read-handoff', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId }),
    'record.compaction': async ctx => readCtx(ctx, { kind: 'read-compaction', sessionId: ctx.args.sessionId, compactionId: ctx.args.compactionId }),
    'record.delegation': async ctx => {
      const raw = await readCtx<Awaited<ReturnType<DelegationBridge['readDelegation']>>>(ctx, { kind: 'read-delegation', sessionId: ctx.args.sessionId, delegationId: ctx.args.delegationId });
      const out: Json = { task: raw.task, result: raw.result };
      if (raw.partialResult !== undefined) out.partialResult = raw.partialResult;
      if (raw.missing) out.missing = true;
      // Include optional detailed snapshots even for v1. delegationOf adapts them to the connection version.
      if (raw.delegation) out.delegation = delegationOf(raw.delegation as Delegation, ctx.contract ?? 1);
      if (raw.activity?.length) {
        out.activity = raw.activity.map(item => {
          const entry: Json = { id: item.id, kind: item.kind, tool: item.tool, state: item.state, at: item.at };
          if (item.target !== undefined) entry.target = item.target;
          if (item.exitCode !== undefined) entry.exitCode = item.exitCode;
          if (item.outputTail !== undefined) entry.outputTail = item.outputTail;
          if (item.outputTruncated) entry.outputTruncated = true;
          return entry;
        });
      }
      return out;
    },
    // phone-delegation.ts paginates delegation-steer-text by character. Read-only devices can fetch it.
    'record.delegationSteer': async ctx => delegationSteerText(ctx.args as unknown as { sessionId: string; turnId: string; steerId: string; offset?: number }, delegationHost(ctx)),
    // Read-only devices can fetch approval evidence. PC browser-capture rejects temporary sessions via the remote flag and checks IDs via captureListed without hiddenSessions.
    'record.browserCapture': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      const result = await main(ctx, 'lair:request', { kind: 'browser-capture', sessionId, turnId: ctx.args.turnId, captureId: ctx.args.captureId }) as { dataUrl: string };
      return { dataUrl: result.dataUrl };
    },
    'record.delivery': async ctx => readCtx(ctx, { kind: 'read-delivery', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId }),
    // Read-only devices can view candidate file changes through branch-view. PC writeTarget checks session ownership of delegations and candidates.
    'record.delegationFile': async ctx => {
      const path = String(ctx.args.path);
      const result = await main(ctx, 'lair:request', { kind: 'branch-view', action: 'delegation-file', sessionId: ctx.args.sessionId, delegationId: ctx.args.delegationId, attemptId: ctx.args.attemptId, path }) as { baseFile?: BaseFileView };
      if (!result.baseFile || result.baseFile.path !== path) throw refuseWire(404, 'not-found', wire('wireRequests.service.filePathUnknown'), /* i18n-keep: Fallback for legacy connections. */ '파일 경로를 확인할 수 없어.');
      return delegationFileOf(result.baseFile);
    },

    // Files
    'files.session': async ctx => {
      const result = await main(ctx, 'lair:list-session-files', ctx.args.sessionId, ctx.args.filter) as Json;
      const out: Json = { items: result.items, total: result.total, broken: result.broken };
      if (result.deleted !== undefined) out.deleted = result.deleted;
      if (result.size !== undefined) out.size = result.size;
      return out;
    },
    'files.workspace': async ctx => main(ctx, 'lair:list-workspace-files', ctx.args.scope, ctx.args.query),
    'files.watch': async ctx => {
      const watching = await main(ctx, 'lair:watch-workspace', ctx.args.scope) === true;
      host.events.setFilesScope(ctx.device.id, watching ? ctx.args.scope as Json : null);
      return { watching };
    },
    'files.sessions': async ctx => main(ctx, 'lair:list-file-sessions'),
    'files.removeUnused': async ctx => {
      const result = await main(ctx, 'lair:remove-unused-files', ctx.args.targets);
      host.notice(`${ctx.device.name}에서 쓰지 않는 첨부 파일을 정리했어.`);
      return result;
    },
    'files.restoreLeftovers': async ctx => main(ctx, 'lair:list-restore-leftovers'),
    'files.removeRestoreLeftover': async ctx => {
      const result = await main(ctx, 'lair:remove-restore-leftover', ctx.args.name) as { bytes: number };
      host.notice(`${ctx.device.name}에서 복원 뒤 옛 기록 폴더를 지웠어.`);
      return { bytes: result.bytes };
    },

    // Views and canvas
    'file.preview': async ctx => {
      const preview = await main(ctx, 'lair:preview-file', ctx.args.target) as FilePreview & { remoteImage?: boolean };
      const out: Json = { name: preview.name, path: preview.path, size: preview.size, kind: preview.kind };
      if (preview.text !== undefined) out.text = preview.text;
      if (preview.notice !== undefined) out.notice = preview.notice;
      if (preview.modifiedAt !== undefined) out.modifiedAt = preview.modifiedAt;
      return out;
    },
    // Return PC mcp-mentionable results unchanged for composer @ suggestions.
    'mcp.mentionable': ctx => request(ctx, 'mcp-mentionable', { ...ctx.args }),
    // Read versions from the session projectPath. PC changes handling in file-versions.ts validates paths and version IDs.
    'file.versions': async ctx => {
      const folder = await sessionFolder(ctx);
      const result = await main(ctx, 'lair:changes', { kind: 'list-file-versions', folder, path: ctx.args.path }) as { versions?: FileVersionList };
      if (!result.versions) throw versionMissing();
      return fileVersionListOf(result.versions);
    },
    'file.version': async ctx => {
      const folder = await sessionFolder(ctx);
      let id = ctx.args.id as string | undefined;
      let base = ctx.args.base as string | undefined;
      if (id === undefined) {
        // For turn comparisons, use before and after checkpoint IDs directly because file-versions uses the same repository checkpoint IDs.
        const [turn] = await readCtx<Array<{ checkpoint?: { before?: string; after?: string } }>>(ctx, { kind: 'session-turns', sessionId: ctx.args.sessionId, turnIds: [ctx.args.turnId] });
        if (!turn?.checkpoint?.after) throw versionMissing();
        id = turn.checkpoint.after;
        base = turn.checkpoint.before;
      }
      const result = await main(ctx, 'lair:changes', { kind: 'read-file-version', folder, path: ctx.args.path, id, ...(base ? { base } : {}) }) as { version?: FileVersionView };
      if (!result.version) throw versionMissing();
      return fileVersionViewOf(result.version);
    },
    'file.canvas': async ctx => {
      const result = await main(ctx, 'lair:file-canvas', ctx.args.target);
      if (!result) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.htmlNotCanvas'), 'HTML 파일을 캔버스로 열 수 없어.');
      return result;
    },

    // Save, export, diagnostics and logs
    'file.saveToPc': async ctx => main(ctx, 'remote:save-file', { target: ctx.args.target, folder: pick(ctx, ctx.args.pickId, ['save'])[0], name: ctx.args.name }),
    'session.export': async ctx => main(ctx, 'remote:export-session', ctx.args.sessionId),
    'session.exportToPc': async ctx => main(ctx, 'remote:export-session-to', { sessionId: ctx.args.sessionId, folder: pick(ctx, ctx.args.pickId, ['save'])[0] }),
    'diagnostics.build': async ctx => main(ctx, 'lair:build-diagnostics', ctx.args.sections),
    'diagnostics.saveToPc': async ctx => main(ctx, 'remote:save-diagnostics', { id: ctx.args.id, folder: pick(ctx, ctx.args.pickId, ['save'])[0] }),
    'logs.list': async ctx => main(ctx, 'remote:logs', { kind: 'list' }),
    'logs.read': async ctx => main(ctx, 'remote:logs', { kind: 'read', name: ctx.args.name, fromEnd: ctx.args.fromEnd }),
    'logs.download': async ctx => main(ctx, 'remote:logs', { kind: 'download', name: ctx.args.name }),

    // Uploads and attachments use the gateway's /lair/upload endpoint.
    'attach.workspaceFiles': async ctx => none(main(ctx, 'lair:attach-workspace-files', ctx.args.sessionId, ctx.args.paths)),
    'attach.pcFiles': async ctx => none(main(ctx, 'remote:attach-pc-files', { sessionId: ctx.args.sessionId, paths: pick(ctx, ctx.args.pickId, ['files']) })),
    'attach.text': async ctx => none(main(ctx, 'lair:attach-text', ctx.args.sessionId, ctx.args.name, ctx.args.text)),

    // Dictation audio chunks use the gateway's /lair/dictation endpoint.
    'dictation.status': async ctx => main(ctx, 'remote:speech', { kind: 'status' }),
    'dictation.prepare': async ctx => none(main(ctx, 'remote:speech', { kind: 'prepare' })),
    'dictation.download': async ctx => main(ctx, 'remote:speech', { kind: 'download' }),
    'dictation.cancelDownload': async ctx => main(ctx, 'remote:speech', { kind: 'cancel-download' }),
    'dictation.delete': async ctx => {
      const result = await main(ctx, 'remote:speech', { kind: 'delete' });
      host.notice(`${ctx.device.name}에서 받아쓰기 모델을 지웠어.`);
      return result;
    },
    'dictation.setLanguage': async ctx => main(ctx, 'remote:speech', { kind: 'set-language', language: ctx.args.language }),

    // Notifications
    'device.push': async ctx => {
      guardCtx(ctx);
      await host.push.set(ctx.device, ctx.args.token as string | null, ctx.args.includeTitle === true, ctx.auth, ctx.args.security === true, ctx.args.prefs as PushPrefs | undefined, ctx.args.language);
      guardCtx(ctx);
      return undefined;
    },
    'device.pushTest': async ctx => {
      if (!host.push.enabled()) throw refuseWire(200, 'feature-off', wire('wireDoor.refuse.phoneNotificationsOff'), '연결한 컴퓨터에서 폰 알림을 모두 껐어.');
      guardCtx(ctx);
      return { sent: await host.push.test(ctx.device, ctx.auth) };
    },

    // Engines, sign-in and accounts
    'engines.status': async ctx => enginesOf(await engines(ctx)),
    // Check installed engine details before requesting updates because backend refusals include commands for users to run.
    'engine.update': async ctx => {
      const engine = String(ctx.args.engine);
      const guide = async (): Promise<PhoneRefusal | undefined> => {
        const by = (await engines(ctx))[engine]?.source?.update?.by;
        if (by === 'app') return undefined;
        return refuseWire(409, 'engine-update', wire(by ? 'wireDoor.refuse.engineUpdateElsewhere' : 'wireDoor.refuse.engineInstallUnknown'), by
          ? '이 설치본은 앱에서 업데이트할 수 없어. 그 컴퓨터에서 설치한 방법대로 업데이트해 줘.'
          : '설치본을 아직 확인하지 못했어. 잠시 뒤 다시 해 줘.');
      };
      const refused = await guide();
      if (refused) throw refused;
      let snapshot: Snapshot;
      try { snapshot = await request(ctx, 'engine-update', { engine }); }
      catch (error) {
        // Suppress backend messages containing commands if the installation changed between validation and dispatch.
        const late = await guide().catch(() => undefined);
        if (late) throw late;
        throw error;
      }
      const jobId = snapshot.engines?.[engine as keyof Snapshot['engines']]?.install?.jobId;
      if (!jobId) throw refuseWire(500, 'internal', wire('wireDoor.refuse.updateJobMissing'), '업데이트 작업 번호를 받지 못했어. 엔진 상태를 다시 확인해 줘.');
      return { jobId };
    },
    'engine.updateCancel': async ctx => {
      // Report IDs unrelated to the current update here to avoid generic backend refusals or false success.
      const current = (await engines(ctx))[String(ctx.args.engine)]?.install?.jobId;
      if (!current || current !== ctx.args.jobId) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.updateJobNotFound'), '그 엔진 업데이트 작업을 찾지 못했어. 이미 끝났거나 취소됐을 수 있어.');
      return none(request(ctx, 'engine-update-cancel', { engine: ctx.args.engine, jobId: ctx.args.jobId }));
    },
    'engine.check': async ctx => none(request(ctx, 'check-engine', ctx.args.engine ? { engine: ctx.args.engine } : {})),
    'engine.checkLimits': async ctx => none(request(ctx, 'check-limits', { engine: ctx.args.engine, ...(ctx.args.account ? { account: ctx.args.account } : {}) })),
    'login.start': async ctx => {
      const engine = String(ctx.args.engine);
      const accountId = ctx.args.accountId as string | undefined;
      const snapshot = accountId ? await request(ctx, 'account-login', { accountId, action: 'start' }) : await request(ctx, 'engine-login', { engine, action: 'start' });
      return loginOf(snapshot, engine, accountId);
    },
    'login.submit': async ctx => {
      const accountId = ctx.args.accountId as string | undefined;
      // Only agy supports default account code entry in remote mode with a pasted URL and code. Preserve app refusals for other engines.
      if (!accountId && ctx.args.engine !== 'agy') throw refuseWire(200, 'rejected', wire('wireDoor.refuse.defaultAccountNoCode'), '기본 계정은 코드 넣기 없이 브라우저 로그인으로 끝나. 추가 계정만 코드를 넣어.');
      await (accountId ? request(ctx, 'account-login', { accountId, action: 'submit', code: ctx.args.code }) : request(ctx, 'engine-login', { engine: ctx.args.engine, action: 'submit', code: ctx.args.code }));
      return undefined;
    },
    'login.cancel': async ctx => none(ctx.args.accountId ? request(ctx, 'account-login', { accountId: ctx.args.accountId, action: 'cancel' }) : request(ctx, 'engine-login', { engine: ctx.args.engine, action: 'cancel' })),
    'login.dismiss': async ctx => none(ctx.args.accountId ? request(ctx, 'account-login', { accountId: ctx.args.accountId, action: 'dismiss' }) : request(ctx, 'engine-login', { engine: ctx.args.engine, action: 'dismiss' })),
    'login.logout': async ctx => {
      if (ctx.args.accountId) await request(ctx, 'account-login', { accountId: ctx.args.accountId, action: 'logout' });
      else await request(ctx, 'engine-login', { engine: ctx.args.engine, action: 'logout' });
      host.notice(`${ctx.device.name}에서 엔진 로그아웃을 했어.`);
      return undefined;
    },
    'account.create': async ctx => {
      const engine = String(ctx.args.engine);
      const name = String(ctx.args.name).normalize('NFC').trim();
      const before = new Set(((await engines(ctx))[engine]?.accounts ?? []).map(item => item.id));
      const snapshot = await request(ctx, 'account-create', { engine, name });
      const created = (snapshot.engines?.[engine as keyof Snapshot['engines']]?.accounts ?? []).find(item => !before.has(item.id));
      if (!created) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeAccountUnconfirmed'), '만든 계정을 확인하지 못했어.');
      return { accountId: created.id };
    },
    'account.delete': async ctx => {
      // The backend rejects removing a new-chat default without a replacement and supplies a wire key. Forward replacement only when explicitly supplied.
      await request(ctx, 'account-delete', { accountId: ctx.args.accountId, ...(ctx.args.replacement !== undefined ? { replacement: ctx.args.replacement } : {}) });
      host.notice(`${ctx.device.name}에서 엔진 추가 계정을 지웠어.`);
      return undefined;
    },
    // For v2 account management, account 'default' means engine sign-in.
    'account.rename': async ctx => none(request(ctx, 'account-rename', { engine: ctx.args.engine, account: ctx.args.account, name: ctx.args.name })),
    'account.setDefault': async ctx => none(request(ctx, 'set-default-account', { engine: ctx.args.engine, account: ctx.args.account })),
    'login.remove': async ctx => none(request(ctx, 'engine-login-remove', { engine: ctx.args.engine, ...(ctx.args.replacement !== undefined ? { replacement: ctx.args.replacement } : {}) })),
    'login.restore': async ctx => none(request(ctx, 'engine-login-restore', { engine: ctx.args.engine })),
    // Return backend refusals for executable selection as rejected with the original backend message.
    'engine.setPath': async ctx => {
      const result = await request(ctx, 'engine-path', { engine: ctx.args.engine, path: ctx.args.path }) as unknown as EnginePathResult;
      const noted = (note: { text: string; textI18n?: WireText }): Json => ({ text: note.text, ...(isWireText(note.textI18n) ? { textI18n: { key: note.textI18n.key, ...(note.textI18n.args ? { args: scrubWireArgs(note.textI18n.args) } : {}) } } : {}) });
      if (result.rejected) return { rejected: true, engine: result.engine, reason: result.reason, ...noted(result) };
      const out: Json = { engines: enginesOf(result.engines as Record<string, EngineInfo>) };
      if (result.warning) out.warning = { reason: result.warning.reason, ...noted(result.warning) };
      return out;
    },

    // Terminals stream over the event connection.
    'terminal.shells': async ctx => main(ctx, 'lair:terminal-shells'),
    'terminal.list': async ctx => terminalList(ctx),
    'terminal.open': async ctx => {
      const terminalId = `t-${randomUUID()}`;
      if (ctx.args.kind === 'engine') {
        const created = await main(ctx, 'lair:terminal-create', terminalId, { sessionId: ctx.args.sessionId }) as { id: string; resumed?: boolean };
        return created.resumed ? { terminalId: created.id, resumed: true } : { terminalId: created.id };
      }
      const cwd = await terminalFolder(ctx, ctx.args);
      const created = await main(ctx, 'lair:terminal-create', terminalId, { ...(ctx.args.shellId ? { shellId: ctx.args.shellId } : {}), cwd }) as { id: string };
      return { terminalId: created.id };
    },
    'terminal.close': async ctx => {
      const terminalId = String(ctx.args.terminalId);
      const resolve = (ctx.args.resolve ?? {}) as { closeTerminals?: boolean };
      if (resolve.closeTerminals !== true) {
        const busy = (await busyTerminals(ctx)).filter(item => item.terminalId === terminalId);
        if (busy.length) throw refuseWire(200, 'pc-blocked', wire('wireDoor.refuse.terminalBusyProgram', { program: busy[0].program }), `프로그램(${busy[0].program})이 도는 터미널이야. 닫으면 그 프로그램도 끝나.`, { blockers: [{ kind: 'busy-terminals', items: busy }] });
      }
      await main(ctx, 'lair:terminal-kill', terminalId);
      return undefined;
    },

    // Projects
    'project.add': async ctx => {
      const path = onePath(ctx, ctx.args, ['project', 'new-chat', 'relocate']);
      const snapshot = await request(ctx, 'add-project', { path, ...(ctx.args.trust || ctx.args.broad ? { trust: true } : {}), ...(ctx.args.broad ? { broad: true } : {}) });
      const project = snapshot.projects.find(item => item.path === path) ?? [...snapshot.projects].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!project) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeProjectUnconfirmed'), '등록한 프로젝트를 확인하지 못했어.');
      return { projectId: project.id };
    },
    'project.remove': async ctx => {
      const resolve = (ctx.args.resolve ?? {}) as { closeTerminals?: boolean };
      const rows = await readCtx<RemoteRows>(ctx, { kind: 'remote-rows' });
      const project = rows.projects?.find(item => item.id === ctx.args.projectId);
      if (!project) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.projectNotFound'), '프로젝트를 찾을 수 없어.');
      const busy = await busyTerminals(ctx, project.path);
      if (busy.length && resolve.closeTerminals !== true) throw refuseWire(200, 'pc-blocked', wire('wireDoor.refuse.projectTerminalsBusy', { n: busy.length }), `이 프로젝트에 프로그램이 도는 터미널이 ${busy.length}개 있어.`, { blockers: [{ kind: 'busy-terminals', items: busy }] });
      for (const item of busy) await main(ctx, 'lair:terminal-kill', item.terminalId);
      await request(ctx, 'remove-project', { projectId: ctx.args.projectId });
      host.notice(`${ctx.device.name}에서 프로젝트 등록을 해제했어.`);
      return undefined;
    },
    // Resolve paths with the project.add picker purpose. The PC gateway and backend check picker evidence, external paths, broad scope and count limits.
    'folder.inspectScope': async ctx => request(ctx, 'inspect-folder-scope', { path: onePath(ctx, ctx.args, ['project', 'new-chat', 'relocate']) }),
    'project.folders.set': async ctx => none(request(ctx, 'set-project-folders', { projectId: ctx.args.projectId,
      folders: (ctx.args.folders as Json[]).map(item => onePath(ctx, item, ['project', 'new-chat', 'relocate'])), ...(ctx.args.broad === true ? { broad: true } : {}) })),
    // Return the PC plan verbatim for dryRun. Commit returns UI state, so omit the phone payload.
    'project.relocate': async ctx => {
      const { pickId: _pickId, ...fields } = ctx.args;
      const done = await request(ctx, 'relocate-project', { ...fields, path: onePath(ctx, ctx.args, ['project', 'new-chat', 'relocate']) });
      return ctx.args.dryRun === true ? done : undefined;
    },
    // Forward rename-project arguments unchanged. No path means no pickId. Return the PC preview plan and no commit payload.
    'project.rename': async ctx => {
      const done = await request(ctx, 'rename-project', ctx.args);
      return ctx.args.dryRun === true ? done : undefined;
    },
    // Pass project group and saved filter mutations through unchanged for PC validation and refusal.
    'projectGroups.create': async ctx => none(request(ctx, 'create-project-group', ctx.args)),
    'projectGroups.update': async ctx => none(request(ctx, 'update-project-group', ctx.args)),
    'projectGroups.delete': async ctx => none(request(ctx, 'delete-project-group', ctx.args)),
    'project.setGroup': async ctx => none(request(ctx, 'set-project-group', ctx.args)),
    'projectFilters.create': async ctx => none(request(ctx, 'create-project-filter', ctx.args)),
    'projectFilters.update': async ctx => none(request(ctx, 'update-project-filter', ctx.args)),
    'projectFilters.delete': async ctx => none(request(ctx, 'delete-project-filter', ctx.args)),
    // Read remote rows and metadata once per call and compute via src/logic/project-view.ts without watching or caching. This host always records projectId.
    'projects.view': async ctx => {
      const [rows, meta] = await Promise.all([readCtx<RemoteRows>(ctx, { kind: 'remote-rows' }), readCtx<RemoteMeta>(ctx, { kind: 'remote-meta' })]);
      const { projectGroups, projectFilters } = meta.settings as RemoteMeta['settings'] & { projectGroups: Snapshot['projectGroups']; projectFilters: Snapshot['projectFilters'] };
      const projects = rows.projects ?? [];
      const groupIds = new Set(projectGroups.map(group => group.id));
      const stats = computeProjectStats(rows.rows, projects, meta.attention, summary => summary.projectId ?? '');
      const clock = viewClock();
      const given = ctx.args.rule as ProjectFilterRule | undefined;
      return {
        groups: projectGroups,
        filters: projectFilters.map(filter => ({ ...filter,
          projectIds: projects.filter(project => projectMatches(effectiveRule(filter.rule, groupIds), project, stats.get(project.id), clock, groupIds)).map(project => project.id) })),
        ...(given ? { projectIds: projects.filter(project => projectMatches(effectiveRule(given, groupIds), project, stats.get(project.id), clock, groupIds)).map(project => project.id) } : {}),
        stats: Object.fromEntries([...stats].filter(([id]) => id !== '')),
        dayStart: clock.dayStart, nameMax: PROJECT_GROUP_NAME_MAX, groupMax: PROJECT_GROUP_MAX };
    },

    // Servers support pane sets. request checks read-only access. The PC checks size and the nine-set limit and returns excess sets in overflow.
    'paneSets.read': ctx => request(ctx, 'pane-sets-read'),
    'paneSets.save': ctx => {
      // Reject layouts the PC would skip entirely, including duplicate pane IDs, ratios outside 0–1 and excessive pane counts.
      // Submit the parsed layout with later duplicate sessions cleared. Keeping duplicates in the backend would break deletion merges with the normalized PC copy.
      const upsert = (ctx.args.upsert ?? []) as readonly { layout: unknown }[];
      const layouts = upsert.map(item => parseLayout(JSON.stringify(item.layout)));
      const bad = layouts.findIndex(layout => !layout);
      if (bad >= 0) throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.badArgs', { where: `upsert.${bad}.layout`, detail: 'layout' }), `인자 형식이 맞지 않아(upsert.${bad}.layout)`);
      return request(ctx, 'pane-sets-save', {
      // Ignore grid even from legacy phones. Only the PC window supplies screen dimensions.
      ...(ctx.args.upsert !== undefined ? { upsert: upsert.map((item, index) => ({ ...item, layout: layouts[index] })) } : {}),
      ...(ctx.args.removed !== undefined ? { removed: ctx.args.removed } : {}),
      ...(ctx.args.order !== undefined ? { order: ctx.args.order } : {}),
      ...(ctx.args.revision !== undefined ? { revision: ctx.args.revision } : {}),
      });
    },

    // Route notes and boards through existing main process endpoints. The PC handles permissions, conflicts and limits. The main process derives actor from the source.
    'notes.list': async ctx => main(ctx, 'lair:notes-list'),
    'notes.read': async ctx => main(ctx, 'lair:note-read', ctx.args.id),
    // Match only the LAIR_NOTE_CONFLICT: prefix and return the current note from the following JSON instead of throwing.
    'notes.save': async ctx => {
      try { return await main(ctx, 'lair:note-save', ctx.args.id, ctx.args.body, ctx.args.expectedRevision); }
      catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (!message.startsWith(NOTE_CONFLICT_PREFIX)) throw error;
        let current: unknown;
        try { current = JSON.parse(message.slice(NOTE_CONFLICT_PREFIX.length)); } catch { throw error; }
        return { conflict: true, current };
      }
    },
    'notes.delete': async ctx => none(main(ctx, 'lair:note-delete', ctx.args.id)),
    'boards.list': async ctx => main(ctx, 'lair:boards-list'),
    'boards.read': async ctx => main(ctx, 'lair:board-read', ctx.args.boardId),
    'boards.create': async ctx => main(ctx, 'lair:board-create', ctx.args.name),
    'boards.rename': async ctx => none(main(ctx, 'lair:board-rename', ctx.args.boardId, ctx.args.name)),
    'boards.duplicate': async ctx => none(main(ctx, 'lair:board-duplicate', ctx.args.boardId)),
    'boards.delete': async ctx => none(main(ctx, 'lair:board-delete', ctx.args.boardId)),
    'boards.addText': async ctx => main(ctx, 'lair:board-add-text', ctx.args.boardId, ctx.args.input),
    'boards.saveText': async ctx => main(ctx, 'lair:board-save-text', ctx.args.cardId, ctx.args.text),
    'boards.deleteCards': async ctx => main(ctx, 'lair:board-delete-cards', ctx.args.boardId, ctx.args.cardIds),
    'boards.restoreCards': async ctx => main(ctx, 'lair:board-restore-cards', ctx.args.boardId, ctx.args.cardIds),
    'boards.move': async ctx => main(ctx, 'lair:board-move', ctx.args.boardId, ctx.args.cards),
    'boards.transfer': async ctx => main(ctx, 'lair:board-transfer', ctx.args.fromBoardId, ctx.args.toBoardId, ctx.args.cardIds),

    // File tree, editors, search and scripts
    'tree.list': async ctx => {
      const result = await main(ctx, 'lair:project-files', { kind: 'list-dir', folder: ctx.args.folder, path: ctx.args.path }) as ProjectFilesResult;
      return result.dropped ? { entries: result.entries ?? [], dropped: true } : { entries: result.entries ?? [] };
    },
    'file.readText': async ctx => (await main(ctx, 'lair:project-files', { kind: 'read-text', folder: ctx.args.folder, path: ctx.args.path }) as ProjectFilesResult).text,
    'file.writeText': async ctx => {
      const result = await main(ctx, 'lair:project-files', { kind: 'write-text', folder: ctx.args.folder, path: ctx.args.path, text: ctx.args.text, version: ctx.args.version }) as ProjectFilesResult;
      return result.saved;
    },
    'project.search': async ctx => {
      const result = await main(ctx, 'lair:project-files', { kind: 'search', folder: ctx.args.folder, query: ctx.args.query, budgetMs: HEAVY_BUDGET_MS,
        ...(ctx.args.caseSensitive !== undefined ? { caseSensitive: ctx.args.caseSensitive } : {}), ...(ctx.args.regex !== undefined ? { regex: ctx.args.regex } : {}),
        ...filterFields(ctx.args) }) as ProjectFilesResult;
      const out: Json = { hits: result.hits ?? [] };
      for (const key of ['total', 'cut', 'ms'] as const) if (result[key] !== undefined) out[key] = result[key];
      if (result.disabled !== undefined) out.disabled = result.disabled;
      return out;
    },
    // phone-files.ts maps rename, trash, project replacement, document viewing and host editor actions to existing PC requests.
    'file.rename': async ctx => fileRename(ctx.args as { folder: string; from: string; to: string }, projectFilesHost(ctx)),
    'file.trash': async ctx => fileTrash(ctx.args as { folder: string; path: string }, projectFilesHost(ctx)),
    'project.replacePreview': async ctx => replacePreview(ctx.args as unknown as ReplaceArgs, projectFilesHost(ctx)),
    'project.replaceApply': async ctx => replaceApply(ctx.args as unknown as Parameters<typeof replaceApply>[0], projectFilesHost(ctx)),
    'file.document': async ctx => {
      // As in sources.evidence, report deleted or temporary sessions as missing for attachments and results. Project sources and workspace files are unaffected.
      const sessionId = (ctx.args.target as { sessionId?: unknown }).sessionId;
      if (typeof sessionId === 'string' && (await hiddenSessions(ctx, [sessionId])).has(sessionId)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
      return fileDocument(ctx.args as { target: unknown; view: unknown; expectSource?: string }, documentHost(ctx));
    },
    'host.editors': async ctx => hostEditors(editorHost(ctx)),
    // Read system-resources once per call without polling and compute percentages like the PC status bar. Read-only devices can query them.
    'host.resources': async ctx => {
      const summary = await main(ctx, 'lair:request', { kind: 'system-resources' }) as SystemResourcesSummary;
      return { at: summary.at, ...phoneResourcePercents(summary) };
    },
    'file.openOnPc': async ctx => openOnPc(ctx.args as { folder: string; path: string; editor: string; source?: string; line?: number }, editorHost(ctx)),
    'project.quickOpen': async ctx => {
      const result = await main(ctx, 'lair:project-files', { kind: 'quick-open', folder: ctx.args.folder, query: ctx.args.query, budgetMs: HEAVY_BUDGET_MS }) as ProjectFilesResult;
      const out: Json = { files: result.files ?? [] };
      for (const key of ['total', 'cut'] as const) if (result[key] !== undefined) out[key] = result[key];
      return out;
    },
    'project.exists': async ctx => ({ existing: ((await main(ctx, 'lair:project-files', { kind: 'exists', folder: ctx.args.folder, paths: ctx.args.paths }) as ProjectFilesResult).existing ?? []) }),
    'project.scripts': async ctx => (await main(ctx, 'lair:project-files', { kind: 'scripts', folder: ctx.args.folder }) as ProjectFilesResult).scripts ?? { items: [], problems: [] },
    'project.runScript': async ctx => {
      const folder = String(ctx.args.folder);
      const scripts = (await main(ctx, 'lair:project-files', { kind: 'scripts', folder }) as ProjectFilesResult).scripts;
      const script = scripts?.items.find(item => item.name === ctx.args.name);
      // Skip entries without commands because the shell treats these names specially.
      if (!script?.command) throw refuseWire(200, 'rejected', wire('wireDoor.refuse.scriptNameShell'), '이 스크립트는 이름에 셸이 특별히 읽는 글자가 있어 앱에서 실행하지 않아. 터미널에서 직접 실행해 줘.');
      return runInNewShell(ctx, folder, script.command);
    },

    // Git changes
    'git.list': async ctx => (await main(ctx, 'lair:changes', { kind: 'list', folder: ctx.args.folder }) as ChangesResult).list,
    'git.read': async ctx => (await main(ctx, 'lair:changes', { kind: 'read', folder: ctx.args.folder, path: ctx.args.path, group: ctx.args.group }) as ChangesResult).view,
    'git.writeIndex': async ctx => (await main(ctx, 'lair:changes', { kind: 'write-index', folder: ctx.args.folder, path: ctx.args.path, text: ctx.args.text, version: ctx.args.version }) as ChangesResult).saved,
    'git.writeFile': async ctx => (await main(ctx, 'lair:changes', { kind: 'write-file', folder: ctx.args.folder, path: ctx.args.path, text: ctx.args.text, version: ctx.args.version }) as ChangesResult).saved,
    'git.stage': async ctx => none(main(ctx, 'lair:changes', { kind: 'stage-file', folder: ctx.args.folder, path: ctx.args.path })),
    'git.unstage': async ctx => none(main(ctx, 'lair:changes', { kind: 'unstage-file', folder: ctx.args.folder, path: ctx.args.path })),
    'git.stageAll': async ctx => none(main(ctx, 'lair:changes', { kind: 'stage-all', folder: ctx.args.folder })),
    'git.unstageAll': async ctx => none(main(ctx, 'lair:changes', { kind: 'unstage-all', folder: ctx.args.folder })),
    'git.revert': async ctx => {
      await main(ctx, 'lair:changes', { kind: 'revert-file', folder: ctx.args.folder, path: ctx.args.path });
      host.notice(`${ctx.device.name}에서 Git 변경을 되돌렸어.`);
      return undefined;
    },
    'git.commit': async ctx => {
      const result = await main(ctx, 'lair:changes', { kind: 'commit', folder: ctx.args.folder, message: ctx.args.message }) as ChangesResult;
      if (result.failed?.terminalCommand) gitFailures.set(String(ctx.args.folder), result.failed.terminalCommand);
      return result.committed ? { committed: result.committed } : { failed: result.failed ?? { reason: '커밋하지 못했어.', output: '' } };
    },
    'git.push': async ctx => {
      const result = await main(ctx, 'lair:changes', { kind: 'push', folder: ctx.args.folder }) as ChangesResult;
      if (result.failed?.terminalCommand) gitFailures.set(String(ctx.args.folder), result.failed.terminalCommand);
      return result.pushed ? { pushed: result.pushed } : { failed: result.failed ?? { reason: '푸시하지 못했어.', output: '' } };
    },
    'git.runInTerminal': async ctx => {
      const folder = String(ctx.args.folder);
      const command = gitFailures.get(folder);
      if (!command) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.noGitRetry'), '이 폴더에서 터미널로 다시 할 Git 명령이 없어.');
      gitFailures.delete(folder);
      return runInNewShell(ctx, folder, command);
    },
    // phone-git.ts maps branches, sync, history, worktrees and GitHub reads to existing PC requests.
    // The contract-derived CONFIRMED set already enforces confirmation for git.pull, worktree.merge and worktree.clean.
    'git.branches': async ctx => gitBranches({ folder: String(ctx.args.folder) }, gitHost(ctx)),
    'git.switchBranch': async ctx => {
      try { return await gitSwitchBranch({ folder: String(ctx.args.folder), name: String(ctx.args.name) }, gitHost(ctx)); }
      catch (error) {
        // Match the branch-in-use refusal by key and reduce the other worktree's absolute path to its folder name.
        const hidden = otherWorktreeHidden(error);
        if (!hidden) throw error;
        if (error instanceof PhoneRefusal) throw new PhoneRefusal(error.status, error.code, hidden.message, error.detail, hidden.i18n);
        throw Object.assign(new Error(hidden.message), { code: (error as { code?: unknown }).code, i18n: hidden.i18n });
      }
    },
    'git.fetch': async ctx => gitFetch({ folder: String(ctx.args.folder) }, gitHost(ctx)),
    'git.pull': async ctx => gitPull({ folder: String(ctx.args.folder), expect: ctx.args.expect as { head: string; upstream: string } }, gitHost(ctx)),
    'git.history': async ctx => gitHistory(ctx.args as unknown as GitHistoryArgs, gitHost(ctx)),
    'git.commitDetail': async ctx => gitCommitDetail({ folder: String(ctx.args.folder), oid: String(ctx.args.oid), ...(ctx.args.parent !== undefined ? { parent: String(ctx.args.parent) } : {}) }, gitHost(ctx)),
    'git.commitFile': async ctx => gitCommitFile({ folder: String(ctx.args.folder), oid: String(ctx.args.oid), path: String(ctx.args.path),
      ...(ctx.args.oldPath !== undefined ? { oldPath: String(ctx.args.oldPath) } : {}), ...(ctx.args.parent !== undefined ? { parent: String(ctx.args.parent) } : {}) }, gitHost(ctx)),
    'worktrees.list': async ctx => worktreesList({ ...(ctx.args.worktreeId !== undefined ? { worktreeId: String(ctx.args.worktreeId) } : {}), ...(ctx.args.query !== undefined ? { query: String(ctx.args.query) } : {}), ...(ctx.args.offset !== undefined ? { offset: Number(ctx.args.offset) } : {}) }, gitHost(ctx)),
    'worktree.mergePreview': async ctx => worktreeMergePreview({ worktreeId: String(ctx.args.worktreeId) }, gitHost(ctx)),
    'worktree.merge': async ctx => worktreeMerge({ worktreeId: String(ctx.args.worktreeId), method: ctx.args.method as 'squash' | 'merge', message: String(ctx.args.message), expectHead: String(ctx.args.expectHead) }, gitHost(ctx)),
    'worktree.cleanPreview': async ctx => worktreeCleanPreview({ worktreeId: String(ctx.args.worktreeId) }, gitHost(ctx)),
    'worktree.clean': async ctx => worktreeClean({ worktreeId: String(ctx.args.worktreeId), discard: ctx.args.discard === true, deleteBranch: ctx.args.deleteBranch === true }, gitHost(ctx)),
    'github.issues': async ctx => githubIssues({ folder: String(ctx.args.folder), ...(ctx.args.search !== undefined ? { search: String(ctx.args.search) } : {}) }, gitHost(ctx)),
    'issue.link': async ctx => none(gitHost(ctx).changes({ kind: 'link-issue', folder: ctx.args.folder, sessionId: ctx.args.sessionId, number: ctx.args.number })),
    'engineImport.sources': async ctx => request(ctx, 'engine-import-sources', {}),
    'engineImport.list': async ctx => request(ctx, 'engine-import-list', { source: ctx.args.source, folder: ctx.args.folder }),
    'engineImport.open': async ctx => request(ctx, 'engine-import-open', { source: ctx.args.source, folder: ctx.args.folder, thread: ctx.args.thread, mode: ctx.args.mode,
      ...(ctx.args.targetAccount !== undefined ? { targetAccount: ctx.args.targetAccount } : {}) }),
    'github.issue': async ctx => githubIssue({ folder: String(ctx.args.folder), number: Number(ctx.args.number) }, gitHost(ctx)),
    'github.prs': async ctx => githubPrs({ folder: String(ctx.args.folder), refresh: ctx.args.refresh === true }, gitHost(ctx)),
    'github.checkLog': async ctx => githubCheckLog({ folder: String(ctx.args.folder), number: Number(ctx.args.number), runId: String(ctx.args.runId), jobId: String(ctx.args.jobId) }, gitHost(ctx)),

    // Rules, common rules, memory and app instructions
    'rules.read': async ctx => main(ctx, 'lair:read-rule-file', ctx.args.sessionId, ctx.args.turnId, ctx.args.path),
    'rules.write': async ctx => main(ctx, 'lair:write-rule-file', ctx.args.sessionId, ctx.args.turnId, ctx.args.path, ctx.args.version, ctx.args.text),
    'projectRules.list': async ctx => ({ files: ((await main(ctx, 'lair:project-rules', { kind: 'list', projectId: ctx.args.projectId }) as ProjectRulesResult).files ?? []) }),
    'projectRules.read': async ctx => (await main(ctx, 'lair:project-rules', { kind: 'read', projectId: ctx.args.projectId, name: ctx.args.name }) as ProjectRulesResult).view,
    'projectRules.write': async ctx => (await main(ctx, 'lair:project-rules', { kind: 'write', projectId: ctx.args.projectId, name: ctx.args.name, version: ctx.args.version, text: ctx.args.text }) as ProjectRulesResult).save,
    'commonRules.read': async ctx => {
      // Reject temporary or deleted sessions as missing because previews include session memories and rules.
      const sessionId = typeof ctx.args.sessionId === 'string' ? ctx.args.sessionId : undefined;
      if (sessionId !== undefined && ctx.args.engine !== undefined && (await hiddenSessions(ctx, [sessionId])).has(sessionId)) {
        throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), /* i18n-keep: Fallback for legacy connections. */ '대화를 찾을 수 없어.');
      }
      return main(ctx, 'lair:common-rules', commonRulesReadAction(ctx.args as ActionArgs<'commonRules.read'>));
    },
    'commonRules.update': async ctx => main(ctx, 'lair:common-rules', commonRulesUpdateAction(ctx.args as ActionArgs<'commonRules.update'>)),
    'commonRules.save': async ctx => main(ctx, 'lair:common-rules', { kind: 'save', scope: ctx.args.scope, text: ctx.args.text, engines: ctx.args.engines,
      ...(ctx.args.consent ? { consent: ctx.args.consent } : {}), expectedRevision: revisionOf(ctx) }),
    'memory.list': async ctx => ({ folder: (await main(ctx, 'lair:memory', { kind: 'list', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId }) as MemoryResult).folder }),
    'memory.read': async ctx => ({ view: (await main(ctx, 'lair:memory', { kind: 'read', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, name: ctx.args.name }) as MemoryResult).view }),
    'memory.write': async ctx => {
      const result = await main(ctx, 'lair:memory', { kind: 'write', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, name: ctx.args.name, version: ctx.args.version, text: ctx.args.text }) as MemoryResult;
      return result.conflict ? { conflict: result.conflict } : { save: result.save };
    },
    'memory.forget': async ctx => {
      const result = await main(ctx, 'lair:memory', { kind: 'forget', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, name: ctx.args.name, version: ctx.args.version }) as MemoryResult;
      if (result.forgot) host.notice(`${ctx.device.name}에서 기억 파일을 잊었어.`);
      return result.conflict ? { conflict: result.conflict } : { forgot: result.forgot };
    },
    // Call lair:request directly for document evidence and project source reads so read-only phones can use source-view.
    'sources.list': async ctx => sourceList(ctx, await sourceCall(main(ctx, 'lair:request', { kind: 'source-view', action: 'list', projectId: ctx.args.projectId })) as ProjectSourceList),
    'sources.evidence': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      if ((await hiddenSessions(ctx, [sessionId])).has(sessionId)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
      return evidenceOpenOf(await sourceCall(main(ctx, 'lair:request', { kind: 'source-view', action: 'evidence', sessionId, turnId: ctx.args.turnId, s: ctx.args.s, c: ctx.args.c, excerpt: true })) as EvidenceOpen);
    },
    'sources.add': async ctx => {
      // Always check for external paths here. The backend requires absolute paths and servers omit the remote flag when forwarding requests.
      const raw = String(ctx.args.path);
      if (!raw.trim() || raw.includes('\0') || isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || /^[\\/]/.test(raw) || raw.split(/[\\/]/).includes('..')) {
        throw refuseWire(400, 'invalid-args', wire('wireDoor.refuse.sourcePathRelative'), '자료 경로는 프로젝트 폴더 기준 상대 경로여야 해.');
      }
      const folder = await projectFolderOf(ctx, ctx.args.projectId);
      if (!folder) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.projectNotFound'), '프로젝트를 찾을 수 없어.');
      const full = resolvePath(folder, raw);
      let inside = false;
      try {
        const rel = relative(await realpath(folder), await realpath(full));
        inside = Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      } catch { throw refuseWire(404, 'not-found', wire('wireDoor.refuse.thatFileNotFound'), '그 파일을 찾을 수 없어.'); }
      if (!inside) throw refuseWire(409, 'conflict', wire('wireDoor.refuse.sourceOutside'), SOURCE_OUTSIDE);
      return sourceListOf(await sourceCall(request(ctx, 'source-change', { action: 'add', projectId: ctx.args.projectId, path: full })) as unknown as ProjectSourceList, folder);
    },
    'sources.reread': async ctx => sourceList(ctx, await sourceCall(request(ctx, 'source-change', { action: 'reread', projectId: ctx.args.projectId, sourceId: ctx.args.sourceId })) as unknown as ProjectSourceList),
    'sources.remove': async ctx => sourceList(ctx, await sourceCall(request(ctx, 'source-change', { action: 'remove', projectId: ctx.args.projectId, sourceId: ctx.args.sourceId })) as unknown as ProjectSourceList),
    'session.setSources': async ctx => none(request(ctx, 'set-session-sources', { sessionId: ctx.args.sessionId, off: ctx.args.off })),
    // Forward the backend refusal unchanged when an engine cannot support the requested web search scope.
    'session.setWeb': async ctx => none(request(ctx, 'set-session-web', { sessionId: ctx.args.sessionId, web: ctx.args.web })),
    // Pass shared memory actions directly to lair:common-memory independently of existing memory.* operations.
    'commonMemory.list': async ctx => {
      const sessionId = typeof ctx.args.sessionId === 'string' ? ctx.args.sessionId : undefined;
      const hidden = sessionId && (await hiddenSessions(ctx, [sessionId])).has(sessionId);
      return commonMemory(ctx, { kind: 'list', ...(sessionId && !hidden ? { sessionId } : {}) });
    },
    'commonMemory.log': async ctx => commonMemory(ctx, { kind: 'list-log', limit: ctx.args.limit ?? 100 }),
    'commonMemory.candidates': async ctx => {
      const sessionId = String(ctx.args.sessionId);
      if ((await hiddenSessions(ctx, [sessionId])).has(sessionId)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
      return commonMemory(ctx, { kind: 'list-candidates', sessionId });
    },
    'commonMemory.revisions': async ctx => commonMemory(ctx, { kind: 'read-revisions', items: ctx.args.items }),
    'commonMemory.add': async ctx => {
      const sessionId = typeof ctx.args.sessionId === 'string' ? ctx.args.sessionId : undefined;
      if (sessionId && (await hiddenSessions(ctx, [sessionId])).has(sessionId)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
      return commonMemory(ctx, { kind: 'add', scope: ctx.args.scope, ...(ctx.args.projectId ? { projectId: ctx.args.projectId } : {}), ...(sessionId ? { sessionId } : {}), text: ctx.args.text,
        ...(ctx.args.confirmSensitive !== undefined ? { confirmSensitive: ctx.args.confirmSensitive } : {}),
        ...(ctx.args.expiresAt !== undefined ? { expiresAt: ctx.args.expiresAt } : {}) });
    },
    'commonMemory.edit': async ctx => {
      await refuseHiddenMemory(ctx, ctx.args.id, ctx.args.rev);
      return commonMemory(ctx, { kind: 'edit', id: ctx.args.id, rev: ctx.args.rev, text: ctx.args.text,
        ...(ctx.args.confirmSensitive !== undefined ? { confirmSensitive: ctx.args.confirmSensitive } : {}),
        ...(ctx.args.expiresAt !== undefined ? { expiresAt: ctx.args.expiresAt } : {}) });
    },
    'commonMemory.expire': async ctx => {
      await refuseHiddenMemory(ctx, ctx.args.id, ctx.args.rev);
      return commonMemory(ctx, { kind: 'expire', id: ctx.args.id, rev: ctx.args.rev });
    },
    'commonMemory.move': async ctx => {
      const sessionId = typeof ctx.args.sessionId === 'string' ? ctx.args.sessionId : undefined;
      if (sessionId && (await hiddenSessions(ctx, [sessionId])).has(sessionId)) throw refuseWire(404, 'not-found', wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
      await refuseHiddenMemory(ctx, ctx.args.id, ctx.args.rev);
      return commonMemory(ctx, { kind: 'move', id: ctx.args.id, rev: ctx.args.rev, scope: ctx.args.scope, ...(ctx.args.projectId ? { projectId: ctx.args.projectId } : {}), ...(sessionId ? { sessionId } : {}) });
    },
    // call() already checked confirmed. Omit it from the backend request.
    'commonMemory.delete': async ctx => {
      await refuseHiddenMemory(ctx, ctx.args.id, ctx.args.rev);
      return commonMemory(ctx, { kind: 'delete', id: ctx.args.id, rev: ctx.args.rev });
    },
    'commonMemory.setAutoSave': async ctx => commonMemory(ctx, { kind: 'set-auto-save', on: ctx.args.on }),
    'commonMemory.candidateSave': async ctx => commonMemory(ctx, { kind: 'candidate-save', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, key: ctx.args.key, scope: ctx.args.scope,
      ...(ctx.args.text !== undefined ? { text: ctx.args.text } : {}), ...(ctx.args.confirmSensitive !== undefined ? { confirmSensitive: ctx.args.confirmSensitive } : {}),
      ...(ctx.args.expiresAt !== undefined ? { expiresAt: ctx.args.expiresAt } : {}) }),
    'commonMemory.candidateDismiss': async ctx => commonMemory(ctx, { kind: 'candidate-dismiss', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, key: ctx.args.key }),
    'commonMemory.candidateUndo': async ctx => commonMemory(ctx, { kind: 'candidate-undo', sessionId: ctx.args.sessionId, turnId: ctx.args.turnId, key: ctx.args.key }),
    'session.setMemory': async ctx => none(request(ctx, 'set-session-memory', { sessionId: ctx.args.sessionId, off: ctx.args.off })),
    'appInstructions.read': async ctx => {
      const { appInstructions: current, appActionsEnabled } = (await readCtx<RemoteMeta>(ctx, { kind: 'remote-meta' })).settings;
      const info = appInstructionsInfo(current.language, appActionsEnabled !== false);
      const body = appRulesText(current.language, appActionsEnabled !== false);
      const { language } = current;
      return { version: info.version, chars: info.chars, text: `${body}\n\n${appInstructionsViewNote(language)}` };
    },

    // Settings
    'settings.get': async ctx => {
      // Use desktop defaults on servers because the screen settings endpoint is pc-only. Phones hide these fields without screen-settings in the handshake.
      const defaultScreen = { terminal: { look: 'lair', theme: 'auto', fontSize: 13, composer: true }, sidebarMode: 'push' } as unknown as ScreenSettings;
      const [meta, screen] = await Promise.all([readCtx<RemoteMeta>(ctx, { kind: 'remote-meta' }),
        process.versions.electron ? main(ctx, 'remote:screen-settings', { kind: 'get' }) as Promise<ScreenSettings> : Promise.resolve(defaultScreen)]);
      return settingsOf(meta.settings, screen, ctx.contract ?? 1);
    },
    'settings.setWorkspace': async ctx => {
      const snapshot = await request(ctx, 'set-workspace', { path: onePath(ctx, ctx.args, ['workspace']) });
      host.notice(`${ctx.device.name}에서 앱 작업 폴더를 바꿨어.`);
      return { restartRequired: snapshot.workspace.restartRequired };
    },
    'settings.setNewChatDefault': async ctx => none(request(ctx, 'set-new-chat-default', { engine: ctx.args.engine, model: ctx.args.model, ...('account' in ctx.args ? { account: ctx.args.account } : {}),
      ...(ctx.args.effort !== undefined ? { effort: ctx.args.effort } : {}), effortStrict: true,
      ...(ctx.args.speed !== undefined ? { speed: ctx.args.speed } : {}),
      ...(ctx.args.scheduleDefault !== undefined ? { scheduleDefault: ctx.args.scheduleDefault } : {}) })),
    'settings.setApprovalMode': async ctx => {
      if (ctx.args.approval === 'full' && ctx.args.confirmed !== true) throw refuseWire(400, 'confirm-required', wire('wireDoor.refuse.confirmRequired'), '확인이 필요한 동작이야.');
      // In full mode, save the mode change and initial consent together. The gateway sets by to the device name.
      return none(request(ctx, 'set-new-chat-approval', { approval: ctx.args.approval, ...(ctx.args.approval === 'full' ? { consent: true, ...(ctx.args.applyAll ? { applyAll: true } : {}) } : {}) }));
    },
    // Share set-approval-consent with desktop and web. Only enabling requires confirmation. The gateway sets by to the device name.
    'settings.setApprovalConsent': async ctx => {
      if (ctx.args.on === true && ctx.args.confirmed !== true) throw refuseWire(400, 'confirm-required', wire('wireDoor.refuse.confirmRequired'), '확인이 필요한 동작이야.');
      return none(request(ctx, 'set-approval-consent', { on: ctx.args.on }));
    },
    'settings.setAnswerLanguage': async ctx => none(request(ctx, 'set-answer-language', { value: ctx.args.language })),
    'settings.setAutoCompact': async ctx => none(request(ctx, 'set-auto-compact', { percent: ctx.args.percent })),
    // PC request validation handles shared settings and refusals.
    'settings.setAnswerDetail': async ctx => none(request(ctx, 'set-answer-detail', { value: ctx.args.value })),
    'settings.setAppActions': async ctx => none(request(ctx, 'set-app-actions', { enabled: ctx.args.enabled })),
    'settings.setSubSessionRunning': async ctx => none(request(ctx, 'set-sub-session-running', { limit: ctx.args.limit })),
    'settings.setOutputFolder': async ctx => none(request(ctx, 'set-output-folder', { enabled: ctx.args.enabled })),
    'settings.setRecovery': async ctx => none(request(ctx, 'set-recovery', { recovery: ctx.args.recovery })),
    // Share set-request-budget with PC settings. The contract and PC validators use the same BUDGET_UNIT_MIN and MAX bounds.
    'settings.setRequestBudget': async ctx => none(request(ctx, 'set-request-budget', { limits: ctx.args.limits })),
    'engine.setEnabled': async ctx => none(request(ctx, 'set-engine-enabled', { engine: ctx.args.engine, enabled: ctx.args.enabled })),
    // PC input validation and the gateway enforce account management rules.
    // Keep secret.store value out of results, events, notices and logs. Discard the PC snapshot, which exposes only hasKey.
    'secret.store': async ctx => none(request(ctx, 'secret-store', ctx.args.target === 'mcp' ? { target: 'mcp', key: ctx.args.key, value: ctx.args.value } : { target: 'provider', accountId: ctx.args.accountId, value: ctx.args.value })),
    'account.createProvider': async ctx => {
      const engine = String(ctx.args.engine);
      const name = String(ctx.args.name).normalize('NFC').trim();
      const before = new Set(((await engines(ctx))[engine]?.accounts ?? []).map(item => item.id));
      const snapshot = await request(ctx, 'account-create', { engine, name, provider: ctx.args.provider });
      const created = (snapshot.engines?.[engine as keyof Snapshot['engines']]?.accounts ?? []).find(item => !before.has(item.id));
      if (!created) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeAccountUnconfirmed'), '만든 계정을 확인하지 못했어.');
      return { accountId: created.id };
    },
    'account.provider.update': async ctx => none(request(ctx, 'account-provider-update', { accountId: ctx.args.accountId, ...(ctx.args.models !== undefined ? { models: ctx.args.models } : {}), ...(ctx.args.needsKey !== undefined ? { needsKey: ctx.args.needsKey } : {}) })),
    'account.provider.models': async ctx => ({ models: ((await request(ctx, 'account-provider-models', { accountId: ctx.args.accountId })) as unknown as ProviderModelsResult).models }),
    // call() rejects unconfirmed requests with confirm-required. Return only outcome and limitsRead from the PC without automatic retries.
    'account.resetCredit': async ctx => {
      const result = await request(ctx, 'account-reset-credit', { engine: ctx.args.engine, account: ctx.args.account }) as unknown as ResetCreditResult;
      return { outcome: result.outcome, ...(result.limitsRead === undefined ? {} : { limitsRead: result.limitsRead }) };
    },
    // Forward the same requests as the PC MCP UI. PC input validation and the gateway handle refusals.
    // Discard snapshots and read the list via settings.get mcp. The phone opens the mcp.login authorization URL because remote requests skip the PC browser.
    'mcp.get': async ctx => request(ctx, 'mcp-get', { id: ctx.args.id }),
    'mcp.save': async ctx => none(request(ctx, 'mcp-save', { server: ctx.args.server })),
    'mcp.delete': async ctx => none(request(ctx, 'mcp-delete', { id: ctx.args.id })),
    'mcp.setEnabled': async ctx => none(request(ctx, 'mcp-set-enabled', { id: ctx.args.id, enabled: ctx.args.enabled })),
    'mcp.setPolicy': async ctx => none(request(ctx, 'mcp-set-policy', { id: ctx.args.id, ...(ctx.args.defaultPolicy !== undefined ? { defaultPolicy: ctx.args.defaultPolicy } : {}),
      ...(ctx.args.tool !== undefined ? { tool: ctx.args.tool } : {}), ...(ctx.args.policy !== undefined ? { policy: ctx.args.policy } : {}) })),
    'mcp.test': async ctx => request(ctx, 'mcp-test', { id: ctx.args.id }),
    'mcp.importScan': async ctx => request(ctx, 'mcp-import-scan', { ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}) }),
    'mcp.import': async ctx => none(request(ctx, 'mcp-import', { keys: ctx.args.keys, ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}) })),
    'mcp.login': async ctx => request(ctx, 'mcp-login', { id: ctx.args.id, ...(ctx.args.language !== undefined ? { language: ctx.args.language } : {}) }),
    'mcp.loginFinish': async ctx => none(request(ctx, 'mcp-login-finish', { id: ctx.args.id, url: ctx.args.url })),
    'mcp.loginCancel': async ctx => none(request(ctx, 'mcp-login-cancel', { id: ctx.args.id })),
    'mcp.logout': async ctx => none(request(ctx, 'mcp-logout', { id: ctx.args.id })),
    'mcp.calls': async ctx => request(ctx, 'mcp-calls', { id: ctx.args.id, ...(ctx.args.limit !== undefined ? { limit: ctx.args.limit } : {}) }),
    'settings.setCodexUserMcp': async ctx => none(request(ctx, 'set-codex-user-mcp', { enabled: ctx.args.enabled })),
    // Use the PC skills UI requests. The gateway treats skills.list with refresh as a mutation.
    'skills.list': async ctx => request(ctx, 'skills-list', { ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}), ...(ctx.args.refresh !== undefined ? { refresh: ctx.args.refresh } : {}),
      ...(ctx.args.language !== undefined ? { language: ctx.args.language } : {}) }),
    'skills.read': async ctx => request(ctx, 'skill-read', { listId: ctx.args.listId, id: ctx.args.id }),
    'skills.setOff': async ctx => request(ctx, 'skill-set-off', { listId: ctx.args.listId, id: ctx.args.id, engine: ctx.args.engine, off: ctx.args.off,
      ...(ctx.args.language !== undefined ? { language: ctx.args.language } : {}) }),
    'skills.offList': async ctx => request(ctx, 'skills-off-list'),
    'skills.offRestore': async ctx => request(ctx, 'skills-off-restore', { engine: ctx.args.engine, key: ctx.args.key }),
    // projectId is optional. Include global entries only with includeGlobal:true. Legacy phones send only projectId for project listing and registration.
    'skills.custom.list': async ctx => request(ctx, 'lair-custom-skills-list', { ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}), ...(ctx.args.includeGlobal !== undefined ? { includeGlobal: ctx.args.includeGlobal } : {}) }),
    'skills.custom.setEnabled': async ctx => request(ctx, 'lair-custom-skill-set-enabled', { ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}), id: ctx.args.id, enabled: ctx.args.enabled }),
    'skills.custom.delete': async ctx => request(ctx, 'lair-custom-skill-delete', { ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}), id: ctx.args.id }),
    'skills.custom.register': async ctx => request(ctx, 'lair-custom-skill-register', { ...(ctx.args.scope !== undefined ? { scope: ctx.args.scope } : {}), ...(ctx.args.projectId !== undefined ? { projectId: ctx.args.projectId } : {}),
      sourceFolder: pick(ctx, ctx.args.pickId, ['custom-skill'])[0], engines: ctx.args.engines }) as unknown,
    // Forward migrate-* arguments and results unchanged. request-gate.ts restricts access to full-access owner devices. The PC enforces validation and limits.
    'migrate.scanStart': async ctx => request(ctx, 'migrate-scan-start'),
    'migrate.scanRead': async ctx => request(ctx, 'migrate-scan-read', ctx.args),
    'migrate.scanContinue': async ctx => request(ctx, 'migrate-scan-continue', ctx.args),
    'migrate.scanCancel': async ctx => request(ctx, 'migrate-scan-cancel', ctx.args),
    'migrate.scanMain': async ctx => request(ctx, 'migrate-scan-main', ctx.args),
    'migrate.threads': async ctx => request(ctx, 'migrate-work-threads', ctx.args),
    'migrate.checkup': async ctx => request(ctx, 'migrate-work-checkup', ctx.args),
    'migrate.rule': async ctx => request(ctx, 'migrate-work-rule', ctx.args),
    'migrate.run': async ctx => request(ctx, 'migrate-work-run', ctx.args),
    'migrate.firstWork': async ctx => request(ctx, 'migrate-first-work', ctx.args),
    'migrate.suggestAdd': async ctx => request(ctx, 'migrate-suggest-add', ctx.args),
    'migrate.runRead': async ctx => request(ctx, 'migrate-run-read', ctx.args),
    'migrate.runCancel': async ctx => request(ctx, 'migrate-run-cancel', ctx.args),
    'migrate.history': async ctx => request(ctx, 'migrate-history', ctx.args),
    'migrate.undoPreview': async ctx => request(ctx, 'migrate-undo-preview', ctx.args),
    'migrate.undoRun': async ctx => request(ctx, 'migrate-undo-run', ctx.args),
    'migrate.mcpScan': async ctx => request(ctx, 'migrate-mcp-scan', ctx.args),
    'migrate.mcpImport': async ctx => request(ctx, 'migrate-mcp-import', ctx.args),
    'migrate.rulesScan': async ctx => request(ctx, 'migrate-rules-scan', ctx.args),
    'migrate.rulesPreview': async ctx => request(ctx, 'migrate-rules-preview', ctx.args),
    'migrate.rulesApply': async ctx => request(ctx, 'migrate-rules-apply', ctx.args),
    'migrate.memoryScan': async ctx => request(ctx, 'migrate-memory-scan', ctx.args),
    'migrate.memoryPaste': async ctx => request(ctx, 'migrate-memory-paste', ctx.args),
    'migrate.memoryApply': async ctx => request(ctx, 'migrate-memory-apply', ctx.args),
    // Resolve archive import paths from a pc.pick pickId with archive purpose. Phones supply no paths.
    'migrate.archive.sources': async ctx => request(ctx, 'migrate-archive-sources', ctx.args),
    'migrate.archive.conversations': async ctx => request(ctx, 'migrate-archive-conversations', ctx.args),
    'migrate.archive.read': async ctx => request(ctx, 'migrate-archive-read', ctx.args),
    'migrate.archive.import': async ctx => request(ctx, 'migrate-archive-import', { paths: pick(ctx, ctx.args.pickId, ['archive']) }),
    'migrate.archive.resume': async ctx => request(ctx, 'migrate-archive-resume', ctx.args),
    'migrate.archive.delete': async ctx => request(ctx, 'migrate-archive-delete', ctx.args),
    'migrate.archive.stop': async ctx => request(ctx, 'migrate-archive-stop'),
    // Discard session state from importSummary.start and decide. Phones reread importSummary.preview.
    'importSummary.preview': async ctx => request(ctx, 'import-summary-preview', ctx.args),
    'importSummary.start': async ctx => none(request(ctx, 'import-summary-start', ctx.args)),
    'importSummary.decide': async ctx => none(request(ctx, 'import-summary-decide', ctx.args)),
    'importCard.folder': async ctx => request(ctx, 'import-card-folder', ctx.args),
    // The PC gateway supplies by and remoteDevice. Only opening the assistant returns a session ID. Discard other session state because phones receive session.patch.
    'settingsAssistant.open': async ctx => {
      const snapshot = await request(ctx, 'open-settings-assistant', ctx.args);
      if (!snapshot.session) throw refuseWire(500, 'internal', wire('wireDoor.refuse.madeSessionUnconfirmed'), '만든 대화를 확인하지 못했어.');
      return { sessionId: snapshot.session.id };
    },
    'settingsAssistant.topicStart': async ctx => none(request(ctx, 'settings-topic-start', ctx.args)),
    'settingsAssistant.topicsClose': async ctx => none(request(ctx, 'settings-topics-close', ctx.args)),
    'settingsAssistant.quickSetup': async ctx => none(request(ctx, 'quick-setup', ctx.args)),
    'settingsProposal.respond': async ctx => none(request(ctx, 'settings-proposal', ctx.args)),
    // Use remote:update and remote:update-apply as remote desktop clients do. Project results via updateViewOf like settings.get about.update.
    // Preserve PC details for blocking terminals, unsaved work or temporary sessions. Phones retry with resolve. update.folder requires the PC UI.
    'update.status': async ctx => updateViewOf(await main(ctx, 'remote:update', { action: 'status' }) as UpdateStatus),
    'update.check': async ctx => updateViewOf(await main(ctx, 'remote:update', { action: 'check' }) as UpdateStatus),
    'update.download': async ctx => updateViewOf(await main(ctx, 'remote:update', { action: 'download' }) as UpdateStatus),
    'update.cancel': async ctx => updateViewOf(await main(ctx, 'remote:update', { action: 'cancel' }) as UpdateStatus),
    'update.auto': async ctx => updateViewOf(await main(ctx, 'remote:update', { action: 'auto', on: ctx.args.on }) as UpdateStatus),
    'update.apply': async ctx => main(ctx, 'remote:update-apply', { ...(ctx.args.resolve !== undefined ? { resolve: ctx.args.resolve } : {}) }) as unknown,
    // Release note read status uses a shared backend request available on servers.
    'release.seen': async ctx => none(request(ctx, 'release-notes-seen', { version: ctx.args.version })),
    'settings.setReleaseNotesAfterUpdate': async ctx => none(request(ctx, 'set-release-notes-after-update', { enabled: ctx.args.enabled })),
    // Forward Git configuration via lair:changes and extract only result fields. Installation and gh credential linking use the PC request shapes.
    'git.settings.install': async ctx => (await main(ctx, 'lair:changes', { kind: 'git-settings-install', tool: ctx.args.tool }) as ChangesResult).gitSettingsInstall,
    'git.settings.ghLink': async ctx => (await main(ctx, 'lair:changes', { kind: 'git-settings-gh-link', host: ctx.args.host, ...(ctx.args.undo === true ? { undo: true } : {}) }) as ChangesResult).gitSettingsGhLink,
    'git.settings.get': async ctx => (await main(ctx, 'lair:changes', { kind: 'read-git-settings', ...(ctx.args.folder !== undefined ? { folder: ctx.args.folder } : {}),
      ...(ctx.args.refresh !== undefined ? { refresh: ctx.args.refresh } : {}), ...(ctx.args.part !== undefined ? { part: ctx.args.part } : {}) }) as ChangesResult).gitSettings,
    'git.settings.check': async ctx => (await main(ctx, 'lair:changes', { kind: 'git-settings-check', host: ctx.args.host }) as ChangesResult).gitSettingsCheck,
    'git.settings.sshKey': async ctx => (await main(ctx, 'lair:changes', { kind: 'git-settings-ssh-key' }) as ChangesResult).gitSettingsSshKey,
    'git.settings.setAuthor': async ctx => (await main(ctx, 'lair:changes', { kind: 'git-settings-author', scope: ctx.args.scope, ...(ctx.args.folder !== undefined ? { folder: ctx.args.folder } : {}),
      ...(ctx.args.name !== undefined ? { name: ctx.args.name } : {}), ...(ctx.args.email !== undefined ? { email: ctx.args.email } : {}), ...(ctx.args.clear !== undefined ? { clear: ctx.args.clear } : {}) }) as ChangesResult).gitSettingsAuthor,
    'git.settings.gh': async ctx => (await main(ctx, 'lair:changes', { kind: 'git-settings-gh', op: ctx.args.op, host: ctx.args.host, user: ctx.args.user }) as ChangesResult).gitSettingsGh,
    // Use gateway actions for permission downgrades and only host-options pushEnabled for notification changes. The PC validates both.
    'device.lowerPermission': async ctx => none(host.runDoorAction(ctx.device, 'device.lower-permission', { deviceId: ctx.args.deviceId })),
    'remote.setPushEnabled': async ctx => none(main(ctx, 'remote:host-admin', { kind: 'host-options', pushEnabled: ctx.args.enabled })),
    // Revoking all devices can disconnect this phone before the reply. Registration returns only {code, link, expiresAt}.
    'device.revokeAll': async ctx => none(main(ctx, 'remote:host-admin', { kind: 'revoke-all' })),
    'remote.pairingCode.create': async ctx => main(ctx, 'remote:host-admin', { kind: 'pairing-code' }) as unknown,
    // Return tailscaleServe unchanged from tailscale-serve-state and tailscale-serve host actions.
    'remote.tailscaleServe.get': async ctx => (await main(ctx, 'remote:host-admin', { kind: 'tailscale-serve-state' }) as { tailscaleServe?: unknown }).tailscaleServe,
    'remote.tailscaleServe.set': async ctx => {
      const action = {
        kind: 'tailscale-serve',
        on: ctx.args.on,
        ...(ctx.args.port !== undefined ? { servePort: ctx.args.port } : {}),
        ...(ctx.args.force === true ? { force: true } : {}),
      };
      return (await main(ctx, 'remote:host-admin', action) as { tailscaleServe?: unknown }).tailscaleServe;
    },
    // lair CLI status returns {cli, linkHandler}. Extract only installation state from {cli} for install and uninstall.
    'cli.status': async ctx => main(ctx, 'remote:host-admin', { kind: 'cli-status' }) as unknown,
    'cli.install': async ctx => (await main(ctx, 'remote:host-admin', { kind: 'cli-install' }) as { cli?: unknown }).cli,
    'cli.uninstall': async ctx => (await main(ctx, 'remote:host-admin', { kind: 'cli-uninstall' }) as { cli?: unknown }).cli,
    // Forward browser storage, history and site data through remote:browser as in remote windows, preserving PC arguments and results.
    'browser.storage.get': async ctx => ({ mode: await main(ctx, 'remote:browser', { action: 'storage-mode' }) }),
    'browser.storage.set': async ctx => main(ctx, 'remote:browser', { action: 'set-storage-mode', mode: ctx.args.mode }) as unknown,
    'browser.data.clear': async ctx => ({ cleared: (await main(ctx, 'remote:browser', { action: 'clear-data', projectKey: ctx.args.projectKey, ...(ctx.args.expectedMode !== undefined ? { expectedMode: ctx.args.expectedMode } : {}) }) as { cleared?: boolean }).cleared === true }),
    'browser.history.list': async ctx => main(ctx, 'remote:browser', { action: 'history', projectKey: ctx.args.projectKey, query: ctx.args.query ?? {} }) as unknown,
    'browser.history.delete': async ctx => main(ctx, 'remote:browser', { action: 'history-delete', projectKey: ctx.args.projectKey, target: ctx.args.target }) as unknown,
    // Use remote:browser tabs, open, navigate, close, capture and view-end directly. The PC validates values and classifies reads and writes.
    // Set capture owner from this device ID to isolate search and resize leases across devices.
    'browser.tabs': async ctx => main(ctx, 'remote:browser', { action: 'tabs', ...(ctx.args.projectKey !== undefined ? { projectKey: ctx.args.projectKey } : {}) }),
    'browser.open': async ctx => main(ctx, 'remote:browser', { action: 'open', projectKey: ctx.args.projectKey, folder: ctx.args.folder, url: ctx.args.url }),
    'browser.navigate': async ctx => none(main(ctx, 'remote:browser', { action: 'navigate', tabId: ctx.args.tabId, target: ctx.args.target })),
    'browser.close': async ctx => none(main(ctx, 'remote:browser', { action: 'close', tabId: ctx.args.tabId })),
    'browser.capture': async ctx => main(ctx, 'remote:browser', {
      action: 'capture', tabId: ctx.args.tabId, ...(ctx.args.since !== undefined ? { since: ctx.args.since } : {}), ...(ctx.args.view !== undefined ? { view: ctx.args.view } : {}), owner: ctx.device.id,
    }),
    'browser.viewEnd': async ctx => none(main(ctx, 'remote:browser', { action: 'view-end', tabId: ctx.args.tabId })),
    // Use the remote window's remote:browser input mutation. The PC validates takeover, tab and text length.
    'browser.input': async ctx => none(main(ctx, 'remote:browser', { action: 'input', tabId: ctx.args.tabId, input: ctx.args.input })),
    // Forward allowed browser addresses and remembered actions to PC browser-origins requests.
    // Always send false for allSites because older phones require the field.
    'browser.origins.list': async ctx => ({ ...await request(ctx, 'browser-origins', { folder: ctx.args.folder, action: 'list' }) as object, allSites: false }),
    'browser.origins.remove': async ctx => ({ ...await request(ctx, 'browser-origins', { folder: ctx.args.folder, action: 'remove', origin: ctx.args.origin }) as object, allSites: false }),
    'browser.origins.removeGrant': async ctx => ({ ...await request(ctx, 'browser-origins', { folder: ctx.args.folder, action: 'remove-grant', origin: ctx.args.origin, risk: ctx.args.risk }) as object, allSites: false }),
    'settings.setClaudeUserMcp': async ctx => none(request(ctx, 'set-claude-user-mcp', { enabled: ctx.args.enabled })),
    'settings.setDelegation': async ctx => none(request(ctx, 'set-delegation', { enabled: ctx.args.enabled, ...(ctx.args.engine ? { engine: ctx.args.engine } : {}),
      ...(ctx.args.model ? { model: ctx.args.model } : {}) })),
    'settings.setPcNotifications': async ctx => {
      const snapshot = await request(ctx, 'set-notifications', { os: ctx.args.os });
      return snapshot.notifications?.problem ? { problem: snapshot.notifications.problem } : {};
    },
    'settings.setScreen': async ctx => {
      const screen = await main(ctx, 'remote:screen-settings', { kind: 'set', ...(ctx.args.terminal ? { terminal: ctx.args.terminal } : {}),
        ...(ctx.args.sidebarMode ? { sidebarMode: ctx.args.sidebarMode } : {}) }) as Json;
      host.events.screenChanged(screen);
      return undefined;
    },

    // Backup, restore, import and restart
    'backup.create': async ctx => main(ctx, 'remote:backup', { path: pick(ctx, ctx.args.pickId, ['backup'])[0] }),
    'restore.start': async ctx => {
      const result = await main(ctx, 'remote:restore', { path: pick(ctx, ctx.args.pickId, ['backup'])[0], confirmed: true, resolve: ctx.args.resolve });
      host.notice(`${ctx.device.name}에서 기록 복원을 시작했어. 앱이 다시 켜져.`);
      return result;
    },
    'import.preview': async ctx => main(ctx, 'remote:import-inspect', { folder: pick(ctx, ctx.args.pickId, ['import'])[0],
      ...(ctx.args.uploadsPickId ? { uploads: pick(ctx, ctx.args.uploadsPickId, ['import'])[0] } : {}) }),
    'import.run': async ctx => {
      const result = await main(ctx, 'remote:import-run', { folder: pick(ctx, ctx.args.pickId, ['import'])[0], confirmed: true,
        ...(ctx.args.uploadsPickId ? { uploads: pick(ctx, ctx.args.uploadsPickId, ['import'])[0] } : {}) });
      host.notice(`${ctx.device.name}에서 운영 Lair 기록을 가져왔어.`);
      return result;
    },
    'app.restart': async ctx => {
      const result = await main(ctx, 'remote:restart', { resolve: ctx.args.resolve });
      host.notice(`${ctx.device.name}에서 앱을 다시 시작했어.`);
      return result;
    },
    'app.lastRestore': async ctx => {
      // Omit the client restore ID because the phone contract lacks it.
      const restored = await main(ctx, 'remote:last-restore') as { ok: boolean; message: string; messageI18n?: WireText; at: string } | null;
      return restored ? { ok: restored.ok, message: restored.message, ...(restored.messageI18n ? { messageI18n: restored.messageI18n } : {}), at: restored.at } : undefined;
    },
  };

  /** Participation excludes viewing, cancelling queued work and clearing the queue. */
  const PARTICIPATES = new Set<string>(['turn.send', 'turn.repeat', 'session.create', 'queue.edit', 'queue.sendNow', 'queue.resume', 'approval.respond', 'branch.create']);
  /** Record participation only after PC acceptance and remove it on session deletion. Ignore tracking failures. For branch.create, record the new ID only with send and without check. */
  async function participates(name: string, ctx: Ctx, work: Promise<unknown>): Promise<unknown> {
    const value = await work;
    const send = name === 'branch.create' ? ctx.args.send as { check?: unknown } | undefined : undefined;
    if (name === 'branch.create' && (!send || send.check === true)) return value;
    const sessionId = name === 'session.create' || name === 'branch.create' ? (value as { sessionId?: unknown } | undefined)?.sessionId : ctx.args.sessionId;
    if (typeof sessionId !== 'string') return value;
    if (name === 'session.delete') void host.push.sessionDeleted(sessionId).catch(() => undefined);
    else if (PARTICIPATES.has(name)) void host.push.participated(ctx.device, ctx.auth, sessionId).catch(() => undefined);
    return value;
  }

  /**
   * Check version header, action name, feature support, confirmation, argument schema, permissions and request ID history in order.
   * Read actions bypass history and reread even for repeated IDs.
   */
  async function call(device: DeviceRecord, id: string, action: string, args: unknown, contractHeader: string | undefined, phoneApprovalsV2 = false, recordScope = false, more: PhoneMore = NO_MORE): Promise<Result> {
    // Default to v1 for refusal code compatibility when the header is missing or nonnumeric.
    const version = Number(contractHeader) >= 2 ? 2 : 1;
    try {
      if (contractHeader !== undefined && !contractAccepted(contractHeader)) {
        throw refuseWire(426, 'version-mismatch', wire('wireDoor.refuse.phoneContractMismatch'), '폰 앱과 PC Lair의 약속 버전이 맞지 않아.', { pcAccepts: CONTRACT_ACCEPTS });
      }
      if (!Object.prototype.hasOwnProperty.call(ACTIONS, action)) {
        if (PC_ONLY.has(action)) throw refuseWire(403, 'pc-only', wire('wireDoor.refuse.pcOnly'), 'PC에서 해 줘.');
        // Return the same refusal shape for legacy phones invoking removed actions.
        return gone();
      }
      const name = action as ActionName;
      const spec = ACTIONS[name];
      if (!FEATURES.has(spec.feature)) throw refuseWire(404, 'unknown-action', wire('wireDoor.refuse.unavailable'), '연결한 컴퓨터에서 쓸 수 없는 기능이야.');
      const value = (args ?? undefined) as Json | undefined;
      if (CONFIRMED.has(name) && (value as Json | undefined)?.confirmed !== true) throw refuseWire(400, 'confirm-required', wire('wireDoor.refuse.confirmRequired'), '확인이 필요한 동작이야.');
      const parsed = v.safeParse(spec.args as v.GenericSchema, value);
      if (!parsed.success) {
        const issue = parsed.issues[0];
        const where = issue?.path?.map(item => String(item.key)).join('.') ?? '';
        const detail = issue?.message ?? '';
        throw refuseWire(400, 'invalid-args', where ? wire('wireDoor.refuse.badArgs', { where, detail }) : wire('wireDoor.refuse.badArgsNoWhere', { detail }), `인자 형식이 맞지 않아${where ? `(${where})` : ''}: ${issue?.message ?? ''}`.trim());
      }
      let group: string = spec.permission;
      if (name === 'device.revoke' && (value as Json).deviceId !== device.id) group = 'change';
      if (device.permission !== 'full' && (group === 'change' || group === 'read-mark' || group === 'pc-look')) throw refuseWire(403, 'view-only', wire('wireDoor.refuse.phoneViewOnly'), '이 폰은 보기만 할 수 있어.');
      const ctx: Ctx = { device, args: (parsed.output ?? {}) as Json, id, tracked: group !== 'view', auth: host.authContext(device),
        ...(contractHeader === undefined ? {} : { contract: Number(contractHeader) }), structuredApprovals: version === 2 && phoneApprovalsV2, recordScope, more };
      const act = () => participates(name, ctx, actions[name](ctx));
      const run = () => HEAVY.has(name) ? heavy(device.id, () => { recheck(ctx, group); return act(); }) : act();
      if (group === 'view') return await run().then(result => ({ ok: true as const, value: result }), error => ({ ok: false as const, error: shape(error, version) }));
      const result = await host.once(device.id, id, JSON.stringify([action, value ?? null]), run, SECRET_RESULT_ACTIONS.has(name));
      if (!result) throw refuseWire(500, 'internal', wire('wireDoor.refuse.resultUnconfirmed'), '결과를 확인하지 못했어.');
      if (ctx.tracked) {
        try {
          const current = host.assertRegistryContext(ctx.auth);
          if (current.permission !== 'full' && (group === 'change' || group === 'read-mark' || group === 'pc-look')) {
            return { ok: false, error: { code: 'view-only', message: '이 폰은 보기만 할 수 있어.', i18n: wire('wireDoor.refuse.phoneViewOnly') } };
          }
        } catch (error) { return { ok: false, error: shape(error, version) }; }
      }
      // Log phone mutations with the device name in host app history.
      host.log(`폰 동작 · ${device.name} · ${action} · ${result.ok ? '됨' : result.error.code}`);
      return result.ok ? result : { ok: false, error: shape(result.error, version) };
    } catch (error) {
      return { ok: false, error: shape(error, version) };
    }
  }

  /** Format refusals for the negotiated contract version, downgrading original receipt codes only on send. */
  function shape(error: unknown, contract: number): { code: string; message: string; detail?: unknown; i18n?: WireText } {
    if (error instanceof PhoneRefusal) return phoneRefusal({ code: error.code, message: error.message, ...(error.detail === undefined ? {} : { detail: error.detail }), ...(error.i18n ? { i18n: error.i18n } : {}) }, contract);
    // Preserve contract codes from the app and runtime while mapping OS errors such as ENOENT.
    const item = error as { code?: unknown; message?: unknown; detail?: unknown; i18n?: unknown };
    if (item && typeof item === 'object' && typeof item.code === 'string' && typeof item.message === 'string' && !(error instanceof Error)) {
      return phoneRefusal(deviceRefusal(item.code, plain(item.message), item.detail, item.i18n), contract);
    }
    return phoneRefusal(deviceRefusal(item?.code, plain(error instanceof Error ? error.message : String(error)), item?.detail, item?.i18n), contract);
  }

  function clearPicks(): void { picks.clear(); }

  return { call, terminalList, picks, heavy, clearPicks };
}
