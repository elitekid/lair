import type { StartChoice } from './start-choice';
import type { RestoreStage, RestoreKind, RestoreFileResult, RestoreOp, RestoreMark, RestoreProtectReason, RestorePlanItem, RestorePlan, RestoreRunResult } from './requests/restore-types';
export type { RestoreStage, RestoreKind, RestoreFileResult, RestoreOp, RestoreMark, RestoreProtectReason, RestorePlanItem, RestorePlan, RestoreRunResult };
import type { SettingsRequest, SettingsSnapshot, SettingsApplyItem } from './requests/settings-compare';
import type { TransferRequest, TransferExportResult, TransferPreview, TransferApplyResult, TransferSkillCandidate } from './requests/transfer';
import type { RemoteBridge, RemoteConnection, RemoteHostEntry } from '../remote/shared';
import type { TerminalBridge } from './terminal-bridge';
import type { BranchInput } from './branch-input';
import type { DelegationBridge } from './delegation-bridge';
import type { WindowChromeBridge } from './window-bridge';
import type { RecordsBridge } from './records-bridge';
export type { RecordsPhase, RecordsBackup } from './records-bridge';
import type { FileExport } from './file-export';
export type { TerminalBridge, TerminalScreen } from './terminal-bridge';
import type { AnswerLanguageSetting, AppliedAnswerLanguage, EngineLanguage } from './engine-text';
import type { UiLanguage, UiLanguageSetting } from './i18n/core';
import type { WireErrorBridge, WireText } from './i18n/wire';
import type { EngineLoginSetting } from './engine-model';
export type { EngineLoginSetting } from './engine-model';
import type { EngineModel, LocalProviderSetting, LocalProviderView } from './engine-model';
export type { EngineModel, EngineSpeed, LocalModelView, LocalModelWarn, LocalProviderKind, LocalProviderSetting, LocalProviderView } from './engine-model';
export { LOCAL_CONTEXT_WARN_TOKENS, LOCAL_PROVIDER_DEFAULTS, LOCAL_PROVIDER_KINDS } from './engine-model';
import type { Activity, AttachConfirmed, Attachment, DocKindView, DocLocView, DocStateView, SessionRun, Steer, TurnCheckpoint } from './session-run';
export type { Attachment, AttachmentScene, DocKindView, DocLocView, DocStateName, DocStateView, Steer } from './session-run';
import type { MainCommandId, ScreenCommandId } from './commands';
import type { CaptureShortcutBridge, KeybindingsBridge } from './keybindings';
import type { RoleId, RolePolicy } from './role-policy';
import type { CopyApplyPreview, CopyChangeResult, CopyCleanPreview } from './isolated-copy-types';
import type { FileVersionList, FileVersionView, VersionImageSide } from './file-version-types';
import type { FileInfoBridge, FilePreview } from './file-view-types';
export type { FileInfo, FilePreview, ThumbnailSource } from './file-view-types';
import type { ProjectFilesAction, ProjectFilesResult, ProjectTrashApproval } from './project-files-types';
import type { AttentionEvent, AttentionItem, AttentionTarget, SessionUnreadOutcome } from './attention';
import type { HostPickPurpose } from './guest-action';
export type { HostPickPurpose } from './guest-action';
export type { AttentionChecks, AttentionEvent, AttentionItem, AttentionTarget } from './attention';
export type { LairImportFolders, LairImportPreview, LairImportResult } from './lair-import-types';
import type { McpCallList, McpImportCandidates, McpLoginStart, McpServerConfig, McpView } from './mcp-types';
export type { McpAuthRecord, McpAuthState, McpAuthSummary, McpCallDecision, McpCallErrorKind, McpCallList, McpCallRecord, McpCallResult, McpCheck, McpEngineSet, McpField, McpImportCandidate, McpImportCandidates, McpLoginStart, McpOAuthConfig, McpOAuthOpenMessage, McpPolicy, McpPresetId, McpScope, McpSecretKeysMessage, McpSecretsMessage, McpSecretStoredMessage, McpSecretStoreMessage, McpServerConfig, McpServerInput, McpServerSummary, McpSource, McpToolInfo, McpToolRule, McpTransport, McpView } from './mcp-types';
import type { GithubAction, GithubCheckLogResult, GithubChecksSummary, GithubIssueLink, GithubIssueResult, GithubIssuesResult, GithubPrCreateResult, GithubPrDraft, GithubPrRecord, GithubReadResult, GithubReviewsResult } from './github-types';
export type { GithubAction, GithubCheck, GithubCheckBucket, GithubCheckEvent, GithubCheckLogResult, GithubChecksCounts, GithubChecksSummary, GithubDraftIssue, GithubIssueDetail, GithubIssueLink, GithubIssueResult, GithubIssuesResult, GithubIssueSummary, GithubPrCreateExpect, GithubPrCreateRecord, GithubPrCreateResult, GithubPrCreateStage, GithubPrDraft, GithubPrDraftCommit, GithubPrRecord, GithubReadResult, GithubReview, GithubReviewComment, GithubReviewsResult, GithubReviewThread, GithubStatus, GithubVerifyItem } from './github-types';
import type { EngineAutoUpdateState, EngineInstallView, EngineLatestView, EngineLocateView, EngineSourceView, EngineUpdateNote, EngineUpdatesView } from './engine-setup-types';
export type { EngineInstallPhase, EngineInstallView, EngineLatestView, EngineLocateView, EngineSourceKind, EngineSourceView, EngineUpdateBatchItem, EngineUpdateBatchView, EngineUpdateNote, EngineUpdatesView } from './engine-setup-types';
import type { CommitDetail, FileHistory, HistoryList } from './git-history-types';
export type { CommitDetail, CommitFile, FileHistory, FileHistoryItem, HistoryCommit, HistoryList, HistoryRef } from './git-history-types';
import type { GitBadge, GitChangeBridge, GitFailureCode, GitRemoteStatus } from './git-remote-types';
export type { GitBadge, GitFailureCode, GitRemoteStatus, PushTarget } from './git-remote-types';
import type { DelegateTargetInput, Delegation, DelegationApplyPreview, DelegationChangeResult, DelegationSteerText, SessionUsage, Usage, WorkerMode } from './delegation-types';
import type { SessionCancelFields, TurnCancelFields } from './send-cancel-types';
export type { SessionUsage, DelegateTargetInput, Delegation,DelegationActivity, DelegationActivitySummary, DelegationApplyOp, DelegationApplyPreview, DelegationAttempt, DelegationChangeResult, DelegationFileChange, DelegationHandoffEvent, DelegationMode, DelegationPriorUsage, DelegationProgress, DelegationSteerText, DelegationStatus, DelegationSupervisor, DelegationToolFailure, DelegationWrite, Usage, WorkerActivityKind, WorkerActivityState, WorkerMode } from './delegation-types';
import type { ChangeStampFields, CommonMemoryAction, CommonMemoryResult, MemoryCandidate, TurnMemoryDelivery } from './common-memory-types';
import type { CommonRulesAction, CommonRulesView, MemoryAction, MemoryResult, ProjectRulesAction, ProjectRulesResult, RuleFileSave, RuleFileView } from './rules-types';
export type { CommonMemoryScope, CommonMemoryHow, CommonMemorySource, CommonMemory, CommonMemoryLogEntry, MemoryCandidate, TurnMemoryDelivery, MemoryCandidateView, CommonMemoryAction, CommonMemoryResult } from './common-memory-types';
import type { RecordScopeRequest, SessionReadBridge, SnapshotDiffFields, SnapshotKnown, TurnDiffFields } from './turn-diff';
import type { QuickSetupAnswers, SettingId, SettingRisk, SettingValue } from './settings-catalog';
import type { TurnBrowser } from './preview-agent';
import type { PreviewBrowserBridgeBase, RemoteBrowserRect, RemoteBrowserRequest } from './preview-bridge';
import type { BrowserOriginsRequest, BrowserOriginsResult } from './browser-origins';
import type { CommandAllow, CommandAllowList, CommandAllowRequest } from './requests/command-allows';
import type { ProjectPlaceRequest, RelocatePlan, SessionFolder } from './requests/projects';
import type { GitSettings, GitSettingsAuthor, GitSettingsCheck, GitSettingsHost, GitSettingsInstall, GitSettingsSshKey } from './requests/git-settings';
export type { GitSettings, GitSettingsAuthor, GitSettingsCheck, GitSettingsHost, GitSettingsInstall, GitSettingsSshKey } from './requests/git-settings';
import type { FileFavoriteRequest, FileFavorites, SetFileFavoriteResult } from './requests/file-favorites';
import type { ConversationTagRequest } from './requests/conversation-tags';
import type { McpMentionableResult, McpRequest } from './requests/mcp';
import type { ProjectGroupFields, ProjectGroupRequest } from './requests/project-groups';
import type { AttachmentClipRequest } from './requests/attachment-clips';
import type { ConversationTag } from './conversation-color';
import type { CloseBehavior, CloseMode, UiThemeBridge } from './ui-theme-types';
import type { FolderScopeInfo, FolderStatus } from './requests/project-folders';
export type { FolderStatus } from './requests/project-folders';
import type { PaneSetRequest, PaneSetResult } from './requests/pane-sets';
export type { FolderPlace, SessionFolder } from './requests/projects';
import type { Project } from './project';
export type { Project, ProjectFolder } from './project';
export { PROJECT_FOLDER_LIMIT } from './project';
import type { SessionApprovalRequest } from './requests/session-approval';
import type { LocalHandoffDraft, ReportToParentResult, SessionParentRequest } from './requests/session-parent';
import type { EngineRequest } from './requests/engine-actions';
import type { ListEffectsResult, ScheduleRequest, TaskActionRequestResult } from './requests/schedules';
import type { BudgetRef, BudgetSize, BudgetUnit, RequestBudget } from './request-budget';
import type { BudgetRequest } from './requests/budget';
import type { ConversationSummaryAvailability, ReplySummaryRequest, ReplySummaryResult } from './requests/reply-summary';
import type { ReleaseNotesRequest, ReleaseNotesView } from './requests/release-notes';
import type { AccountCreditRequest, ProviderModelsResult, LocalModelScanResult } from './requests/account-credits';
import type { SystemResourcesRequest, SystemResourcesReply, SystemResourcesCleanupResult } from './requests/system-resources';
import type { AnswerDetailFields, AnswerDetailRequest } from './requests/answer-detail';
import type { AppSettingRequest } from './requests/view-options';
import type { WorktreeReadRequest } from './requests/worktrees';
import type { NewChatDefaultReadRequest, NewChatDefaultSnapshot, ScheduleDefaultFields, SetNewChatDefaultRequest } from './new-chat-default';
export type { NewChatDefaultReadRequest, NewChatDefaultSnapshot, SetNewChatDefaultRequest } from './new-chat-default';
import type { RolePolicyActionRequest, RolePolicyReadResult } from './requests/role-policy-actions';
export type { RolePolicyActionRequest, RolePolicyReadResult } from './requests/role-policy-actions';
import type { AppSettingSnapshot } from './app-setting-snapshot';
import type { EngineSwitchRequest } from './engine-switch';
import type { PreparedChangeResult, RequestReceiptState, SendRequest, SessionRunRequest } from './requests/session-run';
export type { PreparedChangeItem, PreparedChangeResult, RequestReceiptState } from './requests/session-run';
import type { MultiSendRequest, MultiSendResult, StagedFile } from './requests/multi-send';
export type { MultiSendResult, MultiSendTarget, MultiSendTargetResult, StagedFile } from './requests/multi-send';
import type { CliOverview, CliOverviewRequest } from './cli-door';
import type { FindResult, SearchResult } from './session-search';
export type { FindResult, SearchHit, SearchResult, SearchSession, SearchWhere } from './session-search';
import type { ApprovalMode, EngineId, AcpEngineId, EngineLoginEvidence, SentFrom, SentFromRoot } from './core-types';
import type { ScheduleFinishResult, ScheduleListResult, ScheduleLocalLog, SchedulePrecheck, ScheduleView } from './schedules';
import type { AnsweredFrom, Approval, RespondApprovalRequest } from './approval';
export type { AppActionPlanCard, AppActionPlanStep, Approval, ApprovalQuestion, ElicitationField, ElicitationRequest, ElicitationValue } from './approval';
import type { UpdateStatus } from './app-update';
export type { UpdateResult, UpdateStatus } from './app-update';
import type { EngineThread } from './engine-thread';
import type { Handoff, Compaction } from './handoff-record';
import type { ImportedFoldersInspection, ImportedFoldersMapResult, ChatFolderProjectsInspection } from './folder-results';
import type { EngineImportListResult, EngineImportOpenResult, EngineImportRequest, EngineImportSourcesResult, ExternalThread, ImportedMark } from './engine-import';
import type { MigrateRequest, MigrateResult } from './requests/migrate';
export type TurnStatus = 'running' | 'waiting-approval' | 'stopping' | 'completed' | 'failed' | 'interrupted' | 'unknown';

export type { ApprovalMode } from './core-types';
import type { ChildResult, SessionParent, SessionParentSummary, SubSessionChild } from './sub-session-types';
import type { WorktreeStage, WorktreeMergeMethod, WorktreeMergeStep, WorktreeMerged, WorktreeSetup, WorktreeCleanPreview, WorktreeMergeResult, WorktreeIncludePreview } from './worktree-types';
import type { SpeechLanguage, SpeechRunnerChoice, SpeechStatus } from './speech-types';
export type { SpeechLanguage, SpeechRunnerChoice, SpeechStatus } from './speech-types';
import type { WebConnectionState } from './web-connection-types';
export type { WebConnectionState } from './web-connection-types';
import type { UiZoomBridge } from './ui-zoom';
export type { ChildResult, ChildResultKind, ChildResultView, SessionParent, SubSessionChild } from './sub-session-types';

import type { QueuedRequest } from './queued-request';
import type { TurnExecution } from './turn-execution';
import type { TurnEvidence, WebSiteControl } from './evidence-types';
export type { QueuedRequest } from './queued-request';

export interface ResultFile { path: string; source: 'changed' | 'mentioned' }
import type { Note, NoteSummary, NoteSearchHit, NoteChange } from './requests/note-model';
export { NOTE_MAX_CHARS } from './requests/note-model';
export type { Note, NoteSummary, NoteSearchHit, NoteChange } from './requests/note-model';
/**
 * The runtime owns committed state for the shared capture board and cards.
 * Images live at <app data>/boards/<card ID>/<version>-original.png and <version>-thumb.webp. Lists and reads omit bytes.
 */
export const BOARD_MAX_CARDS = 500;
export const BOARD_MAX_BOARDS = 50;
export const BOARD_TEXT_MAX_CHARS = 20_000;
export const BOARD_IMAGE_MAX_BYTES = 40 * 1024 * 1024;
export const BOARD_IMAGE_MAX_SIDE = 16_384;
export const BOARD_IMAGE_MAX_PIXELS = 40_000_000;
export const BOARD_THUMB_SIDE = 768;
export const BOARD_THUMB_MAX_BYTES = 2 * 1024 * 1024;
import type { Board, BoardCard, BoardChange, BoardClipBridge, BoardDragBridge, BoardImageInput, BoardMoveResult, BoardPlacement, BoardScreenCaptureKind, BoardScreenCaptureResult, BoardSummary, BoardTextInput, BoardWindowList, ScreenCapturePermission } from './board-types';
export type { Board, BoardCard, BoardCardKind, BoardCardSource, BoardChange, BoardImageInput, BoardMoveResult, BoardPlacement, BoardScreenCaptureKind, BoardScreenCaptureResult, BoardSummary, BoardTextInput, BoardWindowList, ScreenCapturePermission } from './board-types';
export type BoardAttachResult = import('./board-types').BoardAttachResultOf<Snapshot>;
export interface Draft { text: string; revision: number; /** Temporary chat draft. Never sent remotely. */ temporary?: true }
/** loose denotes an unused copy without history. The runtime verifies it on open. */
export type FileTarget = { sessionId: string; turnId?: string; attachmentId: string; loose?: boolean }
  | { sessionId: string; turnId: string; resultPath: string }
  /** Codex images listed in turn.generated only. Opens under generated_images in that Codex home. */
  | { sessionId: string; turnId: string; generatedPath: string }
  /** Local reply image for previews and thumbnails only. Only thumbnails use display to request a larger inline image. */
  | { sessionId: string; turnId: string; replyImage: string; display?: true }
  /** Local file path quoted verbatim in a reply or question card. Preview and copy only. With delegationId, use the delegated result or partial reply and its working directory. */
  | { sessionId: string; turnId: string; replyPath: string; delegationId?: string }
  | { workspacePath: string }
  /** Project source. Copies live in project-sources and references point to project originals. The runtime resolves paths by ID. */
  | { projectId: string; sourceId: string };
/**
 * One image in the chat viewer. The UI calls previewFile with target to fetch original bytes separately.
 * Unique keys use a:chat:attachment, g:chat:request:path for generated images, v:chat:request:path for viewed images,
 * i:chat:request:src for inline images, r:chat:request:path for outputs and b:chat:request:captureId. Older hosts use 'reply-image' for viewed and inline images.
 * canSave estimates saveFileCopy(target) from history alone. Only inaccessible addresses and work files on another device return false. Copies outside the workspace are allowed but disk checks may reject sensitive paths or links.
 * Browser captures ('browser-evidence') use capture instead of target and load via 'browser-capture' because FileTarget cannot open them. canSave is always false.
 */
export type SessionImageKind = 'attachment' | 'steer-attachment' | 'reply-image' | 'viewed-image' | 'answer-image' | 'generated' | 'result-file' | 'browser-evidence';
export interface SessionImageItem { key: string; kind: SessionImageKind; turnId: string; label: string; target?: FileTarget; capture?: { turnId: string; captureId: string }; canSave: boolean;
  /** Previous key for this image. Older clients may see a viewed-image key for an output. */
  aliases?: string[] }
import type { WorkspaceFile, FolderEntry, FolderListing, WorkspaceListing, WorkspaceScope, SessionFileSource } from './workspace-files-types';
export type { WorkspaceFile, FolderEntry, FolderListing, WorkspaceListing, WorkspaceScope } from './workspace-files-types';
/** One row in the all-files view. Attachments are uploads and result files are outputs. */
export interface SessionFileItem {
  sessionId: string;
  sessionTitle: string;
  turnId?: string;
  kind: 'attachment' | 'result';
  attachmentId?: string;
  name: string;
  path: string;
  mode?: Attachment['mode'];
  resultSource?: ResultFile['source'];
  size: number | null;
  createdAt: string;
  available: boolean;
  note?: string;
  /** Localization key and arguments for note. Falls back to literal note. */
  noteI18n?: WireText;
  prompt?: string;
  /** Copy absent from both chat history and copy records for deleted chats. */
  loose?: boolean;
  /**
   * Restart dialog grouping for chat file lists only. temporary checks resolved paths against the OS temp directory.
   * When inside, folder is relative to the chat working directory ('' at its root). Otherwise it is the full path.
   */
  place?: { temporary: boolean; inside: boolean; folder: string; /** Resolved path used to deduplicate across all three groups. */ realPath: string };
  /** Stable record key across reads. Distinguishes requests and attachments even at the same path. */
  key?: string;
  /** Origin. steer adds to a running request, queue is queued, pending awaits sending and generated denotes an image. Omitted for regular request attachments and outputs. */
  via?: (typeof import('./schedule-lists').SESSION_FILE_VIAS)[number];
  steerId?: string;
  queueId?: string;
  /** Only for outputs listed as new or modified at this path in the request change summary. */
  change?: 'added' | 'modified';
  /** File modification time on disk (ISO), if available. */
  modifiedAt?: string;
  /** One-based index in the chat's turns array. Omitted for queued requests and pending attachments. */
  turnIndex?: number;
  /** Current request status, only for items belonging to a request. */
  turnStatus?: TurnStatus;
  /** Request creation time (ISO). The item's createdAt may record completion. */
  turnAt?: string;
  /** missing means no file at the path. denied includes existing files without read access. Sensitive and out-of-workspace paths use note only. */
  problem?: 'missing' | 'denied';
}
/**
 * The backend filters session files before taking the latest 1000 so older files remain searchable.
 * hideBroken hides inaccessible files (missing or outside the working root) without changing history.
 */
export interface SessionFileFilter {
  query: string; source: SessionFileSource; kind: string; hideBroken?: boolean;
  /** Show only copies unused by any chat. Ignores scope. */
  unused?: boolean;
  /**
   * Single-chat restart dialog query. Checks existence and resolved paths for chat history files regardless of working root.
   * Does not read contents or expand regular file browser scope.
   */
  forRestart?: boolean;
  /** Stamp from the previous response. A match returns unchanged without checking disk. */
  since?: string;
}
/**
 * total counts filtered matches and items holds the latest 1000. broken counts inaccessible matches, excluded from total and items when hideBroken is set.
 * deleted indicates an empty list because the chat pinned as the scope was deleted.
 */
export interface SessionFileList { items: SessionFileItem[]; total: number; broken: number; deleted?: boolean;
  /** Total filtered bytes in the unused view for the file browser header chip and banner. */
  size?: number;
  /** Fingerprint of unfiltered record keys. Omitted in the unused view. */
  stamp?: string;
  /** Record count before filtering. */
  listed?: number;
  /** since matched the current stamp, so items is empty and disk checks were skipped. */
  unchanged?: true;
  /** Runtime check time (ISO). The UI uses it to detect later additions outside filtered results. */
  at?: string;
  /** Latest request, if any, for single-chat queries, even in unchanged responses. prompt is truncated to 300 characters. */
  lastTurn?: { id: string; index: number; status: TurnStatus; createdAt: string; prompt: string } }
/** Unused copy to delete. The name identifies untracked copies during confirmation and failure reporting. */
export interface UnusedFileTarget { sessionId: string; attachmentId: string; name: string }
/** Unused copy deletion result. Failures include names and reasons. */
export interface UnusedCleanup { removed: number; failed: Array<{ name: string; reason: string; reasonI18n?: WireText }> }
/**
 * History folders left in the data directory after restore. old holds previous history and staging holds new items from a rolled-back restore.
 * contains identifies chat history, attachments and archived results.
 */
export interface RestoreLeftover { name: string; kind: 'old' | 'staging'; createdAt: string; bytes: number; contains: string[]; containsI18n?: WireText[] }
/** Chat entry in the file scope menu. lastAt is the timestamp of the latest file in the chat. */
export interface SessionFileCount { sessionId: string; title: string; count: number; lastAt: string }
export type { FileExport };

/** Diagnostic sections. on marks defaults. The UI dictionary and src/backend/diagnostics.ts provide labels. */
export type DiagnosticsSection = 'app' | 'engines' | 'storage' | 'failures' | 'errors' | 'settings' | 'workspace' | 'log';
export const DIAGNOSTICS_SECTIONS: ReadonlyArray<{ id: DiagnosticsSection; on: boolean }> = [
  { id: 'app', on: true },
  { id: 'engines', on: true },
  { id: 'storage', on: true },
  { id: 'failures', on: true },
  { id: 'errors', on: true },
  { id: 'settings', on: true },
  { id: 'workspace', on: false },
  // Keep the long log tail last.
  { id: 'log', on: true },
];

/** Runtime diagnostic report. Saving by ID writes this exact text. Redactions are counted by category. */
export interface Diagnostics {
  id: string;
  text: string;
  sections: DiagnosticsSection[];
  redactions: { secrets: number; emails: number; paths: number };
}

export type { Activity } from './session-run';

import type { FileChangeSummary, FailureKind, FailureCause, AgentReport, RestartAsk, GeneratedImage, AsyncQuestion, TurnCompactionFields, TurnStartChoiceFields } from './turn-parts';
export type { FileChangeSummary, FailureKind, FailureCause, AgentReport, RestartAsk, GeneratedImage, AsyncQuestion } from './turn-parts';

import type { PendingRecovery, RecoveryEnd, RecoveryReadResult, RecoveryRequest, RecoverySettings, TurnRecovery } from './recovery-types';
export type { RecoveryKind, RecoveryTarget, RecoveryStep, TurnRecovery, RecoveryEnd, PendingRecovery, RecoverySettings, RecoveryPatch, RecoveryReadResult, RecoveryRequest, StartFallbackNote } from './recovery-types';

export type { SentFrom, SentFromRoot } from './core-types';

import type { AppActionRecord } from './app-action-wire';
import type { RequestSourceFields } from './request-source';
export type { AppActionRecord, AppActionDisplay, AppActionDisplayEffect } from './app-action-wire';

export interface Turn extends TurnCancelFields, TurnCompactionFields, TurnStartChoiceFields, RequestSourceFields {
  id: string;
  attemptId?: string;
  engineTurnId?: string;
  approvals?: Approval[];
  /** Request origin. Missing on older records means unknown. Never assume local. */
  sentFrom?: SentFrom;
  /** Up to 50 activity entries for AI app tool calls during this request. */
  appActions?: AppActionRecord[];
  /** Up to 20 asynchronous questions Codex asked while continuing work without waiting for answers. */
  asyncQuestions?: AsyncQuestion[];
  /** Agent activity in the preview browser during this request. Does not imply app verification. */
  browser?: TurnBrowser;
  attachments?: Attachment[];
  resultFiles?: ResultFile[];
  /** Up to 20 images generated by Codex for this request. */
  generated?: GeneratedImage[];
  execution?: TurnExecution;
  /** AI recommendation to start fresh on this request. */
  restartAsk?: RestartAsk;
  /** Restart record ID for requests created from an AI-suggested next instruction. */
  continuation?: string;
  /** Suppress completion delivery to the parent chat for scheduled runs with notifyParent off and their automatic follow-ups. Clear when a human follow-up is accepted. */
  noParentReport?: true;
  /** File checkpoint slot, present only on main requests holding a reservation. */
  checkpoint?: TurnCheckpoint;
  /** Answer language and rationale used in the request prefix and request history. Absent on older records. */
  answerLanguage?: AppliedAnswerLanguage;
  /**
   * Original chat and request for a read-only turn copied into a branch. Exclude copies from usage totals, unknown outcome recovery,
   * delegation delivery, retries, restarts, automatic worktree first-request checks and rewind.
   */
  copiedFrom?: { sessionId: string; turnId: string };
  /** Read-only request imported from a terminal. Always excluded from automatic handoff. */
  imported?: ImportedMark;
  /** Actual model reported by the engine, tracked separately from the requested model. */
  engineModels?: string[];
  /**
   * This request's share of the engine's list-price estimate in USD. Shown only in usage details and chat totals as an estimate.
   * It does not represent billed charges. Omit unknown values instead of filling in zero.
   */
  costUsd?: number;
  /** Handoff text prefixed to this request when continuing another engine's history. */
  handoff?: Handoff;
  /** New path on the first request after moving the working directory. A notice precedes the request. */
  relocated?: { from: string; to: string };
  /**
   * Delegation results prefixed to this request. Without user text the request only delivers results.
   * Load full text on demand outside UI state. childIds is the subset of delegationIds for child chat results.
   */
  delivery?: { delegationIds: string[]; chars: number; text?: string; childIds?: string[] };
  /** Engine-reported rule files and app instructions applied to this request. */
  rules?: AppliedRules;
  /** Input context size and model context window for the last model call at completion, only as reported by the engine. */
  context?: { tokens: number; max: number };
  /** Sources supplied and evidence IDs cited in the reply. Omit if both are empty. Temporary chats keep these in memory only. */
  evidence?: TurnEvidence;
  /** Optional pinned records from other chats referenced by this request, separate from evidence. */
  chatRefs?: ChatRefRecord[];
  prompt: string;
  /** All original queue entries merged into this request, including the first. Retries with matching IDs resolve to this request. */
  merged?: (RequestSourceFields & { id: string; text: string; createdAt: string; attachmentIds?: string[] })[];
  steers?: Steer[];
  activity?: Activity[];
  /** Native Codex subagent history. Absent if unused or recorded before support was added. */
  nativeAgents?: NativeAgent[];
  /** Actions omitted due to the progress history limit. */
  activityDropped?: number;
  status: TurnStatus;
  reply: string;
  progress: string;
  /** Localization key and arguments for fixed runtime messages. Falls back to progress. */
  progressI18n?: WireText;
  error?: string;
  /** Localization key and arguments supplied by the runtime or engine adapter. Falls back to error. */
  errorI18n?: WireText;
  /** Failure category reported by the engine, if available. */
  failure?: FailureKind;
  /** Whether the engine attributed retry-later to overload, if reported. */
  failureCause?: FailureCause;
  /** Chain history for app-generated continuations. The bubble displays a single line in place of the text. */
  recovery?: TurnRecovery;
  /** Automatic continuation for remaining task card work. of identifies the first human request and round counts iterations. The bubble shows one line. */
  autoContinue?: { of: string; round: number };
  /** Why the configured continuation did not run. */
  recoveryEnd?: RecoveryEnd;
  /** Request budget. Instructions from another chat use the sender's budget. */
  budget?: BudgetRef;
  /** Engine summary of changed files across the turn (up to 100) and the overflow count. */
  changes?: FileChangeSummary[];
  changesDropped?: number;
  /** Up to three follow-up suggestions and a task report extracted from the end of the reply. */
  suggestions?: string[];
  report?: AgentReport;
  /** Engine dispatch status. Set to 'pending' on acceptance and 'sent' just before dispatch. Absent on older records. */
  dispatch?: 'pending' | 'sent';
  dispatchedAt?: string;
  /** Interruption reason. 'app-exit' means the app exited before dispatch to the engine. */
  interruption?: 'app-exit';
  /** When the user acknowledged an unknown outcome. This unlocks the chat while leaving the outcome unknown. */
  unknownResolvedAt?: string;
  persistenceError?: string;
  usage: Usage | null;
  createdAt: string;
  completedAt?: string;
  /** Shared memory sent to the engine for this request. Absent on older requests. */
  memory?: TurnMemoryDelivery;
  /** Candidates extracted from the trailing memory block. Preserve them as part of the result and store decisions separately. */
  memoryCandidates?: MemoryCandidate[];
  /** Persist this flag with results containing candidates when autosave is enabled. Resume once at startup if the app exits before processing. */
  memoryAuto?: true;
}

/** Engine-reported rule file. For unknown types, label holds the engine's name for the type. */
export interface RuleFile {
  path: string;
  kind: 'user' | 'project' | 'local' | 'managed' | 'memory' | 'other';
  label?: string;
  /** Engine token count (Claude only). */
  tokens?: number;
}

/**
 * Applied rules. Missing files means the engine did not report them. Record the version and character count of app instructions at acceptance.
 */
export interface AppliedRules {
  files?: RuleFile[];
  /** narration indicates the engine received app instructions defining progress markers. If absent, render without marker handling. */
  app: { version: string; chars: number; base?: string; omitted?: ('memory' | 'web')[]; narration?: true };
  /** Automatic memory directory reported by Claude at request start. */
  memoryDir?: string;
}

export { RULE_SCOPES, PROJECT_RULE_NAMES } from './rules-types';
export type { RuleFileView, RuleFileSave, RuleScope, CommonRulesTarget, CommonRulesScopeView, CommonRulesResult, CommonRulesConsent, CommonRulesView, MemoryFileItem, MemoryFolderView, MemoryAction, MemoryResult, CommonRulesAction, ProjectRuleName, ProjectRuleItem, ProjectRulesAction, ProjectRulesResult } from './rules-types';

export type { EngineThread } from './engine-thread';
export type { Handoff, Compaction, RestartDocument } from './handoff-record';
export type { ImportedFolderRow, ImportedFoldersInspection, ImportedFolderOutcome, ImportedFoldersMapResult, ChatFolderProjectCandidate, ChatFolderProjectsInspection } from './folder-results';

import type { Relocation } from './relocation';
export type { Relocation } from './relocation';

import type { AutoCompactFields } from './context-limits';
import type { AutoCompactReadResult, AutoCompactRequest, CreateSessionAutoCompact, SessionAutoCompactFields } from './requests/auto-compact';
export { AUTO_COMPACT_LEGACY, AUTO_COMPACT_TOKENS, CONTEXT_CAP_TOKENS, type AutoCompactFields, type AutoCompactTokens, type SetAutoCompactBody } from './context-limits';

export type { EngineId, AcpEngineId } from './core-types';
export type {
  ScheduleRepeat, ScheduleGithubEvent, ScheduleEventInfo, ScheduleGithubError, ScheduleGithubState,
  ScheduleSkipReason, SchedulePrecheckFail, SchedulePrecheck, ScheduleRun, ScheduleInput, Schedule, ScheduleView,
  ScheduleStop, ScheduleDoneReason, ScheduleListResult, ScheduleFinishResult,
} from './schedules';
export const ENGINE_IDS: readonly EngineId[] = ['codex', 'claude', 'agy', 'grok', 'opencode', 'kiro', 'qwen', 'gemini', 'copilot', 'cursor'];
export const ACP_ENGINE_IDS: readonly AcpEngineId[] = ['opencode', 'kiro', 'qwen', 'gemini', 'copilot', 'cursor'];
/** Retired engines retain readable history, result recovery and usage. None are currently retired since Gemini CLI returned. 'none' is a placeholder outside the engine IDs. */
export const RETIRED_ENGINE_IDS: readonly RetiredEngineId[] = [];
export type RetiredEngineId = 'none';
/** Retired product names. src/renderer/engine-label.ts and src/backend/engine-names.ts add end-of-support labels. */
export const RETIRED_ENGINE_LABELS: Record<RetiredEngineId, string> = { none: '' };
/** Includes retired labels so engineIdOf on historic chats still resolves to a product name. */
export const ENGINE_LABELS: Record<EngineId, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', agy: 'Antigravity', opencode: 'OpenCode', kiro: 'Kiro', qwen: 'Qwen Code', gemini: 'Gemini CLI', copilot: 'GitHub Copilot', cursor: 'Cursor', ...RETIRED_ENGINE_LABELS } as Record<EngineId, string>;
/** Handoff source in place of an engine for requests imported from production Lair without execution metadata. */
export const LAIR_ORIGIN = 'lair';
/** Chat web search policy. off disables engine web tools. sites scopes searches to lowercase hostnames and their subdomains. */
export interface SessionWebPolicy { off?: true; sites?: string[] }

export interface SessionChatFolder { root: string; path?: string; made?: true; fallback?: string }
/**
 * Status of one settings suggestion row. pending awaits action. applied means the readback matches the proposed value.
 * failed indicates rejection or a readback mismatch. declined means the user dismissed it. reverted means undone.
 * stale skips application because the value changed after the proposal.
 */
export type SettingsProposalItemState = 'pending' | 'applied' | 'failed' | 'declined' | 'reverted' | 'stale';
export interface SettingsProposalItem {
  id: SettingId;
  /** Chat or project target fixed at proposal time. */
  target?: { sessionId?: string; projectId?: string };
  /** Current and proposed values at proposal time. Both absent for 'open' actions that navigate to the setting. */
  from?: SettingValue;
  to?: SettingValue;
  risk: SettingRisk;
  /** Model rationale, trimmed and limited to 400 characters. */
  reason: string;
  state: SettingsProposalItemState;
  /** Value immediately before application for undo, and actual value read back afterward. */
  before?: SettingValue;
  actual?: SettingValue;
  /**
   * Normalized JSON comparison keys cover the full scoped delegation policy or new-chat defaults for engine, per-engine model, effort and account (excluding approvals).
   * fromKey captures proposal time and actualKey captures immediate readback. Different keys indicate change even if from and actual display identically.
   */
  fromKey?: string;
  actualKey?: string;
  /** Backend-only snapshot of the delegation policy or new-chat defaults just before application (null if absent). Undo restores it verbatim. */
  beforeRecord?: unknown;
  /** Persist the start time first. If the app exits before recording the outcome, read the actual value at startup to determine it. */
  applyingAt?: string;
  /** Additional setup needed after application. recovery-order means the fallback order is empty. */
  needs?: 'recovery-order';
  /**
   * Failure or skip reason localized via settingsAi.problem.* in formal language. changed means edited since proposal, rejected means the settings request failed,
   * mismatch indicates unexpected readback, target indicates a missing chat or project and unavailable means an unselectable value (e.g. engine unready).
   */
  problem?: 'changed' | 'rejected' | 'mismatch' | 'target' | 'unavailable';
  /** Original settings rejection error, up to 400 characters in collapsed details only. */
  detail?: string;
  /** Last status change time. */
  at?: string;
}
/** One propose_settings proposal. Card entries use zero-based indices into items. */
export interface SettingsProposal {
  id: string;
  turnId: string;
  createdAt: string;
  items: SettingsProposalItem[];
  /** Single-line model summary, up to 200 characters. */
  note?: string;
  /** AI settings topic ID from the nearest topic marker looking back from the proposal turn. */
  topic?: string;
  revertedAt?: string;
}

export interface Session extends SessionCancelFields, SessionAutoCompactFields {
  /** Record when the starting account changed or all candidates hit usage limits. */
  startChoice?: StartChoice;
  id: string;
  title: string;
  /** Assigned tag ID. Missing or deleted tags leave the chat untagged. */
  tagId?: string;
  /** Instruction language fixed to this computer's UI language at chat creation. Defaults to ko if missing. */
  instructionLanguage?: 'ko' | 'en';
  /** Temporary chat held only in backend memory and never persisted. */
  temporary?: true;
  customTitle?: boolean;
  pinned?: boolean;
  folderId?: string;
  /**
   * Stored project membership by registered project ID, independent of organizational folder and working path. Never infer it from paths.
   * From format 15 onward, a missing field means no membership.
   */
  projectId?: string;
  /** Chat delegation override changed only via 'set-role-policy'. Inherits project or global settings when absent. */
  rolePolicy?: RolePolicy;
  /**
   * Stored policy read status (default ok). retired drops only retired targets, unknown discards unknown fields or values and invalid leaves rolePolicy absent.
   * Keep rolePolicyRaw only in backend memory and write it back as rolePolicy on save. Never expose it to the UI or remote clients.
   */
  rolePolicyState?: 'retired' | 'unknown' | 'invalid';
  /** Opaque chat policy revision populated only in the chat state view. Never persisted. */
  rolePolicyRevision?: string;
  /** For unassigned chats, inherit delegation policy from the deepest registered project containing the working directory. Chat state view only. */
  policyProjectId?: string;
  /** Exclude project sources from this chat. Included by default. Only 'set-session-sources' changes this. */
  sourcesOff?: true;
  /** Chat web search policy, enabled without scope limits by default. Only 'set-session-web' changes this. */
  web?: SessionWebPolicy;
  /** Suppress shared memory input and candidate generation in this chat. Only 'set-session-memory' changes this. */
  memoryOff?: true;
  /** Disabled app MCP server IDs omitted from relay starting next request. Only 'set-session-mcp' changes this. Format 17. */
  mcpOff?: string[];
  /** Up to 50 persistent chat approvals matching engine, tool, exact command and working directory. Never copied to branches, imports or new chats. */
  commandAllows?: CommandAllow[];
  /**
   * Schedule-created chat with regular chat approval rules. Survives schedule deletion.
   * Format 19. Ignore the legacy approval field even when read.
   */
  scheduled?: { scheduleId: string; runId: string; name: string };
  /** Folderless chat. projectPath points to an empty neutral engine directory under app data. Git, files and snapshots are disabled. */
  noFolder?: true;
  projectPath: string;
  /**
   * Engine for the next request. Older records without engine selection default to Codex. Changes apply starting with the next request.
   * Past requests retain their fixed execution choices.
   */
  engine?: EngineId;
  model: string;
  /** Next request's reasoning effort. Missing or null uses the engine default. */
  effort?: string | null;
  /** Next request speed ID from engine-reported speeds. Defaults to the engine setting. */
  speed?: string;
  /** Unused legacy per-chat approval mode retained for storage compatibility. Settings govern approvals. */
  approval?: ApprovalMode;
  /** Human-selected chat approval mode, separate from the ignored legacy approval field. Falls back to schedule or app settings. Format 42. */
  approvalOverride?: ApprovalMode;
  /** Additional account ID for the next request. Defaults to the engine's primary account. */
  account?: string;
  /**
   * Engine conversations keyed by threadSlot(engine, account).
   * Preserve slots for unknown engines too.
   */
  engineThreads?: Partial<Record<string, EngineThread>>;
  /** Origin of a chat resumed from an external terminal. */
  externalThread?: ExternalThread;
  createdAt: string;
  updatedAt: string;
  /** The user has seen results completed through this time. */
  seenAt?: string;
  turns: Turn[];
  pendingAttachments?: Attachment[];
  /** Video scenes removed from the composer, retained for undo up to EXCLUDED_SCENES_MAX. Drop groups without siblings on send. */
  excludedScenes?: Attachment[];
  queue?: QueuedRequest[];
  /** Last 50 context compactions. */
  compactions?: Compaction[];
  /** Last 20 working directory moves. */
  relocations?: Relocation[];
  /** Last 20 file rewind results. */
  restores?: RestoreMark[];
  /** Scheduled continuation. Blocks queued and scheduled runs from starting this chat. */
  recovery?: PendingRecovery;
  /** Overall request budget. Retain a closed budget until the next one opens. */
  budget?: RequestBudget;
  /** Main model delegations. Keep the latest 50 and all active ones. */
  delegations?: Delegation[];
  /** Parent and last reporting request for child chats only. */
  parent?: SessionParent;
  /** Child results pinned to the parent. Keep the latest 50 delivered results and all undelivered ones. */
  childResults?: ChildResult[];
  /**
   * Only the AI settings chat receives propose_settings and the settings list.
   * fromSessionId identifies the chat that launched the composer command and targets chat or project settings. Created only via 'open-settings-assistant'.
   */
  settingsAssistant?: { fromSessionId?: string; doneTopics?: string[]; topics?: { turnId: string; show: boolean } };
  /** Latest 30 settings proposal cards. Only 'settings-proposal' changes their status. */
  settingsProposals?: SettingsProposal[];
  /** Original ID and last modification time prevent duplicate imports from production Lair. */
  importedFrom?: { source: 'lair'; id: string; updatedAt: string; importedAt: string };
  /** Present for engine terminal chats. Uses the chat's engine. */
  terminal?: EngineTerminal;
  /** Chat worktree ID. When set, projectPath points to its directory. */
  worktreeId?: string;
  /**
   * Create a worktree when sending the first execution request. base defaults to the source's current branch.
   * auto marks app scheduling due to overlapping writers in one repository. Clear after creation.
   */
  isolation?: SessionIsolation;
  /** Folder reservation for a new chat without a project. root captures the app work root at creation, path is saved before creation, made confirms the working directory and fallback explains using the root on failure. */
  chatFolder?: SessionChatFolder;
  /** Position in a branch group. Absent on the original chat. */
  branch?: SessionBranch;
}

/** Branch kind for rewind, edited resend, alternate reply or alternate model. */
export type BranchKind = 'rewind' | 'edit' | 'regenerate' | 'compare';
export const BRANCH_KINDS: readonly BranchKind[] = ['rewind', 'edit', 'regenerate', 'compare'];
export type { BranchInput };
/**
 * Error prefix when branching stops because inputs cannot be replayed. Each following line names one missing input.
 * Resend with send.allowMissing to omit them. send.check runs only this check without creating anything, for advance warning before rewind.
 */
export const BRANCH_MISSING_PREFIX = 'LAIR_BRANCH_MISSING:';
/**
 * Branch links. rootId identifies the original chat across nested branches, fromSessionId the immediate parent and atTurnId the fork request in that parent.
 * Earlier requests are copied. startOp identifies the file rewind operation when rewinding both chat and files.
 */
export interface SessionBranch {
  rootId: string;
  fromSessionId: string;
  atTurnId: string;
  kind: BranchKind;
  startOp?: string;
  /** Creation request ID used to return the same chat on retries. */
  requestId?: string;
  /** Initial request for an edited resend or alternate reply. Absent for branches without an initial request. */
  first?: BranchFirst;
  /** Names of inputs missing from history that could not be replayed. The UI reports them. */
  missing?: string[];
  /** Alternate-model comparison record for compare branches only. */
  compare?: BranchCompare;
  createdAt: string;
}

/**
 * Alternate-model comparison location. worktree recreates the pre-request state in an execution worktree and folder runs in the same directory.
 * origin is the pre-request snapshot, head the HEAD commit then and baseline the initial comparison snapshot taken after worktree creation.
 */
export interface BranchCompare {
  where: 'worktree' | 'folder';
  origin?: string;
  head?: string;
  baseline?: string;
  /** Worktree ID recorded after creation for cleanup suggestions. */
  worktreeId?: string;
}

/**
 * Replay inputs for the first branch request. id identifies that request.
 * delivery contains delegated results and error explains why the first request could not be sent.
 * On failure, preserve text and attachments in the composer.
 */
/** Pinned record of another chat referenced by the request. excerpt holds the full excerpt sent to the engine and is stripped from UI state. */
export interface ChatRefRecord { id: string; title: string; readAt: string; excerpt?: string; trimmed?: true; missing?: 'not-found' | 'temporary' | 'self' | 'over-limit' | 'no-room'; chars?: number }

export interface BranchFirst extends RequestSourceFields, Pick<Turn, 'merged'> {
  id: string;
  delivery?: { delegationIds: string[]; chars: number; text: string };
  /** Original request's effective answer language. Preserves language for app-generated first requests when following the user's language. */
  answerLanguage?: EngineLanguage;
  /** Alternate reply and comparison branches reuse the original request excerpt verbatim. */
  chatRefs?: ChatRefRecord[];
  error?: string;
}

/** Pending chat worktree creation. */
export interface SessionIsolation {
  kind: 'worktree' | 'copy';
  base?: string;
  auto?: boolean;
  /**
   * Starting state for model comparisons. oid is the HEAD commit pinned at the original pre-request checkpoint and checkpointId identifies that snapshot.
   * rel is relative to the repository root. When set, create the worktree at that commit and match the snapshot's included scope before running setup.
   */
  from?: { oid: string; checkpointId: string; rel: string };
}

export type { WorktreeStage, WorktreeMergeMethod, WorktreeMergeStep, WorktreeMerged, WorktreeSetup, WorktreeCleanPreview, WorktreeMergeResult, WorktreeIncludePreview } from './worktree-types';
export type { TurnCheckpoint, CheckpointFile } from './session-run';

export type CheckpointStage = 'before' | 'after' | 'op';
import type { CheckpointExcludeReason } from './file-version-types';
export type { CheckpointExcludeReason } from './file-version-types';

/** Checkpoint snapshot metadata and change record stored in the app's checkpoints table. */
export interface CheckpointRecord {
  id: string;
  key: string;
  dir: string;
  worktreeId?: string;
  sessionId: string;
  turnId: string;
  stage: CheckpointStage;
  /** Operation ID for op entries. */
  opId?: string;
  ref: string;
  commit: string;
  at: string;
  /** Number of included paths. */
  included: number;
  excluded: Array<{ path: string; reason: CheckpointExcludeReason }>;
  excludedCounts: Partial<Record<CheckpointExcludeReason, number>>;
  excludedTruncated?: true;
  /** Previous snapshot with the same key and paths changed since then. */
  prev?: string;
  changes: Array<{ path: string; status: string }>;
  changesOverflow?: true;
  /** Change owner. before covers outside changes, after the request and op an operation. */
  owner: 'outside' | 'request' | 'op';
  mixed?: true;
  /** Follows a request with unknown outcome. */
  unconfirmed?: true;
  /** At least one request in this scope missed a checkpoint since the previous snapshot. */
  broken?: true;
  /** Other chat IDs recorded as concurrent at snapshot time. Changes may include their work. */
  peers?: string[];
  /** More than 50 peers. Treat overflow as evidence of peers. */
  peersOverflow?: true;
  /** Chain gap caused by a concurrent peer's pre-request snapshot immediately preceding this entry. Does not set broken. */
  interleaved?: true;
  /** Standalone write delegation baseline accessible only by ID. Exclude from same-key predecessors, change lists, version history and rewind chains. */
  detached?: true;
}

export interface WorktreeRecord {
  id: string;
  /** worktree denotes a Git worktree and copy an isolated non-Git folder copy with empty branch, baseRef and baseOid. */
  kind: 'worktree' | 'copy';
  /** Resolved source repository root. */
  sourceRoot: string;
  /**
   * Git root of the original working directory used for initial inputs and setup. For W2 created inside W1 this is W1, while Git management uses the main repository as sourceRoot.
   * Base for .worktreeinclude copies, approvals and setup commands. Defaults to sourceRoot for main repository creations and legacy records.
   */
  prepRoot?: string;
  /** Source project when registered at the source root. */
  projectId?: string;
  /** Resolved worktree directory. */
  dir: string;
  /** Resolved <work root>/.lair-worktrees at creation. Cleanup deletes only direct children here even after root changes. Absent on older records. */
  managedDir?: string;
  /** App-created branch name. */
  branch: string;
  /** Base branch name, empty for a detached source. */
  baseRef: string;
  baseOid: string;
  stage: WorktreeStage;
  sessionIds: string[];
  /** Creation request ID from the first request. Matching IDs identify the same operation. */
  requestId: string;
  createdAt: string;
  lastUsedAt: string;
  error?: string;
  /** Message key for fixed app errors. Updated and cleared with error. Omitted for raw Git output. */
  errorI18n?: WireText;
  /** First port in port through port+9, exposed as LAIR_PORT. Absent on older records. */
  port?: number;
  /** Latest setup command record. */
  setup?: WorktreeSetup;
  /** Merge steps during stage merging. Retain for recovery decisions. */
  merge?: WorktreeMergeStep;
  /** Merge history, oldest first and most recent last. */
  merged?: WorktreeMerged[];
  /** First 30 lines of source `git status --short` when recovery is needed. */
  recoveryStatus?: string;
  /** Manifest file and counts for isolated copies (kind copy). sourceRoot is the resolved original directory. */
  copy?: CopyInfo;
  /** Latest 20 remote GitHub PR merge records, oldest first. Separate from local merge history (merged). */
  remoteMerges?: WorktreeRemoteMerge[];
}

/** Remote merge evidence with PR number, URL, merge time and merged head OID. */
export interface WorktreeRemoteMerge { number: number; url: string; mergedAt: string; headOid: string }

/** Isolated copy manifest summary. Per-file entries live in manifestFile under app data. */
export interface CopyInfo {
  manifestFile: string;
  /** Copied file count and total size, plus exclusions such as links, rule matches and large files. */
  included: number;
  bytes: number;
  excluded: number;
  /** Latest application summary. */
  lastApply?: { at: string; written: number; skipped: number; failed: number; backupDir?: string };
}

/** Worktree UI view combining the record, linked chat title and location relative to the app work root. */
export interface WorktreeView extends WorktreeRecord {
  sessions: Array<{ id: string; title: string }>;
  /** The directory falls outside the new app work root after a root change. Only cleanup is allowed. */
  outOfRoot?: true;
  /** Most recently updated PR for the worktree sidebar chip, preferring open PRs. */
  pr?: { number: number; state: GithubPrRecord['state']; isDraft: boolean; checksSummary: GithubChecksSummary; url: string };
}

/** Current state of one worktree (response to 'worktree-status'). */
export interface WorktreeStatus {
  id: string;
  /** Skipped Git because the folder was missing or outside the work root. */
  outOfRoot?: true;
  missing?: true;
  head?: string;
  /** Checked-out branch, absent when detached. */
  branch?: string;
  /** Whether the current branch was created by the app. */
  ownBranch?: boolean;
  /** Commits ahead (worktree only) and behind (base only). Omitted if the base is unreadable. */
  ahead?: number;
  behind?: number;
  /** Uncommitted change count including tracked changes and untracked files. */
  dirty?: number;
  error?: string;
  /** Message key for fixed app errors. Omitted for raw Git output. */
  errorI18n?: WireText;
}

/** Local branch entry. usedBy identifies another worktree directory with this branch checked out. */
export interface BranchInfo {
  name: string;
  current?: true;
  /** Another worktree has the branch checked out here, preventing a switch. */
  usedBy?: string;
  /** Latest commit time (ISO) and title. */
  time?: string;
  subject?: string;
}
/** File changed relative to base. path is relative to the worktree root with '/' separators. */
export interface BaseChangeEntry { path: string; kind: (typeof import('./schedule-lists').GIT_BASE_CHANGE_KINDS)[number]; added?: number; removed?: number; binary?: boolean }
/** Files changed from merge base to worktree HEAD. base is the branch name or first 7 commit characters. */
export interface BaseChanges {
  base: string; mergeBase: string; head: string; entries: BaseChangeEntry[]; dropped: number;
  /** Only for alternate-model baseline views. Identifies the post-comparison snapshot, whether the current worktree was captured and possible setup changes. */
  compare?: { after: string; live: boolean; prepMixed: boolean; turnId?: string };
}
/** File contents at merge base and HEAD. Unavailable comparisons return viewable false and a reason. */
export interface BaseFileView { path: string; kind: BaseChangeEntry['kind']; before: string; after: string; viewable: boolean; reason?: string; reasonI18n?: WireText }
/** Response to 'branch-view' or 'branch-change' with only the fields needed by the request. */
export interface BranchResult {
  /** Current branch. Detached heads provide only commit. */
  branch?: string;
  commit?: string;
  branches?: BranchInfo[];
  baseChanges?: BaseChanges;
  baseFile?: BaseFileView;
  /** Result message for the change. */
  done?: string;
}

/**
 * Merge preview for the 'worktree-merge-view' merge request. error indicates no merge target.
 * problems lists unmet source conditions. Any entry blocks execution.
 */
export interface WorktreeMergePreview {
  error?: string;
  /** Message key for fixed app errors. Omitted for raw Git output. */
  errorI18n?: WireText;
  /** Base branch name. */
  base: string;
  /** Full worktree HEAD OID used as expectHead on execution. */
  head: string;
  files: BaseChangeEntry[];
  dropped: number;
  /** Uncommitted worktree change count. */
  dirty: number;
  /** Commits on the base since the merge base. */
  behind: number;
  /** Worktree commits ahead of the base. */
  ahead: number;
  /** Current source branch, absent when detached. */
  sourceBranch?: string;
  problems: string[];
  problemsI18n?: WireText[];
  /** Suggested commit message. */
  message: string;
}

export type { CopyApplyFileResult, CopyApplyItem, CopyApplyPreview, CopyChangeResult, CopyCleanPreview } from './isolated-copy-types';

/** Per-repository worktree settings keyed by the resolved source root. */
export interface WorktreeIncludeApproval { hash: string; approvedAt: string; count: number; bytes: number }
export interface WorktreeSettings { sourceRoot: string; setupCommand?: string; includeApproval?: WorktreeIncludeApproval }

/** Response to 'worktree-prep-view' or 'worktree-prep' with only the fields required by the request. */
export interface WorktreePrepResult {
  settings?: WorktreeSettings;
  preview?: WorktreeIncludePreview;
  /** Tail of setup command output. */
  output?: string;
  /** Environment variables for an 'env' request inside a worktree. */
  env?: Record<string, string>;
}

/** Engine terminal hook status. working runs a task, waiting awaits input, asking awaits approval and ended indicates closure. */
export type EngineTerminalState = 'working' | 'waiting' | 'asking' | 'ended';
export interface EngineTerminal {
  /** CLI chat ID supplied by the app for Claude and Grok or reported by the hook for Codex. */
  cliSession?: string;
  /** First request hook confirms the CLI started a chat with this ID. Only then allow resume. */
  started?: boolean;
  state?: EngineTerminalState;
  stateAt?: string;
  /** First line of the latest request. */
  lastPrompt?: string;
  /** Last turn completion time for results needing review. */
  doneAt?: string;
  /** Last CLI launch time for Codex chat ID lookup. */
  launchedAt?: string;
}

/** Research, generation, writing and verification (check) allow 1–120 minutes. Research and generation default to 15, writing and verification to 30.
 * Default timeouts in minutes for research/generation and verification (check), and their shared upper bound. */
export const DELEGATION_TIMEOUT_DEFAULT = 15;
export const CHECK_TIMEOUT_DEFAULT = 30;
export const DELEGATION_TIMEOUT_MAX = 120;
// Re-export the write delegation limits from delegation-write-limits.ts under their existing contract names.
export { WRITE_ATTEMPTS_MAX, WRITE_TIMEOUT_DEFAULT, WRITE_TIMEOUT_MAX, WRITE_IGNORED_NEW_MAX, WRITE_OPS_MAX, WRITE_FILES_MAX } from './delegation-write-limits';
/** Command delegation consent text version. Increment when the wording changes. */
export const COMMAND_CONSENT_VERSION = 1;
/** Delay thresholds in seconds shared by cards and attention items. App delegations get 7 minutes and command delegations 30. */
export const DELEGATION_LONG_SECONDS = 7 * 60;
export const COMMAND_LONG_SECONDS = 30 * 60;
/** Cards and attention items flag long runs after this fraction of the timeout. */
export const DELEGATION_WARN_RATIO = 0.8;

/** Edit menu actions for find, find next and find previous. */
export type FindAction = 'open' | 'next' | 'previous';
/**
 * App menu commands sent to the UI. The command metadata table in commands.ts supplies the list and IDs.
 * Consumers import these names unchanged.
 */
export { APP_COMMANDS, MAIN_COMMANDS } from './commands';
export type { MainCommandId } from './commands';
export type { TurnBrowser, TurnBrowserStep } from './preview-agent';
/**
 * Native Codex subagent record. The app cannot run or cancel these agents directly,
 * so store them separately from Delegation on the parent Turn. id is the engine's child chat ID.
 * starting means launch notification only, running means active, completed confirms a child completion event, failed indicates failure, interrupted a stop and closed parent closure.
 * unconfirmed means no completion event arrived by the end of the parent request. Completion is unknown.
 */
export interface NativeAgent {
  id: string;
  parentThreadId?: string;
  /** Spawn call ID, subagent path and task name. */
  callId?: string;
  path?: string;
  /** Parent instructions. Store up to 20,000 characters and expose the first 300 in UI state. */
  task?: string;
  /** Values requested by the parent at launch. Actual execution may differ. */
  requestedModel?: string;
  requestedEffort?: string;
  /** Actual model observed via model/rerouted. Omit if unconfirmed. */
  model?: string;
  /** Current thread/read settings reflect the last saved values. Execution may differ. */
  configuredModel?: string;
  configuredEffort?: string;
  state: 'starting' | 'running' | 'completed' | 'failed' | 'interrupted' | 'closed' | 'unconfirmed';
  /** Engine-reported failure or interruption reason. */
  error?: string;
  /** Last child reply stored separately from the parent reply. Set resultTruncated beyond 200,000 stored characters. */
  result?: string;
  resultTruncated?: boolean;
  /** UI-only flag for a stored result. readDelegation loads full text using the same ID. */
  hasResult?: boolean;
  startedAt: string;
  completedAt?: string;
}

export type AppCommand = ScreenCommandId;

export interface SessionSummary extends SessionUnreadOutcome, ConversationSummaryAvailability,
  SessionParentSummary,
  Partial<Pick<Session, 'createdAt' | 'autoCompactTokens' | 'effectiveAutoCompactTokens'>> {
  id: string;
  title: string;
  /** Assigned tag ID. Missing IDs or entries absent from tags mean untagged. */
  tagId?: string;
  /** Identifies AI settings chats so the UI can determine effective approval mode (ask). */
  settingsAssistant?: true;
  /** Temporary chat. */
  temporary?: true;
  /** Folderless chat. The UI hides the neutral directory in projectPath. */
  noFolder?: true;
  /** New requests are blocked while a temporary chat closes or after closure fails. The UI explains the block. */
  ending?: true;
  /** Schedule-created chat marked in the list. */
  scheduled?: { scheduleId: string; name: string; onlyScheduled?: true };
  /** Human-selected chat approval mode (Session.approvalOverride). summary.approval is the effective next-request mode. */
  approvalOverride?: ApprovalMode;
  pinned?: boolean;
  folderId?: string;
  /** Stored project membership. Absent for unassigned chats. */
  projectId?: string;
  projectPath: string;
  engine?: EngineId;
  model: string;
  updatedAt: string;
  status: TurnStatus | 'idle';
  /** Effective approval mode set for all chats, defaulting to full. */
  approval?: ApprovalMode;
  /** Worktree ID and source repository root for worktree chats. Membership follows the source. */
  worktreeId?: string;
  sourceRoot?: string;
  /** Dedicated chat folder path for the header and deletion prompt. */
  chatFolderPath?: string;
  lockedReason?: string;
  /** Localization key and arguments for lockedReason. Falls back to literal text. */
  lockedReasonI18n?: WireText;
  /** Unseen results include completions, failures and unknown outcomes. */
  unread?: boolean;
  /** Branch group position for sidebar grouping. */
  branch?: SessionBranch;
  /** The idle chat's last request has an unanswered asynchronous question requiring human input. Matches backend hasOpenQuestion. */
  openQuestion?: true;
  /** Counts of automatically runnable and paused queue entries. */
  queued?: number;
  held?: number;
  /** Context compaction in progress. summarizing is also true while preparing a handoff summary. */
  compacting?: boolean;
  summarizing?: boolean;
  /** Awaiting an engine question response instead of approval. */
  asking?: boolean;
  /**
   * Earliest active start (ISO) among createdAt values for the last running or stopping request and running compactions or delegations.
   * Excludes approval waits. The time may advance when only delegations remain, so it does not measure continuous work. The sidebar uses relative time when absent, including on older hosts.
   */
  workingSince?: string;
  /** Background delegation count. */
  delegating?: number;
  /** Command-based subset for sidebar wording. */
  delegatingCommands?: number;
  /** Hook status for engine terminal chats. */
  terminal?: { state?: EngineTerminalState; started?: boolean; doneAt?: string };
  /** Imported from the previous app. Controls visibility of the imported chat path mapping button in settings. */
  fromLair?: true;
}

export interface WorkspaceState {
  path: string | null;
  suggestedPath: string;
  pendingPath: string | null;
  restartRequired: boolean;
  problem?: string;
  /** The app working directory lies inside the installation and may be deleted during upgrades. */
  insideApp?: boolean;
}

/** Codex readiness determined without calling a model. */
export type EngineState = 'checking' | 'ready' | 'missing' | 'unsupported-version' | 'login-required' | 'usage-limit' | 'unknown';

export interface EngineInfo extends EngineLoginEvidence {
  /** Sending is blocked while checking, when missing or unsupported, or when login is required. */
  available: boolean;
  state: EngineState;
  detail: string;
  /** Localization key and arguments for detail. The UI uses wireLocal and falls back to detail. */
  detailI18n?: WireText;
  /** Service-provided one-line logout result previously appended to detail. */
  logoutNote?: string;
  logoutNoteI18n?: WireText;
  version?: string;
  minimumVersion: string;
  account?: { kind: 'chatgpt' | 'claude' | 'grok' | 'api-key' | 'bedrock' | 'other' | 'none'; email?: string; plan?: string };
  /** Selectable models from the Codex model list or Claude initialization response. Defaults to the adapter list. */
  models?: EngineModel[];
  /** Default model for new chats, populated in the snapshot. */
  defaultModel?: string;
  /** Adapter capabilities populated in the snapshot. */
  capabilities?: EngineCapabilities;
  /** Expected usage limit reset time reported by the engine, if known. */
  limitResetsAt?: string;
  checkedAt?: string;
  /** Engine-reported subscription usage fractions per window. Absent until first reported. */
  limits?: EngineLimits;
  /** Uses an app-specific login directory (Grok, set in snapshot). Otherwise uses this computer's existing engine login. */
  appLogin?: boolean;
  /**
   * Terminal login command for ACP engines. The app relies on the engine CLI for subscription authentication.
   * The UI offers this command for copying when login is required.
   */
  loginCommand?: string;
  /** Active or failed in-app login. Cleared on completion when the status check reruns. */
  login?: EngineLoginView;
  /** Candidate diagnostics for missing executables or invalid configured paths. */
  locate?: EngineLocateView;
  /** Official installer running. */
  install?: EngineInstallView;
  /** Detected installation type, path and upgrade method. */
  source?: EngineSourceView;
  /** Latest version lookup result. Absent before lookup or for installations that skip it. */
  latest?: EngineLatestView;
  /**
   * Executable source. auto resolves the detected binary, setting preserves the exact path selected in the UI and env uses an environment variable.
   * For setting or env, locate.explicitUnusable indicates failure at the specified path stored in path. Omitted if no executable was found.
   */
  binaryPath?: EngineBinaryPath;
  /** One-line update result cleared on recheck or restart. */
  update?: EngineUpdateNote;
  /** Raw version including suffixes such as 0.159.0-alpha. version keeps only three numeric components. */
  versionFull?: string;
  /** Channel from Grok version output. */
  channel?: 'stable' | 'alpha';
  /** Additional accounts and their status, populated in the snapshot. */
  accounts?: EngineAccountView[];
  /** Linux Codex sandbox initialization probe result. Absent on success or where the probe does not run. */
  sandbox?: EngineSandboxNote;
}

/** Engine executable and its source (EngineInfo.binaryPath). */
export interface EngineBinaryPath {
  path: string;
  from: 'auto' | 'setting' | 'env';
}

/**
 * Rejection reasons for explicit executable selection (engine-path). The UI branches on reason and renders text or textI18n.
 * missing indicates absence, directory a folder or .app bundle, broken-link a dangling link, not-executable missing execute permission and windows-exe failure to resolve a required Windows .exe.
 * wrong-program means unreadable version or name markers, too-old below minimum version, installing an active install or update and env-locked an environment override.
 * not-absolute requires a full path even after normalization. write-failed means the configuration file could not be saved.
 */
export type EnginePathReason = 'missing' | 'directory' | 'broken-link' | 'not-executable' | 'windows-exe' | 'wrong-program' | 'too-old' | 'installing' | 'env-locked' | 'not-absolute' | 'write-failed';

/** Rejected engine path. The previous value remains unchanged. */
export interface EnginePathRejected {
  rejected: true;
  engine: EngineId;
  reason: EnginePathReason;
  text: string;
  textI18n?: WireText;
}

/**
 * Successful engine path requests return an updated snapshot shaped like check-engine. Only include warning when a saved path needs attention.
 * version-folder indicates a path inside a version directory that may break after updates.
 */
export type EnginePathResult = (Snapshot & { rejected?: undefined; warning?: { reason: 'version-folder'; text: string; textI18n?: WireText } }) | EnginePathRejected;

/** Nonblocking notice that Codex sandboxing (bwrap) failed to initialize or could not be verified. */
export interface EngineSandboxNote {
  /** blocked confirms sandbox initialization failure. unchecked indicates an inconclusive probe due to timeout, missing subcommand or similar issues. */
  state: 'blocked' | 'unchecked';
  /** apparmor-userns confirms a user namespace restriction. apparmor-userns-maybe indicates an active restriction with generic output.
   * bwrap-missing means no bwrap on the execution PATH. bwrap-path means the first match differs from /usr/bin/bwrap.
   * existing-policy indicates an existing AppArmor policy for bwrap. other covers remaining cases. */
  cause: 'apparmor-userns' | 'apparmor-userns-maybe' | 'bwrap-missing' | 'bwrap-path' | 'existing-policy' | 'other';
  text: string;
  textI18n?: WireText;
  /** Recovery command for manual execution on this computer. The app never runs or forwards it remotely. */
  commands?: string[];
}

/**
 * In-app login state. waiting means opening the URL and verifying a code in the browser. With input set to code, paste the browser code
 * for an additional Claude account. submitting passes the code to the engine for verification.
 */
export interface EngineLoginView {
  state: 'starting' | 'waiting' | 'submitting' | 'failed';
  input?: 'code';
  url?: string;
  code?: string;
  expiresAt?: string;
  error?: string;
  errorI18n?: WireText;
  /** In-app agy login failures. Offer terminal login for no-url or no-pty. expired means 10 minutes elapsed, exited means agy quit before login and omission indicates generic failure. */
  failure?: 'no-url' | 'no-pty' | 'expired' | 'exited';
}

import type { EngineLimits, LimitWindow, ResetCreditResult } from './limit-types';
export type { EngineCredits, EngineLimits, EngineResetCredits, LimitWindow, ResetCreditOutcome, ResetCreditResult } from './limit-types';

/**
 * Actual engine adapter capabilities. Enable only verified features.
 * The runtime and UI must read the same values so steering decisions match advertised support.
 */
export interface EngineCapabilities {
  /** Send image attachments as images. Otherwise list them only as files. */
  images: boolean;
  /** The app requests approval for file changes and commands per request. */
  approvals: boolean;
  /** Inject additional instructions into the active run. Otherwise queue them for the next run. */
  steer: boolean;
  /** Include attachments when steering an active request via Codex turn/steer UserInput. */
  steerAttachments?: boolean;
  /** Engine confirms cancellation. */
  stop: boolean;
  /** Resume the same engine conversation. */
  resume: boolean;
  /** Command isolation mode, also recorded in execution history. */
  sandbox: 'read-only' | 'none';
  /** Compact engine context with "/compact" in the composer. */
  compaction: boolean;
  /** Generate a handoff summary when switching engines. */
  summary: boolean;
  /** Answer engine questions. Only Claude supports this so far. Codex and Grok return false. */
  questions: boolean;
  /** Run as a read-only delegation worker. Settings limit delegation targets to these engines. */
  worker: boolean;
  /** Worker modes. Codex supports research only and Grok on Windows excludes writing. Include check only where supported. Omit when worker is false. */
  workerModes?: WorkerMode[];
  /** Reason for blocked worker modes, such as missing approval or read-only enforcement. Present only when modes are blocked. */
  workerNote?: string;
  /** Store additional accounts in separate app data directories and select per chat. */
  accounts: boolean;
  /** Web search disabling and site scope. If absent, the app cannot delegate these controls to the engine. */
  web?: { off: boolean; sites: WebSiteControl };
  /** Undo sent text by message ID (message) or request (turn). Without rewind support, clear the binding. */
  rewind?: 'message' | 'turn';
}
/** Engine site scope enforcement level. Defined with evidence types in evidence-types.ts to avoid circular imports. */
export type { WebSiteControl } from './evidence-types';

/**
 * Additional account without secrets. Excludes the default account currently logged into the engine.
 * Derive the account directory from engine and ID without storing it.
 */
export interface EngineAccount {
  id: string; engine: EngineId; name: string; createdAt: string;
  /** Connected account. Absence indicates subscription login. Excludes secret keys. */
  provider?: ProviderConfig;
  /** Invalid stored provider field. This transient read flag prevents connected account use and sets status to unknown. */
  providerInvalid?: true;
  /** Allow credit spending after the limit. */
  creditUse?: true;
}

/** Connected account settings. kind, baseUrl, auth and api are immutable after creation. */
export type ProviderKind = 'api-key' | 'custom' | 'local';
export interface ProviderConfig {
  kind: ProviderKind;
  baseUrl?: string;
  /** Custom Claude only (default bearer). */
  auth?: 'bearer' | 'x-api-key';
  /** Custom Grok only (default chat_completions). */
  api?: 'chat_completions' | 'responses' | 'messages';
  models: string[];
  needsKey: boolean;
}

/** Main process to backend. Always send the full connected account key set and keep it only in backend memory. */
export interface ProviderKeysMessage { kind: 'provider-keys'; keys: Record<string, string> }
/** Backend to main process. Current stored account IDs determine which missing accounts' keys to delete. */
export interface ProviderAccountsMessage { kind: 'provider-accounts'; ids: string[] }

// Skill list types including SkillEngine, SkillRow and SkillsView moved unchanged to skill-translate-types.ts.
import type { SkillEngine, SkillsView } from './skill-translate-types';
export type { SkillEngine, SkillSourceKind, SkillState, SkillEngineEntry, SkillRow, SkillsEngineStatus, SkillsView } from './skill-translate-types';
import type { SkillTranslatePlan, SkillTranslateResult, SkillTranslateTarget } from './skill-translate-types';
export type { SkillTranslateCode, SkillTranslateLastRun, SkillTranslatePlan, SkillTranslateResult, SkillTranslateTarget, SkillTranslations } from './skill-translate-types';
export interface SkillBody { name: string; path: string; text: string; truncated: boolean }
/** App setting for a skill disabled in Lair. key is the Claude or Grok skill name or the Codex SKILL.md path. */
export interface SkillOff { engine: SkillEngine; key: string; label: string }
import type { LairCustomSkillsView } from './custom-skill-types';
export type { LairCustomSkillScope, LairCustomSkillCopy, LairCustomSkillRecord, LairCustomSkillSummary, LairCustomSkillsView } from './custom-skill-types';
/** Backend asks the main process to store a remote device's connected account key in local secure storage. Empty values delete it. */
export interface ProviderKeyStoreMessage { kind: 'provider-key-store'; id: string; accountId: string; value: string }
/** Main process reports the save result to the backend. Failure reasons omit the value. */
export interface ProviderKeyStoredMessage { kind: 'provider-key-stored'; id: string; ok: boolean; error?: string }

/** Additional account status. usedBy counts chats selecting this account. */
export interface EngineAccountView extends EngineAccount {
  /** A key is stored for this connected account. Excludes the key itself. */
  hasKey?: boolean;
  available: boolean;
  /** The runtime suspends account use during login, logout, deletion or cleanup. */
  authBusy?: boolean;
  state: EngineState;
  detail: string;
  detailI18n?: WireText;
  /** Service-provided one-line logout result previously appended to detail. */
  logoutNote?: string;
  logoutNoteI18n?: WireText;
  email?: string;
  plan?: string;
  models?: EngineModel[];
  limits?: EngineLimits;
  limitResetsAt?: string;
  checkedAt?: string;
  login?: EngineLoginView;
  usedBy: number;
}

/** Saved onboarding progress and currently detected facts. */
export interface FirstRunState {
  finished: boolean;
  /** Dismissed with Later. Until ready, show remaining requirements above the composer and block sending. */
  later: boolean;
  step: 1 | 2 | 3;
  /** Initial path selection. Infer older records from step, trust and first request. Use null if unknown. */
  route: 'local' | 'remote' | null;
  /** Ready when the default engine can send, the trusted working directory is active without issues or pending restart, and history storage is writable. */
  ready: boolean;
  /** Account blockers only. Distinguish missing new-chat default, engine login removed from Lair and required default additional account login. Never substitute accounts automatically. */
  accountBlock?: 'no-default' | 'engine-login-removed' | 'account-login-required';
  trustedRoot: string | null;
  /** Whether the trusted path matches the active working directory. */
  trusted: boolean;
  firstRequest: { sessionId: string; turnId: string; title: string; status: TurnStatus | 'missing' } | null;
}

/**
 * Changes view. Unstaged changes compare working files to the index and staged changes compare the index to the last commit.
 * path is repository-relative with '/' separators and rel is the display path relative to the open folder.
 */
export type ChangeGroup = 'unstaged' | 'staged';
export interface ChangeEntry {
  path: string;
  rel: string;
  group: ChangeGroup;
  kind: 'added' | 'deleted' | 'modified' | 'conflict';
  added?: number;
  removed?: number;
  binary?: boolean;
  /** Untracked new file absent from the index. */
  untracked?: boolean;
  submodule?: boolean;
  /**
   * Display marks are M modified, U untracked, A staged addition, D deleted, R renamed and ! conflicted. Query ignored paths separately with check-ignored.
   * Only files are sent. The UI aggregates folder status.
   */
  mark?: 'M' | 'U' | 'A' | 'D' | 'R' | '!';
  /** For renames (R), old repository and display paths follow path and rel respectively. Line counts combine both paths into one row. */
  oldPath?: string;
  oldRel?: string;
  /**
   * Content version uses working file timestamp and size for unstaged changes or the Git index object ID for staged changes.
   * Detects external edits even when line counts stay the same.
   */
  stamp?: string;
}
export interface ChangesList {
  /** missing means Git unavailable, none outside a repository, ignored excluded by the parent repository, ok a list and broad a folder too broad to query. */
  git: 'missing' | 'none' | 'ignored' | 'ok' | 'broad';
  branch?: string;
  /** Upstream branch and ahead/behind counts as of the last fetch. */
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** Remote names. */
  remotes?: string[];
  entries: ChangeEntry[];
  /** Entries omitted beyond the 500-item limit. */
  dropped: number;
}
export interface ChangeView {
  path: string;
  /** Absolute working file path. */
  abs: string;
  group: ChangeGroup;
  kind: ChangeEntry['kind'];
  /** Old path for a staged rename. Compare against that file's last committed version. */
  oldPath?: string;
  /** Compare the index with working files for unstaged changes or the last commit with the index for staged changes. Missing content is empty. */
  original: string;
  current: string;
  /** Index blob ID and working file content hash. Verify these versions before writing. */
  indexVersion: string;
  fileVersion: string;
  /** Diff availability (text, at most 2 MiB, no filters) and support for staging or reverting hunks and editing. */
  viewable: boolean;
  chunkable: boolean;
  /** Reason the operation is unavailable. */
  reason?: string;
  /** Localization key and arguments for reason. Falls back to literal reason. */
  reasonI18n?: WireText;
}
export type ChangesAction =
  | { kind: 'list'; folder: string }
  /** Lightweight tree badges via one git status without line counts. Same result shape as list. */
  | { kind: 'list-marks'; folder: string }
  /** Check up to 200 visible paths relative to the open folder (folders end in '/'). Paths outside or through links never count as ignored. Returns ChangesResult.ignored. */
  | { kind: 'check-ignored'; folder: string; paths: string[] }
  | { kind: 'read'; folder: string; path: string; group: ChangeGroup; versionsOnly?: boolean }
  /** Stage or unstage hunks by replacing index content with text. version is the index blob ID read earlier. */
  | { kind: 'write-index'; folder: string; path: string; text: string; version: string }
  /** Revert hunks or save edits by replacing the working file with text. version is the previously read working file hash. */
  | { kind: 'write-file'; folder: string; path: string; text: string; version: string }
  /** For stage-file, version identifies the working file revision shown in the diff. If supplied, it must match the current revision. */
  | { kind: 'stage-file' | 'unstage-file' | 'revert-file'; folder: string; path: string; version?: string }
  /** Absolute path to open in an external editor. Check folder containment. */
  | { kind: 'locate'; folder: string; path: string }
  /** Stage all changes in the open folder including new files subject to .gitignore, or unstage all changes. */
  /** versions pairs reviewed repository-relative paths with working file versions. Any mismatch blocks staging the entire batch. */
  | { kind: 'stage-all'; folder: string; versions?: Record<string, string> }
  | { kind: 'unstage-all'; folder: string }
  /** Stage this turn's reviewed files using open-folder-relative paths and working versions in versions. Skip only mismatches and report them in stale. Returns list and stagedFiles. */
  | { kind: 'stage-files'; folder: string; paths: string[]; versions?: Record<string, string> }
  /** Commit only staged changes. Reject if any lie outside the open folder. */
  | { kind: 'commit'; folder: string; message: string }
  /** Push to the current branch's upstream. Without an upstream, push under the same name and set tracking if exactly one remote exists. */
  | { kind: 'push'; folder: string;
    /** Target shown for confirmation. If absent, use the behavior above (phone UI). Re-read and compare urls without user information immediately before pushing. */
    target?: { remote: string; branch: string; oid: string; urls: string[] } }
  /** Remote status includes URLs, tracking, push target, divergence and last check. The read prefix classifies it as a view. Returns ChangesResult.remote. */
  | { kind: 'read-remote'; folder: string; light?: boolean; reuse?: boolean }
  /** Lightweight header counts for incoming and outgoing commits. Returns ChangesResult.badge. */
  | { kind: 'read-badge'; folder: string; reuse?: boolean }
  /** Fetch tracking and push remotes without pruning. Returns fetched or gitFailure. */
  | { kind: 'fetch'; folder: string }
  /** Fast-forward only from upstream. expect holds confirmed HEAD and upstream hashes. Returns pulled or gitFailure. */
  | { kind: 'pull'; folder: string; expect: { head: string; upstream: string } }
  | HistoryAction;
/**
 * Read single-file output history from rewind snapshots. list- and read- are views and version-attach is a mutation.
 * path is relative to folder with '/' separators and no .. segments. Allow a missing final component for deleted files. id and base are checkpoint IDs or 'now' for disk contents.
 * The runtime verifies each ID belongs to this file's history.
 */
export type FileVersionAction =
  | { kind: 'list-file-versions'; folder: string; path: string }
  /** Without base, compare the revision with its immediate predecessor. */
  | { kind: 'read-file-version'; folder: string; path: string; id: string; base?: string }
  /** Attach a byte copy of the selected revision to the chat, even if it matches the current file. */
  | { kind: 'version-attach'; folder: string; path: string; id: string; sessionId: string }
  /** View image revisions side by side (read group). */
  | { kind: 'read-file-version-image'; folder: string; path: string; id: string; base?: string }
  /** Save a Codex-generated image under a fresh name in the chat working directory without overwriting files (write group). */
  | { kind: 'save-generated-image'; sessionId: string; turnId: string; path: string }
  /** Attach a byte copy of a Codex-generated image to the target chat (write group). */
  | { kind: 'generated-attach'; sessionId: string; turnId: string; path: string; targetSessionId: string }
  /** Add an archived attachment copy as a new attachment in the target chat (write group). */
  | { kind: 'attachment-attach'; sessionId: string; attachmentId: string; targetSessionId: string }
  /** Save browser action history as one HTML file under a fresh name in the chat working directory. Local Lair app only. Returns saved.path and saved.name. */
  | { kind: 'save-browser-record'; sessionId: string; turnId: string };
export type { VersionImageSide, FileVersionKind, FileVersionState, FileVersionFlag, FileVersionSource, FileVersionLine, FileVersionNow, FileVersionList, FileVersionView } from './file-version-types';
/**
 * Git history reads. Prefixes list and read identify views for request-gate readAction.
 * The runtime revalidates oid (40 or 64 hexadecimal digits) and path (folder-relative with '/' separators and no .. segments).
 */
export type HistoryAction =
  /** One history page. Without oid, pin and return current HEAD. The UI passes that oid for subsequent pages. */
  | { kind: 'list-history'; folder: string; oid?: string; skip: number;
    /** Defaults to head. Read from tips if supplied (hex hashes only), otherwise resolve starting refs from scope and return them as tips. */
    scope?: (typeof import('./schedule-lists').GIT_HISTORY_SCOPES)[number]; tips?: string[];
    /** Optional worktree base branch to include in related as refs/heads/<base>. */
    base?: string;
    /** Return only newer and refsMoved without reading git log or marks or changing the displayed list. */
    probe?: boolean }
  /** Commit details and changed files. Default to comparison with the first parent or the empty tree for a root commit. */
  | { kind: 'read-commit'; folder: string; oid: string; parent?: string }
  /** Single-file commit diff. path is the committed path and oldPath the parent path for renames, relative to repository root. */
  | { kind: 'read-commit-file'; folder: string; oid: string; parent?: string; path: string; oldPath?: string }
  /** Up to 200 commits touching one file via git log --follow. */
  | { kind: 'list-file-history'; folder: string; path: string };
export interface ChangesResult {
  github?: GithubReadResult;
  /** read-git-settings result. */
  gitSettings?: GitSettings;
  /** git-settings-author returns the author read back after the change. */
  gitSettingsAuthor?: GitSettingsAuthor;
  /** git-settings-gh returns the host's updated gh login status. Absent if no accounts remain there. */
  gitSettingsGh?: { host: string; gh?: NonNullable<GitSettingsHost['gh']> };
  /** git-settings-check result. */
  gitSettingsCheck?: GitSettingsCheck;
  /** git-settings-install result. */
  gitSettingsInstall?: GitSettingsInstall;
  /** git-settings-gh-link returns host credential status after linking or undoing. */
  gitSettingsGhLink?: { host: string; credential: NonNullable<GitSettingsHost['credential']> };
  /** git-settings-ssh-key result. */
  gitSettingsSshKey?: GitSettingsSshKey;
  issues?: GithubIssuesResult;
  issue?: GithubIssueResult;
  issueLink?: { link: GithubIssueLink };
  checkLog?: GithubCheckLogResult;
  reviews?: GithubReviewsResult;
  prDraft?: GithubPrDraft;
  prCreate?: GithubPrCreateResult;
  history?: HistoryList;
  commit?: CommitDetail;
  commitFile?: BaseFileView & { oldPath?: string; incomplete?: string };
  fileHistory?: FileHistory;
  versions?: FileVersionList;
  version?: FileVersionView;
  /** read-file-version-image result. */
  versionImage?: { image: VersionImageSide; baseImage?: VersionImageSide };
  /** version-attach returns the attached copy. */
  attached?: { sessionId: string; attachmentId: string; name: string; size: number };
  list?: ChangesList;
  /** check-ignored returns ignored input paths verbatim. */
  ignored?: string[];
  view?: ChangeView;
  /** Write result. On conflict nothing was written and view contains current content. */
  saved?: { conflict: boolean; indexVersion?: string; fileVersion?: string;
    /** save-generated-image returns the image saved in the working directory with conflict false. */
    path?: string; name?: string };
  /** Approval for the main process to move the verified untracked new file to trash. */
  trash?: ProjectTrashApproval;
  abs?: string;
  committed?: { hash: string; summary: string };
  pushed?: { remote: string; branch: string; upstreamSet: boolean };
  /** Commit or push rejection or failure with a readable reason, Git output tail and terminal retry command. */
  failed?: { reason: string; reasonI18n?: WireText; output: string; terminalCommand?: string };
  remote?: GitRemoteStatus;
  badge?: GitBadge;
  /** stage-files returns staged paths and paths skipped for version mismatches relative to the open folder. */
  stagedFiles?: { staged: string[]; stale: string[] };
  fetched?: { remotes: string[]; at: number };
  pulled?: { from: string; count: number; head: string };
  /** Fetch, pull or targeted push failure category and Git output tail (up to 2,000 characters with user information stripped). */
  gitFailure?: { code: GitFailureCode; output: string };
}
export type { ProjectFileEntry, ProjectSearchHit, ProjectTrashApproval, ProjectReplaceTarget, ProjectReplacePreviewFile, ProjectTextView, ProjectFilesAction, ProjectScript, ProjectScripts, ProjectFilesResult } from './project-files-types';
/** External editor. default uses the default app and reveal opens Finder or Explorer. */
export interface ExternalEditor { id: string; name: string; line: boolean }

/**
 * Offer summarization if the next handoff to the current engine would omit earlier requests beyond the limit and existing summaries do not cover them all.
 * Absent when no summarizing engine is available or execution is underway.
 */
export interface HandoffPlan {
  /** Engine receiving the next request. */
  to: EngineId;
  /** Earlier requests omitted by the handoff limit and how many an existing summary covers. */
  omitted: number;
  covered: number;
  /** Summarizing engine and method (original engine chat branch or app history). */
  by: EngineId;
  source: 'thread' | 'record';
}

/** Default recent request count in chat state and initial pane render. */
export const TURN_WINDOW = 30;




export interface Snapshot extends SnapshotDiffFields, TurnDiffFields, AnswerDetailFields, AppSettingSnapshot, ScheduleDefaultFields, ProjectGroupFields, AutoCompactFields, ChangeStampFields {
  /** App-wide chat tags in menu order. Tags without name use the default color label (i18n sidebar.convColor.<id>). */
  tags: ConversationTag[];
  draft: Draft | null;
  folders: SessionFolder[];
  /** Location for creating physical folders. When custom is false, defaults to LairWork under the home directory. */
  folderRoot: { path: string; custom: boolean; /** Canonical roots previously selected for new folders. Trust them like the app working directory and registered projects. */ history: string[] };
  /** Projects in registration order. The UI computes membership from the chat working directory. */
  projects: Project[];
  /** Current status of projects, chat working directories and the app working directory, keyed by path. */
  folderStatus: Record<string, FolderStatus>;
  sessions: SessionSummary[];
  /** Worktree management UI records including deleted entries, ordered by recent use. */
  worktrees: WorktreeView[];
  /** Displayed chat. turns contains the requested window of latest requests (default TURN_WINDOW). */
  session: Session | null;
  /** Requests omitted before session.turns, with IDs oldest first and indicators for attachments or outputs. Absent if none omitted. */
  olderTurns?: { ids: string[]; files: boolean };
  /** Direct human delegation IDs (origin 'direct'), oldest first. Render standalone cards from session.delegations even without matching requests. */
  directDelegations?: string[];
  /** Total usage across the displayed chat. */
  usage?: SessionUsage;
  /** Codex status for onboarding. See engines for per-engine status. */
  engine: EngineInfo;
  engines: Record<EngineId, EngineInfo>;
  /** Bulk engine check and update status. Hide bulk actions for older hosts that omit this. */
  engineUpdates?: EngineUpdatesView;
  firstRun: FirstRunState;
  workspace: WorkspaceState;
  storage: { error: string; errorI18n?: WireText; pendingResults: number };
  /**
   * Version and update settings. upgradeBackups is the directory for pre-upgrade backups.
   * upgradeBackup identifies the latest backup there or null if empty.
   */
  about: { version: string; build: string; packaged: boolean; storeVersion: number; dataDir: string; upgradeBackups: string;
    upgradeBackup: { name: string; path: string; from: number; to: number } | null;
    /** Local app update state for UI and remote use, sent by the main process on stage changes. Absent on servers and older main processes. */
    update?: UpdateStatus };
  sessionLockReason?: string;
  /** The displayed chat is locked by a working directory issue and can be relocated. */ sessionRelocatable?: boolean;
  /** Summarization is available for earlier requests excluded by the next handoff limit. */ handoffPlan?: HandoffPlan;
  /** The displayed chat accepts steering during the current run via Send Now on queued items. */
  steerable?: boolean;
  /** New request and attachment permissions for the displayed chat. Absent on older hosts. */ sessionRun?: SessionRun;
  /** Transient attachment reading status for the displayed chat. */
  documents?: SnapshotDocuments;
  /** Sorted attention items across all chats. */
  attention: AttentionItem[];
  /** Scheduled and recurring tasks in creation order. */
  schedules: ScheduleView[];
  /** Backend computer's time zone for interpreting schedules, e.g. Asia/Seoul. */
  scheduleZone: string;
  /**
   * Emit OS notifications only when enabled. Dock badges and window titles are independent.
   * The main process includes problem only in the enable response when the OS rejects the confirmation notification.
   */
  /** host preserves the connected computer's setting when a window on another computer overrides it locally. */
  notifications: { os: boolean; problem?: string; host?: { os: boolean; problem?: string } };
  /** Whether one-time consent for full access has been given. */
  approvalConsented: boolean;
  /**
   * Default engine and model for new chats and each engine's default model.
   * Unsaved defaults use Codex and the adapter's default model.
   */
  /** saved indicates an explicit default engine selection beyond account defaults alone. Used to preselect the onboarding engine. */
  newChatDefault: NewChatDefaultSnapshot;
  /**
   * Default engine login display name (name) and removal from Lair (removed). Missing entries mean no alias or removal.
   * The UI uses default wording when there is no alias.
   */
  engineLogins?: Partial<Record<EngineId, EngineLoginSetting>>;
  /** Current version and character count of instructions appended to all requests. See src/logic/app-instructions.ts.
   * language determines new-chat instructions from the local UI language. The instruction viewer uses it too. */
  appInstructions: { version: string; chars: number; language: 'ko' | 'en'; codex?: { version: string; chars: number } };
  /**
   * Answer language in General settings. setting is the saved value (default screen). screen is the UI language derived from the OS language.
   * current is the displayed language (selected or UI language). When matching user input, use the last request's effective language if available, otherwise the UI language.
   */
  answerLanguage: { setting: AnswerLanguageSetting; screen: { code: string; name: string }; current: { code: string; name: string } };
  /** Current concurrent child chat limit per parent. Defaults to SUB_SESSION_LIMITS.running. */
  subSessionRunning: number;
  /** One request budget unit. Defaults to DEFAULT_BUDGET values with defaultUnlimited for no default limit. Size menu numbers multiply this unit. */
  budgetUnit: BudgetUnit;
  /** Per-version patch note state scoped to the data directory. Older hosts may omit it. */
  releaseNotes?: ReleaseNotesView;
  /** Chat settings for handling interruptions. */
  recovery: RecoverySettings;
  /** Local model providers and latest checks. custom records whether the user saved the list. */
  localProviders: { custom: boolean; providers: LocalProviderView[] };
  /** Include user-configured Claude Code MCP servers in Claude chats. Disable for app-provided MCP only. */
  claudeUserMcp: boolean;
  /** MCP connection summaries excluding commands, addresses, environment and headers. */
  mcp: McpView;
  /** Allow AI to use app features as tools. Defaults to enabled. Persist only false. */
  appActionsEnabled?: boolean;
  /** Delegation enablement and target stored separately from new-chat defaults. */
  delegation: { enabled: boolean; engine: EngineId; model: string; /** Accepted command delegation consent version. Reject command mode if absent. */ commandConsentVersion?: number;
    /** User-registered shell delegation script names. Block and label matching shell calls. Absent if none registered. */
    shellScripts?: string[];
    /** Optional global delegation policy. */
    policy?: RolePolicy;
    /** Unreadable global policy. Reject affected delegations to prevent silent fallback to the legacy global target. */
    policyInvalid?: true;
    /** Global policy read status. invalid maps to policyInvalid, retired drops retired targets only and unknown discards unknown fields or values. Hide raw text from the UI. */
    policyState?: 'retired' | 'unknown';
    /** Opaque global policy revision sent only to the UI without persistence. Return as expectedRevision on save. */
    policyRevision?: string };
}

/**
 * Chat state sent to one pane on reply fragment notifications. Uses the same rules as the chat portion of full state.
 * session is null if the chat disappeared.
 */
export type SessionState = Pick<Snapshot, 'session' | 'olderTurns' | 'directDelegations' | 'usage' | 'sessionLockReason' | 'sessionRelocatable' | 'handoffPlan' | 'steerable' | 'sessionRun' | 'documents'> & TurnDiffFields;

/** Host-trusted ID and current startup generation. Clients cannot choose hostId. */
export interface TrustedHostContext { hostId: string; bootGeneration: number }


/** Effective target at prepare time without secrets. */
export interface ReceiptTarget { engine: EngineId; model: string; account?: string }

/** Response to prepare-send, request-receipt, list-prepared or list-prepared-all. */
export interface RequestReceiptView {
  requestId: string;
  sessionId: string;
  kind: 'send';
  state: RequestReceiptState;
  /** Current chat title for list-prepared-all only. */
  title?: string;
  contentHash?: string;
  preparedAt?: string;
  acceptedAt?: string;
  dispatchedAt?: string;
  completedAt?: string;
  executionId?: string;
  /** Prepared queries and lists only. Excludes secrets. */
  text?: string;
  attachmentIds?: string[];
  draftRevision?: number;
  target?: ReceiptTarget;
}

// Document understanding and project sources

// DocKindView, DocStateName, DocLocView and DocStateView describe document types, read state and locations. Imported and re-exported from src/shared/session-run.ts.
/** UI read state keyed by displayed chat attachments in the composer, queue and sent requests. Excludes unsupported formats and pending reads that have yet to start. */
export interface SnapshotDocuments { attachments: Record<string, DocStateView> }

// ProjectSourceHealth, ProjectSourceView, ProjectSourceList and their limits are imported and re-exported from src/shared/project-sources.ts.
import type { ProjectSourceList } from './project-sources';
export type { ProjectSourceHealth, ProjectSourceView, ProjectSourceList } from './project-sources';
export { PROJECT_SOURCE_LIMIT } from './project-sources';

// Re-export evidence record types and limits from evidence-types.ts for existing imports.
export type { EvidenceSource, EvidenceItem, EvidenceCite, EvidenceSkipped, WebSearchRecord, WebSourceRecord, WebCite, WebEvidence, TurnEvidence } from './evidence-types';
export { EVIDENCE_LIMITS, WEB_EVIDENCE_LIMITS } from './evidence-types';

/** Document and evidence sources use existing file targets for attachments, outputs and working files, and IDs for project sources. */
export type DocTarget = FileTarget | { projectId: string; sourceId: string };

/** Document view modes (source-view document). docx provides read-only HTML, sheet a sheet/row/column window and text lines around a target. */
export type DocViewSpec =
  | { kind: 'docx' }
  | { kind: 'sheet'; sheet?: string; row?: number; col?: number; rows?: number; cols?: number }
  | { kind: 'text'; line: number; before?: number; after?: number };

/** Document response. A source version differing from expectSource returns ok=false and reason='changed'. */
export type DocumentView =
  | { kind: 'docx'; ok: boolean; reason?: string; reasonI18n?: WireText; name: string; html: string; blocks: number }
  | { kind: 'sheet'; ok: boolean; reason?: string; reasonI18n?: WireText; name: string; sourceVersion?: string; sheets: Array<{ name: string; rows: number; cols: number }>; sheet: string;
      row: number; col: number; rowCount: number; colCount: number; totalRows: number; totalCols: number; cells: string[][]; cut: Array<[number, number]> }
  | { kind: 'text'; ok: boolean; reason?: string; reasonI18n?: WireText; name: string; sourceVersion?: string; totalLines: number; from: number; to: number; target: number; text: string; truncated: boolean; targetTruncated?: boolean };

/**
 * Evidence response (source-view evidence). match means the current source version matches the one used for extraction.
 * Open matches via target and loc. Show the stored excerpt for changed, missing, removed or unavailable sources.
 */
export interface EvidenceOpen {
  s: number;
  c: number;
  name: string;
  kind: DocKindView;
  origin: 'request' | 'project';
  loc: DocLocView;
  /** Referenced request ID when different from the request that produced the reply. */
  definedIn: string;
  match: boolean;
  /** Source version at extraction (sha256). Pass as expectSource when opening so the runtime checks for intervening changes. */
  sourceVersion?: string;
  /** Reason for a false match. */
  reason?: 'changed' | 'missing' | 'removed' | 'unavailable';
  reasonText?: string;
  /** Source target to open on a match. */
  target?: DocTarget;
  /** Stored excerpt, if available. */
  excerpt?: string;
  /** Excerpt start within the chunk (EvidenceCite.excerptAt). */
  excerptAt?: { offset: number; line?: number };
  /** Target for opening the current file after a version change. */
  current?: DocTarget;
}

/** handle and typed bridge responses. Keep queries separate from Snapshot. */


export type AppRequestResult =
  | FileFavorites
  | SetFileFavoriteResult
  | SettingsSnapshot | SettingsApplyItem[] | TransferExportResult | TransferPreview | TransferApplyResult | TransferSkillCandidate[] | { restored: number } | Snapshot | ResetCreditResult | FolderScopeInfo | RelocatePlan | EnginePathResult | DelegationApplyPreview | DelegationChangeResult | RequestReceiptView | RequestReceiptView[] | PreparedChangeResult | SessionImageItem[] | SubSessionChild[] | ReportToParentResult | LocalHandoffDraft | StagedFile[] | MultiSendResult | ProviderModelsResult | LocalModelScanResult | ImportedFoldersInspection | ImportedFoldersMapResult | ChatFolderProjectsInspection | WorktreeStatus | WorktreePrepResult | BranchResult | WorktreeMergePreview | WorktreeCleanPreview | WorktreeMergeResult | CopyApplyPreview | CopyCleanPreview | CopyChangeResult | RestorePlan | RestoreRunResult | FolderStatus | ProjectSourceList | EvidenceOpen | DocumentView | McpServerConfig | McpImportCandidates | SkillsView | SkillBody | SkillTranslatePlan | SkillTranslateResult | LairCustomSkillsView | SkillOff[] | McpLoginStart | McpCallList | { precheck?: SchedulePrecheck } | ScheduleListResult | ScheduleFinishResult | ScheduleLocalLog | TaskActionRequestResult | BrowserOriginsResult | CommandAllowList | CliOverview | EngineImportSourcesResult | EngineImportListResult | EngineImportOpenResult | MigrateResult | { port: number } | null | { dataUrl: string } | { text: string; blocks: number; missing?: true } | McpMentionableResult | ReplySummaryResult | PaneSetResult | SystemResourcesReply | SystemResourcesCleanupResult | { ok: boolean } | NewChatDefaultSnapshot | RolePolicyReadResult | AutoCompactReadResult | RecoveryReadResult | EngineAutoUpdateState;

export type AppRequest =
  | TransferRequest
  | SettingsRequest
  /** turnLimit sets how many recent turns to load for the displayed chat. Defaults to TURN_WINDOW. */
  | { kind: 'snapshot'; sessionId?: string; turnLimit?: number; known?: SnapshotKnown; localKnown?: import('./turn-diff').LocalKnown; recordScope?: RecordScopeRequest }
  | { kind: 'set-workspace'; path: string }
  | { kind: 'retry-save' }
  | EngineRequest
  /** If account is present, read limits for that extra account. */
  | { kind: 'check-limits'; engine: EngineId; account?: string }
  /**
   * Sign in using the app's own directory. On start, Grok opens the default browser itself.
   * On open, the main process reopens login.url from the response in the default browser. dismiss closes the failed login panel.
   */
  | { kind: 'engine-login'; engine: EngineId; action: 'start' | 'open' | 'submit' | 'cancel' | 'dismiss' | 'logout'; code?: string }
  /**
   * Create, sign in to, sign out of or delete an extra account. submit forwards the code from the browser.
   * On open, the main process reopens the login URL from the response in the default browser.
   */
  | { kind: 'account-create'; engine: EngineId; name: string; provider?: ProviderConfig }
  /** Edit a linked account's model list and key requirement or fetch models from its URL. */
  | { kind: 'account-provider-update'; accountId: string; models?: string[]; needsKey?: boolean }
  | { kind: 'account-provider-models'; accountId: string }
  | { kind: 'account-login'; accountId: string; action: 'start' | 'open' | 'submit' | 'cancel' | 'dismiss' | 'logout'; code?: string }
  /** Require replacement only when deleting the new chat default ('default' for engine login, an account ID or null for none). Otherwise ignore it. */
  | { kind: 'account-delete'; accountId: string; replacement?: 'default' | string | null }
  /** Change only the default account for new chats, preserving engine, model, effort and approval defaults. 'default' selects engine login (reject if removed). null clears the default. */
  | { kind: 'set-default-account'; engine: EngineId; account: 'default' | string | null }
  | AccountCreditRequest
  | SystemResourcesRequest
  /** Remove engine login from Lair without touching credentials or the user's HOME. If it is the new chat default, require replacement (account ID or null for none). */
  | { kind: 'engine-login-remove'; engine: EngineId; replacement?: string | null }
  /** Restore a removed engine login without changing the new chat default. */
  | { kind: 'engine-login-restore'; engine: EngineId }
  /** Save the engine selected in step one as the default for new chats when advancing. */
  | { kind: 'first-run'; action: 'go'; step: 1 | 2 | 3; engine?: EngineId }
  | { kind: 'first-run'; action: 'trust'; path: string }
  | { kind: 'first-run'; action: 'finish' }
  /** User-confirmed skip. Finish regardless of readiness. */
  | { kind: 'first-run'; action: 'skip'; /** Dismiss onboarding with Later without confirmation. Block sending until ready. */ later?: true }
  /** Save the initial screen selection. null resets to unselected. */
  | { kind: 'first-run'; action: 'route'; route: 'local' | 'remote' | null }
  /** terminal indicates an engine terminal chat. */
  | { kind: 'create-session'; projectPath?: string; engine?: EngineId; model: string; effort?: string | null; /** Phone requests only. Reject unsupported effort levels to avoid silently using the engine default. */ effortStrict?: true; folderId?: string;
    /** Extra account ID. Explicit 'default' selects engine login and, like omission, is never stored on the chat. Reject null. */
    account?: 'default' | string; terminal?: boolean;
    /** No explicit account selected in the composer or child creation flow. If absent, use the supplied account as on legacy requests. */
    accountAuto?: true;
    /** Speed tier ID selected for a new chat. Require a value in the selected model's speeds for that account. null or omission uses the engine default. */
    speed?: string | null;
    /** For chats opened at the app working root, use the chat directory ('chat-folder', default) or stay at the root ('here'). */
    place?: 'chat-folder' | 'here';
    /** Web search setting selected for a new chat, effective from the first request. Omit for the default. */
    web?: SessionWebPolicy;
    /** Disable shared memory from the first request as selected for the new chat. */
    memoryOff?: boolean;
    /** Create a temporary chat kept only in memory. */
    temporary?: true;
    /** Create without a working directory (the engine runs in an empty neutral directory). Omit projectPath, which is ignored here. Without noFolder, require projectPath. */
    noFolder?: true;
    /** Create a chat in this project or leave it unassigned if omitted. Without folderId, use the project's default organizational folder. */
    projectId?: string;
    /** Create a worktree in the projectPath repository on the first run request. base names the base branch. */
    isolation?: { kind: 'worktree'; base?: string } | { kind: 'copy' };
    /** Parent chat ID. AI may supply only its own chat ID. */
    parentSessionId?: string;
    /** Set by the gateway: 'ai' for requests from an AI app action, absent for people. @gatewayOnly */
    parentBy?: 'ai' } & CreateSessionAutoCompact
  | WorktreeReadRequest
  /**
   * Read one folder's current status. Return FolderStatus or null if out of scope or unavailable.
   * Do not start a watcher or change the snapshot's folder status list.
   */
  | { kind: 'folder-status'; path: string }
  /** Read worktree setup. settings and preview use sourceRoot, output uses worktreeId and env uses cwd. */
  | { kind: 'worktree-prep-view'; action: 'settings' | 'preview'; sourceRoot: string }
  | { kind: 'worktree-prep-view'; action: 'output'; worktreeId: string }
  | { kind: 'worktree-prep-view'; action: 'env'; cwd: string }
  /** Change worktree setup locally. Save commands, approve the copy list using the preview hash, rerun setup or skip it and start. */
  | { kind: 'worktree-prep'; action: 'save-command'; sourceRoot: string; command: string }
  | { kind: 'worktree-prep'; action: 'approve'; sourceRoot: string; hash: string }
  | { kind: 'worktree-prep'; action: 'rerun' | 'skip'; worktreeId: string }
  /**
   * Read branch information. list returns local branches in the repository at folder.
   * For worktree chats, base-files lists changes since the merge base and base-file returns one file before and after.
   */
  | { kind: 'branch-view'; action: 'list'; folder: string }
  | { kind: 'branch-view'; action: 'base-files'; worktreeId: string }
  | { kind: 'branch-view'; action: 'base-file'; worktreeId: string; path: string }
  /**
   * Changed files for alternate-model branches. compare-files compares the branch chat (sessionId) pre-request baseline with the selected reply's final state or the current worktree.
   * compare-file shows one file before and after using the returned after snapshot. Both reuse baseChanges and baseFile from base-files and base-file.
   */
  /** Result card comparisons pin turnId to the selected reply's final state. Defaults to the last actual request. */
  | { kind: 'branch-view'; action: 'compare-files'; sessionId: string; turnId?: string }
  | { kind: 'branch-view'; action: 'compare-file'; sessionId: string; path: string; after: string }
  /**
   * Write delegation candidate changes between initial and result snapshots. Reuses baseChanges and baseFile from base-files and base-file.
   * Snapshots remain viewable after copy deletion.
   */
  | { kind: 'branch-view'; action: 'delegation-files'; sessionId: string; delegationId: string; attemptId: string }
  | { kind: 'branch-view'; action: 'delegation-file'; sessionId: string; delegationId: string; attemptId: string; path: string }
  /** Preview a merge or cleanup (read only). merge returns WorktreeMergePreview and clean returns WorktreeCleanPreview. */
  | { kind: 'worktree-merge-view'; action: 'merge'; worktreeId: string }
  | { kind: 'worktree-merge-view'; action: 'clean'; worktreeId: string }
  /**
   * Merge, merge the base into the worktree after conflicts, clean up or recheck recovery. Remote web clients face the same checks. For merge, expectHead is the preview head.
   * If clean would lose data, require discard to be true. Use deleteBranch only when the user selects a branch ineligible for automatic deletion.
   */
  | { kind: 'worktree-merge'; action: 'merge'; worktreeId: string; method: WorktreeMergeMethod; message: string; expectHead: string }
  | { kind: 'worktree-merge'; action: 'sync-base' | 'recheck'; worktreeId: string }
  | { kind: 'worktree-merge'; action: 'clean'; worktreeId: string; discard: boolean; deleteBranch: boolean }
  /** Preview applying or cleaning up an isolated copy (read only). apply returns CopyApplyPreview and clean returns CopyCleanPreview. */
  | { kind: 'copy-view'; action: 'apply'; worktreeId: string }
  | { kind: 'copy-view'; action: 'clean'; worktreeId: string }
  /** Apply an isolated copy (expect is the preview version) or clean it up (require discard to be true for data loss). Remote web clients face the same checks. */
  | { kind: 'copy-change'; action: 'apply'; worktreeId: string; expect: string }
  | { kind: 'copy-change'; action: 'clean'; worktreeId: string; discard: boolean }
  /**
   * Plan a file rewind (read request). turnId rewinds to just before that turn. opId undoes that rewind operation.
   * applyTurnId identifies the reply turn in an alternate model branch (sessionId) to apply to the original folder. Specify exactly one of the three.
   * Retain a temporary snapshot for evaluation.
   */
  | { kind: 'restore-plan'; sessionId: string; turnId?: string; opId?: string; applyTurnId?: string }
  /** Rewind files. planHash is the plan hash and overwrite lists protected paths selected for overwriting. Reusing requestId returns the same operation result.
   * If apply is true, turnId identifies the reply turn in the branch chat (sessionId) to apply to the original folder. */
  | { kind: 'restore-run'; sessionId: string; turnId: string; apply?: true; requestId: string; planHash: string; overwrite: string[] }
  /** Undo the rewind operation identified by opId. */
  | { kind: 'restore-undo'; sessionId: string; opId: string; requestId: string; planHash: string; overwrite: string[] }
  /** The UI reports the result of moving files to the trash. Rewind completes only after this report because only the main process can use the trash. */
  /** unknown indicates an indeterminate move after a failed call or missing response. Only explicit rejection returns trashed false without unknown. */
  | { kind: 'restore-trashed'; opId: string; results: Array<{ path: string; trashed: boolean; unknown?: true; reason?: string }> }
  /**
   * Create a branch chat by copying turns before atTurnId without touching files.
   * Reusing requestId returns the same chat. startOp identifies the rewind when doing both. For comparisons, engine, model and effort default to the original chat's values.
   * input prepares the first branch request. Use text for the new draft. If attachments is true, copy the original turn's attachments into the new chat's ownership
   * and queue them as pending attachments. Rewind populates both by default without sending. With input.send (edit or regenerate), leave the composer empty
   * and reconstruct the original input from history to send as the first request. Create the branch and first request only once per requestId.
   * With whole true (branchKind rewind, no input or startOp), copy through atTurnId inclusive and leave the composer empty. Reject if that turn is running.
   */
  | { kind: 'branch-create'; sessionId: string; atTurnId: string; branchKind: BranchKind; requestId: string; startOp?: string;
      engine?: EngineId; model?: string; effort?: string | null; input?: BranchInput; whole?: boolean }
  /** Create a branch at the current commit, preserving uncommitted changes, switch branches or rename one (from defaults to the current branch). */
  | { kind: 'branch-change'; action: 'create' | 'switch'; folder: string; name: string }
  | { kind: 'branch-change'; action: 'rename'; folder: string; name: string; from?: string }
  /**
   * Change an existing chat's engine, model and account from the next request onward. Set account to null for the default account
   * or omit it to keep the current account.
   */
  | { kind: 'set-session-model'; sessionId: string; model: string; engine?: EngineId; account?: string | null; effort?: string | null }
  /** Applies from the next request onward. null uses the engine default. */
  | { kind: 'set-session-effort'; sessionId: string; effort: string | null }
  /** Applies from the next request onward. null uses the engine default. Accept only speed tier IDs reported by the current model for the selected account. */
  | { kind: 'set-session-speed'; sessionId: string; speed: string | null }
  | ProjectPlaceRequest
  /** Codex terminal UI signals indicate input (Enter), turn completion or approval requests (OSC 9). */
  | { kind: 'terminal-signal'; sessionId: string; signal: 'input' | 'done' | 'asking' }
  /** Move a chat locked by a working directory issue to the selected folder. The main process passes only folders chosen in the picker. */
  | { kind: 'relocate-session'; sessionId: string; projectPath?: string; expectFrom?: string; projectId?: string | null; undoOf?: string;
    /** Move to folderless mode (engine runs in an empty neutral directory). Omit projectPath here. Moving a folderless chat to projectPath clears this mode. */
    noFolder?: true }
  | { kind: 'rename-session'; sessionId: string; title: string }
  | { kind: 'set-session-pinned'; sessionId: string; pinned: boolean }
  | SendRequest
  | SessionRunRequest
  | AttachmentClipRequest
  /** Stop the preview browser tool for this request while the request continues. */
  | { kind: 'browser-stop'; sessionId: string; turnId: string }
  /** View or clear the browser external origin allowlist. Returns BrowserOriginsResult. */
  | BrowserOriginsRequest
  /** Manage persistent command approvals for this chat. command-allows-list returns CommandAllowList and command-allow-remove returns UI state. */
  | CommandAllowRequest
  | SessionApprovalRequest
  /** Extend a paused request budget and resume, or end it. Human only, unavailable via app actions. */
  | BudgetRequest
  | ReleaseNotesRequest
  /** Read a browser evidence capture (TurnBrowser). thumb requests a 320px thumbnail. Returns { dataUrl }. */
  | { kind: 'browser-capture'; sessionId: string; turnId: string; captureId: string; thumb?: boolean }
  /** List images for the enlarged view. Restrict to the specified turn if turnId or key is present. Older clients omit both. */
  | { kind: 'session-images'; sessionId: string; turnId?: string; key?: string }
  | RespondApprovalRequest
  | { kind: 'mark-seen'; sessionId: string; through: string }
  /** Delete a chat and retain copied attachments. */
  | { kind: 'delete-session'; sessionId: string }
  /** End a temporary chat. Block new requests, cancel approvals and questions, check execution and attachment preparation, delete temporary storage and discard the chat and ledger. Reject running requests unless stop is set, then stop them before closing. Return UI state. */
  /**
   * Document view requests, including remote reads. list returns ProjectSourceList and starts background rereads on open for possible size or modification time changes.
   * evidence returns EvidenceOpen. The runtime resolves citation s-c in the turnId reply to a file, location and source version match.
   * document returns DocumentView. The runtime resolves attachments, outputs, working files or project sources using existing boundary, resolved path and link checks.
   * expectSource is the evidence sourceVersion. Mismatches return ok=false and reason='changed'.
   */
  | { kind: 'source-view'; action: 'list'; projectId: string }
  /** excerpt: true includes stored excerpts even on a match. Sent only by phones unable to open originals, never by desktop. */
  | { kind: 'source-view'; action: 'evidence'; sessionId: string; turnId: string; s: number; c: number; excerpt?: boolean }
  | { kind: 'source-view'; action: 'document'; target: DocTarget; view: DocViewSpec; expectSource?: string }
  /**
   * Modify project sources. Remote clients may only add, remove or reread paths inside the project folder. add references internal paths and copies external ones (local window only),
   * up to PROJECT_SOURCE_LIMIT per project. Return the updated ProjectSourceList. reread bypasses the cache.
   */
  | { kind: 'source-change'; action: 'add'; projectId: string; path: string }
  | { kind: 'source-change'; action: 'remove' | 'reread'; projectId: string; sourceId: string }
  /** Exclude project sources from this chat (off=true) or include them again from the next request onward. Returns Snapshot. */
  | { kind: 'set-session-sources'; sessionId: string; off: boolean }
  /** Change this chat's web search policy from the next request onward. null restores the default (enabled, unrestricted scope). Returns Snapshot. */
  | { kind: 'set-session-web'; sessionId: string; web: SessionWebPolicy | null }
  /** Toggle shared memory for this chat from the next request onward. Returns Snapshot. */
  | { kind: 'set-session-memory'; sessionId: string; off: boolean }
  | { kind: 'end-temporary'; sessionId: string; stop?: true }
  /** Restore only the most recently deleted chat within 12 seconds of deletion. */
  | { kind: 'undo-delete-session'; sessionId: string }
  | SessionParentRequest
  | MultiSendRequest
  | { kind: 'mark-all-seen' }
  // target: 'host' lets a remote window change notifications on the connected computer.
  | { kind: 'set-notifications'; os: boolean; target?: 'host' }
  | FileFavoriteRequest
  | ConversationTagRequest
  | ReplySummaryRequest
  | PaneSetRequest
  | ProjectGroupRequest
  /** Toggle AI access to app features as tools. Block this action for AI requests. */
  | { kind: 'set-app-actions'; enabled: boolean }
  | SetNewChatDefaultRequest
  | RolePolicyActionRequest
  | NewChatDefaultReadRequest
  | EngineSwitchRequest
  | { kind: 'set-new-chat-approval'; approval: ApprovalMode; consent?: boolean; /** Full access only. Clear per-chat overrides. */ applyAll?: boolean; by?: string }
  /** Record initial consent to full access, preserving any existing consent. The gateway sets by. */
  | { kind: 'set-approval-consent'; /** false revokes consent. Omission or true enables it. */ on?: boolean; by?: string }
  | AutoCompactRequest
  | AppSettingRequest
  /** Set concurrent child chats per parent (integer 1–8). Raising the limit starts waiting children immediately. Lowering it delays new starts while running children continue. */
  | { kind: 'set-sub-session-running'; limit: number }
  | RecoveryRequest
  /** Start a scheduled continuation now or cancel it. turnId identifies the stopped request. */
  | { kind: 'recovery-now'; sessionId: string; turnId: string }
  | { kind: 'recovery-cancel'; sessionId: string; turnId: string }
  /** Only on user action from the limit card, switch the chat to the selected account on the same engine (null for default login) and send a continuation request. */
  | { kind: 'continue-with-account'; sessionId: string; turnId: string; account: string | null }
  /** Set the answer language in General settings from the next request onward. */
  | { kind: 'set-answer-language'; value: AnswerLanguageSetting }
  | AnswerDetailRequest
  /** Set whether to include progress line instructions from the next request onward. */
  /** Include personal Claude Code MCP servers starting with the next request. */
  | { kind: 'set-claude-user-mcp'; enabled: boolean }
  /** List MCP connections under normal gateway rules. Reject read-only access and allow full remote access. The UI locks this in remote windows. */
  | { kind: 'set-codex-user-mcp'; enabled: boolean }
  | McpRequest
  | ScheduleRequest
  /**
  /** Raw schedule preflight command. Local Lair app window only. */
  | { kind: 'schedule-precheck-get'; id: string }
  /** Set a secret remotely. Store it only in local secure storage and exclude it from responses, errors and logs. An empty value clears it. Return a snapshot. */
  | { kind: 'secret-store'; target: 'provider'; accountId: string; value: string }
  | { kind: 'secret-store'; target: 'mcp'; key: string; value: string }
  /** Toggle one app MCP server for this chat. Remote access is allowed. */
  | { kind: 'set-session-mcp'; sessionId: string; serverId: string; off: boolean }
  /**
   * skills-list is a read request. For remote callers, return only the last cached list without starting the engine.
   * Restrict skill-read and skill-set-off to the local Lair window. For skill-set-off, the server derives the key and eligibility for disabling from the list entry.
   */
  | { kind: 'skills-list'; projectId?: string; refresh?: boolean; language?: UiLanguage }
  | { kind: 'skill-read'; listId: string; id: string }
  | { kind: 'skill-set-off'; listId: string; id: string; engine: SkillEngine; off: boolean; language?: UiLanguage }
  /**
   * Translate skill descriptions. plan returns the untranslated count, character count to send and target without calling the engine.
   * After confirmation, run translates via the target's generation worker without tools and saves to settings. Set stop to true to stop translation. Both require the local Lair window.
   */
  | { kind: 'skill-translate-plan'; listId: string; language: UiLanguage }
  | { kind: 'skill-translate-run'; listId: string; language: UiLanguage; stop?: boolean; target?: SkillTranslateTarget; fingerprint?: string }
  /**
   * Skills added directly to Lair. Skip engine list scans.
   * list includes global entries only with includeGlobal:true (older UIs and phones omit it for project entries only). Include the specified project if projectId is present. Reject if neither is set.
   * For register, 'global' covers all projects and Claude and Codex accounts. Default to project scope with required projectId. For set-enabled and delete, projectId is optional and global entries use their IDs.
   */
  | { kind: 'lair-custom-skills-list'; projectId?: string; includeGlobal?: boolean }
  | { kind: 'lair-custom-skill-register'; scope?: 'global' | 'project'; projectId?: string; sourceFolder: string; engines: Array<'claude' | 'codex'> }
  | { kind: 'lair-custom-skill-set-enabled'; projectId?: string; id: string; enabled: boolean }
  | { kind: 'lair-custom-skill-delete'; projectId?: string; id: string }
  | { kind: 'skills-off-list' }
  | { kind: 'skills-off-restore'; engine: SkillEngine; key: string }
  | { kind: 'resolve-unknown'; sessionId: string; turnId: string }
  /** For /compact in the composer, clear the draft in the same save if draftRevision matches and the draft is /compact. */
  | { kind: 'compact'; sessionId: string; requestId: string; draftRevision?: number }
  | { kind: 'summarize-handoff'; sessionId: string; requestId: string }
  /** afterTurnId and askId identify the last turn and suggestion when confirmation opened. sendNext sends the suggested next immediately after restart. Limit documents to 120. */
  | { kind: 'restart-session'; sessionId: string; requestId: string; documents: string[]; afterTurnId?: string; askId?: string; sendNext?: boolean }
  /**
   * Toggle delegation and select the target engine and model.
   * The UI obtains consent before enabling delegation and includes the model when changing engines.
   */
  | { kind: 'set-delegation'; enabled: boolean; model?: string; engine?: EngineId; /** Record the displayed command delegation consent version explicitly accepted by the user only when supplied. */ acceptCommandConsent?: number; /** Complete list of shell delegation script names. Update only when supplied. */ shellScripts?: string[] }
  /**
   * Open a settings assistant chat. Include chat and project settings for fromSessionId if provided.
   * Reuse the most recent idle assistant chat opened with the same fromSessionId if available. The returned Snapshot's session is the assistant chat.
   */
  | { kind: 'open-settings-assistant'; fromSessionId?: string }
  /**
   * Handle a settings suggestion card. apply requires items (IDs within the card). Apply caution items individually. revert undoes all applied items together.
   * decline dismisses all pending items. Each change uses its existing settings request with the same checks and origin.
   */
  | { kind: 'settings-proposal'; action: 'apply' | 'revert' | 'decline'; sessionId: string; proposalId: string; items?: number[];
      /** Only the request gate sets this, stripping UI values. Use device name and phone status remotely or a local computer label for local windows. */
      by?: string; remoteDevice?: 'phone' | 'other' }
  /** Apply and mark answered only first-run questions in answers. skip suppresses remaining questions. Owners with full remote access can proceed. Only the gateway sets by (remote device name or local computer label). */
  | { kind: 'quick-setup'; answers?: QuickSetupAnswers; skip?: boolean; by?: string }
  /**
   * Save local model providers. A null providers value clears the saved list and restores the three default addresses.
   * Recheck providers and OpenCode status after saving. Only accept requests from a local window because the app contacts these addresses.
   */
  | { kind: 'set-local-providers'; providers: LocalProviderSetting[] | null }
  /** Recheck local model providers (models and context). Local window only. */
  | { kind: 'check-local-providers' }
  | { kind: 'stop-delegation'; sessionId: string; delegationId: string }
  /** Retry a stopped, failed or timed-out delegation as a new delegation with the same instructions. Local window only. */
  | { kind: 'delegation-retry'; sessionId: string; delegationId: string }
  /** Record user confirmation that a delegation with unknown outcome ended. Keep status unknown and leave processes untouched. Lift only retry, restart and write locks. Local window only, as for delegation-retry. */
  | { kind: 'delegation-release'; sessionId: string; delegationId: string }
  | { kind: 'delegate-direct'; sessionId: string; clientRequestId: string; task: string; target?: DelegateTargetInput; role?: RoleId; mode?: WorkerMode; folder?: string; timeoutMinutes?: number; continue?: string }
  | { kind: 'delegation-approval'; sessionId: string; delegationId: string; approvalId: string; decision: 'accept' | 'decline' }
  /** Preview applying a write delegation candidate (read only). Returns DelegationApplyPreview. */
  | { kind: 'delegation-view'; action: 'apply'; sessionId: string; delegationId: string; attemptId: string; skipConflicts?: boolean }
  /** Reconstruct the delegation result text actually sent as one follow-up instruction for both UI display and AI reads. Returns { text, blocks, missing? }. */
  | { kind: 'delegation-steer-text'; sessionId: string; turnId: string; steerId: string }
  /** Apply a write delegation (version required), undo application or discard all changes. Returns DelegationChangeResult. */
  | { kind: 'delegation-change'; action: 'apply'; sessionId: string; delegationId: string; attemptId: string; version: string; skipConflicts?: boolean }
  | { kind: 'delegation-change'; action: 'undo'; sessionId: string; delegationId: string }
  | { kind: 'delegation-change'; action: 'discard'; sessionId: string; delegationId: string }
  | { kind: 'delegation-change'; action: 'schedule-apply'; sessionId: string; delegationId: string; attemptId: string }
  | { kind: 'delegation-change'; action: 'cancel-schedule'; sessionId: string; delegationId: string }
  | { kind: 'stop'; sessionId: string }
  /** Local app windows only. Read chats and status counts for lair status and list. Returns CliOverview. */
  | CliOverviewRequest
  /** Local UI and full-access remotes can view external terminal sources and chats or open one in Lair. Opening mutates state. AI can also use mode same to continue the original. Returns EngineImportSourcesResult, EngineImportListResult or EngineImportOpenResult. */
  | EngineImportRequest
  | MigrateRequest

export interface LairBridge extends FileInfoBridge<FileTarget>, WireErrorBridge, DelegationBridge, RecordsBridge, BoardClipBridge, BoardDragBridge, GitChangeBridge, WindowChromeBridge, SessionReadBridge<SessionState, Turn, Delegation, Compaction> {
  /** UI language fixed on load by the main process on desktop or the current browser on web. */
  uiLanguage: UiLanguage;
  uiLanguageSetting: UiLanguageSetting;
  /** Language for 'system' resolved from OS or browser preferences for the current system language label in settings. */
  uiLanguageSystem: UiLanguage;
  /** Save the UI language and reload after close preparation. If rejected, save only and set applied to false. */
  /** reload indicates imminent reload. If the resolved language is unchanged, return false and clear the one-time recovery marker immediately. */
  setUiLanguage(setting: UiLanguageSetting): Promise<{ applied: boolean; reload: boolean; message?: string }>;
  /** Optional web-only field absent on desktop. */
  webConnection?: { get(): WebConnectionState; subscribe(listener: (state: WebConnectionState) => void): () => void };
  request(request: Extract<AppRequest, { kind: 'request-receipt' }>): Promise<RequestReceiptView>;
  request(request: Extract<AppRequest, { kind: 'engine-path' }>): Promise<EnginePathResult>;
  request(request: Extract<AppRequest, { kind: 'account-reset-credit' }>): Promise<ResetCreditResult>;
  request(request: Extract<AppRequest, { kind: 'list-prepared' | 'list-prepared-all' }>): Promise<RequestReceiptView[]>;
  request(request: Extract<AppRequest, { kind: 'discard-prepared' | 'dismiss-prepared' }>): Promise<PreparedChangeResult>;
  request(request: Extract<AppRequest, { kind: 'inspect-imported-folders' }>): Promise<ImportedFoldersInspection>;
  request(request: Extract<AppRequest, { kind: 'map-imported-folders' }>): Promise<ImportedFoldersMapResult>;
  request(request: Extract<AppRequest, { kind: 'list-chat-folder-projects' }>): Promise<ChatFolderProjectsInspection>;
  request(request: Extract<AppRequest, { kind: 'worktree-status' }>): Promise<WorktreeStatus>;
  request(request: Extract<AppRequest, { kind: 'folder-status' }>): Promise<FolderStatus | null>;
  request(request: Extract<AppRequest, { kind: 'inspect-folder-scope' }>): Promise<FolderScopeInfo>;
  request(request: Extract<AppRequest, { kind: 'browser-capture' }>): Promise<{ dataUrl: string }>;
  request(request: Extract<AppRequest, { kind: 'session-images' }>): Promise<SessionImageItem[]>;
  request<R extends Extract<AppRequest, { kind: 'session-children' | 'local-handoff-draft' }>>(request: R): Promise<R extends { kind: 'local-handoff-draft' } ? LocalHandoffDraft : SubSessionChild[]>;
  request(request: Extract<AppRequest, { kind: 'multi-stage-add' | 'multi-stage-remove' | 'multi-stage-clear' }>): Promise<StagedFile[]>;
  request(request: Extract<AppRequest, { kind: 'multi-send' }>): Promise<MultiSendResult>;
  request(request: Extract<AppRequest, { kind: 'worktree-prep-view' | 'worktree-prep' }>): Promise<WorktreePrepResult>;
  request(request: Extract<AppRequest, { kind: 'branch-view' | 'branch-change' }>): Promise<BranchResult>;
  request(request: Extract<AppRequest, { kind: 'worktree-merge-view'; action: 'merge' }>): Promise<WorktreeMergePreview>;
  request(request: Extract<AppRequest, { kind: 'worktree-merge-view'; action: 'clean' }>): Promise<WorktreeCleanPreview>;
  request(request: Extract<AppRequest, { kind: 'worktree-merge' }>): Promise<WorktreeMergeResult>;
  request(request: Extract<AppRequest, { kind: 'copy-view'; action: 'apply' }>): Promise<CopyApplyPreview>;
  request(request: Extract<AppRequest, { kind: 'copy-view'; action: 'clean' }>): Promise<CopyCleanPreview>;
  request(request: Extract<AppRequest, { kind: 'copy-change' }>): Promise<CopyChangeResult>;
  request(request: Extract<AppRequest, { kind: 'delegation-view' }>): Promise<DelegationApplyPreview>;
  request(request: Extract<AppRequest, { kind: 'delegation-change' }>): Promise<DelegationChangeResult>;
  request(request: Extract<AppRequest, { kind: 'delegation-steer-text' }>): Promise<DelegationSteerText>;
  request(request: Extract<AppRequest, { kind: 'restore-plan' }>): Promise<RestorePlan>;
  request(request: Extract<AppRequest, { kind: 'restore-run' | 'restore-undo' | 'restore-trashed' }>): Promise<RestoreRunResult>;
  request(request: Extract<AppRequest, { kind: 'source-view'; action: 'list' } | { kind: 'source-change' }>): Promise<ProjectSourceList>;
  request(request: Extract<AppRequest, { kind: 'source-view'; action: 'evidence' }>): Promise<EvidenceOpen>;
  request(request: Extract<AppRequest, { kind: 'source-view'; action: 'document' }>): Promise<DocumentView>;
  request(request: BrowserOriginsRequest): Promise<BrowserOriginsResult>;
  request(request: Extract<CommandAllowRequest, { kind: 'command-allows-list' }>): Promise<CommandAllowList>;
  request(request: Extract<AppRequest, { kind: 'engine-import-sources' }>): Promise<EngineImportSourcesResult>;
  request(request: Extract<AppRequest, { kind: 'engine-import-list' }>): Promise<EngineImportListResult>;
  request(request: Extract<AppRequest, { kind: 'engine-import-open' }>): Promise<EngineImportOpenResult>;
  request(request: Extract<AppRequest, { kind: MigrateRequest['kind'] }>): Promise<MigrateResult | Snapshot>;
  request<R extends Exclude<AppRequest,{ kind: 'request-receipt' } | { kind: 'engine-path' } | { kind: 'list-prepared' } | { kind: 'list-prepared-all' } | { kind: 'discard-prepared' } | { kind: 'dismiss-prepared' } | { kind: 'inspect-imported-folders' } | { kind: 'map-imported-folders' } | { kind: 'list-chat-folder-projects' } | { kind: 'worktree-status' } | { kind: 'folder-status' } | { kind: 'browser-capture' } | { kind: 'worktree-prep-view' } | { kind: 'worktree-prep' } | { kind: 'branch-view' } | { kind: 'branch-change' } | { kind: 'worktree-merge-view' } | { kind: 'worktree-merge' } | { kind: 'copy-view' } | { kind: 'copy-change' } | { kind: 'delegation-view' } | { kind: 'delegation-change' } | { kind: 'delegation-steer-text' } | { kind: 'restore-plan' } | { kind: 'restore-run' } | { kind: 'restore-undo' } | { kind: 'restore-trashed' } | { kind: 'source-view' } | { kind: 'source-change' } | { kind: 'browser-origins' } | { kind: 'command-allows-list' }>>(request: R): Promise<R extends { kind: 'list-effects' } ? ListEffectsResult : Snapshot>;
  /** Dictation. Start downloads here and report progress through onSpeechStatus. */
  speechStatus(): Promise<SpeechStatus>;
  speechDownload(): Promise<SpeechStatus>;
  speechCancelDownload(): Promise<SpeechStatus>;
  /** Choose the dictation computer in remote windows. Reject in local windows. */
  speechSetRunner(choice: SpeechRunnerChoice): Promise<SpeechStatus>;
  speechDelete(): Promise<SpeechStatus>;
  /** Connected account keys for local Lair app windows only. Keys bypass lair:request. */
  providerKey: {
    status(): Promise<{ available: boolean; reason?: string }>;
    set(accountId: string, key: string): Promise<{ ok: true }>;
    clear(accountId: string): Promise<{ ok: true }>;
  };
  /** MCP secrets for local Lair app windows only. Values bypass lair:request. key uses <server ID>/<env|header>/<name>. */
  mcpSecret: {
    status(): Promise<{ available: boolean; reason?: string }>;
    set(key: string, value: string): Promise<{ ok: true }>;
    clear(key: string): Promise<{ ok: true }>;
  };
  speechSetLanguage(language: SpeechLanguage): Promise<SpeechStatus>;
  /** Preload the model when recording starts. */
  speechPrepare(): Promise<void>;
  /** Transcribe one chunk of 16 kHz mono 16-bit PCM. */
  speechTranscribe(pcm: ArrayBuffer, prompt: string, onPartial?: (text: string) => void): Promise<{ text: string; ms: number }>;
  /** Copy the transcript to the clipboard if the chat changed during recording. */
  speechCopy(text: string): Promise<void>;
  onSpeechStatus(listener: (status: SpeechStatus) => void): () => void;
  /** purpose 'browse' selects another folder in the file browser. Only the window title differs. */
  chooseFolder(purpose?: 'browse' | 'folder-root'): Promise<string | null>;
  /** Local desktop only. Choose one engine executable without resolving links or aliases. Return null on cancellation. Unused on remote windows and web. */
  chooseEngineBinary(): Promise<string | null>;
  chooseFiles(sessionId: string): Promise<Snapshot | AttachConfirmed | null>;
  dropFiles(sessionId: string, files: File[]): Promise<Snapshot | AttachConfirmed | null>;
  pasteImage(sessionId: string, files?: File[]): Promise<Snapshot | AttachConfirmed | null>;
  /** Stage files for multi-chat sending independently of any chat. Return the entire stage or null on cancellation. */
  stageFiles(stageId: string, method: 'choose' | 'drop' | 'paste', files?: File[]): Promise<StagedFile[] | null>;
  /** Attach text such as terminal output as a text file copy. */
  attachText(sessionId: string, name: string, text: string): Promise<Snapshot | null>;
  saveDraft(sessionId: string, text: string, expectedRevision: number): Promise<Draft>;
  /** Notes support listing titles by latest edit, reading, saving (new notes omit id and use expectedRevision 0), deleting and searching titles and bodies (up to 50 results). */
  listNotes(): Promise<NoteSummary[]>;
  readNote(id: string): Promise<Note | null>;
  saveNote(id: string | null, body: string, expectedRevision: number): Promise<Note>;
  deleteNote(id: string): Promise<void>;
  searchNotes(query: string): Promise<NoteSearchHit[]>;
  /** Export one note as .md via the desktop save dialog (null on cancellation) or browser download. */
  exportNote(id: string): Promise<FileExport | null>;
  /**
   * Capture board channels use 'lair:board-…'. For an empty list the runtime creates and returns a default board named in the creation language.
   * Reads return metadata without image bytes. Position saves check rev per card and return runtime values only for conflicting cards.
   */
  listBoards(language?: UiLanguage): Promise<BoardSummary[]>;
  readBoard(boardId: string): Promise<Board | null>;
  createBoard(name?: string, language?: UiLanguage): Promise<BoardSummary>;
  renameBoard(boardId: string, name: string): Promise<void>;
  duplicateBoard(boardId: string, language?: UiLanguage): Promise<void>;
  deleteBoard(boardId: string): Promise<void>;
  addBoardText(boardId: string, input: BoardTextInput): Promise<BoardCard>;
  addBoardImage(boardId: string, input: BoardImageInput): Promise<BoardCard>;
  moveBoardCards(boardId: string, cards: BoardPlacement[]): Promise<BoardMoveResult>;
  /** Last save wins without rev comparison. */
  saveBoardText(cardId: string, text: string): Promise<BoardCard>;
  /** Set only deleted_at. Clean up files after 10 minutes. */
  deleteBoardCards(boardId: string, cardIds: string[]): Promise<{ revision: number }>;
  /** Undo after rechecking the card limit. */
  restoreBoardCards(boardId: string, cardIds: string[]): Promise<BoardCard[]>;
  /** Change only board_id after checking the card limit. Leave files in place. */
  transferBoardCards(fromBoardId: string, toBoardId: string, cardIds: string[]): Promise<{ revision: number }>;
  /** Copy original image cards to pending attachments in cardIds order under attachment rules without re-encoding. Ignore text cards. */
  boardAttach(sessionId: string, cardIds: string[]): Promise<BoardAttachResult>;
  /**
   * Queue one UI-generated PNG combining cards or downscaling a card over the attachment limit. Desktop calls runtime importImage with paste checks.
   * Web and connected windows use the existing upload channel. Avoid dropFiles because the image has no real path.
   */
  boardAttachImage(sessionId: string, png: Uint8Array, name: string): Promise<Snapshot | AttachConfirmed | null>;
  /**
   * Desktop, connected and writable web clients generate missing image thumbnails (including Lair browser captures) from originals as WebP with longest side at most BOARD_THUMB_SIDE.
   * Avoid separate captures so thumbnails match the original scene. Return unchanged on version mismatch or existing thumbnail.
   */
  setBoardThumb?(cardId: string, version: number, thumb: Uint8Array): Promise<BoardCard>;
  /** Synchronous. Desktop uses lair-board://c/<cardId>/<version>/<size> and web uses /lair/board/<cardId>/<version>/<size>. */
  boardImageUrl(cardId: string, version: number, size: import('./board-video').BoardFileVariant): string;
  /** Desktop only. Add the visible area of the current Lair browser tab to the board. Connected windows use their device's browser. */
  boardCaptureBrowser?(boardId: string): Promise<BoardCard>;
  /** Desktop only, on the connected window's device when remote. Route existing region selection to the board and signal completion via onBoardsChanged. */
  boardPickBrowserArea?(boardId: string): Promise<void>;
  /** Desktop only. Drag selected image cards to another app via asynchronous preload send. Connected windows require cards cached by boardPrepareDrag. */
  /** Optional small PNG data URL beside the pointer. Falls back to the default icon. */
  startBoardDrag?(items: { cardId: string; version: number }[], icon?: string): void;
  /**
   * Desktop OS capture uses the connected window's device when remote. Choose regions via picker and windows via sourceId from boardListWindows.
   * On Wayland omit sourceId for the system picker. Full screen captures the display under the cursor without hiding Lair windows.
   */
  boardCaptureScreen?(boardId: string, kind: BoardScreenCaptureKind, sourceId?: string): Promise<BoardScreenCaptureResult>;
  /** Local desktop only. List capture windows once per opening without caching. Wayland returns { picker: 'system' } for the OS picker. */
  boardListWindows?(forRecord?: boolean): Promise<BoardWindowList>;
  /** Local desktop only. Recheck screen recording permission without polling. Always granted outside macOS. */
  boardCapturePermission?(): Promise<ScreenCapturePermission>;
  /** Local desktop only. Open macOS screen recording permission settings. */
  openBoardCapturePermission?(): Promise<void>;
  /** Local desktop only. Tell the main process which board was last opened for global shortcuts via send without a response. */
  setBoardCaptureTarget?(boardId: string): void;
  /** Local desktop only. Device-specific global capture shortcut in <app data>/capture-shortcut.json. */
  captureShortcut?: CaptureShortcutBridge;
  /** Device shortcut settings use <app data>/keybindings.json on desktop or local browser storage on web. */
  keybindings: KeybindingsBridge;
  onPrepareClose(listener: () => Promise<void>): () => void;
  previewFile(target: FileTarget): Promise<FilePreview>;
  /**
   * Centered square thumbnail data URL for file grid cards. Return null on failure.
   * Audio files return embedded cover art unchanged. The UI crops and scales it to a square.
   */
  fileThumbnail(target: FileTarget): Promise<string | null>;
  /** Video or audio playback URL. Return null for other or unverified files. */
  fileMedia(target: FileTarget): Promise<string | null>;
  /** Audio bytes from the playback URL for waveform rendering only. Return null for non-audio, changed files or files over 64 MiB. */
  fileAudioData(url: string): Promise<Uint8Array | null>;
  /** HTML canvas URL with a fresh ID and internet disabled on each open. Return null for non-HTML or unverified files. */
  fileCanvas(target: FileTarget): Promise<string | null>;
  /** Toggle internet access for a canvas URL. Return false for unknown URLs. */
  setCanvasInternet(address: string, on: boolean): Promise<boolean>;
  /** When a canvas frame tries to leave its URL, report the ID and first 300 characters of the blocked address. */
  onCanvasBlocked(listener: (event: { token: string; url: string }) => void): () => void;
  /** Full handoff text prefixed to the request. */
  readHandoff(sessionId: string, turnId: string): Promise<{ text: string }>;
  /** Full summary used by the engine to resume after context compaction. */
  readCompaction(sessionId: string, compactionId: string): Promise<{ text: string }>;
  /** Search chat titles, working directories, requests, replies, follow-up instructions, attachments, result files and delegation prompts. */
  searchSessions(query: string): Promise<SearchResult>;
  /** Check requests outside the current window when searching the open chat. */
  findInSession(sessionId: string, query: string): Promise<FindResult>;
  readDelivery(sessionId: string, turnId: string): Promise<{ text: string }>;
  /** Open one engine-reported rule file for this request as read-only. */
  readRuleFile(sessionId: string, turnId: string, path: string): Promise<RuleFileView>;
  /** Edit a working directory rule file only if its version still matches the read. */
  writeRuleFile(sessionId: string, turnId: string, path: string, version: string, text: string): Promise<RuleFileSave>;
  /** Read, save and apply shared rules and handle externally edited sections. */
  commonRules(action: CommonRulesAction): Promise<CommonRulesView>;
  /** List, read, edit and forget Claude automatic memory. */
  memory(action: MemoryAction): Promise<MemoryResult>;
  /** List and edit Lair shared memory and save candidates separately from Claude automatic memory (memory). */
  commonMemory(action: CommonMemoryAction): Promise<CommonMemoryResult>;
  /** List, read and edit project instruction files. */
  projectRules(action: ProjectRulesAction): Promise<ProjectRulesResult>;
  /** Changes view. */
  changes(action: ChangesAction | GithubAction | FileVersionAction): Promise<ChangesResult>;
  /** External editors detected on this computer. */
  editors(): Promise<ExternalEditor[]>;
  /** Open a file within the current folder in an editor or default app, or reveal it in Finder or Explorer. */
  openInEditor(request: { folder: string; path: string; editor: string; line?: number; source?: 'changes' | 'files' | 'path' }): Promise<void>;
  /** Project files. */
  projectFiles(action: ProjectFilesAction): Promise<ProjectFilesResult>;
  saveFileCopy(target: FileTarget): Promise<FileExport | null>;
  /**
   * Copy one image to the system clipboard on desktop. The main process applies previewFile checks and reads original bytes.
   * Return true on success or false for non-images, failed reads or connections unable to receive bytes.
   * Web and desktop connected to another computer always return false. Web uses browser ClipboardItem separately.
   */
  copyImage(target: FileTarget): Promise<boolean>;
  /**
   * Copy a browser evidence capture to the desktop system clipboard. The main process requests the original via 'browser-capture' and writes PNG.
   * Return true on success and false for unreadable files or non-images. Web always returns false and uses browser ClipboardItem.
   */
  copyCapture(ref: { sessionId: string; turnId: string; captureId: string }): Promise<boolean>;
  /**
   * Save a browser evidence capture to a file. Cancellation returns nothing. Web uses browser downloads.
   * suggestedName supplies the default save dialog filename.
   */
  saveCapture(ref: { sessionId: string; turnId: string; captureId: string }, suggestedName: string): Promise<FileExport | null>;
  /** Save a copy of an output version on desktop only. Cancellation returns nothing. Unsupported on web. */
  saveVersionCopy(folder: string, path: string, id: string): Promise<FileExport | null>;
  /** Export one chat as Markdown. Cancellation returns nothing. */
  exportSession(sessionId: string): Promise<FileExport | null>;
  listWorkspaceFiles(scope: WorkspaceScope, query: string): Promise<WorkspaceListing>;
  /** Watch the working directory while its file browser view is open. null stops watching. Return false if watching cannot start. */
  watchWorkspace(scope: WorkspaceScope | null): Promise<boolean>;
  /** Watch one project file displayed in the file pane. null stops watching. */
  watchFile(target: { folder: string; path: string } | { file: FileTarget } | null): Promise<boolean>;
  listSessionFiles(sessionId: string | null, filter: SessionFileFilter): Promise<SessionFileList>;
  /** Delete up to 500 selected unused copies per batch. */
  removeUnusedFiles(targets: UnusedFileTarget[]): Promise<UnusedCleanup>;
  /** List old history directories left after restore and delete individual entries. Only the main process knows the data directory. */
  listRestoreLeftovers(): Promise<RestoreLeftover[]>;
  removeRestoreLeftover(name: string): Promise<{ bytes: number }>;
  /** Fetch chats with files and their file counts whenever the file scope menu opens. */
  listFileSessions(): Promise<SessionFileCount[]>;
  attachWorkspaceFiles(sessionId: string, paths: string[]): Promise<Snapshot | null>;
  /** List one folder or search names under root in the other-folder view. A local window must have selected root. */
  listFolder(request: { root: string; path?: string; query?: string }): Promise<FolderListing>;
  /** Attach 1–16 regular files under root selected in the other folder view to the chat. */
  attachFolderFiles(sessionId: string, root: string, paths: string[]): Promise<Snapshot | null>;
  restart(): Promise<void>;
  /** sessionId limits changes such as engine events to a single chat. Omission indicates a full update. */
  onChanged(listener: (sessionId?: string, change?: import('./change-stamp').ChangeStamp, scope?: import('./change-stamp').ChangeScope) => void): () => void;
  /** Watched working directory changed. stopped indicates a watcher error. */
  onWorkspaceChanged(listener: (stopped: boolean) => void): () => void;
  /** The watched file at this absolute path may have changed. The UI rereads and compares versions. */
  onFileChanged(listener: (path: string) => void): () => void;
  onBackendError(listener: (message: string, unavailable: boolean, kind?: 'update-updated') => void): () => void;
  /** Navigation from an OS notification click. Queue early events until the UI registers. */
  onOpenTarget(listener: (target: AttentionTarget) => void): () => void;
  /** New attention items while the window is foregrounded, for in-window notifications. */
  onAttention(listener: (event: AttentionEvent) => void): () => void;
  /** Edit menu find command. */
  onFind(listener: (action: FindAction) => void): () => void;
  /** Generate and save diagnostics. Cancellation returns nothing. */
  buildDiagnostics(sections: DiagnosticsSection[]): Promise<Diagnostics>;
  saveDiagnostics(id: string): Promise<FileExport | null>;
  /**
   * Open logs in the file manager. Remote windows prompt for a source when which is absent. 'this' opens device logs.
   * 'host' copies host logs to this device. Local windows ignore which.
   */
  openLogFolder(which?: 'this' | 'host'): Promise<void>;
  /** Copy text verbatim. UI copy buttons use this because the app denies all web permissions. */
  copyText(text: string): Promise<void>;
  /** App menu action to generate diagnostics. */
  onShowDiagnostics(listener: () => void): () => void;
  /** Open imported chat path mapping from the previous app's import results dialog. */
  onShowImportedFolders(listener: () => void): () => void;
  /** Operating system used to reserve window control space when the header occupies the title bar. */
  platform: string;
  /** Shell computer OS. Uses the host value for remote windows and platform otherwise. */
  hostPlatform: string;
  /** Draft saved on another device via a remote or host window. No separate change signal. */
  onDraftChanged(listener: (sessionId: string, draft: Draft) => void): () => void;
  /** Note saved or deleted by another window or web client. Excludes the originating connection. */
  onNotesChanged(listener: (change: NoteChange) => void): () => void;
  /** Board or card changed by another window or web client. Excludes the originating connection. */
  onBoardsChanged(listener: (change: BoardChange) => void): () => void;
  /** App menu commands. Deliver commands received during window creation on registration. */
  onCommand(listener: (command: AppCommand, notKey?: boolean, destination?: 'capture-shortcut') => void): () => void;
  /** Close the window when Close Tab (⌘W) finds nothing to close. Use the window close button's draft save confirmation. */
  closeWindow(): void;
  /** Run main process commands such as backup, diagnostics and quit through menu handlers. No effect on web. */
  runMenuCommand(command: MainCommandId): void;
  /** Quit Lair on this device using the app menu quit confirmation flow. Remote windows quit only the local app. */
  quitApp(): void;
  /** Notify once after rendering the first snapshot for update trial startup health checks. Absent on web. */
  rendererReady?(): void;
  /** Local version, build and installation status even in remote windows. Packaging embeds the build number and development uses dev. */
  appInfo: { version: string; build: string; packaged: boolean };
  /** Expanded pseudo-locale for development checks. True only for non-installed builds launched with LAIR_NEXT_PSEUDO_LOCALE=1. Absent on web. */
  pseudoLocale?: boolean;
  /** Terminal pane I/O communicates directly with the helper process. */
  terminal: TerminalBridge;
  /** Preview browser rendered by this device's desktop app. Absent for web guests. */
  browser?: PreviewBrowserBridge;
  /** Remote connection host settings and guest mode. */
  remote: RemoteBridge;
  /** Updates for this app only. Web is read-only with null status and rejects actions. */
  update: {
    status(): Promise<UpdateStatus | null>;
    check(): Promise<UpdateStatus>;
    download(): Promise<UpdateStatus>;
    cancel(): Promise<UpdateStatus>;
    /** Restart to update. The main process handles confirmation and quit checks. */
    apply(): Promise<void>;
    setAutoCheck(on: boolean): Promise<UpdateStatus>;
    /** Open the downloaded version directory when the update cannot be applied. */
    openFolder(): Promise<void>;
    onStatus(listener: (status: UpdateStatus) => void): () => void;
  };
  /** Device-local app theme independent of host changes. */
  theme: UiThemeBridge;
  /** Device setting for window close behavior. null on Mac and web where no selector appears. */
  closeBehavior: {
    get(): Promise<CloseBehavior | null>;
    set(mode: CloseMode): Promise<CloseBehavior | null>;
  };
  /** Local app window zoom. Web workspaces use browser zoom and omit this. */
  uiZoom?: UiZoomBridge;
}

export type { CloseBehavior, CloseMode, ConvColorDisplay, UiStyle, UiThemeBridge, UiThemePreference, UiThemeState } from './ui-theme-types';

// RemoteBridge and SSH input and result types now live in src/remote/shared.ts.
export type { RemoteConnection, RemoteHostEntry };
/**
 * Host folder selection grants apply only to matching purposes. Folders selected for new chats or relocation
 * are also trusted for project registration, which the UI requests first after selection.
 */
/** Blockers for remote restart and restore. resolve can handle running terminals and unsaved text. */
export type RemoteBlocker = { kind: 'active-work'; count: number } | { kind: 'storage-error'; message: string } | { kind: 'copy-saving' } | { kind: 'send-pending' }
  | { kind: 'busy-terminals'; items: Array<{ terminalId: string; program: string }> }
  | { kind: 'unsaved'; items: Array<{ kind: 'draft' | 'rule-file' | 'common-rules' | 'edit-file' | 'setting'; name: string }> }
  | { kind: 'temporary'; count: number };
/** Only connections with temporary chat visibility may send endTemporary because restarting ends temporary chats. */
export interface RemoteResolve { closeTerminals?: boolean; discardUnsaved?: boolean; endTemporary?: boolean }

export type { PreviewTab, PreviewPick, PreviewConsoleEntry, PreviewCandidates, PreviewBounds, PreviewSurfaceState, PreviewBrowserWindowBridge } from './preview-tab';

export type { RemoteBrowserRect, RemoteBrowserInput, RemoteBrowserRequest, RemoteBrowserPickAt, RemoteBrowserFetched, RemoteBrowserCapture, RemoteBrowserRelay } from './preview-bridge';
/** Adds only attachment handling that returns a snapshot to the preview browser bridge in src/shared/preview-bridge.ts. */
export interface PreviewBrowserBridge extends PreviewBrowserBridgeBase {
  /** Attach an image directly to the chat composer without the clipboard. tabId captures the visible tab and dataUrl supplies a cropped selection. */
  attachImage(sessionId: string, source: { tabId: string; name?: string; rect?: RemoteBrowserRect } | { dataUrl: string; name?: string }): Promise<Snapshot | AttachConfirmed | null>;
}

declare global {
  interface Window { lair: LairBridge }
}
