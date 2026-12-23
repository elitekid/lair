import { createTransferRequests, sweepTransferPackages, transferExtras, transferPaneSetNames, type TransferKind } from './transfer/requests';
import { wire, wireKo, wireLocal, WireError, wireOf, t as wireText, type WireText } from '../shared/i18n/wire';

import { engineEnabledMap, instructionAccounts, isAcpEngine, isRetiredEngine, shownAccounts, visibleEngineIds } from '../logic/engines';
import { uiLanguage, withBatchim, withJosa } from '../shared/i18n/core';
import { asyncReplyDisplay } from '../shared/async-reply';
import { assertNotForkPending, bindThread as bindEngineThread, recordCost as recordEngineCost, withoutUsageTotal } from './engine-thread-binding';
import { localLightRun } from './local-context';
import { SCREEN_ENGINES, type RoleId, type ResolvedPolicy, type WorkerModeId } from '../shared/role-policy';
import { HANDOFF_REASONS, limitEventState, workerLimitReason, workerLimitState, workerLimitTarget } from './worker-limit';
import { resolveWorkerAccount } from './delegation/worker-account';
import { policyProject, startFallbackOrder, selectRoleTarget, targetAccountId, resolveDelegationTarget, spreadRoleTargets, parseDelegateTarget, targetAllowed, targetReadiness, engineListedModel, DEFAULT_ACCOUNT, type PolicyReadiness, type ResolvedTarget } from './role-policy-resolve';
import { buildAiTargets, runningDelegations, shouldRefreshLimits, type AiTargetsAccountInput, type AiTargetsDelegationDeps, type AiTargetsInput, type AiTargetsRequestInput } from './ai-targets';
import { aiTargetEngines, hasDelegableExtraAccount } from './ai-targets-input';
import { activeWorkerModes, screenAvailable, requestRulesBlock } from './delegation/rules-text';
import { delegationSteerTextHandlers, type DelegationSteerTextKind } from './requests/delegation-steer-text';
import { delegationInput, screenRequest, screenToolsReady, applySchema, delegateDescription, delegateSchema, delegationMinutes, remainingMs, requestedInput, taskInputProblem } from './delegation/tool';
import { DELEGATION_TEXT } from './delegation/texts';
import { carryReport, workerTask } from './delegation/contract';
import { followupFields, prepareFollowup, retryLineage, retryReapRefusal, retryUnknownRefusal } from './delegation/followup';
import { WriteRunner, preparedWorker, type DelegationHandoff } from './delegation/write-run';
import { directArguments, directScreen, directSameKey, retryDirectFields, retryTask, selectionFields } from './delegation/direct-request';
import { autoMain, firstToolTracker, keepWorkerOutput, markLaunched, openRun, recordLaunch, retargetDelegation, runForLaunch, settleRun } from './delegation/runs';
import { effectiveCapabilities } from './delegation/capabilities';
import { DeliveryBatches, acceptSteeredDelivery, holdUnconfirmedSteers, recordSteerAttempts, releaseSteers, steerDeliveries, type ReleaseSteerDeps, type SteerBatchDeps, type SteeredDeps } from './delegation/delivery-batch';
import { directUsageOf, usageOf } from './delegation/usage';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type BranchKind, type CheckpointRecord, type BranchInput, type BranchFirst, COMMAND_LONG_SECONDS, ENGINE_IDS, ENGINE_LABELS, LAIR_ORIGIN, TURN_WINDOW, type ElicitationRequest, type ElicitationValue, type AppRequest,
  type ApprovalMode, type EngineAccount, type Approval, type Attachment, type AttachmentScene, type AttentionEvent, type AttentionItem, type QueuedRequest,
  type Compaction, type HandoffPlan, type RestartAsk, type RestartDocument, type Draft, type EngineId, type EngineInfo, type FileExport, type Handoff, type FileInfo, type FilePreview, type FileTarget, type FirstRunState, type RecordsBackup, type ThumbnailSource, type AppRequestResult, type ChatFolderProjectsInspection, type ReceiptTarget, type RequestReceiptView, type TrustedHostContext,
  type Delegation, type EngineThread, type LairImportPreview, type LairImportResult, type ResultFile, type Project, type ChangesResult, type GithubAction, type GithubVerifyItem, type GithubPrRecord, type GithubChecksSummary, type WorktreeView, type ProjectFilesResult, type Session, type SessionFileCount, type SessionFileItem, type SessionFileList, type SessionFolder, type FolderPlace, type WorkspaceState, type SessionState, type SessionSummary, type Snapshot, type Turn, type TurnStatus,
  type DelegateTargetInput, type EngineModel, type UnusedCleanup, type WorkspaceListing, type WorktreePrepResult, type WorktreeRecord, type BranchResult, type BaseChanges, type BaseChangeEntry, type BaseFileView, type WorktreeMergePreview, type WorktreeCleanPreview, type WorktreeMergeResult, type CopyApplyPreview, type CopyCleanPreview, type CopyChangeResult, type FolderStatus, WRITE_TIMEOUT_MAX, WRITE_OPS_MAX, type DelegationApplyOp, type DelegationApplyPreview, type DelegationAttempt, type DelegationChangeResult, type DelegationWrite } from '../shared/contracts';
import { createDataRetention } from './data-retention';
import { applyPlan, expireDelegationUndo, attemptAccount, attemptLive, containedConflicts, judgeAttempt, liveAttempts, mainApplyOutcome, verifiedMainDetail, previewOf as applyPreviewOf, killStale, mergeConflicts, applyProblem, reconcileInterrupted, delegationProtectedCheckpoints, removePlace, runChange, safeParts, undoPlan, undoSources, workerGone, writeWaitingPick, CHANGE_REFUSED, type ChangeRefusal } from './delegation-write';
import { backendStatus, type BackendStatus } from './close-status';
import { browserTargetOf } from './browser-target';
import { createBrowserExchange, type BrowserWait } from './browser-exchange';
import { buildSessionBrief, type SessionBrief } from './requests/history';
import { sessionSummary, sortedSessions, snapshotRows } from './session-summary';
import { remoteRowTail } from './session-preview';
import { waitingKind } from './pending-approval';
import { AttentionCounts, attentionEvent, attentionOf, quietAutoResults } from './attention';
import { cliHandlers, type CliDeps, type CliKind } from './requests/cli';
import { engineImportHandlers, type EngineImportDeps, type EngineImportKind } from './requests/engine-import';
import { createImportSummaryRequests, createWorkRuns, createWorkScans, engineInstalled, importSummaryHandlers, migrateHandlers, type ImportSummaryDeps, type ImportSummaryKind, type MigrateKind, type WorkRunDeps, type WorkRuns, type WorkScans } from './requests/migrate';
import { BackupJob, createRecordsBackup, upgradeBackupFolder, upgradeBackupName } from './backup';
import { settleBackup } from './backup-settle';
import { BoardService } from './boards';
import { stampAnswered } from './approval-answer';
import { copyApprovalTurn, respondApproval, type ApprovalRespondDeps } from './approval-respond';
import { adoptableOrigin, claimOrigin, enqueueSteer, markSteerStart, releaseClaim, restoreSteer, steerableOrigin, type SteerChain, type SteerStep } from './steer-steps';
import { createNoteRequests, noteHandlers } from './requests/notes';
import { createBoardRequests, boardHandlers } from './requests/boards';
import { inAppRequests, type AppRequestHandlers, type DomainRequest } from './requests/types';
import { createSkillRequests, skillHandlers, type SkillKind } from './requests/skills';
import { accountUseCounts, engineModels, engineViews } from './engine-views';
import { forRemote, phoneEngines, withoutHiddenRuleSources, withoutSandboxCommands } from './remote-result';
import { sortAttention } from './attention-order';
import { checkingEngineInfo, createEngineRequests, engineHandlers, type EngineKind } from './requests/engines';
import { MAINTENANCE_TEXT, RUNNING, latestEnded, StorageFault, firstLine, cutTitle, message, identifier, assertTurnsRequest, TEMPORARY_UNAVAILABLE, refuseBusyRetrySave } from './requests/common';
import { createScheduleRequests, scheduleHandlers, type ScheduleKind } from './requests/schedules';
import { createMcpRequests, mcpHandlers, type McpKind } from './requests/mcp';
import { createRuleRequests, ruleHandlers, type RuleRequests } from './requests/rules';
import { createBrowserOrigins, type BrowserOrigins } from './browser-origins';
import { createBrowserCowork, pushBrowserStep, safeStepUrl, type BrowserCowork } from './browser-cowork';
import { browserToolCallInner, type BrowserToolCallDeps } from './browser-tool-call';
import { createBranchRequest, type BranchCreateDeps } from './branch-create';
import { browserOriginHandlers, type BrowserOriginsKind } from './requests/browser-origins';
import { commandAllowHandlers, createCommandAllowRequests, type CommandAllowKind } from './requests/command-allows';
import { createProjectFolderRequests, projectFolderHandlers, type ProjectFolderKind } from './requests/project-folders';
import { createProjectRelocateRequests, projectRelocateHandlers, type ProjectRelocateDeps, type ProjectRelocateKind } from './requests/project-relocate';
import { createRelocateCommit, type RelocateCommit } from './project-relocate/commit';
import { relocateCommitStoreDeps, relocateStoreReads } from './project-relocate/store-reads';
import { createWatchSuspends } from './project-relocate/watch-suspend';
import { addProject, ensureProject, newProject, outsideProjectOf, projectName, removeProject, removeProjectRecord, type ProjectDeps } from './requests/projects';
import { pinRunFolders } from './project-folders';
import { clearApprovalOverrides, createSessionApprovalRequests, sessionApprovalHandlers, type SessionApprovalKind } from './requests/session-approval';
import { autoCompactHandlers, createAutoCompactRequests, type AutoCompactLayerKind } from './requests/auto-compact';
import { createRecoverySettingsRequests, recoveryPlanKey, recoverySettingsHandlers, recoveryWithNote, type RecoverySettingsKind } from './requests/recovery-settings';
import { addSessionLayerFields } from './session-view-layers';
import { setSessionDisplay } from './requests/session-display';
import { keepSpeed, setSessionEffort, setSessionModel, setSessionSpeed, speedsOf, supportedEffort, type SessionModelDeps } from './requests/session-model';
import { createSessionParentRequests } from './requests/session-parent';
import { createMultiSendRequests, type MultiSendRequests } from './requests/multi-send';
import { findUpload, selectedAttachments } from './attachment-pick';
import { importAttachmentFiles, type AttachmentImportDeps } from './attachment-import';
import { BudgetWiring, budgetUnitOf } from './budget-wiring';
import { waitingForOf, holdAdminPaths, holdWaiting, wakeFolderWaiters, waitForFolder, type FolderWaitDeps, type FolderWakeDeps, type FolderWakeState, type WriteHold } from './folder-wait';
import type { BudgetRef } from '../shared/request-budget';
import type { RecoveryStart, TurnStartSpec } from './turn-start-types';
import { autoContinueStillHolds, startAutoContinue, type AutoContinueDeps } from './auto-continue';
import { decideRecovery as decideRecoveryTable, recoveryAllowed, recoveryChainOf as recoveryChainFor, recoveryIdle, recoveryKey, recoveryTurnSpec } from './recovery-turn';
import { attachmentRoot, createWorkFileWriter, fileInfo as fileInfoOf, fileTarget, previewFile as previewFileOf, resolvedTarget, thumbnailSource as thumbnailSourceOf, noWorkspaceError, type FileTargetDeps } from './file-targets';
import { createCommonMemoryRequests, commonMemoryHandlers, type CommonMemoryRequests } from './requests/common-memory';
import { createMemoryContext, type MemoryContext } from './memory-context';
import { createSessionRemovalCleanup } from './session-removal-cleanup';
import { createSearchRequests, type SearchRequests } from './requests/search';
import { createExportRequests, exportHandlers, type ExportRequests } from './requests/exports';
import { delegationBase, createOutputResolver, saveRootScope } from './output-folder';
import { fileItemKey } from './file-item-key';
import { createAppSettingRequests, createScheduleStartOptions, appSettingHandlers, appSettingViews, createSettingsCompareRequests, settingsCompareHandlers, type AppSettingKind, type AppSettingRequests, type SettingsCompareKind } from './requests/app-settings';
import { favoriteCardState, fileFavoriteHandlers, type FileFavoriteKind } from './requests/file-favorites';
import { conversationTagHandlers, createConversationTagRequests, type ConversationTagKind } from './requests/conversation-tags';
import { createPaneSetRequests, paneSetHandlers, type PaneSetKind } from './requests/pane-sets';
import { importedFolderName } from './imported-folder-name';
import { createReplySummaryRequests, replySummaryHandlers, type ReplySummaryKind } from './requests/reply-summary';
import { createProjectGroupRequests, projectGroupHandlers, type ProjectGroupKind } from './requests/project-groups';
import { attachmentClipHandlers, createAttachmentClipRequests, type AttachmentClipKind } from './requests/attachment-clips';
import { appendPendingAttachments, commitComposerAttachments, commitPendingAttachments as commitPending, pruneExcludedScenes, type PendingAttachmentDeps } from './pending-attachments';
import { accountHandlers, accountRemovingError, createAccountRequests, type AccountKind, type AccountRequests } from './requests/accounts';
import { systemResourcesHandlers, type SystemResourcesKind } from './requests/system-resources';
import { withRunOwner } from './system-resources/owners';
import { accountStatusHandlers, createAccountStatus, watchProviderKeys, type AccountStatus, type AccountStatusKind } from './requests/account-status';
import { accountAuthHandlers, createAccountAuth, type AccountAuth, type AccountAuthKind } from './requests/account-auth';
import { createLocalProviderRequests, localProviderHandlers, type LocalProviderKind, type LocalProviderRequests } from './requests/local-providers';
import { createDelegationPolicy, delegationPolicyHandlers, type DelegationPolicy, type DelegationPolicyKind } from './requests/delegation-policy';
import { createSettingsHelper, settingsHelperHandlers, type SettingsHelper, type SettingsHelperKind } from './requests/settings-helper';
import { inspectImportedFolders, mapImportedFolders, type ImportedFoldersDeps } from './imported-folders';
import { applyScheduledRelocation, dispatchedTurn, relocateSessionTo, sessionRelocatable, type SessionRelocationDeps } from './session-relocation';
import { convertLairSession, finishLairAttachments, lairAttachmentPlan, prepareLairImport } from './lair-import';
import { webRefusalError, webRefusalKind } from './web-refusal';
import { heldNotice, wireReason } from './wire-reason';
import { createChatFolders } from './chat-folder';
import { PATH_MAX } from './input-limits';
import { PROVIDER_MISSING_MODEL_MESSAGE, PROVIDER_MISSING_MODEL_PICK_WIRE, PROVIDER_SERVER_MESSAGE, PROVIDER_SERVER_WIRE, PROVIDER_TERMINAL_MESSAGE, PROVIDER_TERMINAL_WIRE, providerLinkOf,
  providerModelIds, selectedLocalModel, redactProviderKeys, redactProviderKeysDeep, registerRedactedValue, FrozenProviders } from './provider-accounts';
import type { McpOAuthOpenMessage, McpSecretKeysMessage, McpSecretStoredMessage, McpSecretStoreMessage, ProviderAccountsMessage, ProviderKeyStoreMessage, SentFrom } from '../shared/contracts';
import { deleteBlocker } from './session-delete-block';
import { createSessionDeletion, UNDO_DELETE_MS, type RemovedSession } from './session-delete';
import { removeSessionFolder, type SessionFolderRemoveDeps } from './session-folder-remove';
import { reorderSessionFolders, sortedFolders } from './session-folder-order';
import { batchSessionChanges } from './requests/session-edits';
import { moveSession, type SessionMoveDeps } from './session-moves';
import { claudeSkillOverrides, codexSkillsOffArgs, setSkillsOff } from './skills-off';
import { ATTACH_LIMIT_TEXT, ATTACH_LIMIT_WIRE, ATTACHMENTS_PER_REQUEST, ENDING_TEXT, ENDING_WIRE, sessionRunOf, type SessionRunBlock } from './session-run';
import { askWithFreshNotices, restartBlockerDetails, restartBlockersOf, restartNoticeLines, saveRestartAsk, settleRestartNotices } from './restart-blockers';
import { compactedAlready, contextReading, restartAfterCompaction, restartAtCap, startGuardedRestart, type CapRestartDeps } from './context-cap';
import { cancelAskForSteer, restartDescription, restartSchema, RESTART_ASK_DOCUMENT_LIMIT, RESTART_CHAIN_LIMIT, RESTART_NEW_WORK_REQUESTS, RESTART_NEW_WORK_TOKENS, RESTART_NEXT_INVALID, restartLengthOf, restartNextOk, restartUserInput } from './restart-tool';
import { SentContexts, withoutSentContext, type ContextBlocks } from './sent-context';
import { releaseNotesView } from './release-notes-state';
import { carryLiveRecords, heldResult, resultCopy } from './retry-save';
import { concurrentNoticeOf } from './concurrent-notice';
import { isNoFolderPath, noFolderCanonical, noFolderPath, prepareNoFolder, removeNoFolder, setupNoFolder } from './no-folder';
import { writeKeyOrExplain } from './write-key';
import { currentDelegation, judgeSendBeforeRun, liveCrossEdits, mentionedFiles, mergeCrossEdits, mergeResultFile, mergeResultFiles, noteCrossEdits, noteCompacted, receivedRequest, stampDispatched } from './run-record';
import { afterSendCancel, cancelSent, completeSendCancel, markSteerCancelled, markSteerCut, withdrawStopped, type AfterSendCancelDeps, type SendCancelDeps, type WithdrawDeps } from './send-cancel';
import { cancelDelegationApprovals, cancelPreparingSend, cancelSessionDelegationApprovals, expirePendingApprovals, sendCancelledError, stopDelegationRun, type DelegationApprovalEntry, type SendMark } from './run-stop';
import { cancelRecoveryIn, holdForRecovery, queueHoldAfter, queuedOnlyAfterEnd, queuedTurnSpec, releaseHoldText, settleTurnFailure, setProgress, stoppedHold, takeQueueBatch, turnEndNotice, waitingSendRefusal, withNoteBlocks } from './run-end';
import { markRunStep } from './run-steps';
import { archiveDelegations, archivedTask, delegationReplyPath, keepDelegationIds, readDelegationBody, runningTurnIdSet, viewDelegation, type DelegationTextTable } from './delegation-texts';
import { attachActivity, createDelegationActivity } from './delegation-activity';
import { appActionToolsOn, canReadMoreOn, childQuiet, clearsOnSteer, changeQueuedItem, composeDelivery, inFlightDelivery, queueDelivery, quietStart, readTurnPart, resumeQueuedAsAi, undelivered, type DeliveryDeps } from './delivery-queue';
import { ChildIndex, IndexedSessions, checkReport, childrenOf, childWait, deliveryStart, dropResults, recoverAtBoot, releaseChildren, syncChildPane, syncTerminalMove, runningLimitOf, type SubSessionDeps } from './sub-sessions';
import { bodylessParts } from './session-view';
import { pickRecords, recordsOfTurns, slimCompactions, slimDelegations, type DelegationViewLookups } from './session-record-view';
import type { RecordScopeRequest, SessionTurnsWithRecords } from '../shared/turn-diff';
import { FIRST_ATTEMPT } from '../shared/delegation-types';
import { markUnknown, processExists, readCommandResult, recordCommandEndError, recordOutputFileError, recoverDelegationsAtBoot, resumeWriteReviews, restoreCommandEnd, type UnknownReasonKey } from './delegation-restore';
import { makeSlug, readMcpServers } from './mcp-registry';
import { initEnginePaths } from './engine-paths';
import { logLine, logTargetSwitch } from './app-log';
import { postponeRecovery, RecoveryBusyError, RECOVERY_BUSY_MS, RECOVERY_REBOOT_MS, recoveryBusyChat } from './recovery-postpone';
import { COMMAND_DEFAULT_MINUTES, OUTPUT_FOLDER, SETUP_MINUTES, SETUP_TAIL_LINES, UNKNOWN_RECHECK_MS, UNKNOWN_RESULT_WATCH_MS } from './delegation/limits';
import { RECOVERY_UNDECIDED_MS, recoveryShouldWait, settleScheduleSend } from './schedule-limit-gate';
import { ACTIVITY_LIMIT, EngineFailure, TURN_ONLY_ENGINE_EVENTS, ThreadLostError, WorkerTimeoutError, type AppTool, type WorkerResult, type ApprovalDecision, type CodingEngine, type ElicitationDecision, type EngineApproval, type EngineElicitation, type AccountRef, type EngineEvent, type EngineWebEvent, type EngineQuestion, type EngineResult, type QuestionDecision, type SteerOutcome, type SteerRequest, type SummarizeResult } from './engine-contract';
import { buildHandoff, cleanSummary, dropImported, emptySummaryError, failedFields, HandoffTooLargeError, restartSummaryRoutes, immediateRestartRecord, importedSourceOf, queueRestartNext, restartDocumentsFit, restartPointOf, stoppedSummaryError, summaryInput, summaryPrompt, summaryScope, summarySourceOf, withImportedSkipped } from './handoff';
import { summaryPlanOf, type SummaryPlanDeps } from './summary-plan';
import { recoveryCreditReady, recoveryStep, planAccountContinue, readLimitsCapped, recoveryResetAt, type RecoveryLimitDeps } from './recovery-account';
import { fromScheduleRun } from './schedule-credit-stop';
import { accountHome, validAccountId } from './accounts';
import {
  beginCodexAccountProcessesStopping, CODEX_ACCOUNT_STRIPPED_ENV, hostCodexHome, prepareCodexAccount, releaseCodexAccountProcesses,
} from './codex-home';
import { splitReply } from '../logic/reply-blocks';
import { displayText, turnDisplay } from '../logic/narration';
import { previousAnswerLanguage } from '../logic/answer-language';
import { delegationStatusLabels } from '../shared/delivery-text';
import type { RemoteMeta, RemoteOpen, RemoteRow, RemoteRows } from '../remote/shared';
import { readRemoteOpen, readRemoteRows, type RemoteRowsDeps } from './remote-rows';
import { ANSWER_LANGUAGE_NAMES, answerLanguageLine, engineText, ENGINE_TEXT, instructionLanguageOf, resolveAnswerLanguage, screenLanguage, type AnswerLanguageSetting,
  type AppliedAnswerLanguage, type EngineLanguage, type InstructionLanguage } from '../shared/engine-text';
export { closeStageBudgetMs } from './close-stage-budget';
import { appInstructionsInfo, narrationDelivered } from './app-rules-delivery';
import { conversationLanguages } from './conversation-language';
import { approvalWithSender, stampSenderApproval } from './sender-approval';
import { createSessionHost } from './app-action-create-host';
import { LIMIT_ACCOUNT_SWITCH } from './app-action-descriptions';
import { actionTargetNames, aiCallScope, AppActionRunner, holdExempt, leanResultOf, leanScope, readAppActionMergeBasis, resolveSessionRef, recordAppActionActivity, type AppActionMergeBasis } from './app-actions';
import { readAppActionProjectBasis } from './app-action-project-basis';
import { afterTurnProjectRelocation } from './project-relocate/deferred';
import { isViewRequestKind } from './app-action-view-request';
import type { AppActionBridgeMessage } from '../shared/app-action-wire';
import { originLabel } from './engine-names';
import { addStallNotice, upsertTurnActivity } from './turn-notices';
import { createStalledCommands } from './stalled-commands';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { branchExtraHead } from './engine-input';
import { applyTurnDelivery, clearBranchSource, incomingRequestSource, queuedDeliveriesForStart } from './request-source';
import { createEngineKeepalive } from './engine-keepalive';
import { fitTurnImages, noteSteerImages, type ImageFit } from './engine-image-fit';
import { skipsOcr } from './engine-images';
import { sourceBudget } from './source-budget';
import { prepareEngineRun, priorAttachmentsFor, runEngine, settleEngineRun, sheetAttachments, type EngineRunDeps, type PreparedEngineRun } from './engine-run';
import { fileKind, matchesFileName } from '../shared/file-types';
import { createChangeStamps } from './change-stamps';
import { remoteMetaSettings } from './remote-meta-settings';
import { findRequestIds } from './find-requests';
import { decisionLimit, refreshDecisionLogin } from './process-decision-state';
import { adoptUserConsent, createDecisionCommit, createSettingsCommit } from './settings-commit';
import { dispatchAttachmentSource, findDispatchAttachment, receiptHasLegacyNullAttachmentSha } from './receipt-dispatch';
import { MAX_FOLDER_ROOT_HISTORY, SessionStore, STORE_VERSION, storableActivity, storableChanges, recoverySettingsOf, type AppSettings, type FirstRunRecord, type KeptFiles, type ReceiptAccept, type StoredReceipt } from './store';
import { checkFolderRoot, createRealFolder as createRealFolderUnder, delegationFolder, folderLock, pathWithinProject, sessionPathWithin, SnapshotPathChecks, type PathChecks, validateWorkspace, within } from './workspace';
import { placeFolder as placeFolderOf, projectFolder as projectFolderOf, type PlaceDeps } from './folder-placement';
import { firstRunOpen, firstRunRoute } from './first-run-route';
import { resolved } from './broad-scope';
import { ENGINE_UPDATE_HOLD, PREP_HOLD } from './admin-holds';
import { createSessionCreator } from './session-create';
import { delegationAccountReadiness, policyAccounts, scheduleOriginOf, scheduledSessionCreator } from './delegation/account-readiness';
import { decisionAccountSource, assertEngineLoginAvailable, engineLoginBlock, pickSendStart, receiptAccountKept, receiptHashSession, type LoginSubject, type StartAccountDeps } from './start-account';
import { chatFolderProjectCandidates } from './chat-folder-projects';
import { FileAccess, checkGeneratedImage, unusedFailure, writeNewCopy } from './files';
import { checkSessionFileItems, placeFileItems } from './session-file-checks';
import { TempArea } from './temp-area';
import { ARCHIVE_FILES, DocumentsClient } from './documents';
import { extractorVersionFor } from '../documents/versions';
import { DOC_LIMITS, type DocOwner, type DocStatus } from '../documents/types';
import { ACTIVITY_DETAIL_LIMITS, applySourceSummary, buildSourceBundle, SourceAborted, SOURCES_TITLE, type SourceBundle, type SourceBundleDeps } from './source-bundle';
import { hashFile, projectSourceViews, recordProjectRead, type DocRead, type ProjectReadRecordDeps, type ProjectSourceViewsDeps } from './project-source-state';
import { findCitations, uniqueCitations } from '../shared/evidence';
import { docStateView, normalizeEvidence, pickExcerpt, sentenceBefore } from './evidence';
import { chatRefPlain, hasChatRef, parseChatRefs } from '../shared/chat-ref';
import { sessionImages } from './session-images';
import { CHAT_REF_BUDGET, CHAT_REF_EACH, CHAT_REF_INTRO, CHAT_REF_LIMIT, slimChatRefs } from './chat-ref-slim';
import type { ChatRefRecord, PreparedChangeItem, PreparedChangeResult } from '../shared/contracts';
import { copiedTurn, threadSlot } from '../logic/records';
import type { PendingRecovery, RecoveryEnd, RecoveryPatch, RecoverySettings, RecoveryTarget, TurnRecovery } from '../shared/contracts';
import { collectWebRecords, extractAnswerUrls, fitWebEvidence, judgeCitations, type WebEngineEvent } from '../shared/web-sources';
import type { SessionWebPolicy, UpdateStatus, Usage, WebEvidence, WebSiteControl } from '../shared/contracts';
import { validElicitation, validQuestions } from './approval-shapes';
import type { ScheduleInput, TurnMemoryDelivery } from '../shared/contracts';
import { HIDDEN_HOLDER_TITLE, assertTemporaryAllowed, tempHiddenScope } from './temporary-refusals';
import { skipText } from './schedules';
import { autoApproves, effectiveApproval } from './session-approval';
import { TERMINATE_CAP_MS } from './schedule-precheck';
import { checkElicitationContent, checkElicitationResponse, sameElicitationContent } from '../logic/elicitation';
import { EVIDENCE_LIMITS, PROJECT_SOURCE_LIMIT, type Activity, type DocLocView, type DocStateView, type DocTarget, type DocumentView, type EvidenceCite,
  type EvidenceOpen, type EvidenceSource, type ProjectSourceHealth, type ProjectSourceList, type ProjectSourceView, type SnapshotDocuments } from '../shared/contracts';
import type { ProjectSourceRecord } from './store';
import { samePath, withinPath } from './path-compare';
import { createApprovalRoute } from './approval-route';
import { checkDelegationCommandApproval } from './delegation-command-approval';
import { createProjectSourceAdd, sourceHandlers } from './project-sources';
import { browserRecordFile, browserRecordTurn } from './browser-record';
import { listWorkspace } from './workspace-files';
import { listFolderRequest, locatePath, type FolderRequestDeps } from './folder-requests';
import { FolderStatusCache, writeTargetKey } from './folder-status';
import { isChangesPanelRead, GitChanges, NAME_STATUS_KIND, gitRun } from './git-changes';
import { checkGitHost, ghAccountOp, ghLink, gitInstall, readGitSettings, readSshKey, setGitAuthor } from './git-settings';
import { handleHistory, isHistoryAction } from './git-history';
import { listFileVersions, readFileVersion, readFileVersionImage, readVersionBytes, type FileVersionDeps } from './file-versions';
import { createPr, githubPushed, isCreatingPrIn, isCreatingPrWithin, isReadingWithin, linkIssue, markChecksSeen, readCheckLog, readGithub, readIssue, readIssues, readPrDraft, readPrReviews, startGithubWatch, stopGithubWatch, type GithubHooks, type PrDraftDeps } from './github';
import { CheckpointVault } from './checkpoints';
import { checkpointTurn, protectedTurnCheckpoints, CONCURRENT_LIMIT, type ConcurrentHold } from './checkpoint-turn';
import type { BrowserPrepareJob } from './browser-upload';
import { BROWSER_DOWNLOADS_FOLDER, captureListed, pruneDownloads, readCapture } from './browser-tools';
import { createBrowserEvidenceLive } from './browser-evidence-live';
import { createEffectIntent } from './automation/effect-gate';
import { finishBrowserCall, type BrowserCallReply } from './browser-call-result';
import { createBrowserAppTools } from './browser-run';
import { type BrowserAction, type BrowserCall, type BrowserCancel, type BrowserForget, type BrowserResult } from '../shared/preview-agent';
import { compareDiffBase, excludedAt, RestoreService } from './file-restore';
import { baseChanges, baseFile, checkBranchName, copyNotice, copyNoticeWire, createBranch, gitCommonDir, gitHead, gitHeadState, gitScopeTop, hasGitCommit, headOid, reproduceStartState, includePreview, listBranches, listGitWorktrees, prepareNotes, readSetupLog, renameBranch, startStateNote, switchBranch, trackedDirty, uncommittedFingerprint, withError, withoutError, Worktrees, worktreeEnv, worktreeNotice, worktreeNoticeWire, type SetupRefusal } from './worktrees';
import type { StartNote } from '../shared/worktree-types';
import { ProjectFiles } from './project-files';
import { appActionChange } from './app-action-change';
import { applyHookEvent, claudeHookSettings, cliSessionSaved, codexNotifyArgs, EVENTS_ENV, findCodexSession, parseHookEvent, TerminalEvents, type HookEvent } from './engine-terminal';
import { claudeEnvironment, findClaudeBinary } from './claude-engine';
import { detailNotSentError, engineBlockedError, engineGateError } from './engine-blocked';
import { engineRunCount } from './engine-active-count';
import { installingError, assertEngineFree, assertEngineOpenable, engineChildCounts, engineInstallJob, engineInstallOnlyJob, engineUpdateRunning, holdEngineTerminal, installingMessage, releaseEngineTerminal, terminalLive } from './engine-children';
import { engineHasLeftoverInstall, runInstallShutdown } from './engine-install';
import { locateAgy } from './engine-locate';
import { prepareAgyTerminal } from './agy-home';
import { findGrokBinary } from './grok-engine';
import { grokHomesFor, prepareGrokHome } from './grok-home';
import { waitUntil } from './wait-until';
import { OUTPUT_TAIL_CHARS, runCommand, type CommandOutcome, type CommandRun } from './command-run';
import { captureStartId } from './process-tree';
import { configureShellScripts } from './shell-delegation-check';
import { startCommandRequest, type CommandStartDeps } from './command-start';
import { prepareShellDelegationGuard } from './shell-delegation-guard';
import { childEnvironment as codexEnvironment, findCodex } from './codex-engine';
import type { EngineLaunch } from '../shared/terminal-protocol';
import { readAppRequest, refuseSearchName, RESTART_DOCUMENT_LIMIT, SEARCH_NAME_MAX, type RequestInputContext } from './inputs/app-request';
import { changesAction } from './inputs/changes';
import { projectFilesAction } from './inputs/project-files';
import { copyKey, sessionFileFilter, unusedTargets } from './inputs/session-files';

const TEMPORARY_LOCAL_ONLY = '임시 대화는 이 컴퓨터의 Lair 창에서만 다룰 수 있어.';
/** Release the maintenance lease automatically if polling stops for this long. */
const MAINTENANCE_LEASE_MS = 60_000;
/** branchBlocked verbs. Each has a wireWork.blocked.{admin,running,runningUntitled}.<verb> key. Korean stems precede the negative ending. */
const BRANCH_VERB_KO = { change: '바꾸지', apply: '적용하지', undo: '되돌리지', merge: '합치지', clean: '정리하지', syncBase: '기준을 받지', recheck: '다시 확인하지', copyApply: '반영하지' } as const;
type BranchVerb = keyof typeof BRANCH_VERB_KO;
/** Pair each original Korean message with its key. */
interface BranchBlocked { text: string; i18n: WireText }

const MAX_PROJECTS = 100;
/** Default name for new folders under the user's home directory. */
const DEFAULT_ROOT_NAME = 'LairWork';


/** Attention message when a verification delegation awaits command approval after the original request ends. */
const DELEGATION_APPROVAL_TEXT = '실제 확인 위임이 명령 승인을 기다립니다';

/** Production folders (ID to normalized name and display order), membership (original session to folder ID), and favorites (original session IDs). */
/** Active task counts by type for maintenance queries. */
export interface MaintenanceCounts { running: number; preparing: number; exporting: number; delegations: number; terminals: number; installs: number; setups: number; logins: number; checks: number; queued: number }

interface LairOrganization { folders: Map<string, { name: string; rank: number }>; membership: Map<string, string>; favorites: Set<string> }

// We cannot confirm nonacceptance while a send is already being prepared.
/** Shape of a direct delegation record (Delegation.direct). */
type DirectInfo = NonNullable<Delegation['direct']>;
export class SendReceiptPendingError extends Error {}
/** Unsuccessful terminal outcomes that allow a follow-up to replace the first request. */

const RETRYABLE = new Set<TurnStatus | 'missing'>(['failed', 'interrupted', 'unknown', 'missing']);
/** Executable status applies to all accounts for that engine and takes precedence over the default additional account's status for new sessions. */
const ENGINE_WIDE = new Set<EngineInfo['state']>(['checking', 'missing', 'unsupported-version']);
/**
 * The runtime notifies the main process of attention events. os enables OS notifications and count sets the Dock badge.
 * Only remote phone notifications use terminal-state changes (awaiting approval, turn complete, or finished).
 */
export type AttentionMessage = { kind: 'attention'; event: AttentionEvent; os: boolean } | { kind: 'attention-count'; count: number; /** Remote count excluding temporary sessions. */ remoteCount: number; /** Remote count including temporary sessions but excluding schedules, for connections allowed to view temporary sessions. */ tempCount?: number }
  | { kind: 'terminal-state'; sessionId: string; title: string; before: string | null; after: string };

/** Follow-up delivery stage for one request. seq preserves the original send order. */
/** Claim ID for an engine terminal run. */
const terminalHoldId = (sessionId: string, run: number): string => `terminal:${sessionId}:${run}`;

interface ActiveRun {
  controller: AbortController;
  done: Promise<void>;
  turnId: string;
  attemptId: string;
  /** Follow-up channel received after the engine assigned a run ID. */
  steer?: (request: SteerRequest) => Promise<SteerOutcome>;
  /** Stop inserting follow-ups once this run rejects an insertion. */
  steerClosed?: boolean;
  /** Fixed when passing tools to the engine. Whether this request received the continuation reader determines whether to truncate follow-up results. */
  canReadMore?: boolean;
  /** In-memory image routing decision for this run. Images sent to the engine bypass the OCR wait. */
  imageFit?: ImageFit;
  /** Compaction record ID if compaction holds the slot. There is no request, so turnId and attemptId are empty. */
  compactionId?: string;
  /** 'user' only for explicit user stops. Absent on shutdown, failure, or internal cleanup. */
  stopReason?: 'user' | 'budget';
  /** True only for ordinary direct requests. A stop before engine delivery can return the text to the composer. */
  withdrawable?: boolean;
  /** Pending send cancellation (memory only). Finalization calls completeSendCancel after saving the result. */
  cancelSent?: { turnId: string; steerId?: string };
}

type SendRequest = Extract<AppRequest, { kind: 'send' }>;
type RepeatTurnRequest = Extract<AppRequest, { kind: 'repeat-turn' }>;
type CompactRequest = Extract<AppRequest, { kind: 'compact' }>;
type SummarizeRequest = Extract<AppRequest, { kind: 'summarize-handoff' }>;
type RestartRequest = Extract<AppRequest, { kind: 'restart-session' }>;
/** Engine, model, instructions, and coverage for one summary. */
type SummaryJob = { engine: EngineId; account?: string; model: string; prompt: string; coversTurnId: string; threadId?: string; inputTurns?: number; skippedTurns?: number; importedSummary?: true };
type Target = { engine: EngineId; account?: EngineAccount; problem?: string; problemI18n?: WireText };
type QueueRequest = Extract<AppRequest, { kind: 'queue-edit' | 'queue-cancel' | 'queue-resume' | 'queue-clear' }>;
type QueueSendRequest = Extract<AppRequest, { kind: 'queue-send' }>;

export class SessionService {
  private readonly languages = conversationLanguages({ screen: () => this.newChatLanguage(), directory: () => this.store.directory, answerFor: (session, text) => this.answerLanguageFor(session, text, false) });
  /** Arrow functions read both input validation states at use time. */
  private readonly requestInput: RequestInputContext = {
    visibleEngineIds: () => visibleEngineIds(this.engineInfo, undefined, engineEnabledMap(this.settings.engineEnabled)),
    engineEnabled: () => engineEnabledMap(this.settings.engineEnabled),
    textLanguageOf: id => this.languages.textLanguageOf(this.sessions.get(id)) };
  private readonly sessions: IndexedSessions;
  private readonly deleteSession: ReturnType<typeof createSessionDeletion>;
  private readonly paneSetRequests = createPaneSetRequests({ terminalLive, tables: () => this.store.paneSets, deleted: id => this.store.wasRemoved(id), changed: () => this.changed(undefined, undefined, 'pane-sets'), session: id => this.sessions.get(id), running: id => this.subSessionDeps.isRunning(id), childLinks: parent => this.sessions.childLinks(parent) });
  /** Attachment copies retained from deleted sessions. Only the unused files view can open them. */
  private readonly kept: Map<string, KeptFiles>;
  /** In-memory per-session file event sequence. Editing the same path again changes the file browser fingerprint even if the record stays unchanged. */
  private readonly fileEventSeq = new Map<string, number>();
  /** Original production Lair IDs of deleted imports. Skip them on reimport. */
  private readonly removedImports: Set<string>;
  /** Last deleted session and restoration data. Undo expires on timeout or the next deletion. */
  private undoable: RemovedSession | null = null;
  /** Session cleanup and deferred deletion of delegated command output (session-removal-cleanup.ts). */
  readonly removalCleanup = createSessionRemovalCleanup({
    hasSession: id => this.sessions.has(id),
    sessions: () => this.sessions.values(),
    undoable: () => this.undoable,
    directory: () => this.store.directory,
    outputFolder: OUTPUT_FOLDER,
    undoDeleteMs: UNDO_DELETE_MS,
    releaseChildren: id => releaseChildren(id, this.subSessionDeps),
    wakeFolderWaiters: () => wakeFolderWaiters(this.folderWakeDeps),
    forgetBrowser: ids => this.forgetBrowser(ids, [], []),
    removeDelegationTexts: id => this.store.removeDelegationTexts(id),
    purgeSessionMemory: id => this.memoryContext.purgeSessionMemory(id)
  });
  /** Sessions whose undo slot was cleared when unused file cleanup deleted attachment copies. */
  private undoLost: string | null = null;
  /** Unused copy cleanup in progress. Only one may run at a time. */
  private cleaning = false;
  readonly folders: Map<string, SessionFolder>;
  /** Whether the suggested workspace is the built-in LairWork under the home directory. False for explicit arguments or saved paths. */
  private readonly suggestedByDefault: boolean;
  /** Installation location determined by the main process (Mac .app bundle or Windows executable directory). Empty in development. */
  private readonly installDirectory = process.env.LAIR_NEXT_INSTALL_DIR ?? '';
  /** Registered projects. */
  private readonly projects: Map<string, Project>;
  /** Worktree management records and creation. */
  private readonly worktrees: Worktrees;
  /** Track missing project and session workspaces and their branches. Notify the UI when HEAD changes. */
  private readonly folderStatus = new FolderStatusCache(() => this.changed());
  /** Engine terminal hook events. Start watching in initialize. */
  private readonly terminalEvents: TerminalEvents;
  private readonly gitChanges: GitChanges;
  private readonly projectFileAccess: ProjectFiles;
  private readonly active = new Map<string, ActiveRun>();
  private readonly waiting = new Map<string, { resolve(decision: ApprovalDecision): void; cleanup(): void }>();
  /**
   * Preview browser channel. Null when running without a desktop browser.
   * The runtime assigns a generation at startup. The desktop rejects commands from other generations.
   */
  private browserBridge: ((message: BrowserCall | BrowserCancel | BrowserForget) => void) | null = null;
  /**
   * AI app action executor. app-actions.ts handles decisions, lookup, and the main process bridge.
   * This service supplies in-memory lookups and persists approval cards and activity entries.
   */
  private readonly appActions: AppActionRunner = new AppActionRunner({
    enabled: () => this.appActionsOn(),
    consented: () => Boolean(this.settings.approvalConsent),
    recordEffect: effect => this.scheduleRequests.recordEffect(effect),
    savedScheduleId: requestId => this.scheduleRequests.savedScheduleId(requestId),
    runnerStatus: () => this.scheduleRequests.runnerStatus(),
    closed: (session, turn, signal) => this.approvalClosed(session, turn, signal),
    session: id => resolveSessionRef(this.sessions, id),
    ...this.languages,
    open:(session, turn, signal, card, body, bodyI18n) => this.openApproval(session, turn, signal, { kind: 'app-action', cwd: session.projectPath, appAction: card }, body, bodyI18n),
    record: (session, turn, record) => recordAppActionActivity(session, turn, record, {
      hasSession: id => this.sessions.has(id),
      saveTurn: (owner, id) => this.store.saveTurn(owner, id),
      reportError: text => this.reportError(text),
      changed: id => this.changed(id),
    }),
    refresh: (session, turn) => this.refreshAppActionCard(session, turn),
    exemptMerge: (session, turn, worktreeId, action, stepToken) => holdExempt(this.appActionMergeExempt, session.id, { sessionId: session.id, turnId: turn.id, worktreeId, action, stepToken }),
    mergeBasis: (worktreeId, action, sessionId, light) => this.appActionMergeBasis(worktreeId, action, sessionId, light),
    mergeLive: (worktreeId, withFingerprint) => this.appActionMergeLive(worktreeId, withFingerprint),
    projectBasis: path => readAppActionProjectBasis(path, { workspacePath: this.workspace.path, dataDirectory: this.store.directory, projects: this.projects.values() }),
    change: (name, args, language) => appActionChange({ favoriteState: favoriteCardState(this.store.favorites.find, path => this.worktrees.containing(path)), settings: () => this.settings, session: id => this.sessions.get(id), appActionsOn: () => this.appActionsOn(), projects: () => this.projects, creditFacts: (engine, account) => this.accountStatus.creditFacts(engine, account) }, name, args, language ?? this.newChatLanguage()),
    names: (name, args) => actionTargetNames(name, args, { noteTitle: id => this.store.noteTitleById(id), boardNames: ids => this.store.boardNames(ids), cardBoards: ids => this.store.boardIdsOfCards(ids), scheduleName: id => this.scheduleRequests.name(id), project: id => this.projects.get(id), workFolders: (scanId, rowIds) => this.workScans.folders(scanId, rowIds), undoFolders: runId => this.workRuns.undoFolders(runId), sessionTitle: id => this.sessions.get(id)?.title, mcpServerLabel: id => this.mcpRequests.servers().find(item => item.id === id)?.label, paneSetName: id => (this.appRequests['pane-sets-read']({ kind: 'pane-sets-read' } as never, false, false) as { sets: Array<{ id: string; name: string }> }).sets.find(set => set.id === id)?.name, paneSetPackageNames: (packageId, side) => transferPaneSetNames(this.store.directory, packageId, side) }),
    redact: text => redactProviderKeys(text),
    chargeBudget: (session, turn, what) => this.budget.chargeAction(session, turn, what),
    ...createSessionHost({ newChatDefault: () => this.newChatDefault(), accountById: id => this.accountById(id), targetInfo: (kind, id) => this.targetInfo(kind, id ? this.accountById(id) : undefined), authBlocked: id => Boolean(this.accountAuth.blocked(id)), engineLogin: kind => this.settings.engineLogins?.[kind], engineViews: () => this.engineViews(), engineEnabled: () => engineEnabledMap(this.settings.engineEnabled) }),
  });
  /**
   * One-shot claim check exemption per session for the plan executor's current merge step only.
   * Register immediately before the call and clear on return. mergeChange consumes it once for a matching worktree and action in an app action envelope.
   * Never registered while awaiting approval. Cannot block parallel shell commands in the same turn.
   */
  private readonly appActionMergeExempt = new Map<string, { sessionId: string; turnId: string; worktreeId: string; action: string; stepToken: string }>();
  private readonly browserGeneration = randomUUID();
  /** Pending browser calls by call ID. */
  private readonly browserWaits = new Map<string, BrowserWait>();
  /** User-stopped requests (session:request). Clear when the request ends. */
  private readonly browserStopped = new Set<string>();
  /** Tabs awaiting human input. Send handoff-end cancel to the desktop on every exit path to release tab state. */
  private readonly browserHandoffs = new Map<string, { sessionId: string; turnId: string; attemptId: string; tabId: string }>();
  /** External origins allowed only for this attempt (in memory by attempt ID). */
  private readonly browserAttemptOrigins = new Map<string, Set<string>>();
  /** Send browser commands to the desktop, await results, and remember completed calls (src/backend/browser-exchange.ts). */
  private readonly browserExchanger = createBrowserExchange({
    waits: this.browserWaits, attemptOrigins: this.browserAttemptOrigins, bridge: () => this.browserBridge, generation: this.browserGeneration,
    closing: () => this.closing, sessions: () => this.sessions, engineLanguageOf: this.languages.engineLanguageOf,
    legacyBrowserTools: (session, turn) => this.legacyBrowserTools(session, turn), target: folder => this.browserTarget(folder),
    readOrigins: key => this.store.readBrowserOrigins(key), readActionGrants: key => this.store.readBrowserActionGrants(key),
    consented: () => Boolean(this.settings.approvalConsent),
    finish: (session, turn, action, result) => this.finishBrowserCall(session, turn, action, result),
  });
  /** Count dispatched but unrecorded captures by request ID to enforce the limit across concurrent calls. */
  private readonly browserShotsPending = new Map<string, number>();
  /** Count reserved action log images per turn together with saved images to enforce the 60-image limit. */
  private readonly browserStepPending = new Map<string, number>();
  /** Protect browser evidence directories during calls and schedule cleanup (browser-evidence-live.ts). */
  private readonly browserEvidence = createBrowserEvidenceLive(() => this.store.directory);
  /** Upload copy preparation by turnId. At request end, signal cancellation, wait briefly for completion, then delete the directory. */
  private readonly browserPrepares = new Map<string, Set<BrowserPrepareJob>>();
  private readonly engineInfo = Object.fromEntries(ENGINE_IDS.map(id => [id, { ...checkingEngineInfo(id),
    minimumVersion: '' } satisfies EngineInfo])) as Record<EngineId, EngineInfo>;
  /** Additional account status, checks, quota queries, and check generations (src/backend/requests/account-status.ts). Owns the status map and quota queue. Created once in the constructor. */
  readonly accountStatus: AccountStatus;
  /** Auth locks, account login and deletion, engine login, removal, and restoration (src/backend/requests/account-auth.ts). Owns lock and login maps and task tracking. Created once in the constructor. */
  readonly accountAuth: AccountAuth;
  /** Provider accounts. Channel for sending account IDs to the main process, server mode flag, and per-request connection settings fixed for the run (never persisted). */
  private providerBridge: ((message: ProviderAccountsMessage | McpSecretKeysMessage | McpSecretStoreMessage | McpOAuthOpenMessage | ProviderKeyStoreMessage) => void) | undefined;
  /** Unsubscribe from provider key receipts. bindProviderBridge drops the previous subscription before rebinding. */
  private providerKeysOff: (() => void) | undefined;
  /** Provider account lists, names, defaults, and key storage (src/backend/requests/accounts.ts). Owns pending key saves. Created once in the constructor and called via service.accountRequests. */
  readonly accountRequests: AccountRequests;
  private serverEdition = false;
  private readonly retention: ReturnType<typeof createDataRetention>;
  /** Schedule process and result file rechecks for delegations with unknown outcomes (checkUnknownCommands). */
  private unknownRecheck: NodeJS.Timeout | undefined;
  /** Only one unknown outcome check runs at once. Concurrent calls request one more pass after completion and return the same promise. */
  private unknownRun: Promise<void> | undefined;
  private unknownAgain = false;
  /** On the first check after startup, reread result files once regardless of deadline. */
  private unknownBoot = true;
  private readonly frozenProviders = new FrozenProviders();
  /** Background delegation workers. Stop on shutdown and record interruption due to app exit. */
  private readonly delegationRuns = new Map<string, { sessionId: string; controller: AbortController; done: Promise<void>;
    /** For command delegations, the supervised run, termination reason, and timeout timer. */
    command?: { run: CommandRun; reason?: 'timeout' | 'user' | 'closing' | 'delete'; timer: ReturnType<typeof setTimeout> };
    /** True while preparing or running a write delegation copy. Defer startup copy cleanup. */
    write?: true }>();
  /** Per-delegation wakeup for command retries waiting for approval to appear on the card. delegationApproval calls it when registering the wait. */
  private readonly approvalWatch = new Map<string, () => void>();
  /** Pending approvals tied to delegation cards for verification and command retries. Snapshot only, never persisted. Ask one at a time per delegation. */
  readonly delegationApprovals = new Map<string, DelegationApprovalEntry>();
  private readonly delegationViewLookups: DelegationViewLookups = { progress: id => this.delegationActivity.progress(id), pendingApproval: id => this.delegationApprovals.get(id)?.pending };
  /** Sessions running scheduled main applies. Do not start their queues meanwhile. */
  private readonly mainApplying = new Set<string>();
  /** Main apply promises by session until completion. Request finalization awaits them before the post-turn checkpoint. */
  private readonly mainApplyRuns = new Map<string, Promise<void>>();
  /** Sessions taking post-turn checkpoints. Do not start new main applies meanwhile. */
  private readonly turnEnding = new Set<string>();
  /** Redeliver only the apply outcome for delegations whose candidate results were already delivered. The flag is in memory, so restart includes candidate results again. */
  private readonly applyOnlyDelivery = new Set<string>();
  private readonly deliveryDeps: DeliveryDeps = { ...this.languages, textTable: () => this.textTable, applyOnlyDelivery: this.applyOnlyDelivery };
  private readonly steeredDeps: SteeredDeps = { enqueueCorrection: (session, item) => this.enqueueCorrection(session, item), applyOnly: this.applyOnlyDelivery,
    startedAt: (sessionId, steerId) => { const run = this.active.get(sessionId); return run ? this.steerChains.get(run)?.started.get(steerId) : undefined; } };
  private readonly aiTargetsDelegationDeps: AiTargetsDelegationDeps = { runs: () => this.delegationRuns, session: id => this.sessions.get(id), attemptLive };
  private readonly steerBatchDeps: SteerBatchDeps<ActiveRun> = { session: id => this.sessions.get(id), closing: () => this.closing, storageError: () => this.storage.error, preparing: id => this.preparing.has(id),
    steerTarget: session => this.steerTarget(session), delivery: this.deliveryDeps, save: session => this.store.save(session), reportError: text => this.reportError(text), changed: () => this.changed(),
    deliverSteer: (session, turn, id, text, active, delivery) => this.deliverSteer(session, turn, id, text, active, delivery), budgetHalted: turn => this.budget.turnHalted(turn) || this.budget.segmentEnded(turn) };
  private readonly releaseSteerDeps: ReleaseSteerDeps = { session: id => this.sessions.get(id), save: session => this.store.save(session), storageFailed: text => this.storage.set(text), reportError: text => this.reportError(text) };
  private readonly deliveryBatches = new DeliveryBatches({ session: id => this.sessions.get(id), closing: () => this.closing, save: session => this.saveSessionQuietly(session), changed: () => this.changed(), steer: session => this.steerDeliveries(session), drain: session => this.drain(session), budgetHold: (session, item) => this.budget.deliveryHold(session, item),
    held: (session, queueItemId, reason, reasonI18n) => { this.announce(session, heldNotice(queueItemId, reason, reasonI18n)); checkReport(session.id, this.subSessionDeps); } });
  /** Request-wide budget wiring (src/backend/budget-wiring.ts). Created once in the constructor. */
  private readonly budget: BudgetWiring;
  /** Interrupt stalled commands (src/backend/stalled-commands.ts). The timer runs only while monitoring commands. */
  private readonly stalledCommands = createStalledCommands({ log: text => logLine('backend', text),
    addNotice: (sessionId, turnId, minutes, command) => {
      const turn = this.active.get(sessionId)?.turnId === turnId ? this.sessions.get(sessionId)?.turns.find(item => item.id === turnId) : undefined;
      if (turn) { addStallNotice(turn, minutes, command, redactProviderKeys); this.changed(); }
    } });
  private readonly workScans: WorkScans;
  private readonly workRuns: WorkRuns;
  /** Service dependencies for recording and reporting child session results (src/backend/sub-sessions.ts). */
  readonly subSessionDeps: SubSessionDeps = {
    session: id => this.sessions.get(id),
    sessions: () => [...this.sessions.values()],
    containingWorktree: path => this.worktrees.containing(path),
    isRunning: id => this.active.has(id) || this.preparing.has(id) || this.restarting.has(id),
    hasPendingResult: id => [...this.pendingResults.keys()].some(key => key.startsWith(`${id}:`)),
    storageError: () => this.storage.error,
    deleting: id => this.ending.has(id),
    recoveryReserved: session => Boolean(session.recovery) || this.planning.has(session.id),
    mainApplyReserved: session => this.mainApplying.has(session.id) || (session.delegations ?? []).some(item => item.mainApply?.state === 'scheduled'),
    ...this.languages,
    saveHeads: (sessions, inside) => this.sessions.saveHeads(sessions, () => this.store.saveHeads(sessions, inside)),
    childPane: this.paneSetRequests.childPane,
    reportError: (text, i18n) => this.reportError(text, i18n),
    drain: session => this.drain(session),
    consented: () => Boolean(this.settings.approvalConsent),
    chainLimitOf: chainId => this.appActions.chainLimitOf(chainId),
    approvalFor: (session, origin) => this.approvalFor(session, origin),
    runningLimit: () => runningLimitOf(this.settings),
  };
  /** Active child slots by parent (src/backend/sub-sessions.ts). */
  private readonly childIndex = new ChildIndex();
  /** Service dependencies for Codex auto-continuation decisions (src/backend/auto-continue.ts). */
  private readonly autoContinueDeps: AutoContinueDeps = {
    unavailable: () => this.closing || this.maintenance !== null, currentEngine: session => this.engineOf(session),
    budget: ref => this.budget.budgets.current(ref), record: (ref, record) => this.budget.recordAutoContinue(ref, record),
    delegationApprovalPending: id => [...this.delegationApprovals.values()].some(entry => entry.sessionId === id && (entry.pending !== undefined || entry.waiting > 0)), childRunning: id => childrenOf(id, this.subSessionDeps).some(child => this.subSessionDeps.isRunning(child.id)),
    mainApplying: id => this.mainApplying.has(id), start: (session, spec) => this.startTurn(session, spec), log: text => logLine('backend', text),
  };
  /** Dependencies for restarting at the context cap (src/backend/context-cap.ts). */
  private readonly capRestartDeps: CapRestartDeps = {
    blocked: session => Boolean(this.maintenance || this.closing || this.storage.error || this.active.has(session.id) || this.preparing.has(session.id) || this.budget.sessionHalted(session)),
    slotOf: turn => this.turnSlot(turn), isUserTurn: turn => this.isUserTurn(turn), restarting: () => this.restarting, isActive: id => this.active.has(id), live: id => this.sessions.get(id),
    begin: session => void this.beginRestart(session, { requestId: randomUUID(), auto: true }), drain: session => this.drain(session),
  };
  /** Attach, detach, and list child sessions (src/backend/requests/session-parent.ts). */
  private readonly recoverySettingsRequests = createRecoverySettingsRequests({
    settings: () => this.settings, saveSettings: next => this.store.saveSettings(next), replaceSettings: next => this.replaceSettings(next),
    clearPlanning: () => this.planning.clear(), sessions: () => this.sessions.values(), dropRecovery: session => this.dropRecovery(session, 'cancelled'),
    changed: () => this.changed(), snapshot: () => this.snapshot() });
  private readonly autoCompactRequests = createAutoCompactRequests({ settings: () => this.settings, projects: () => this.projects, session: id => this.sessions.get(id), isTemporary: id => this.store.isTemporary(id), commitProject: next => { this.store.saveProject(next); this.projects.set(next.id, next); }, saveHead: next => this.saveHead(next), changed: id => this.changed(id), snapshot: id => this.snapshot(id) });
  private readonly sessionParent = createSessionParentRequests({ sub: this.subSessionDeps, account: id => this.accountById(id), autoCompact: session => this.autoCompactRequests.resolve(session) ?? undefined, release: id => this.childIndex.release(id), wake: () => wakeFolderWaiters(this.folderWakeDeps),
    changed: () => this.changed(), snapshot: id => this.snapshot(id), folderExists: id => this.folders.has(id),
    busy: id => this.sendPreparing.has(id) || this.planning.has(id) || [...this.directInFlight.keys()].some(key => key.startsWith(`${id}:`)) });
  /** Multi-send attachments linked into the target store by request ID. Present only during send and checked first by selectedAttachments. */
  private readonly sharedAttachments = new Map<string, Attachment[]>();
  /** Multi-send staging and delivery (src/backend/requests/multi-send.ts). The runtime also routes main process stage-files envelopes here. */
  readonly multiSend: MultiSendRequests;
  /** Deduplicate direct delegations starting under sessionId:clientRequestId. */
  /** Direct delegations pending acceptance. Duplicate clientRequestId calls await and return the first acceptance outcome, including failures. */
  private readonly directInFlight = new Map<string, { accept: Promise<void>; sameAs: string }>();
  /** Worker tool call totals by delegation ID for progress, details, and summaries. Progress appears only in snapshots and is never persisted. */
  private readonly delegationActivity = createDelegationActivity({
    isRunning: (sessionId, id) => !this.closing && this.sessions.get(sessionId)?.delegations?.find(entry => entry.id === id)?.status === 'running',
    notify: sessionId => this.changed(sessionId) });
  private firstRun: FirstRunRecord;
  /** Write candidates interrupted by shutdown. Collected at startup for recoverWriteDelegations. */
  private readonly writeRecoveries: Array<{ sessionId: string; delegationId: string; attemptIds: string[]; ops: Array<{ id: string; wasWriting: boolean }> }> = [];
  /** In-memory per-delegation lock serializing apply, undo, and discard-all. Also held during startup reconciliation of interrupted operations. */
  private readonly writeLocks = new Set<string>();
  /** Start, run, collect candidate results, and finalize write delegations (src/backend/delegation/write-run.ts). Created once in the constructor. */
  private readonly writeRunner: WriteRunner;
  /** Grouping text and count for progress entries of automatically allowed tool requests. */
  private readonly toolAutoLines = new WeakMap<Activity, { key: string; base: string; n: number }>();
  private closing = false;
  /** Backend startup time, last check saved at startup, and previous check during this run. */
  private readonly scheduleBootAt = Date.now();
  /** Reversible maintenance mode for server updates. Blocks new runs and automatic sends while keeping storage open, unlike closing. */
  private maintenance: { id: string; reason: string; since: string; stopRunning: boolean; polledAt: number; timer: NodeJS.Timeout } | null = null;
  /** Active history backup. Shutdown waits for completion or cancels it to avoid leaving a partial directory. */
  private backupRun: { done: Promise<void>; job: BackupJob } | null = null;
  private readonly storage = new StorageFault();
  /** Folder check cache scoped to a single full state build (withViewChecks). Null when inactive. */
  private viewChecks: (Map<string, { value: string } | { error: unknown }> & { workspacePaths?: SnapshotPathChecks }) | null = null;
  private readonly pendingResults = new Map<string, { session: Session; turn: Turn }>();
  private readonly workspace: WorkspaceState;
  private readonly preparing = new Set<string>();
  /** Session cancellation flags during send preparation (startTurn). Keep separate from image attachment preparation in preparing. */
  private readonly sendPreparing = new Map<string, SendMark & { budget?: BudgetRef }>();
  /** Per-session IDs withdrawn before engine delivery during this app run. Block resends even if acceptance could not be logged. Clear on session deletion. */
  private readonly withdrawnRequests = new Map<string, Set<string>>();
  private readonly withdrawDeps: WithdrawDeps & SendCancelDeps = {
    session: id => this.sessions.get(id),
    closing: () => this.closing,
    storageFailed: () => Boolean(this.storage.error),
    hasPendingResult: (sessionId, turnId) => this.pendingResults.has(`${sessionId}:${turnId}`),
    receiptRefs: (sessionId, turnId) => this.finishReceiptRefs(sessionId, turnId),
    receiptState: (hostId, requestId) => this.store.readReceipt(hostId, requestId)?.state,
    readDraft: id => this.store.readDraft(id),
    withdrawTurn: (next, turnId, text, revision, refs, discarded) => this.store.withdrawTurn(next, turnId, text, revision, refs, discarded),
    trustedHost: () => this.trustedHost,
    withdrawnRequests: this.withdrawnRequests,
    dropCheckpoint: (sessionId, turnId) => this.checkpoints.dropTurn(sessionId, turnId),
    changed: id => this.changed(id),
    reportError: (text, i18n) => this.reportError(text, i18n),
    active: sessionId => this.active.get(sessionId),
    stop: sessionId => this.stop(sessionId, true),
    refsOf: (sessionId, ids) => this.receiptRefsForIds(sessionId, ids),
    fillDetails: (session, turns) => this.store.fillDetails(session, turns),
    cancelSentTurn: (next, removed, text, revision, refs, tombstones) => this.store.cancelSentTurn(next, removed, text, revision, refs, tombstones),
    capabilityOf: engine => this.engines[engine].capabilities.rewind,
    stopDelegation: (sessionId, id) => stopDelegationRun(this.delegationRuns, this.delegationApprovals, this.sessions, this.orphanRecovered, sessionId, id),
  };
  private readonly afterCancelDeps: AfterSendCancelDeps = {
    session: id => this.sessions.get(id),
    closing: () => this.closing,
    cancelMainApplies: live => this.cancelMainApplies(live),
    hold: live => this.holdQueue(live, stoppedHold().text, false, undefined, stoppedHold().i18n),
    report: id => checkReport(id, this.subSessionDeps),
    closeBudget: live => this.budget.maybeClose(live),
  };
  /** Count temporary session prepare-send operations awaiting hashing or other work. Closing waits for zero. Ordinary sessions are unaffected. */
  private readonly preparingReceipts = new Map<string, number>();
  /** In-memory write claims keyed by request, delegation, or terminal run ID. Check overlap and register synchronously in one step. */
  private readonly writeHolds = new Map<string, WriteHold>();
  /** Active worktree setup commands by worktree ID. */
  /** Brief repository management lock keyed by the real Git common directory path, separate from folder claims. */
  private readonly repoLocks = new Set<string>();
  /** Sessions whose folder wakeup was skipped during preparation. Wake again when preparation ends. */
  private readonly wakeSkipped = new Set<string>();
  /** Sessions whose queue start or scheduled apply was skipped during preparation. Wake on the next tick after preparation. */
  private readonly preparingSkipped = new Set<string>();
  private readonly setupRuns = new Map<string, { run: CommandRun; timer: NodeJS.Timeout; reason?: 'timeout' | 'closing' }>();
  /** In-memory worktree and rollback notices to append when the first request queued behind management operations starts. */
  private readonly pendingNotices = new Map<string, { title: string; i18n?: WireText }>();
  /** Short-lived lookup from notification text to its localization key and arguments. */
  private readonly noticeI18n = new Map<string, WireText>();
  /** Reusable service dependencies for accepting folder waits (src/backend/folder-wait.ts). */
  private readonly folderWaitDeps: FolderWaitDeps = {
    waitingForOf: holder => this.waitingForOf(holder),
    pendingNotices: this.pendingNotices,
    noticeI18n: this.noticeI18n,
    callerBudget: (sentFrom, recipient) => this.budget.callerBudget(sentFrom, recipient),
    invalidatePlanning: sessionId => this.invalidatePlanning(sessionId),
    save: session => this.store.save(session),
    accept: (session, draftRevision, text, receipt) => this.store.accept(session, draftRevision, text, receipt),
    forgetRecovery: (live, saved) => this.forgetRecovery(live, saved),
    changed: sessionId => this.changed(sessionId),
    snapshot: sessionId => this.snapshot(sessionId),
  };
  private noticeWith(text: string, i18n: WireText): string {
    if (this.noticeI18n.size >= 50) this.noticeI18n.delete(this.noticeI18n.keys().next().value as string);
    this.noticeI18n.set(text, i18n);
    return text;
  }
  private readonly chatFolders = createChatFolders({
    workspacePath: () => this.workspace.path,
    projectPaths: () => [...this.projects.values()].map(item => item.path),
    sessions: () => this.sessions.values(),
    save: session => this.store.save(session),
    changed: () => this.changed(),
    noticeWith: (text, i18n) => this.noticeWith(text, i18n),
  });
  /** Track wakeup in progress and any further claim releases during it. */
  private readonly folderWake: FolderWakeState = { waking: false, wakeAgain: false, checks: new Set<Promise<void>>() };
  /** Reserve the session run slot while finalization decides and starts an automatic restart. Checked by drain, compaction, and manual restart. */
  private readonly restarting = new Set<string>();
  /** Delegation IDs for interruption notices prefixed to the next instruction of a pending restart (askId). Confirm only when completeRestart sends the new session's first request. */
  private readonly restartNoticeIds = new Map<string, string[]>();
  /** When a card stop closes a running delegation missing from the run map as unknown, save, refresh the UI, and continue outcome checks. */
  private readonly orphanRecovered = (session: Session): void => { this.saveSessionQuietly(session); this.changed(); void this.checkUnknownCommands(); };
  /** Per-request chain ordering follow-up writes to the engine (deliverSteer). */
  private readonly steerChains = new WeakMap<ActiveRun, SteerChain>();
  /** Last handoff summary plan counted per session. Recount only when the session changes. */
  private readonly planCache = new Map<string, { key: string; plan?: HandoffPlan }>();
  private exporting = false;
  private importing = false;
  private backingUp = false;
  private settings: AppSettings;
  private readonly commitDecisions: ReturnType<typeof createDecisionCommit>;

  private decisionFields() {
    const { accounts, engineLogins, scheduleDefault, recovery, delegation, engineEnabled, newChat } = this.settings;
    return { accounts, engineLogins, scheduleDefault, recovery, delegation, engineEnabled, newChat };
  }

  private replaceSettings(next: AppSettings): void {
    const before = this.decisionFields();
    this.settings = next;
    this.commitDecisions(this.decisionFields(), before);
  }

  private setEngineInfo(id: EngineId, info: EngineInfo): void {
    this.engineInfo[id] = info;
    refreshDecisionLogin(id);
  }
  /** Local provider checks (src/backend/requests/local-providers.ts). Owns views, generations, and abort controllers. Created once in the constructor. */
  readonly localProviderRequests: LocalProviderRequests;
  private readonly attentionCounts = new AttentionCounts();
  private readonly changedGlobal: (countId?: string, scope?: import('../shared/change-stamp').ChangeScope) => void;
  /** Trusted hostId and bootGeneration. Reject prepare-send until bound. */
  private trustedHost: TrustedHostContext | null = null;
  private hostRecovered = false;
  /** Hidden file checkpoint store. */
  private readonly checkpoints: CheckpointVault;
  /** File rewind. */
  private readonly fileRestore: RestoreService;
  /** In-memory SHA-256 hashes of bytes written to disk by this app. Keep the latest 20 per real path and 2,000 overall. */
  private readonly appWrites = new Map<string, string[]>();
  /** Branch creation in progress by request ID. */
  private readonly branchRuns = new Map<string, Promise<Snapshot>>();
  /** Requests whose scope another claim (command delegation or engine terminal) held during execution. Their checkpoints may mix changes. */
  private readonly mixedRequests = new Set<string>();
  /** In-memory history by request ID of overlapping claims from other sessions in claim ID order. Clear when the request ends and releases its claim. */
  private readonly concurrentHolds = new Map<string, Map<string, ConcurrentHold>>();
  /** Request IDs omitted because concurrent history exceeded CONCURRENT_LIMIT. */
  private readonly concurrentOverflow = new Set<string>();
  /** Dedicated temporary session file store and a second FileAccess rooted there. Ensure on first use. */
  private readonly tempArea: TempArea;
  // FileAccess resolves the directory at construction. Create it after ensuring the store exists or a missing directory will prevent runtime startup.
  private tempFiles: FileAccess | null = null;
  private tempAreaReady: Promise<void> | null = null;
  /** Temporary sessions closing in memory. Block new admissions and queued runs. */
  private readonly ending = new Set<string>();
  /** Reusable service dependencies for waking folder waits (src/backend/folder-wait.ts). */
  private readonly folderWakeDeps: FolderWakeDeps = {
    state: this.folderWake,
    sessions: () => this.sessions,
    active: this.active,
    preparing: this.preparing,
    restarting: this.restarting,
    ending: this.ending,
    wakeSkipped: this.wakeSkipped,
    closing: () => this.closing,
    maintenance: () => !!this.maintenance,
    engineUpdateHold: ENGINE_UPDATE_HOLD,
    engineUpdateRunning: engine => engineUpdateRunning(engine),
    targetOf: session => this.targetOf(session),
    accountCheck: accountId => this.accountStatus.accountCheck(accountId)?.done,
    pendingCheck: engine => this.engineRequests.pendingCheck(engine),
    receiptRefsForIds: (sessionId, requestIds) => this.receiptRefsForIds(sessionId, requestIds),
    startTurn: (session, spec) => this.startTurn(session, spec),
    save: session => this.store.save(session),
    reportError: (text, i18n) => this.reportError(text, i18n),
    changed: sessionId => this.changed(sessionId),
    announce: (session, event) => this.announce(session, event),
    checkReport: sessionId => checkReport(sessionId, this.subSessionDeps),
    scheduleLimitStop: (id, engine, account) => this.scheduleRequests.stopQueuedForLimit(id, engine, account),
    closeBudget: session => this.budget.maybeClose(session),
  };
  /** Document reader. Start the worker on first read and close it on shutdown. */
  private readonly documents: DocumentsClient;
  private readonly projectSourceAdd: ReturnType<typeof createProjectSourceAdd>;
  private readonly approvalRoute: ReturnType<typeof createApprovalRoute>;
  /** Transient read indicators, reads starting, job IDs to keys, fixed source bundles per request, and project sources starting reads. */
  private readonly docReads = new Map<string, DocRead>();
  private readonly docStarts = new Map<string, Promise<DocRead | undefined>>();
  private readonly docByJob = new Map<string, string>();
  private readonly sourceBundles = new Map<string, SourceBundle>();
  /** Narrow callbacks for buildSourceBundle in source-bundle.ts. Arrows access this at call time. */
  private readonly sourceBundleDeps: SourceBundleDeps = {
    ...this.languages,
    turnSlot:turn => this.turnSlot(turn),
    ensureAttachmentRead: (session, file) => this.ensureAttachmentRead(session, file),
    documents: {
      wait: (jobs, options) => this.documents.wait(jobs, options),
      status: id => this.documents.status(id),
      heads: ref => this.documents.heads(ref),
      chunks: (ref, from, to, signal) => this.documents.chunks(ref, from, to, signal),
      search: input => this.documents.search(input) },
    session: id => this.sessions.get(id),
    readProjectSources: projectId => this.store.readProjectSources(projectId),
    projectOverLimit: projectId => this.projectOverLimit(projectId),
    projectSourceCheck: record => this.projectSourceCheck(record),
    kickProjectRead: (record, force) => this.kickProjectRead(record, force),
  };
  /** Narrow callbacks for projectSourceViews in project-source-state.ts. */
  private readonly projectSourceViewsDeps: ProjectSourceViewsDeps = {
    projectOverLimit: projectId => this.projectOverLimit(projectId),
    readProjectSources: projectId => this.store.readProjectSources(projectId),
    projectSourceCheck: record => this.projectSourceCheck(record),
    docRead: key => this.docReads.get(key),
  };
  /** Narrow callbacks for recordProjectRead in project-source-state.ts. */
  private readonly projectReadRecordDeps: ProjectReadRecordDeps = {
    closing: () => this.closing,
    readProjectSources: projectId => this.store.readProjectSources(projectId),
    saveProjectSource: record => this.store.saveProjectSource(record),
    reportError: (text, i18n) => this.reportError(text, i18n),
  };
  /** Pending per-request fingerprints of app block text already sent to the engine conversation (memory only). */
  private readonly sentContexts = new SentContexts();
  /** Narrow callbacks for engine-input.ts to build request text and context. Arrows access this at call time. */
  private readonly engineInputDeps = {
    output: createOutputResolver(() => ({ workspacePath: this.workspace.path, outputRoot: this.settings.outputRoot, dataDirectory: this.store.directory,
      off: this.settings.outputFolderOff === true, project: id => this.projects.get(id), isRoot: path => this.chatFolders.isChatFolderRoot(path) })),
    pickBlocks: (session: Session, turn: Turn, resumeThreadId: string | undefined, blocks: ContextBlocks) => this.sentContexts.pick(turn.id, turn.execution?.engine ?? '', resumeThreadId, session.engineThreads?.[this.turnSlot(turn)], blocks),
    chatRefContext: (turn: Turn, session: Session) => this.chatRefContext(turn, session),
    sourceText: (turnId: string) => this.sourceBundles.get(turnId)?.text,
    commonRules: (engine: EngineId, folder: string, account?: string) => this.rules.requestRules(engine, folder, this.refOf(account)?.home, account),
    memoryText: (turn: Turn, session: Session) => this.memoryContext.memoryTextFor(turn, session),
    catalogContext: (session: Session) => this.settingsHelper.catalogContext(session),
    stopContext: (session: Session, turn: Turn, language: InstructionLanguage) => this.scheduleRequests.stopContext(session, turn, language),
    appActionsOn: () => this.appActionsOn(),
    restartLong: (session: Session, turn: Turn) => this.restartLong(session, turn),
    delegationRules: (session: Session, turn: Turn, appTools: AppTool[] | undefined, active?: ReadonlyMap<EngineId, string[]>) => {
      const setting = this.delegationPolicy.forSession(session);
      const main = turn.execution ? { engine: turn.execution.engine, account: turn.execution.account?.id } : this.delegationMain(session);
      return requestRulesBlock({ appTools, requestEngine: turn.execution?.engine, temporary: session.temporary, policyInvalid: setting.policyInvalid, language: this.languages.engineLanguageOf(session),
        ...(main ? { main: { engine: main.engine, model: turn.execution?.model ?? session.model, ...(session.effort ? { effort: session.effort } : {}) } } : {}), resolve: setting.resolve,
        workerModesOf: activeWorkerModes(() => active ?? this.rules.activeAccounts(), id => this.engines[id]?.capabilities.workerModes, main),
        speedLabel: (target, delegation) => speedsOf(this.sessionModelDeps(), target.engine, target.model, targetAccountId(target, main, delegation))?.find(item => item.id === target.speed)?.label });
    },
  };
  /** In-memory web collector created at request start and removed by finalizeEvidence at the end. */
  /** Request IDs with finalized answers and candidates awaiting store.finish. Block candidate save, discard, and undo until persistence finishes. */
  private readonly unsavedCandidates = new Set<string>();
  /** Shared memory and rule change stamps (src/backend/change-stamps.ts). Snapshots tell the UI when to reload. */
  private readonly stamps = createChangeStamps(Date.now(), { next: () => this.store.commonMemory.nextExpiry(), notify: () => this.changed(), closed: () => this.closing });
  private readonly webCollectors = new Map<string, { policy?: SessionWebPolicy; events: Map<string, WebEngineEvent>; overflow: boolean }>();
  private readonly projectKicks = new Set<string>();
  /** Capture board service. Cheap to create, with just one file cleanup scheduled at startup. */
  private readonly boards: BoardService;
  /** Domain handlers (src/backend/requests) keyed by notepad and capture board request kind. Built once in the constructor. */
  readonly domainRequests: Readonly<Record<string, (request: DomainRequest) => unknown>>;
  /** Engine installation, updates, and status checks (src/backend/requests/engines.ts). Owns check, install, and update state maps. Created once in the constructor. */
  private readonly engineRequests: ReturnType<typeof createEngineRequests>;
  /** One table per service briefly retains engine connections after requests for reuse by the same session. */
  private readonly keepalive = createEngineKeepalive({ onRelease: (scope, connection) => this.mcpRequests.release(scope.sessionId, connection) });
  /** Schedules and GitHub event triggers (src/backend/requests/schedules.ts). Owns schedules, timers, preflight checks, and GitHub query state. Created once in the constructor. */
  readonly scheduleRequests: ReturnType<typeof createScheduleRequests>;
  /** MCP settings, authentication, and relay (src/backend/requests/mcp.ts). Owns secrets, login, test, and relay state. Created once in the constructor. */
  private readonly mcpRequests: ReturnType<typeof createMcpRequests>;
  /** Rule files, project instructions, shared rules, and engine file memory (src/backend/requests/rules.ts). Owns save locks and shared rule application state. Created once in the constructor. */
  private readonly rules: RuleRequests;
  /** External browser origin approvals and allowlist (src/backend/browser-origins.ts). Receives only required functions. Created once in the constructor. */
  private readonly browserOrigins: BrowserOrigins;
  /** Browser handoff, waiting for human-controlled tabs, and risky action approvals (src/backend/browser-cowork.ts). The service owns browserHandoffs. Created once in the constructor. */
  private readonly browserCowork: BrowserCowork;
  /** Stateless shared memory requests and candidate lookup (src/backend/requests/common-memory.ts). Created once in the constructor with arrows reading service values. */
  private readonly commonMemoryRequests: CommonMemoryRequests;
  private readonly memoryContext: MemoryContext;
  /** Session search (src/backend/requests/search.ts). Owns window search IDs. Created once in the constructor and called via service.search. */
  readonly search: SearchRequests;
  /** Session export and diagnostics (src/backend/requests/exports.ts). Keeps the last five reports. The service owns the exporting lock. Created once in the constructor. */
  private readonly exports: ExportRequests;
  /** Stateless app settings, response language, and new session defaults (src/backend/requests/app-settings.ts). Created once in the constructor. */
  private readonly appSettings: AppSettingRequests;

  /** Skill listing, translation, and user skills (src/backend/requests/skills.ts). Owns the list cache and cancellation state. Created once in the constructor. */
  private readonly skills: ReturnType<typeof createSkillRequests>;
  /** Validated app request handlers looked up by kind in handleRequestCore. */
  private readonly appRequests: AppRequestHandlers<TransferKind | SettingsCompareKind | SkillKind | EngineKind | ScheduleKind | McpKind | AppSettingKind | AccountKind | AccountStatusKind | AccountAuthKind | LocalProviderKind | DelegationPolicyKind | DelegationSteerTextKind | SettingsHelperKind | BrowserOriginsKind | CommandAllowKind | ProjectFolderKind | PaneSetKind | ProjectRelocateKind | SessionApprovalKind | AutoCompactLayerKind | RecoverySettingsKind | 'budget-decide' | CliKind | EngineImportKind | MigrateKind | ImportSummaryKind | FileFavoriteKind | ConversationTagKind | ReplySummaryKind | AttachmentClipKind | ProjectGroupKind | SystemResourcesKind>;
  private readonly cliDeps: CliDeps = { sessionList: () => this.sessions.values(), isTemporary: id => this.store.isTemporary(id) };
  /** File target resolution inputs (src/backend/file-targets.ts). Arrows read values on demand. */
  private readonly fileTargetDeps: FileTargetDeps = { sessionList: this.cliDeps.sessionList, workspacePath: () => this.workspace.path, session: id => this.sessions.get(id), kept: id => this.kept.get(id),
    checkedProject: path => this.checkedProject(path), dataDir: () => this.store.directory,
    codexHome: turn => this.codexHomeOf(turn), fillTurn: (session, turn) => this.store.fillDetails(session, [turn]), replyPathOf: (session, delegationId, turnId, replyPath) => delegationReplyPath(this.textTable, session, delegationId, turnId, replyPath),
    projectSourceTarget: value => this.projectSourceTarget(value), copyRecorded: (sessionId, attachmentId) => this.copyKeys(true).has(copyKey(sessionId, attachmentId)),
    describeCopy: (sessionId, attachmentId) => this.filesFor(sessionId).describeCopy(sessionId, attachmentId), files: sessionId => this.filesFor(sessionId),
    fileRoot: file => this.fileRoot(file), closing: () => this.closing };

  private readonly startAccount: StartAccountDeps = {
    engineInfo: engine => this.engineInfo[engine],
    accountIds: engine => this.accounts(engine).map(account => account.id),
    accountReadiness: id => this.delegationAccountReadiness(id),
    accountMetered: id => Boolean(this.accountById(id)?.provider),
    engineLoginBlocked: engine => this.accountAuth.engineLoginHeld(engine) || Boolean(this.engineLoginBlocked(engine, undefined, '대상')),
    defaultCreditUse: engine => this.settings.engineLogins?.[engine]?.creditUse === true,
    engineLoginName: engine => this.engineLoginName(engine),
    refresh: (engine, account) => void (account ? this.accountStatus.accountLimits(account) : this.accountStatus.engineLimits(engine)).catch(() => undefined),
  };
  private readonly creator: ReturnType<typeof createSessionCreator>;
  private readonly scheduledCreator: ReturnType<typeof createSessionCreator>;

  constructor(private store: SessionStore, private engines: Record<EngineId, CodingEngine>,
    private changed: (sessionId?: string, turnId?: string, scope?: import('../shared/change-stamp').ChangeScope, alreadyCounted?: boolean) => void, private reportError: (message: string, i18n?: WireText) => void, private files: FileAccess,
    private attentionOut: (message: AttentionMessage) => void = () => {}, trustedHost?: TrustedHostContext) {
    const creatorDeps: Parameters<typeof createSessionCreator>[0] = {
      dataDirectory: () => this.store.directory,
      markTemporary: id => this.store.markTemporary(id),
      save: (session, inside) => this.store.save(session, inside),
      saveSessionWithDefaultFolder: (session, folder, project) => this.store.saveSessionWithDefaultFolder(session, folder, project),
      projects: () => this.projects,
      folders: () => this.folders,
      checkedProject: path => this.checkedProject(path),
      assertPickable: account => this.accountAuth.assertPickable(account),
      accountById: id => this.accountById(id),
      assertEngineLogin: engine => this.assertEngineLogin(engine, undefined, '대상'),
      capabilities: engine => this.engines[engine].capabilities,
      explicitEffort: (engine, model, effort, account, strict) => this.explicitEffort(engine, model, effort, account, strict),
      sessionModelDeps: () => this.sessionModelDeps(),
      newChatLanguage: () => this.newChatLanguage(),
      subSessionDeps: () => this.subSessionDeps,
      workspacePath: () => this.workspace.path,
      isChatFolderRoot: path => this.chatFolders.isChatFolderRoot(path),
      sessions: () => this.sessions,
      changed: () => this.changed(),
      snapshot: id => this.snapshot(id),
      startAccount: this.startAccount,
      startFallbackOrder: parentId => startFallbackOrder(this.settings.recovery, parentId ? this.sessions.get(parentId) : undefined, this.projects),
      engineEnabled: () => engineEnabledMap(this.settings.engineEnabled),
    };
    this.creator = createSessionCreator(creatorDeps);
    this.scheduledCreator = scheduledSessionCreator(creatorDeps);
    this.checkpoints = new CheckpointVault(store.directory, store);
    // Charge the request budget per write candidate (chargeForWrite) and report delegationStarted and delegationDone. dropRun closes the interval. Do not count writes at startDelegation entry.
    this.writeRunner = new WriteRunner({
      session: id => this.sessions.get(id), closing: () => this.closing, maintenance: () => this.maintenance !== null, policySetting: () => this.delegationPolicy.setting(),
      ...this.languages, resolveTarget: (session, policy, mode, given, calling, language) => this.resolveTarget(session, policy, mode, given, calling, language),
      spreadTargets: (session, policy, role, first, count) => spreadRoleTargets(policy, role, 'write', this.policyContext(session, policy, first.fromSchedule), this.languages.engineLanguageOf(session), first, count),
      workerAccount: (sessionId, turnId, engine, accountId, useCredits) => this.workerAccount(sessionId, turnId, engine, accountId, useCredits), delegationMain: session => this.delegationMain(session),
      fromSchedule: (sessionId, turnId) => this.fromSchedule(sessionId, turnId),
      findWorker: engine => this.engines[engine].runWorker?.bind(this.engines[engine]), bindWorker: (engine, projectPath) => preparedWorker(this.engines[engine].runWorker!.bind(this.engines[engine]), (accountId, directory) => this.skills.prepareRun(engine, directory, accountId), engine, (home, id) => this.rules.commonRulesText(engine, projectPath, undefined, home, true, id)),
      writeSupported: engine => Boolean(this.engines[engine].capabilities.workerModes?.includes('write')),
      store: this.store, checkpoints: this.checkpoints, storageFailed: text => this.storage.set(text), reportError: text => this.reportError(text), changed: () => this.changed(),
      trackRun: (id, run) => { this.delegationRuns.set(id, run); }, dropRun: id => this.dropDelegationRun(id),
      noSteerTail: (turn, session) => this.noSteerTail(turn, session),
      writeItem: (sessionId, delegationId) => this.writeItem(sessionId, delegationId), saveSessionQuietly: (session, id) => this.saveSessionQuietly(session, id),
      activity: this.delegationActivity,
      markWorkerLimited: (engine, accountId, error) => this.markWorkerLimited(engine, accountId, error),
      handoffTarget: (session, item, reason, from, mode, ctx, update, note) => this.handoffTarget(session, item, reason, from, mode, ctx, update, note),
      settleDelivery: (session, id) => this.deliveryBatches.settle(session, id),
      steerDeliveries: session => this.steerDeliveries(session), drain: session => this.drain(session),
      chargeForWrite: (sessionId, turnId, human, what) => this.budget.chargeForWrite(sessionId, turnId, human, what),
      delegationStarted: (sessionId, id) => this.budget.delegationStarted(sessionId, id), delegationDone: (sessionId, id) => this.budget.delegationDone(sessionId, id),
    });
    this.tempArea = new TempArea(store.directory, randomUUID());
    this.documents = new DocumentsClient({ cacheDir: join(store.directory, 'documents'), onStatus: status => this.onDocStatus(status),
      log: line => this.reportError(`문서 읽기: ${line}`) });
    this.projectSourceAdd = createProjectSourceAdd({
      readProjectSources: projectId => this.store.readProjectSources(projectId),
      saveProjectSource: (record, options) => this.store.saveProjectSource(record, options),
      kindOf: name => this.documents.kindOf(name),
      fileInfo: (root, path) => this.files.info(root, null, { path }),
      checkedProject: path => this.checkedProject(path),
      projectSourceFolder: (projectId, sourceId) => this.projectSourceFolder(projectId, sourceId),
      kickProjectRead: record => this.kickProjectRead(record),
      changed: () => this.changed(),
      projectSourceList: (projectId, kick) => this.projectSourceList(projectId, kick),
      directory: store.directory,
    });
    this.approvalRoute = createApprovalRoute({
      dataDirectory: resolved(store.directory),
      approvalClosed: (session, turn, signal) => this.approvalClosed(session, turn, signal),
      checkedProject: (path, name) => this.checkedProject(path, name),
      openApproval: (session, turn, signal, fields, body, bodyI18n) => this.openApproval(session, turn, signal, fields, body, bodyI18n),
      autoApprove: (session, turn, fields, allowedBy) => this.autoApprove(session, turn, fields, allowedBy),
    });
    this.settings = adoptUserConsent(store.readSettings());
    this.sessions = new IndexedSessions(store.load(process.env.LAIR_NEXT_BACKEND_RESTART === '1' && this.recoverySettings().autoResume));
    this.deleteSession = createSessionDeletion({
      store,
      sessions: this.sessions,
      hold: matches => this.keepalive.hold(scope => matches(scope.sessionId)),
      snapshot: () => this.snapshot(),
      blocker: session => this.sessionDeleteBlocker(session),
      cancelApprovals: id => cancelSessionDelegationApprovals(this.delegationApprovals, id),
      forget: (session, kept, origin) => this.forgetRemovedSession(session, kept, origin),
      remember: slot => { this.undoable = slot; },
      scheduleCleanup: removed => this.removalCleanup.schedule(removed),
      clearUndoLost: () => { this.undoLost = null; },
      prune: ids => this.paneSetRequests.prune(ids),
      changed: () => this.changed(),
      reportError: message => this.reportError(message),
    });
    this.scheduleRequests = createScheduleRequests({
      session: id => this.sessions.get(id),
      deleteSession: this.deleteSession,
      occupied: id => this.preparing.has(id) || this.planning.has(id) || this.active.has(id) || this.restarting.has(id),
      startOptions: createScheduleStartOptions(() => this.settings, id => this.engines[id].defaultModel, this.startAccount, id => this.accountStatus.state(id)),
      store: this.store,
      reportError: (text, i18n) => this.reportError(text, i18n),
      attentionOut: event => this.attentionOut(event),
      osNotifications: () => this.settings.osNotifications,
      changed: () => this.changed(),
      closing: () => this.closing,
      adminHeld: path => this.projectRelocateDeps.adminHeld(path),
      maintenance: () => this.maintenance !== null,
      pendingCheck: engine => this.engineRequests.pendingCheck(engine),
      accountCheck: id => this.accountStatus.accountCheck(id),
      createSession: (request, extra) => this.creator.createSessionFrom(request, extra),
      startTurn: (session, spec) => this.startTurn(session, spec),
      sendText: (sessionId, requestId, text, scheduleSource) => this.handleRequest({ kind: 'send', sessionId, requestId, text }, false, false, undefined, scheduleSource).then(() => undefined),
      callerBudget: caller => this.budget.callerBudget(caller), scheduleBudget: ref => this.budget.scheduleStart(ref),
      scheduleFreshBudget: session => this.budget.scheduleFresh(session),
      scheduleFreshBusy: session => this.budget.scheduleFreshBusy(session),
      chatGate: (session, paths) => { const lock = this.lockReasonOf(session, paths); return { busy: this.active.has(session.id) || this.restarting.has(session.id) || lock !== undefined }; },
      snapshot: () => this.snapshot(),
      checkedProject: path => this.checkedProject(path),
      project: id => this.projects.get(id),
      accountById: id => this.accountById(id),
      engineEnabled: () => engineEnabledMap(this.settings.engineEnabled),
      assertEngineLogin: (engine, account, subject) => this.assertEngineLogin(engine, account, subject),
      bootAt: this.scheduleBootAt,
      accountInfo: id => this.accountStatus.state(id),
      readLimits: (engine, account) => readLimitsCapped(this.recoveryLimitDeps, engine, account),
    });
    this.scheduleRequests.load(store.readSchedules(), store.readScheduleClock());
    this.clearStalePersistenceErrors();
    this.kept = store.readKept();
    this.removedImports = store.readRemovedImports();
    this.boards = new BoardService(store, store.directory);
    this.boards.scheduleBootSweep();
    const commitSettings = createSettingsCommit(this.store, () => this.settings, next => this.replaceSettings(next));
    this.rules = createRuleRequests({
      files: this.files,
      session: id => this.sessions.get(id),
      project: id => this.projects.get(id),
      checkedProject: (path, name) => this.checkedProject(path, name),
      closing: () => this.closing,
      storageError: () => this.storage.error,
      workspacePath: () => this.workspace.path,
      rulesSettings: () => this.settings,
      commitSettings,
      rulesChanged: () => { this.stamps.rulesChanged(); this.changed(); },
    }, () => instructionAccounts(this.engineViews(false), this.settings));
    this.commonMemoryRequests = createCommonMemoryRequests({
      tables: store.commonMemory,
      session: id => this.sessions.get(id),
      hasProject: id => this.projects.has(id),
      projectList: () => this.projects.values(),
      autoSave: () => this.settings.commonMemoryAutoSave,
      commitSettings,
      resultUnsaved: (sessionId, turnId) => this.unsavedCandidates.has(turnId) || this.pendingResults.has(`${sessionId}:${turnId}`),
      memoryChanged: edge => { this.stamps.memoryChanged(edge); this.changed(); },
      appendRule: (path, text) => this.rules.appendCandidateRule(path, text),
    });
    this.memoryContext = createMemoryContext({
      tables: store.commonMemory,
      hasProject: id => this.projects.has(id),
      project: id => this.projects.get(id),
      session: id => this.sessions.get(id),
      sessionList: () => this.sessions.values(),
      engineLanguageOf: this.languages.engineLanguageOf,
      reportError: (text, i18n) => this.reportError(text, i18n),
      candidateBlocked: (session, turn) => this.commonMemoryRequests.candidateBlocked(session, turn),
      candidateView: (session, turn, candidate, decision, similar, usage) => this.commonMemoryRequests.candidateView(session, turn, candidate, decision, similar, usage),
      autoSave: () => this.settings.commonMemoryAutoSave,
      memoryChanged: () => { this.stamps.memoryChanged(); this.changed(); },
      saveHead: next => this.saveHead(next),
      snapshot: sessionId => this.snapshot(sessionId),
    });
    this.delegationPolicy = createDelegationPolicy({
      settings: () => this.settings,
      commitSettings,
      canRunWorker: engine => Boolean(this.engines[engine]?.runWorker),
      project: id => this.projects.get(id),
      inheritedProject: session => policyProject(session, this.projects),
      commitProject: next => { this.store.saveProject(next); this.projects.set(next.id, next); },
      session: id => this.sessions.get(id),
      saveSession: session => this.saveHead(session),
      isTemporary: id => this.store.isTemporary(id),
      shellScriptsChanged: names => { configureShellScripts(names); prepareShellDelegationGuard(this.store.directory); },
      changed: sessionId => this.changed(sessionId),
      snapshot: sessionId => this.snapshot(sessionId),
    });
    this.search = createSearchRequests({
      sessionList: () => this.sessions.values(),
      session: id => this.sessions.get(id),
      copyKept: turn => this.copyKept(turn),
      isTemporary: id => this.store.isTemporary(id),
      archivedTasks: id => this.store.readDelegationTasks(id),
      deliveryTexts: session => this.store.deliveryTexts(session.turns),
    });
    this.exports = createExportRequests({
      session: id => this.sessions.get(id),
      sessionWithDetails: id => { const found = this.sessions.get(id); return found && this.store.withDetails(found); }, // Only session exports use detailed approval, question, and action logs.
      sessionMemories: id => this.store.commonMemory.listSession(id).map(item => item.text),
      delegationView: (id, item) => viewDelegation(this.textTable, id, item).item,
      screenLanguage: () => this.newChatLanguage(),
      sessionList: () => this.sessions.values(),
      closing: () => this.closing,
      exporting: () => this.exporting,
      setExporting: value => { this.exporting = value; },
      exportText: (destination, text, saveTarget) => this.files.exportText(destination, text, saveTarget),
      cleaning: () => this.cleaning,
      copyTarget: value => resolvedTarget(this.fileTargetDeps, value, false, true),
      exportCopy: (target, destination, insideOnly, saveTarget) => this.filesFor(target.sessionId).exportCopy(target.root ?? this.fileRoot(target.file), target.sessionId, target.file, destination, insideOnly, saveTarget),
      engineInfo: id => this.engineInfo[id],
      storeDirectory: () => this.store.directory,
      storeHealth: () => this.store.health(),
      folderCount: () => this.folders.size,
      pendingResultCount: () => this.pendingResults.size,
      storageError: () => this.storage.error,
      newChatDefault: () => this.newChatDefault(),
      delegationSetting: () => this.delegationPolicy.setting(),
      mcpServers: () => this.mcpRequests.servers(),
      workspace: () => this.workspace,
      diagnosticsSettings: () => this.settings,
    });
    this.appSettings = createAppSettingRequests({
      settings: () => this.settings,
      commitSettings,
      changed: scope => this.changedGlobal(undefined, scope),
      snapshot: () => this.snapshot(),
      assertAccountPickable: account => this.accountAuth.assertPickable(account),
      accountEngine: account => { const found = this.accountById(account); return found && shownAccounts([found]).length ? found.engine : undefined; },
      removedLoginReason: engine => this.engineLoginBlocked(engine, undefined, '대상'),
      explicitEffort: (engine, model, effort, account, strict) => this.explicitEffort(engine, model, effort, account, strict),
      newChatEngine: () => this.newChatDefault().engine,
      speedLists: () => this.sessionModelDeps(),
      defaultModel: engine => this.engines[engine].defaultModel,
      subSessionLimitChanged: () => wakeFolderWaiters(this.folderWakeDeps),
      dataDirectory: () => this.store.directory,
    });
    const reviewSessions: Session[] = [];
    for (const session of this.sessions.values()) {
      const now = new Date().toISOString();
      const { touched: restored, writes, review } = recoverDelegationsAtBoot(session, now, (ids, text, i18n) => queueDelivery(session, ids, 'held', text, i18n));
      if (review) reviewSessions.push(session);
      const touched = this.deliveryBatches.holdWaitingAtBoot(session) || restored; // Hold each restored batch waiter individually. Timers are not restored.
      for (const entry of writes) { this.writeLocks.add(entry.delegationId); this.writeRecoveries.push({ sessionId: session.id, ...entry }); }
      if (touched) { try { store.save(session); } catch { /* Persist on the next save. */ } }
    }
    this.worktrees = new Worktrees(store); // Create before recoverAtBoot checks results with containingWorktree.
    recoverAtBoot(this.subSessionDeps);
    // Synchronously move large completed delegation text out of headers into a table. Save only changed headers and remove rows for missing delegations or sessions.
    for (const session of this.sessions.values()) { try { if (this.archiveDelegationTexts(session)) this.saveHead(session); } catch { /* The next save persists the smaller header. Text is already in the table. */ } }
    try { store.pruneDelegationRecords(keepDelegationIds(this.sessions.values())); } catch { /* Remove leftover rows at next startup. */ }
    // Delete command delegation output files for pruned records and files no record references.
    void this.sweepCommandOutputs(store.takeStaleOutputFiles());
    // For unknown command outcomes, check shell identity including start time and record the reason. Restore write claims if alive or unverifiable. Never terminate the process.
    void this.checkUnknownCommands();
    // Treat legacy sessions without read history as read through their last change. Persist on next save.
    for (const session of this.sessions.values()) session.seenAt ??= session.updatedAt;
    // Announce registered delegation scripts before installing the guide script. Continue startup on failure.
    configureShellScripts(this.settings.delegation?.shellScripts ?? []);
    prepareShellDelegationGuard(store.directory);
    // Load explicit engine executable paths into memory before the first engine lookup.
    initEnginePaths(store.directory);
    setSkillsOff(this.settings.skillsOff ?? []);
    const notifyChanged = changed;
    // Even on a full UI broadcast, pass the session ID separately when the badge to recount is known.
    this.changedGlobal = batchSessionChanges((countId, scope) => {
      notifyChanged(undefined, undefined, scope);
      if (scope === 'pane-sets') return;
      this.attentionCounts.announce(countId, this.sessions, session => this.attentionOf(session), id => this.store.isTemporary(id),
        this.scheduleRequests.attention().length, counts => this.attentionOut({ kind: 'attention-count', ...counts }));
    });
    this.changed = (sessionId, _turnId, scope, alreadyCounted) => {
      if (!sessionId) return this.changedGlobal(undefined, scope);
      if (!alreadyCounted) this.attentionCounts.mark(sessionId);
      notifyChanged(sessionId, undefined, scope);
    };
    this.folders = store.readFolders();
    this.projects = store.readProjects();
    this.engineRequests = createEngineRequests({
      engineInfo: id => this.engineInfo[id],
      settings: () => ({ engineEnabled: this.settings.engineEnabled, engineAutoUpdate: this.settings.engineAutoUpdate }),
      setEngineInfo: (id, info) => { this.setEngineInfo(id, info); this.delegationPolicy.applyFirstLoginDefaults(id, info.state === 'ready', firstRunOpen(this.firstRun), () => this.engineViews()); },
      closing: () => this.closing,
      changed: () => this.changed(),
      dataDir: store.directory,
      engine: id => this.engines[id],
      modelStore: store,
      loginRemoved: id => Boolean(this.settings.engineLogins?.[id]?.removed),
      accounts: engine => this.accounts(engine),
      checkAccount: (id, notify, boot) => this.accountStatus.check(id, undefined, false, notify, boot),
      refreshAccount: id => this.accountStatus.refresh(id),
      engineDeletingAccount: id => this.accountAuth.engineDeletingAccount(id),
      wakeFolderWaiters: () => wakeFolderWaiters(this.folderWakeDeps),
      snapshot: () => this.snapshot(),
      activeCount: id => this.engineActiveCount(id),
      holdEngines: match => this.holdKeptEngines(match),
    });
    this.skills = createSkillRequests({
      dataDir: store.directory,
      skillSettings: () => this.settings,
      writeSkillSetting: (key, value) => {
        const next: AppSettings = { ...this.settings };
        if (value === undefined) delete next[key]; else next[key] = value;
        this.store.saveSettings(next);
        this.settings = next;
      },
      projects: () => this.projects,
      checkedProject: path => this.checkedProject(path),
      closing: () => this.closing,
      changed: () => this.changed(),
      delegationSetting: () => this.delegationPolicy.setting(),
      engines: this.engines,
      installing: id => this.policyContext().installing(id),
      engineInfo: (id, accountId) => accountId ? { ...this.engineInfo[id], models: this.accountStatus.state(accountId).models } : this.engineInfo[id],
      // Skill translation spends no credits because it is automatic. Pass false as the fifth argument.
      workerAccount: (id, accountId) => this.workerAccount('', '', id, accountId, false),
      ...this.languages,
    });
    this.mcpRequests = createMcpRequests({
      parkedEngines: sessionId => this.keepalive.parked(sessionId),
      mcpSettings: () => this.settings,
      consented: () => Boolean(this.settings.approvalConsent),
      writeMcpSetting: (key, value) => {
        const next: AppSettings = { ...this.settings };
        if (value === undefined) delete next[key]; else next[key] = value;
        this.store.saveSettings(next);
        this.settings = next;
      },
      store: this.store,
      project: id => this.projects.get(id),
      hasProject: id => this.projects.has(id),
      session: id => this.sessions.get(id),
      changed: () => this.changed(),
      snapshot: () => this.snapshot(),
      sessionSnapshot: id => this.snapshot(id),
      saveHead: session => this.saveHead(session),
      runBusy: id => this.active.has(id) || this.preparing.has(id),
      closing: () => this.closing,
      reportError: (text, i18n) => this.reportError(text, i18n),
      bridge: () => this.providerBridge,
      engineLanguageOf: this.languages.engineLanguageOf,
      approvalClosed:(session, turn, signal) => this.approvalClosed(session, turn, signal),
      autoApprove: (session, turn, fields) => this.autoApprove(session, turn, fields),
      openApproval: (session, turn, signal, fields, body, bodyI18n) => this.openApproval(session, turn, signal, fields, body, bodyI18n),
      toolAutoLines: this.toolAutoLines,
    });
    this.localProviderRequests = createLocalProviderRequests({
      localProviders: () => this.settings.localProviders,
      saveLocalProviders: providers => { this.replaceSettings(this.store.saveLocalProviders(providers)); },
      pendingOpencodeCheck: () => this.engineRequests.pendingCheck('opencode'),
      checkOpencode: () => this.engineRequests.checkEngine('opencode'),
      reportError: text => this.reportError(text),
      closing: () => this.closing,
      changed: () => this.changed(),
      snapshot: () => this.snapshot(),
    });
    this.accountStatus = createAccountStatus({
      engineLoginRemoved: engine => Boolean(this.settings.engineLogins?.[engine]?.removed),
      engine: engine => this.engines[engine],
      models: this.engineRequests.models,
      bootSlots: this.engineRequests.bootSlots,
      engineInfo: id => this.engineInfo[id],
      setEngineInfo: (id, info) => { this.setEngineInfo(id, info); this.delegationPolicy.applyFirstLoginDefaults(id, info.state === 'ready', firstRunOpen(this.firstRun), () => this.engineViews()); },
      snapshot: () => this.snapshot(),
      accountById: id => this.accountById(id),
      accountRef: account => this.accountRef(account),
      accountAuthBlocked: (id, allowToken) => this.accountAuth.blocked(id, allowToken),
      accountLoginView: id => this.accountAuth.accountLoginView(id),
      serverEdition: () => this.serverEdition,
      closing: () => this.closing,
      changed: () => this.changed(),
      directory: store.directory,
      checkEngine: (id, quiet, settled) => settled ? this.engineRequests.engineCheckSettled(id) : this.engineRequests.checkEngine(id, false, false, quiet),
    });
    this.accountAuth = createAccountAuth({
      newChatAccounts: () => this.settings.newChat?.accounts,
      engineLogins: () => this.settings.engineLogins,
      commitSettings,
      accountLoginFns: engine => ({ loginAccount: this.engines[engine].loginAccount, logoutAccount: this.engines[engine].logoutAccount }),
      engineLoginFns: engine => {
        const target = this.engines[engine];
        return target.login && target.logout ? { login: (signal, remote) => target.login!(signal, { remote }), logout: () => target.logout!() } : undefined;
      },
      accountStatus: this.accountStatus,
      commitAccountSettings: parts => this.accountRequests.commitAccountSettings(parts),
      announceProviderAccounts: () => this.accountRequests.announce(),
      isInstallStarting: engine => this.engineRequests.isInstallStarting(engine),
      checkEngine: (engine, settled) => settled ? this.engineRequests.engineCheckSettled(engine) : this.engineRequests.checkEngine(engine),
      accountById: id => this.accountById(id),
      accountRef: account => this.accountRef(account),
      accounts: engine => this.accounts(engine),
      accountUsers: id => this.accountUsers(id),
      accountBusy: id => this.accountBusy(id),
      engineLoginBlocked: (engine, accountRef, subject) => this.engineLoginBlocked(engine, accountRef, subject),
      engineLoginBusy: engine => this.engineLoginBusy(engine),
      engineBusy: engine => this.engineBusy(engine),
      holdEngines: match => this.holdKeptEngines(match),
      closing: () => this.closing,
      changed: () => this.changed(),
      snapshot: () => this.snapshot(),
      directory: store.directory,
    });
    this.commitDecisions = createDecisionCommit((engine, id) => decisionAccountSource(engine, id, this.startAccount),
      id => this.accountById(id)?.engine);
    this.commitDecisions(this.decisionFields());
    this.accountRequests = createAccountRequests({
      accountSettings: () => this.settings,
      commitSettings,
      accounts: engine => this.accounts(engine),
      accountById: id => this.accountById(id),
      engineAccountCaps: id => ({ accounts: this.engines[id].capabilities.accounts, login: Boolean(this.engines[id].loginAccount) }),
      serverEdition: () => this.serverEdition,
      directory: store.directory,
      refreshAccount: id => this.accountStatus.refresh(id),
      advanceAccountGeneration: id => this.accountStatus.advanceGeneration(id, this.accountStatus.generationOf(id)),
      changed: () => this.changed(),
      snapshot: () => this.snapshot(),
      accountAuthBlocked: id => this.accountAuth.blocked(id),
      assertAccountPickable: id => this.accountAuth.assertPickable(id),
      engineLoginBlocked: (engine, accountRef, subject) => this.engineLoginBlocked(engine, accountRef, subject),
      accountRemoving: id => this.accountAuth.removing(id),
      providerLinkOf,
      bridge: () => this.providerBridge,
      storeMcpSecrets: values => this.mcpRequests.storeSecrets(values),
    });
    this.settingsHelper = createSettingsHelper({
      settings: () => this.settings,
      commitSettings,
      newChatDefault: () => this.newChatDefault(),
      engineViews: () => this.engineViews(),
      accountState: account => this.accountStatus.state(account),
      accountBlocked: account => Boolean(this.accountAuth.blocked(account)),
      defaultModel: engine => this.engines[engine].defaultModel,
      recoverySettings: () => this.recoverySettings(),
      session: id => this.sessions.get(id),
      sessions: () => this.sessions.values(),
      project: id => this.projects.get(id),
      isTemporary: id => this.store.isTemporary(id),
      saveSession: session => this.store.save(session),
      busy: id => this.active.has(id) || this.preparing.has(id),
      createSession: (request, language) => this.creator.createSessionFrom(request, undefined, language),
      uiLocale: () => this.uiLanguage ?? this.uiLocale,
      workspacePath: () => this.workspace.path,
      ...this.languages,
      checkAction:(action, remote) => {
        const checked = readAppRequest(action, this.requestInput);
        if (remote) this.assertRemoteVisible(checked);
        assertTemporaryAllowed(checked, id => this.store.isTemporary(id));
        return checked;
      },
      appSettings: this.appSettings,
      mcp: this.mcpRequests,
      delegation: this.delegationPolicy,
      setRecovery: value => this.setRecovery(value),
      setSessionMemory: (session, off) => this.memoryContext.setSessionMemory(session, off),
      changed: sessionId => this.changed(sessionId),
      snapshot: sessionId => this.snapshot(sessionId),
    });
    this.browserOrigins = createBrowserOrigins({
      openApproval: (session, turn, signal, fields, body, bodyI18n) => this.openApproval(session, turn, signal, fields, body, bodyI18n),
      readOrigins: key => this.store.readBrowserOrigins(key),
      addOrigin: (key, origin) => this.store.addBrowserOrigin(key, origin),
      removeOrigin: (key, origin) => this.store.removeBrowserOrigin(key, origin),
      readGrants: key => this.store.readBrowserActionGrants(key),
      removeGrant: (key, origin, risk) => this.store.removeBrowserActionGrant(key, origin, risk),
      projectKey: folder => this.browserTarget(folder).key,
      knownFolders: () => [...[...this.projects.values()].map(item => item.path), ...[...this.sessions.values()].map(item => item.projectPath),
        ...this.worktrees.views(() => undefined, this.workspace.path ?? null)
          .filter(record => record.stage !== 'removed' && !record.outOfRoot && record.kind !== 'copy').map(record => record.dir)],
      reportError: (text, i18n) => this.reportError(text, i18n),
      stopped: (sessionId, turnId) => this.browserStopped.has(`${sessionId}:${turnId}`),
      consented: () => Boolean(this.settings.approvalConsent),
      attemptOrigins: this.browserAttemptOrigins,
    });
    this.browserCowork = createBrowserCowork({
      handoffs: this.browserHandoffs,
      exchange: (...args) => this.browserExchanger.exchange(...args),
      finish: (session, turn, action, result) => this.finishBrowserCall(session, turn, action, result),
      openApproval: (session, turn, signal, fields, body, bodyI18n) => this.openApproval(session, turn, signal, fields, body, bodyI18n),
      session: sessionId => this.sessions.get(sessionId),
      resume: (session, text, requestId) => this.finishSend(session, { kind: 'send', sessionId: session.id, requestId, text }).then(() => undefined),
      saveTurn: (session, turn) => { try { this.saveRunTurn(session, turn); } catch (error) { this.storage.set(error); } },
      reportError: (text, i18n) => this.reportError(text, i18n),
      sendHandoffEnd: (entry, tabs, result) => this.browserExchanger.endTabs(entry, tabs, result),
      usedTabs: attemptId => this.browserExchanger.usedTabs(attemptId),
      save: session => { try { this.store.save(session); } catch (error) { this.storage.set(error); } },
      changed: sessionId => this.changed(sessionId),
      ...this.languages,
      stopped:(sessionId, turnId) => this.browserStopped.has(`${sessionId}:${turnId}`),
      pushStep: pushBrowserStep,
      safeUrl: safeStepUrl,
      projectKey: folder => this.browserTarget(folder).key,
      addGrant: (key, origin, risk) => this.store.addBrowserActionGrant(key, origin, risk),
      directory: store.directory,
      pruneEvidenceSoon: () => this.browserEvidence.pruneSoon(),
    });
    // Pass only the functions needed for the request-wide budget.
    this.budget = new BudgetWiring({
      session: id => this.sessions.get(id), sessions: () => this.sessions.values(),
      save: session => this.saveSessionQuietly(session), saveHead: session => this.saveHead(session), changed: () => this.changed(),
      stopMain: sessionId => this.stop(sessionId, 'budget'),
      stopDelegation: (sessionId, id) => stopDelegationRun(this.delegationRuns, this.delegationApprovals, this.sessions, this.orphanRecovered, sessionId, id),
      holdQueue: (session, reason, i18n) => this.holdQueue(session, reason, false, undefined, i18n), drain: session => this.drain(session),
      cancelRecovery: session => { this.dropRecovery(session, 'cancelled'); },
      busy: id => this.active.has(id) || this.preparing.has(id) || this.sendPreparing.has(id) || this.restarting.has(id) || this.planning.has(id),
      preparingBudget: id => this.sendPreparing.get(id)?.budget,
      announce: (session, event) => this.announce(session, event), ...this.languages, now: () => Date.now(),
    }, { unit: () => budgetUnitOf(this.settings.requestBudget) }); // Read the budget unit from in-memory settings without disk access.
    // Pass only required fields to confirm project relocation. Access later initializations only inside arrows.
    this.relocateCommit = createRelocateCommit({
      ...relocateCommitStoreDeps(this.store),
      project: id => this.projects.get(id),
      sessions: this.sessions,
      folders: this.folders,
      worktreeRecords: () => this.worktrees.allRecords(),
      replaceWorktrees: records => this.worktrees.replaceRecords(records),
      ruleTargets: () => this.settings.ruleTargets,
      setRuleTargets: next => { this.settings.ruleTargets = next as AppSettings['ruleTargets']; },
      vault: { quiesce: keys => this.checkpoints.quiesce(keys), archiveMoves: pairs => this.checkpoints.archiveMoves(pairs), forgetKeys: keys => this.checkpoints.forgetKeys(keys) },
      runGit: (cwd, args) => gitRun(cwd, args),
      holdAdmin: paths => holdAdminPaths(this.writeHolds, id => this.releaseWrite(id), paths),
      relocateSchedules: map => this.scheduleRequests.relocatePaths(map),
      invalidateFolders: paths => { this.folderStatus.invalidatePaths(paths); for (const path of paths) this.projectFileAccess.invalidateFolder(path); },
      restartGithubWatch: () => startGithubWatch(this.store, this.githubHooks()),
      changed: () => this.changed(),
      snapshot: () => this.snapshot(),
      notify: (text, i18n) => this.reportError(text, i18n),
      holdEngines: match => this.keepalive.hold(scope => match(scope.projectPath)),
      suspendWatches: paths => this.watchSuspends.suspend(paths, folders => this.folderStatus.suspendWithin(folders)),
    });
    // Project relocation inputs. Pass the populated sessions map by value and access later initializations only inside arrows.
    this.projectRelocateDeps = {
      project: id => this.projects.get(id),
      projects: () => this.projects.values(),
      workspaceRoot: () => this.workspace.path,
      workspacePath: () => this.workspace.path,
      restartRequired: () => this.workspace.restartRequired,
      dataDirectory: () => this.store.directory,
      sessions: this.sessions,
      delegationRuns: this.delegationRuns,
      mainApplying: this.mainApplying,
      writeLocks: this.writeLocks,
      writeHolds: this.writeHolds,
      active: this.active,
      preparing: this.preparing,
      sendPreparing: this.sendPreparing,
      restarting: this.restarting,
      planning: { has: id => this.planning.has(id) },
      sessionFolders: () => this.folders.values(),
      worktrees: () => this.worktrees.allRecords(),
      schedules: () => this.scheduleRequests.projectPaths().map(projectPath => ({ projectPath })),
      ...relocateStoreReads(this.store),
      adminHeld: path => [...this.writeHolds.values()].some(hold => hold.kind === 'admin' && (withinPath(hold.key, path) || withinPath(path, hold.key))),
      precheckRunning: path => this.scheduleRequests.precheckRunningWithin(path),
      creatingPrWithin: path => isCreatingPrWithin(path),
      githubReadingWithin: path => isReadingWithin(path),
      sourceReading: projectId => [...this.docReads.values()].some(entry => entry.projectId === projectId && !entry.settled) || [...this.projectKicks].some(key => key.startsWith(`p:${projectId}:`)),
      runGit: (cwd, args) => gitRun(cwd, args),
      commit: (plan, options) => this.relocateCommit.commit(plan, options),
      notify: (text, i18n) => this.reportError(text, i18n),
    };
    this.workScans = createWorkScans(this.engineImportDeps());
    const importHandlers = engineImportHandlers(this.engineImportDeps());
    this.workRuns = createWorkRuns(this.workRunDeps(importHandlers['engine-import-open']));
    this.workRuns.recover();
    this.appRequests = { ...this.budget.handlers(id => this.snapshot(id)), ...skillHandlers(this.skills), ...engineHandlers(this.engineRequests), ...scheduleHandlers(this.scheduleRequests, () => aiCallScope.active()), ...mcpHandlers(this.mcpRequests), ...appSettingHandlers(this.appSettings, engine => this.engineRequests.checkEngine(engine), () => this.engineRequests.autoUpdateSettingsChanged(), () => clearApprovalOverrides(this.sessions.values(), next => this.saveHead(next), id => this.changed(id), () => this.snapshot())), ...accountHandlers(this.accountRequests, { engineEnabled: () => engineEnabledMap(this.settings.engineEnabled), refuseNewWork: () => { this.refuseUnsaved(); this.refuseRestartWait(); }, session: id => this.sessions.get(id), setSessionModel: (session, request) => setSessionModel(this.sessionModelDeps(), session, request) }), ...accountStatusHandlers(this.accountStatus), ...accountAuthHandlers(this.accountAuth), ...localProviderHandlers(this.localProviderRequests), ...delegationPolicyHandlers(this.delegationPolicy), ...delegationSteerTextHandlers({ session: id => this.sessions.get(id), compose: (session, ids, cutLong) => composeDelivery(this.deliveryDeps, session, ids, { delivered: true, cutLong }), legacyCut: (session, engine) => appActionToolsOn(this.appActionsOn(), session, engine) }), ...settingsHelperHandlers(this.settingsHelper), ...browserOriginHandlers(this.browserOrigins), ...commandAllowHandlers(createCommandAllowRequests({ session: id => this.sessions.get(id), saveHead: next => this.saveHead(next), changed: id => this.changed(id), snapshot: id => this.snapshot(id) })), ...projectFolderHandlers(createProjectFolderRequests({ project: id => this.projects.get(id), dataDirectory: () => this.store.directory, saveProject: project => this.store.saveProject(project), changed: () => this.changed(), snapshot: () => this.snapshot() })), ...projectRelocateHandlers(createProjectRelocateRequests(this.projectRelocateDeps)), ...sessionApprovalHandlers(createSessionApprovalRequests({ session: id => this.sessions.get(id), approvalConsent: () => Boolean(this.settings.approvalConsent), saveHead: next => this.saveHead(next), changed: id => this.changed(id), snapshot: id => this.snapshot(id) })), ...autoCompactHandlers(this.autoCompactRequests), ...recoverySettingsHandlers(this.recoverySettingsRequests), ...cliHandlers(this.cliDeps), ...importHandlers, ...migrateHandlers(this.workScans, this.workRuns), ...importSummaryHandlers(createImportSummaryRequests(this.importSummaryDeps())), ...conversationTagHandlers(createConversationTagRequests({ tags: () => this.settings.tags ?? [], commitSettings, session: id => this.sessions.get(id), saveHead: next => this.saveHead(next), changed: id => this.changed(id), snapshot: id => this.snapshot(id) })),
      ...fileFavoriteHandlers({
        storage: store.favorites,
        session: id => this.sessions.get(id),
        project: id => this.projects.get(id), sessions: () => this.sessions.values(),
        worktree: path => this.worktrees.containing(path), changed: id => this.changed(id), dataDir: store.directory
      }),
      // Supply the resource view only with the app data directory, registered local providers, sessions and run status, and delegation runs.
      ...systemResourcesHandlers({ dataDirectory: () => this.store.directory, localProviders: () => this.settings.localProviders,
        sessions: this.sessions, running: id => this.active.has(id),
        delegationRuns: () => this.delegationRuns.values() }),
      ...createTransferRequests(store, () => this.newChatLanguage(), { sessions: this.sessions, folders: this.folders, projects: this.projects, workRoot: () => this.workspace.path, tags: () => this.settings.tags ?? [], commitSettings, busy: id => this.syncBusy(id), trusted: () => this.trusted(), create: (request, seed) => this.creator.createSessionFrom(request, undefined, undefined, seed), commit: (id, mutate) => { const session = this.sessions.get(id); if (!session) throw new Error('transfer-missing-target'); this.saveSession(session, mutate); this.changed(id); }, remove: id => { this.deleteSession.remove(id); }, changed: () => this.changed(), snapshot: () => this.snapshot(), paneSets: request => this.appRequests[request.kind](request as never, false, false) }, transferExtras({ projects: () => [...this.projects.values()], visibleEngines: () => visibleEngineIds(this.engineInfo, undefined, engineEnabledMap(this.settings.engineEnabled)), skills: this.skills, mcp: this.mcpRequests, servers: () => this.mcpRequests.servers() })),
      ...settingsCompareHandlers(createSettingsCompareRequests({ settings: () => this.settings, commitSettings, engineReady: engine => Boolean(engineEnabledMap(this.settings.engineEnabled)[engine] && this.engineInfo[engine]?.available), replySummaryModels: () => store.replySummaries.models(), setReplySummaryModels: models => store.replySummaries.setModels(models), subSessionLimitChanged: () => wakeFolderWaiters(this.folderWakeDeps), changed: () => this.changed() })),
      ...replySummaryHandlers(createReplySummaryRequests({ session: id => this.sessions.get(id), storage: this.store.replySummaries, directory: () => this.store.directory, targetOf: session => this.targetOf(session), filledCopies: (session, turns) => store.filledCopies(session, turns), summarizer: engine => this.engines[engine].capabilities.summary ? this.engines[engine].summarize?.bind(this.engines[engine]) : undefined, accountModels: (engine, account) => (account ? this.accountStatus.state(account).models : engineModels(this.engineInfo[engine].models, this.engines[engine].fallbackModels))?.map(model => model.id), defaultModel: engine => this.engines[engine].defaultModel, accountRef: account => this.refOf(account), ...this.languages })),
      ...paneSetHandlers(this.paneSetRequests),
      ...projectGroupHandlers(createProjectGroupRequests({ groups: () => this.settings.projectGroups ?? [], filters: () => this.settings.projectFilters ?? [], commitSettings, project: id => this.projects.get(id), projects: () => this.projects.values(),
        commitProject: next => { this.store.saveProject(next); this.projects.set(next.id, next); }, changed: () => this.changed(), snapshot: () => this.snapshot() })),
      ...attachmentClipHandlers(createAttachmentClipRequests({ refuseNewWork: () => { this.refuseUnsaved(); this.refuseRestartWait(); }, session: id => this.sessions.get(id), requireFileMutation: session => this.requireFileMutation(session), commitPending: (sessionId, build) => this.commitPendingAttachments(sessionId, build), commitComposer: (sessionId, build) => commitComposerAttachments(this.pendingDeps(), sessionId, build), snapshot: id => this.snapshot(id) })) };
    this.skills.syncCustomSkillEngineContext();
    this.settingsHelper.recover();
    this.retention = createDataRetention({ store, closing: () => this.closing, writeRunActive: () => [...this.delegationRuns.values()].some(run => run.write),
      pruneCheckpoints: () => this.pruneCheckpoints(),
      sessions: () => this.sessions, undoSession: () => this.undoable?.session,
      writeLocks: this.writeLocks, mutateWrite: (s, d, fn) => this.mutateWrite(s, d, fn), worktrees: { allRecords: () => this.worktrees.allRecords(), forget: records => this.worktrees.forget(records) }, changed: () => this.changed() });
    this.retention.start();
    // After loading settings and projects, honor autosave for candidates whose archive outcomes were finalized by startup recovery.
    store.takeRecoveredOutcomes();
    this.memoryContext.recoverAutoSave();
    // Restart clears in-memory claims, removing blocks on pending and failed worktrees. Restore each setup claim at startup.
    for (const record of this.worktrees.views(() => undefined, null)) if (record.kind === 'worktree' && (record.stage === 'setup-failed' || record.stage === 'preparing')) this.restorePrepHold(record);
    this.seedFolderRootHistory();
    // Register snapshot protection for rewind operations and branches before startup cleanup can run.
    // Also protect write delegation snapshots (base, candidate start, result, and before and after apply or undo).
    this.checkpoints.setProtector(() => [...store.restoreProtectedCheckpoints(), ...this.branchProtectedCheckpoints(), ...delegationProtectedCheckpoints(this.sessions.values(), this.undoable),
      ...protectedTurnCheckpoints(this.sessions.values(), this.active, this.undoable)], () => this.pruneCheckpoints());
    // On restart mark file rewinds interrupted mid-write as incomplete.
    this.fileRestore = new RestoreService({
      store, vault: this.checkpoints,
      session: id => this.sessions.get(id),
      saveHead: session => store.saveHead(session, false),
      currentKey: session => writeTargetKey(session.projectPath),
      gitHead: dir => gitHeadState(dir),
      claim: (key, apply) => this.claimRestoreScope(key, undefined, apply ? 'apply' : 'undo'),
      changed: () => this.changed(),
      closing: () => this.closing,
    });
    this.fileRestore.recover();
    // After loading sessions, use the database project path to determine whether interrupted project moves completed or rolled back.
    this.relocateCommit.recover();
    // After reconciling interrupted writes, wake remaining schedules and migrated pending results.
    void this.recoverWriteDelegations()
      .then(() => this.settleAllMainApplies())
      .then(() => resumeWriteReviews(reviewSessions,
        (sessionId, delegationId, attemptId) => this.delegationView({ kind: 'delegation-view', action: 'apply', sessionId, delegationId, attemptId, skipConflicts: true }, true),
        session => this.drain(session)))
      .catch(error => logLine('backend', `시작 때 예약 적용을 깨우지 못했어. ${message(error)}`));
    this.terminalEvents = new TerminalEvents(store.directory, (sessionId, lines) => this.terminalLines(sessionId, lines),
      message => this.reportError(message));
    // Workspace writes from the changes view use the instruction editor's safe overwrite.
    const writeText = createWorkFileWriter(this.files, (path, version) => this.recordAppWrite(path, version));
    this.gitChanges = new GitChanges({ writeText }, () => notifyChanged(undefined, undefined, 'git'));
    this.projectFileAccess = new ProjectFiles({ writeText }, store.directory, (from, to) => {
      if (store.renameFavorites(from, to)) this.changed();
    });
    this.domainRequests = {
      ...noteHandlers(createNoteRequests({ store, closing: () => this.closing, exporting: () => this.exporting, setExporting: value => { this.exporting = value; }, exportText: (destination, text, saveTarget) => this.files.exportText(destination, text, saveTarget) })),
      ...boardHandlers(createBoardRequests({ boards: this.boards, closing: () => this.closing, session: sessionId => this.sessions.get(sessionId), importFiles: (sessionId, paths, uploadId, names, scenes) => importAttachmentFiles(this.attachmentImportDeps(), sessionId, paths, uploadId, names, scenes) })),
      ...ruleHandlers(this.rules, this.memoryContext.previewMemory, id => this.refOf(id),
        { input: this.engineInputDeps, tools: (session, turn) => this.appToolsFor(session, turn), dataDirectory: this.store.directory },
        (engine, session) => ({ locale: this.uiLocale, delivery: this.engines[engine].appRules, noActions: this.engines[engine].appRulesNoActions, full: effectiveApproval(session ?? {}, this.settings.newChat?.approval) === 'full' })),
      ...exportHandlers(this.exports),
      ...sourceHandlers(this.projectSourceAdd, projectId => this.projects.get(projectId)),
      ...commonMemoryHandlers(this.commonMemoryRequests),
    };
    this.multiSend = createMultiSendRequests({ dataDirectory: store.directory, writableFiles: sessionId => this.writableFilesFor(sessionId), session: id => this.sessions.get(id),
      send: (value, remote, tempVisible, sentFrom) => this.handleRequest(value, remote, tempVisible, sentFrom), shared: this.sharedAttachments, closing: () => this.closing,
      received: (session, requestId) => receivedRequest(session, requestId) !== undefined || Boolean(session.queue?.some(item => item.id === requestId))
        || session.turns.some(turn => turn.steers?.some(steer => steer.id === requestId)) });
    const saved = store.readWorkspace();
    const explicit = saved?.overrideReleasedFor === process.env.LAIR_NEXT_LAUNCH_ID
      ? undefined : process.env.LAIR_NEXT_WORK_ROOT;
    // On first run suggest LairWork under the home directory regardless of launch location. Preserve explicit workspace arguments.
    const suggestedPath = explicit ? resolve(explicit) : saved?.path ?? join(homedir(), DEFAULT_ROOT_NAME);
    this.suggestedByDefault = !explicit && !saved?.path;
    this.workspace = { path: saved && (!explicit || suggestedPath === saved.path) ? saved.path : null,
      suggestedPath, pendingPath: null, restartRequired: false };
    this.firstRun = store.readFirstRun() ?? { step: 1 };
    if (trustedHost) this.bindTrustedHostContext(trustedHost);
  }

  /** Bind trusted host ID and boot generation. Identical values are a no-op. Reject differences and recover only once. */
  bindTrustedHostContext(context: TrustedHostContext): void {
    if (!identifier.test(context.hostId) || !Number.isSafeInteger(context.bootGeneration) || context.bootGeneration < 1) {
      throw new WireError(wire('wireRequests.service.trustUnknown'), '이 컴퓨터의 신뢰 정보를 확인할 수 없어.');
    }
    const next = { hostId: context.hostId.toLowerCase(), bootGeneration: context.bootGeneration };
    if (this.trustedHost) {
      if (this.trustedHost.hostId === next.hostId && this.trustedHost.bootGeneration === next.bootGeneration) return;
      throw new WireError(wire('wireRequests.service.trustAlreadyBound'), '이 컴퓨터의 신뢰 정보가 이미 묶여 있어.');
    }
    this.trustedHost = next;
    if (!this.hostRecovered) {
      this.store.recoverReceiptsOnBoot(next.hostId, next.bootGeneration);
      this.hostRecovered = true;
    }
  }

  /** Check engines in the background to avoid delaying the window, then notify the UI. */
  /**
   * Bind the provider account bridge before initialize from the runtime creator. Without send (no parent), skip ID announcements.
   * server indicates the Node server edition. Recheck provider account status when keys arrive.
   */
  bindProviderBridge(send: ((message: ProviderAccountsMessage | McpSecretKeysMessage | McpSecretStoreMessage | McpOAuthOpenMessage | ProviderKeyStoreMessage) => void) | undefined, server: boolean): void {
    this.providerBridge = send;
    this.serverEdition = server;
    this.providerKeysOff?.();
    this.providerKeysOff = watchProviderKeys(() => this.accounts(), this.accountStatus, () => this.closing, () => this.changed());
  }

  async initialize(): Promise<void> {
    sweepTransferPackages(this.store.directory);
    // Prepare an empty neutral directory for folderless sessions and register it as broad scope to disable Git and file views even before the first request.
    // After data relocation, update old neutral paths so child creation and rewind use the current path.
    try { setupNoFolder(this.store.directory, this.sessions.values()); }
    catch (error) { logLine('backend', `no-folder cwd setup failed: ${message(error)}`); }
    this.accountRequests.announce();
    this.mcpRequests.announceSecretKeys();
    // Delete the previous run's temporary store. On failure log only the path, excluding session contents.
    await this.tempArea.sweepPreviousLogged(text => this.reportError(text));
    await this.terminalEvents.start();
    // Reconcile interrupted worktree creation with Git's worktree list in the background to keep the UI responsive.
    void this.worktrees.reconcile((sessionId, worktreeId, dir) => {
      const session = this.sessions.get(sessionId);
      return session ? session.worktreeId === worktreeId && (dir === undefined || within(dir, session.projectPath)) : undefined;
    }).then(changed => { if (changed) this.changed(); }).catch(error => this.reportError(`작업트리 기록을 확인하지 못했어. ${message(error)}`));
    // Preload saved models and check engines and additional accounts in open session order, up to three concurrently. The provider check below covers OpenCode.
    this.engineRequests.startup(this.sessions.values(), ['opencode'], ids => this.accountStatus.prefillModels(ids));
    void this.localProviderRequests.refresh().catch(error => this.reportError(message(error)));
    // Watch checks for open PRs with one timer stopped in close.
    startGithubWatch(this.store, this.githubHooks());
    // Reconcile 'starting' schedules, check once just after startup, then set a timer aligned to minute boundaries.
    this.scheduleRequests.recover();
    // Rearm scheduled continuation timers.
    this.rearmRecoveries();
    this.budget.bootRestore(this.sessions.values()); // Keep saved usage and stops, discard open time intervals, and close idle open budgets.
    this.scheduleRequests.armTimer();
    this.scheduleRequests.tick();
    await this.findUpgradeBackup();
  }

  // ---- Versions and updates ----

  private upgradeFolder = '';
  private upgradeBackup: Snapshot['about']['upgradeBackup'] = null;
  /** Copy of app update state received from the main process. Make no decisions here. */
  private appUpdate: UpdateStatus | undefined;

  setAppUpdate(status: UpdateStatus): void {
    this.appUpdate = status;
    this.changed();
  }

  /** Find the latest pre-update backup by timestamped name in creation order. A missing directory means no backup. */
  private async findUpgradeBackup(): Promise<void> {
    this.upgradeFolder = upgradeBackupFolder(await realpath(this.store.directory).catch(() => this.store.directory));
    try {
      const names = (await readdir(this.upgradeFolder, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && upgradeBackupName(entry.name)).map(entry => entry.name).sort();
      const name = names.at(-1);
      this.upgradeBackup = name ? { name, path: join(this.upgradeFolder, name), ...upgradeBackupName(name)! } : null;
    } catch { this.upgradeBackup = null; }
  }


  /** Unregistered management-style claim for queuing new runs during engine updates. */
  private engineUpdateHold(engine: EngineId): WriteHold | undefined {
    return engineUpdateRunning(engine) ? { kind: 'admin', sessionId: `${ENGINE_UPDATE_HOLD}${engine}`, key: '', at: Date.now() } : undefined;
  }

  /** Active accepted requests on this engine. */
  private engineActiveCount(id: EngineId): number {
    return engineRunCount(id, { active: this.active, session: sessionId => this.sessions.get(sessionId), engineOf: session => this.engineOf(session), delegations: this.delegationRuns });
  }

  /** Block logout while requests use this engine's credentials. Grok uses app login and has no delegation workers. */
  private engineBusy(id: EngineId): boolean {
    for (const [sessionId, run] of this.active) {
      const session = this.sessions.get(sessionId);
      const turn = run.turnId ? session?.turns.find(item => item.id === run.turnId) : undefined;
      if ((turn?.execution?.engine ?? (session ? this.engineOf(session) : undefined)) === id) return true;
    }
    // Delegation workers using the engine default account also need its credentials for research, generation, verification, and write candidates.
    for (const session of this.sessions.values()) {
      for (const item of session.delegations ?? []) {
        if (item.status !== 'running' || item.mode === 'command') continue;
        if (item.mode === 'write' ? item.write?.attempts.some(attempt => attemptLive(attempt) && attempt.engine === id && !attemptAccount(item, attempt)) : item.engine === id && !item.account) return true;
      }
    }
    return false;
  }

  // ---- Additional accounts ----

  /** Additional accounts, filtered by engine if supplied. */
  private accounts(engine?: EngineId): EngineAccount[] {
    const list = this.settings.accounts ?? [];
    return engine ? list.filter(item => item.engine === engine) : list;
  }

  private accountById(id: string | undefined): EngineAccount | undefined {
    return id ? this.accounts().find(item => item.id === id) : undefined;
  }

  /** Rejection reason for requests specifying a removed engine login. */
  private engineLoginBlocked(engine: EngineId, accountRef?: string | null, subject: LoginSubject = '대화') {
    return engineLoginBlock(engine, subject, (!accountRef || accountRef === DEFAULT_ACCOUNT) && this.settings.engineLogins?.[engine]?.removed === true);
  }

  private assertEngineLogin(engine: EngineId, accountRef?: string | null, subject: LoginSubject = '대화'): void {
    assertEngineLoginAvailable(this.engineLoginBlocked(engine, accountRef, subject));
  }

  /** Engine login alias for run history snapshots. The UI supplies fallback text when absent. */
  private engineLoginName(engine: EngineId): string | undefined {
    return this.settings.engineLogins?.[engine]?.name;
  }

  /**
   * Block login removal while requests, compactions, workers, or engine terminals use its credentials.
   * Follow accountBusy deletion rules. Terminal claims lack account information, so count all for the engine.
   */
  private engineLoginBusy(engine: EngineId): boolean {
    for (const [sessionId, run] of this.active) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      const turn = run.turnId ? session.turns.find(item => item.id === run.turnId) : undefined;
      const record = run.compactionId ? session.compactions?.find(item => item.id === run.compactionId) : undefined;
      const runEngine = turn?.execution?.engine ?? record?.engine ?? this.engineOf(session);
      const runAccount = turn ? turn.execution?.account?.id : record ? record.account : session.account;
      if (runEngine === engine && !runAccount) return true;
    }
    for (const session of this.sessions.values()) {
      for (const item of session.delegations ?? []) {
        if (item.status !== 'running' || item.mode === 'command') continue;
        if (item.mode === 'write' ? item.write?.attempts.some(attempt => attemptLive(attempt) && attempt.engine === engine && !attemptAccount(item, attempt)) : item.engine === engine && !item.account) return true;
      }
    }
    return engineChildCounts(engine).terminals > 0;
  }

  /** Derive account directories from engine and ID without persisting them. */
  private accountRef(account: EngineAccount): AccountRef {
    const ref: AccountRef = { id: account.id, home: accountHome(this.store.directory, account.engine, account.id) };
    return account.provider ? { ...ref, provider: providerLinkOf(account) } : ref;
  }

  /** Number of sessions selecting this account. */
  private accountUsers(id: string): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.account === id) count++;
    return count;
  }

  /** Block disconnection and deletion while requests, compactions, or summaries use this account's credentials. */
  private accountBusy(id: string): boolean {
    for (const [sessionId, run] of this.active) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      const turn = run.turnId ? session.turns.find(item => item.id === run.turnId) : undefined;
      const record = run.compactionId ? session.compactions?.find(item => item.id === run.compactionId) : undefined;
      if (turn?.execution?.account?.id === id || record?.account === id) return true;
    }
    // Also protect credentials used by active research, generation, and write workers.
    for (const session of this.sessions.values()) {
      for (const item of session.delegations ?? []) {
        if (item.status !== 'running') continue;
        if (item.mode === 'write') { if (item.write?.attempts.some(attempt => attemptLive(attempt) && attemptAccount(item, attempt)?.id === id)) return true; }
        else if (item.account?.id === id) return true;
      }
    }
    return false;
  }

  // ---- Delegation ----

  /** Use the supplied policy's default delegation account map frozen at request start without recomputing it. No default without a policy (e.g. skill translation). */
  private policyContext(session?: Session, policy?: ResolvedPolicy, noCredits?: true): PolicyReadiness {
    return { engines: this.engines, info: this.engineInfo,
      ...(policy?.rules.delegationAccounts ? { delegationAccounts: policy.rules.delegationAccounts } : {}),
      installing: id => Boolean(engineInstallJob(id) || this.engineRequests.isInstallStarting(id) || engineUpdateRunning(id) || engineHasLeftoverInstall(id)),
      ...policyAccounts(this.startAccount),
      engineEnabled: engineEnabledMap(this.settings.engineEnabled),
      screenAccountBlocked: (id, model) => {
        const account = this.accountById(id);
        if (account?.provider?.kind !== 'local') return false;
        const link = { config: account.provider };
        return localLightRun({ ...link, model: selectedLocalModel(link, model) });
      },
      noCredits,
      forEachRunning: add => this.forEachRunningDelegation(add),
      engineLoginBlocked: engine => this.engineLoginBlocked(engine, undefined, '대상'),
      defaultCreditUse: engine => this.settings.engineLogins?.[engine]?.creditUse === true,
      ...(session ? { main: this.delegationMain(session) } : {}) };
  }

  /** Resolve delegation targets centrally, mapping targets to roles. With an empty list, auto uses this session's engine, model, effort, and account. Recheck just before launch. */
  private resolveTarget(session: Session, policy: ResolvedPolicy, mode: WorkerModeId | 'screen', given: { target?: DelegateTargetInput; role?: RoleId; fromSchedule?: boolean }, calling: Turn | undefined, language: InstructionLanguage): { selected?: ResolvedTarget; error?: string; errorI18n?: WireText; errorCode?: string } {
    const engine = this.engineOf(session);
    if (!engine) return { error: engineText(ENGINE_TEXT.delegateResults, language).appChanged };
    const main = autoMain({ engine, model: session.model, effort: session.effort, speed: session.speed, account: session.account ?? undefined }, calling?.execution);
    const fromSchedule = given.fromSchedule || (calling && this.fromSchedule(session.id, calling.id)) ? true : undefined;
    const context = this.policyContext(session, policy, fromSchedule);
    const resolved = resolveDelegationTarget({ ...given, mode, policy, main, context, language, engineEnabled: context.engineEnabled,
      startFallbackOrder: (policy.rules.startFallback ?? this.settings.recovery?.startFallback) ? this.settings.recovery?.order : undefined });
    if (fromSchedule && resolved.selected) resolved.selected.fromSchedule = true;
    return resolved;
  }

  private fromSchedule(sessionId: string, turnId: string): boolean {
    return fromScheduleRun({ session: id => this.sessions.get(id), isRunTurn: id => this.scheduleRequests.isRunTurn(id), budgetOrigin: ref => this.budget.budgets.current(ref)?.origin }, sessionId, turnId);
  }

  private readonly scheduleOrigin = scheduleOriginOf((sessionId, turnId) => this.fromSchedule(sessionId, turnId));

  /** Count active delegations app-wide, once per live write candidate, excluding commands. */
  private forEachRunningDelegation(add: (engine: EngineId, accountId: string | undefined) => void): void {
    for (const session of this.sessions.values()) {
      for (const item of session.delegations ?? []) {
        if (item.status !== 'running' || item.mode === 'command') continue;
        if (item.mode === 'write') {
          for (const attempt of item.write?.attempts ?? [])
            if (attemptLive(attempt)) add(attempt.engine, attemptAccount(item, attempt)?.id);
        } else if (item.engine) add(item.engine, item.account?.id);
      }
    }
  }

  /** On every worker failure regardless of handoff, mark the account (or engine default) limited for quota errors and merge reported windows. Save only changes. */
  private markWorkerLimited(engine: EngineId, accountId: string | undefined, error: unknown): void {
    const next = workerLimitState(accountId ? this.accountStatus.info(accountId) : this.engineInfo[engine], engine, error);
    if (!next) return;
    if (accountId) this.accountStatus.setInfo(accountId, next); else this.setEngineInfo(engine, next);
    this.changed();
  }

  /**
   * After quota or overload failures without results, select and record the next unused list target in handoffs. Return undefined to preserve the failure if none is available.
   * Write candidates switch independently. Change the delegation target only when update is true.
   */
  private handoffTarget(session: Session, item: Delegation, reason: keyof typeof HANDOFF_REASONS, from: { engine: EngineId; model: string; account?: { id: string; name: string } },
    mode: WorkerModeId, ctx: DelegationHandoff, update: boolean, note = ''): { engine: EngineId; model: string; effort?: string; speed?: string; account?: { id: string; name: string }; ref?: AccountRef } | undefined {
    // Search at most the list length. Never reuse slots recorded in ctx.used.
    const listed = ctx.policy.roles[ctx.role].targets.length;
    const context = { ...this.policyContext(session, ctx.policy, true), candidates: undefined,
      limitFrom: workerLimitTarget(reason, from, ctx) };
    for (let tries = 0; tries < listed; tries++) {
      const { selected: target } = selectRoleTarget(ctx.policy, ctx.role, mode, context, this.languages.engineLanguageOf(session), ctx.used);
      if (!target) return undefined;
      ctx.used.add(target.index);
      const accountId = targetAccountId(target, context.main, context.delegationAccounts);
      const account = this.workerAccount(session.id, item.turnId, target.engine, accountId, false);
      if (account.error) continue;
      const label = (side: { engine: EngineId; model: string; account?: { name: string } }) => `${ENGINE_LABELS[side.engine]} ${side.model} · ${side.account?.name ?? '기본 계정'}`;
      const to = { engine: target.engine, model: target.model, ...(account.account ? { account: account.account } : {}) };
      item.handoffs = [...(item.handoffs ?? []), { from: label(from), to: label(to), reason: `${note}${HANDOFF_REASONS[reason]}`, cause: reason, id: randomUUID().slice(0, 8), at: new Date().toISOString() }];
      if (update) retargetDelegation(item, target, account.account);
      this.saveSessionQuietly(session, item.id);
      this.changed();
      return { engine: target.engine, model: target.model, ...(target.effort ? { effort: target.effort } : {}), ...(target.speed ? { speed: target.speed } : {}), ...(account.account ? { account: account.account } : {}), ...(account.ref ? { ref: account.ref } : {}) };
    }
    return undefined;
  }

  /** Remove delegation run records and progress together. */
  private dropDelegationRun(id: string): void {
    const sessionId = this.delegationRuns.get(id)?.sessionId;
    if (sessionId) this.budget.delegationRunEnded(sessionId, id);
    this.delegationRuns.delete(id);
    this.delegationActivity.drop(id);
  }

  /**
   * Ask for one command approval on the delegation card independently of session requests. Post it on the card and attention list, then await allow, deny, or cancel.
   * Serialize approvals per delegation. Cancel on worker abort, delegation end, or shutdown. With idle true (retry), ask even for completed records.
   */
  private delegationApproval(sessionId: string, delegationId: string, request: EngineApproval, idle: boolean): Promise<ApprovalDecision> {
    // Show the full command on the card. Reject oversized commands without asking if they cannot be displayed in full.
    if ((request.command ?? '').length > 65536) return Promise.resolve('decline');
    const entry = this.delegationApprovals.get(delegationId) ?? { sessionId, waiting: 0, queue: Promise.resolve() };
    this.delegationApprovals.set(delegationId, entry);
    entry.waiting++;
    const ask = (): Promise<ApprovalDecision> => {
      const session = this.sessions.get(sessionId);
      const item = session?.delegations?.find(candidate => candidate.id === delegationId);
      if (!session || !item || this.closing || entry.cancelled || request.signal.aborted || (!idle && item.status !== 'running')) return Promise.resolve('cancel');
      return new Promise<ApprovalDecision>(resolve => {
        let done = false;
        const settle = (decision: ApprovalDecision): void => {
          if (done) return;
          done = true;
          request.signal.removeEventListener('abort', onAbort);
          if (entry.pending === pending) entry.pending = undefined;
          this.budget.delegationWaiting(sessionId, delegationId, false); // Exclude user wait time from the budget for allow, deny, and cancel alike.
          resolve(decision);
          this.changed(sessionId);
        };
        const onAbort = (): void => settle('cancel');
        const pending = { id: randomUUID(), command: (request.command ?? ''), cwd: redactProviderKeys(request.cwd ?? item.directory).slice(0, 2000),
          reason: redactProviderKeys(request.reason ?? '').slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''), at: new Date().toISOString(), settle };
        request.signal.addEventListener('abort', onAbort, { once: true });
        entry.pending = pending;
        this.budget.delegationWaiting(sessionId, delegationId, true);
        this.announce(session, { kind: 'delegation', turnId: item.turnId, delegationId: item.id, body: DELEGATION_APPROVAL_TEXT, bodyI18n: wire('wireWork.attention.delegationApproval') });
        this.changed(sessionId);
        this.approvalWatch.get(delegationId)?.();
      });
    };
    const next = entry.queue.then(ask, ask);
    entry.queue = next.catch(() => undefined);
    const release = (): void => { if (--entry.waiting <= 0 && this.delegationApprovals.get(delegationId) === entry) this.delegationApprovals.delete(delegationId); };
    next.then(release, release);
    return next;
  }

  /** Allow or deny on the card. Throw for completed or mismatched approvals. */
  private delegationApprovalDecide(sessionId: string, delegationId: string, approvalId: string, decision: 'accept' | 'decline'): Snapshot {
    const entry = this.delegationApprovals.get(delegationId);
    if (!entry || entry.sessionId !== sessionId || !entry.pending || entry.pending.id !== approvalId) throw new WireError(wire('wireRequests.service.approvalGone'), '이미 끝났거나 찾을 수 없는 승인이야.');
    entry.pending.settle(decision);
    return this.snapshot(sessionId);
  }

  /** Retry research or generation on the next listed target after quota or overload failures without results, once per target. Rethrow all other failures unchanged. */
  private async handoffDelegation(sessionId: string, id: string, failure: unknown, mode: WorkerModeId, ctx: DelegationHandoff, signal: AbortSignal,
    launch: (target: { engine: EngineId; model: string; effort?: string; speed?: string; ref?: AccountRef }) => Promise<WorkerResult>): Promise<WorkerResult> {
    let error = failure;
    for (;;) {
      const session = this.sessions.get(sessionId);
      const item = session?.delegations?.find(entry => entry.id === id);
      const reason = item?.engine ? workerLimitReason(item.engine, error) : undefined;
      if (!session || !item?.engine || !item.model || !reason || this.closing || signal.aborted || item.status !== 'running' || mode === 'check') throw error;
      const before = { engine: item.engine, model: item.model, ...(item.account ? { account: item.account } : {}) };
      const next = this.handoffTarget(session, item, reason, before, mode, ctx, true);
      if (!next) throw error;
      // Retain the previous run's account and reported usage separately across handoffs.
      const partial = (error as { partial?: Partial<WorkerResult> } | undefined)?.partial;
      item.priorUsage = [...(item.priorUsage ?? []), { ...before, ...(partial?.usage !== undefined ? { usage: partial.usage } : {}),
        ...(partial?.models?.length ? { engineModels: partial.models } : {}), ...(partial?.costUsd !== undefined ? { costUsd: partial.costUsd } : {}) }];
      this.saveSessionQuietly(session, item.id);
      // Rerunning the same record elsewhere after quota or overload counts as one delegation and one retry. End as stopped if denied.
      const over = this.budget.chargeItem(session, item, { delegations: 1, retries: 1, reviews: item.role === 'review' ? 1 : 0, checks: item.mode === 'check' ? 1 : 0 });
      if (over) throw Object.assign(new Error(over), { name: 'AbortError' });
      try { return await launch(next); } catch (reason) { error = reason; }
    }
  }

  /** Main session engine and additional account used as worker account defaults. */
  private delegationMain(session: Session): { engine: EngineId; account?: string } | undefined {
    const engine = this.engineOf(session);
    if (!engine) return undefined;
    return { engine, ...(session.account ? { account: session.account } : {}) };
  }

  private delegationAccountReadiness(id: string) {
    return delegationAccountReadiness(id, this.accountById(id), this.accountAuth, this.serverEdition, key => this.accountStatus.state(key));
  }

  /**
   * Resolve account and execution environment just before spawning. No account ID means engine default (empty result). For deleted, mismatched, or unavailable accounts,
   * return a rejection reason without falling back. Record only ID and name. Keep the key inside the execution environment.
   */
  private workerAccount(sessionId: string, turnId: string, engine: EngineId, accountId: string | undefined, useCredits = true): { ref?: AccountRef; account?: { id: string; name: string }; error?: string; errorI18n?: WireText } {
    return resolveWorkerAccount({
      engineLoginBlocked: target => this.engineLoginBlocked(target, undefined, '대상'),
      engineInfo: target => this.engineInfo[target],
      defaultCreditUse: target => this.settings.engineLogins?.[target]?.creditUse === true,
      readiness: id => this.delegationAccountReadiness(id),
      turnAccountId: (session, turn) => this.sessions.get(session)?.turns.find(item => item.id === turn)?.execution?.account?.id,
      refOf: (id, turn) => this.refOf(id, turn),
    }, sessionId, turnId, engine, accountId, useCredits);
  }

  private queueTurn(session: Session): string | undefined {
    const last = session.turns.at(-1);
    if (this.storage.error || this.preparing.has(session.id) || session.recovery || !last || (last.status !== 'running' && last.status !== 'waiting-approval')) return;
    // Late attachment responses from prior turns can add missing image records.
    if (session.turns.some(item => item !== last && (item.id === last.id || item.steers?.some(step => step.attachments?.length)))) return;
    if (this.isCurrent(session, last)) return last.id;
  }
  /** Save the header only. During runs or attachment preparation save everything to include in-memory answer fragments, and after save errors include unsaved results. */
  private saveHead(next: Session, current?: string): void { this.store.saveHead(next, this.active.has(next.id) || this.preparing.has(next.id) || Boolean(this.storage.error), current); }
  /** Save only the request row for live events and approvals. After save errors write everything to include in-memory changes. */
  private saveRunTurn(session: Session, turn: Turn, withHead = false): void { if (this.storage.error) this.store.save(session); else this.store.saveTurn(session, turn.id, withHead); }

  /**
   * All three engines support delegation, restart, and browser tools. Offer delegation only when enabled with a worker engine available.
   * Offer restart and continue regardless of delegation settings.
   */
  private appToolsFor(session: Session, turn: Turn): AppTool[] | undefined {
    // Withhold delegation, preview browser, and restart-and-continue tools from temporary sessions.
    if (session.temporary) return [];
    if (session.settingsAssistant) return [this.settingsHelper.tool(session, turn)];
    const engine = turn.execution?.engine;
    if (!engine || (!SCREEN_ENGINES.includes(engine) && !isAcpEngine(engine))) return undefined;
    // Grok reattaches tools on each resume, so older sessions receive the same list as Claude on their next request.
    // Codex gets browser tools only at session start (dynamicTools). Omit them when resuming older sessions started without them because the model cannot call them.
    // Older sessions also get delegation and restart tools through the app MCP endpoint opened per attempt. The connector separates them by APP_MCP_TOOL_NAMES.
    const bound = engine === 'codex' ? session.engineThreads?.[this.turnSlot(turn)] : undefined;
    const tools: AppTool[] = [];
    const setting = this.delegationPolicy.forSession(session);
    const policy = setting.resolve(engine);
    const policyInvalid = setting.policyInvalid;
    if (setting.enabled) {
      tools.push({ name: 'delegate', description: delegateDescription(this.languages.engineLanguageOf(session), appActionToolsOn(this.appActionsOn(), session, engine), hasDelegableExtraAccount(engineEnabledMap(this.settings.engineEnabled), this.accounts())), inputSchema: delegateSchema(this.languages.engineLanguageOf(session)),
        call: (args, signal) => this.startDelegation(session.id, turn.id, args, signal, policy, policyInvalid) });
    }
    // Always provide the task card tool to record deliverables and completion criteria first and report budget usage even with delegation disabled.
    tools.push(this.budget.cardTool(session, turn));
    const targetsText = engineText(ENGINE_TEXT.aiTargetsTool, this.languages.engineLanguageOf(session));
    tools.push({ name: 'ai_targets', description: targetsText.description,
      inputSchema: { type: 'object', properties: { refresh: { type: 'boolean', description: targetsText.refresh } }, additionalProperties: false },
      annotations: { readOnlyHint: true },
      call: async args => this.aiTargetsFor(session, turn, args, { policy, policyInvalid }) });
    if (setting.enabled || session.delegations?.some(item => item.mode === 'write')) {
      tools.push({ name: 'apply_delegation', description: engineText(ENGINE_TEXT.applyTool, this.languages.engineLanguageOf(session)).description, inputSchema: applySchema(this.languages.engineLanguageOf(session)),
        call: async args => this.scheduleMainApply(session.id, turn.id, args) });
    }
    tools.push({ name: 'restart_and_continue', description: restartDescription(this.languages.engineLanguageOf(session)), inputSchema: restartSchema(this.languages.engineLanguageOf(session)),
      call: (args, signal) => this.startRestartAsk(session.id, turn.id, args, signal) });
    if (appActionToolsOn(this.appActionsOn(), session, engine)) tools.push(...this.appActions.tools(session, turn, this.languages.engineLanguageOf(session)));
    // gatewayTools filters out session types barred from mcp_find and mcp_call.
    tools.push(...this.mcpRequests.gatewayTools(session, turn));
    if (engine === 'codex') tools.push(...(bound?.threadId && !bound.browserTools ? [] : this.browserAppTools(session, turn, this.legacyBrowserTools(session, turn)) ?? []));
    else if (SCREEN_ENGINES.includes(engine)) tools.push(...this.browserAppTools(session, turn) ?? []);
    return tools.length ? tools : undefined;
  }

  /**
   * ai_targets reads saved values only, without quota checks, login, model refreshes, or AI calls.
   * With refresh true, schedule only stale subscription quota checks via checkLimits or checkAccountLimits without waiting. Those handlers enforce guards.
   */
  private aiTargetsFor(session: Session, turn: Turn, args: Record<string, unknown>, fixed: { policy: ResolvedPolicy; policyInvalid: boolean }): { text: string } {
    // Share the delegate tool's request policy so both tools resolve the same account even if the default changes mid-request.
    const policy = fixed.policy;
    const language = this.languages.engineLanguageOf(session);
    const defaultName = engineText(SERVICE_ENGINE_TEXT.defaultAccount, language);
    // An unreadable policy blocks delegation. Report nothing allowed and not ready.
    const unreadable = fixed.policyInvalid;
    const limitedTargets = policy.rules.allowedTargets !== 'all';
    // Only for restrictive policies, include model permission (any allowed effort) and the list of permitted efforts.
    const modelAllowOf = (engine: EngineId, accountId: string | undefined, models: readonly EngineModel[]): AiTargetsAccountInput['modelAllow'] => {
      if (!limitedTargets) return undefined;
      const account = accountId ?? DEFAULT_ACCOUNT;
      return Object.fromEntries(models.map(model => {
        const efforts = (model.efforts?.map(item => item.value) ?? []).filter(effort => !unreadable && targetAllowed(policy, { engine, model: model.id, account, effort }));
        const allowed = !unreadable && (efforts.length > 0 || targetAllowed(policy, { engine, model: model.id, account }));
        return [model.id, { allowed, ...(model.efforts?.length ? { efforts } : {}) }];
      }));
    };
    const policyOf = (context: PolicyReadiness, engine: EngineId, accountId: string | undefined, models: readonly EngineModel[], fallbackModel: string | undefined): { allowed: boolean; ready: boolean; readyReason?: string } => {
      const account = accountId ?? DEFAULT_ACCOUNT;
      // Permission aggregates any matching model and effort pair because rules can specify effort. Readiness uses the first (primary) model.
      const allowed = !unreadable && (models.length ? models : [{ id: fallbackModel ?? '', label: '' }]).some(model =>
        [undefined, ...(model.efforts?.map(item => item.value) ?? [])].some(effort => targetAllowed(policy, { engine, model: model.id, account, ...(effort ? { effort } : {}) })));
      if (unreadable) return { allowed: false, ready: false, readyReason: 'policy-unreadable' };
      const mode = this.engines[engine].capabilities.workerModes?.[0] ?? 'research';
      const checked = targetReadiness({ engine, model: models[0]?.id ?? fallbackModel ?? '', account }, mode, context);
      return { allowed, ready: Boolean(checked.target), ...(checked.reasonCode ? { readyReason: checked.reasonCode.code } : {}) };
    };
    // Resolve per-engine delegation account defaults, their source layers, and actual accounts for omitted selections solely from the frozen policy map.
    const accountsOf = (): NonNullable<AiTargetsInput['policy']['delegationAccounts']> => {
      const main = this.delegationMain(session);
      const out: NonNullable<AiTargetsInput['policy']['delegationAccounts']> = {};
      const on = engineEnabledMap(this.settings.engineEnabled);
      for (const id of ENGINE_IDS) {
        if (isRetiredEngine(id) || !on[id]) continue;
        const value = policy.rules.delegationAccounts?.[id];
        const source = policy.accountSources[id];
        out[id] = { ...(value !== undefined && source ? { representative: { value, source } } : {}),
          omitted: targetAccountId({ engine: id, model: '' }, main, policy.rules.delegationAccounts) ?? DEFAULT_ACCOUNT };
      }
      return out;
    };
    const collect = (): AiTargetsInput => {
      // Reread on every collection so newly scheduled checks appear as checking.
      const views = this.engineViews(false);
      const context = this.policyContext(session, policy);
      const enabled = engineEnabledMap(this.settings.engineEnabled);
      const engines = aiTargetEngines({ views, enabled, context, defaultName, limitedTargets, engineLogins: this.settings.engineLogins,
        readsLimits: id => Boolean(this.engines[id].readLimits), loginName: id => this.engineLoginName(id),
        authKind: accountId => this.accountStatus.state(accountId).account?.kind, policyOf, modelAllowOf,
        modelsSourceOf: id => this.engineRequests.models.aiSource(id, this.engineInfo[id].models) });
      const requests: AiTargetsRequestInput[] = [];
      for (const [sessionId, run] of this.active) {
        const owner = this.sessions.get(sessionId);
        if (!owner) continue;
        const thisConversation = sessionId === session.id;
        if (run.compactionId) {
          const item = owner.compactions?.find(entry => entry.id === run.compactionId);
          const account = item?.account ? this.accountById(item.account) : undefined;
          if (item) requests.push({ thisConversation, kind: 'compaction', engine: item.engine, model: item.model, ...(account ? { account: { id: account.id, name: account.name } } : {}) });
          continue;
        }
        const execution = owner.turns.find(item => item.id === run.turnId)?.execution;
        if (execution) requests.push({ thisConversation, turnId: run.turnId, kind: 'request', engine: execution.engine, model: execution.model, ...(execution.account ? { account: execution.account } : {}),
          ...(execution.effort ? { effort: execution.effort } : {}) });
      }
      const delegations = runningDelegations(this.aiTargetsDelegationDeps, session.id);
      return { now: Date.now(), engines, requests, delegations,
        note: engineText(ENGINE_TEXT.aiTargetsTool, language).note + ' ' + engineText(LIMIT_ACCOUNT_SWITCH, language),
        policy: { allowedTargets: policy.rules.allowedTargets, source: policy.ruleSources.allowedTargets, ...(unreadable ? { unreadable: true } : {}), delegationAccounts: accountsOf() } };
    };
    let input = collect();
    if (args.refresh === true) {
      // Schedule only stale subscription quotas with no check underway and a last attempt over five minutes ago. Never wait or include raw errors.
      let started = false;
      const built = buildAiTargets(input);
      for (const engine of built.engines) for (const account of engine.accounts) {
        if (account.kind === 'default' && this.settings.engineLogins?.[engine.id]?.removed) continue;
        if (!shouldRefreshLimits(account.limits, input.now)) continue;
        started = true;
        void (account.kind === 'default' ? this.accountStatus.engineLimits(engine.id) : this.accountStatus.accountLimits(account.id)).catch(() => undefined);
      }
      // Collect again to show scheduled accounts as checking.
      if (started) input = collect();
    }
    return { text: JSON.stringify(buildAiTargets(input)) };
  }

  /** Preview browser tools for Claude, Codex, and Grok. Offer even on browserless hosts and explain rejection on invocation. */
  private browserAppTools(session: Session, turn: Turn, legacy = false): AppTool[] | undefined {
    return createBrowserAppTools(this.languages.engineLanguageOf(session), legacy, (tool, action, signal) => this.browserToolCall(session.id, turn.id, tool, action, signal));
  }

  /** Codex sessions started with browser tools before browserToolsVersion 2. Omit newer tools and block agent downloads. */
  private legacyBrowserTools(session: Session, turn: Turn): boolean {
    if (turn.execution?.engine !== 'codex') return false;
    const bound = session.engineThreads?.[this.turnSlot(turn)];
    return !!bound?.threadId && !!bound.browserTools && bound.browserToolsVersion !== 2;
  }


  /** The runtime creator binds the desktop browser bridge. Without it (Node server), reject browser tools with a reason. */
  bindBrowserBridge(send: ((message: BrowserCall | BrowserCancel | BrowserForget) => void) | null): void { this.browserBridge = send; }

  /** Bind the main process app action bridge. Without it (Node server), reject execution tools with a reason. */
  bindAppActionBridge(send: ((message: AppActionBridgeMessage) => void) | null): void { this.appActions.bind(send); }

  /** Route app-action-result replies from the main process to pending calls. Drop late replies with no waiter. */
  receiveAppActionResult(reply: unknown): void { this.appActions.receive(reply); }

  /**
   * For AI-sent instructions, start with the narrower approval mode of the sending request and receiving session (ask < workspace < full).
   * If the sender was deleted, use senderApproval captured on receipt, defaulting to ask to prevent privilege escalation.
   */
  private approvalFor(session: Session, sentFrom: SentFrom | undefined): ApprovalMode {
    return approvalWithSender(effectiveApproval(session, this.settings.newChat?.approval), sentFrom, (id, turnId) => this.sessions.get(id)?.turns.find(item => item.id === turnId)?.execution?.approval);
  }

  /**
   * Report plan step changes after the runtime updates the card. Save only this request row and notify through changed.
   * Do not rebuild previews or full snapshots.
   */
  private refreshAppActionCard(session: Session, turn: Turn): void {
    if (!this.sessions.has(session.id)) return;
    try { this.store.saveTurn(session, turn.id); }
    catch (error) { this.reportError(`앱 동작 계획 상태를 저장하지 못했어. ${message(error)}`); }
    this.changed(session.id);
  }

  /**
   * Exclude a session from merge claim checks only for viaAppAction calls matching the plan executor's freshly registered worktree and action
   * while that request is still active in the session. Consume the registration once. Return undefined if absent.
   */
  private takeAppActionMergeExempt(request: Extract<AppRequest, { kind: 'worktree-merge' }>, viaAppAction: boolean): ReadonlySet<string> | undefined {
    if (!viaAppAction || !this.appActionMergeExempt.size) return undefined;
    for (const [sessionId, token] of this.appActionMergeExempt) {
      // Require the step's unique one-time token so another AI call cannot claim the same worktree and action exemption.
      const stepToken = (request as { planStepToken?: unknown }).planStepToken;
      if (typeof stepToken !== 'string' || stepToken !== token.stepToken) continue;
      if (token.worktreeId !== request.worktreeId || token.action !== request.action || this.active.get(sessionId)?.turnId !== token.turnId) continue;
      this.appActionMergeExempt.delete(sessionId);
      return new Set([sessionId]);
    }
    return undefined;
  }

  /**
   * Plan card worktree inputs. For merges and base sync, read the preview and uncommitted change fingerprint. Follow mergeChange claim checks
   * excluding only the caller session. Read only, take no claims, and report blockers in problem without throwing.
   */
  private appActionMergeBasis(worktreeId: string, action: 'merge' | 'sync-base' | 'clean' | 'recheck', sessionId: string, light: boolean): Promise<AppActionMergeBasis> {
    return readAppActionMergeBasis(action, sessionId, light, {
      record: () => this.mergeRecord(worktreeId, action === 'clean' || action === 'recheck'),
      running: async () => {
        const running = new Map<string, string>();
        for (const id of this.active.keys()) {
          const other = this.sessions.get(id);
          if (other) running.set(id, await realpath(other.projectPath).catch(() => other.projectPath));
        }
        return running;
      },
      blocked: (key, running, verb, own) => this.branchBlocked(key, running, verb, undefined, own),
      delegationBlock: dir => this.syncBaseDelegationBlock(dir),
      preview: () => this.worktrees.previewMerge(worktreeId),
      fingerprint: dir => uncommittedFingerprint(dir),
    });
  }

  /** Reread worktree state just before execution (full HEAD OID and optional uncommitted change fingerprint). Return an empty object for missing worktrees. */
  private async appActionMergeLive(worktreeId: string, withFingerprint: boolean): Promise<{ dir?: string; head?: string; fingerprint?: string }> {
    const record = this.worktrees.get(worktreeId);
    if (!record) return {};
    const [head, fingerprint] = await Promise.all([
      headOid(record.dir).catch(() => undefined),
      withFingerprint ? uncommittedFingerprint(record.dir).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    return { dir: record.dir, ...(head ? { head } : {}), ...(fingerprint ? { fingerprint } : {}) };
  }

  /** On confirmed session deletion, worktree cleanup, or project removal, ask the desktop to release agent tabs and sharing. Delivery failure must not block the request. */
  private forgetBrowser(sessionIds: string[], folders: string[], projectKeys: string[]): void {
    if (!this.browserBridge) return;
    try { this.browserBridge({ kind: 'browser-forget', sessionIds, folders, projectKeys }); } catch { /* Without a desktop there are no tabs to release. */ }
  }

  /** Route main process browser results to pending calls (src/backend/browser-exchange.ts). */
  receiveBrowserResult(data: unknown): void { this.browserExchanger.receive(data); }

  /** Route desktop notifications ending human tab control to the return waiter (src/backend/browser-wait.ts). */
  receiveBrowserHuman(data: unknown): void { this.browserCowork.waits.human(data); }

  /** Browser project key and assigned worktree port for browser_list candidate probes. browser-target.ts shares these rules with browser-panel's targetOf. */
  private browserTarget(folder: string): { key: string; port?: number } {
    return browserTargetOf(folder, this.projects.values(), this.worktrees.views(() => undefined, this.workspace.path ?? null));
  }

  /**
   * For main model browser calls, check request liveness, stop state, mode, and capture limits before dispatching to the desktop.
   * Always ask about external origins regardless of approval mode. Never allow automatically.
   */
  private browserToolCall(sessionId: string, turnId: string, tool: string, action: BrowserAction, signal: AbortSignal): Promise<BrowserCallReply> {
    return this.browserEvidence.whileLive(sessionId, turnId, () => browserToolCallInner(this.browserToolCallDeps, sessionId, turnId, tool, action, signal));
  }

  /** Project relocation inputs. Build value fields in the constructor before assembling appRequests because it populates sessions. */
  private readonly projectRelocateDeps: ProjectRelocateDeps;
  /** Project relocation confirmation (project-relocate/commit.ts). */
  private readonly relocateCommit: RelocateCommit;
  readonly watchSuspends = createWatchSuspends();

  private readonly browserToolCallDeps: BrowserToolCallDeps = {
    isTemporary: sessionId => this.store.isTemporary(sessionId),
    dataDirectory: () => this.store.directory,
    workspacePath: () => this.workspace.path,
    sessions: () => this.sessions,
    closing: () => this.closing,
    hasBrowserBridge: () => !!this.browserBridge,
    browserStopped: this.browserStopped,
    browserHandoffs: this.browserHandoffs,
    browserShotsPending: this.browserShotsPending,
    browserStepPending: this.browserStepPending,
    browserPrepares: this.browserPrepares,
    engineLanguageOf: session => this.languages.engineLanguageOf(session),
    isCurrent: (session, turn) => this.isCurrent(session, turn),
    filesFor: sessionId => this.filesFor(sessionId),
    browserExchange: (...args) => this.browserExchanger.exchange(...args),
    finishBrowserCall: (session, turn, action, result) => this.finishBrowserCall(session, turn, action, result),
    askOrigin: (...args) => this.browserOrigins.ask(...args),
    coworkHandoff: (...args) => this.browserCowork.handoff(...args),
    coworkApproveAction: (...args) => this.browserCowork.approveAction(...args),
    coworkTakeover: (...args) => this.browserCowork.takeover(...args),
    effectIntent: createEffectIntent(row => this.store.automation.appendEffect(row), (id, result, label) => this.store.automation.updateEffectResult(id, result, label)),
  };

  private readonly branchCreateDeps: BranchCreateDeps = {
    sessions: () => this.sessions,
    closing: () => this.closing,
    workspacePath: () => this.workspace.path,
    hasProject: projectId => this.projects.has(projectId),
    snapshot: sessionId => this.snapshot(sessionId),
    textLanguageOf: session => this.languages.textLanguageOf(session),
    engineCapabilities: engine => this.engines[engine].capabilities,
    keepEffort: (engine, model, effort, account) => this.keepEffort(engine, model, effort, account),
    reproduceInput: (source, at, kind, send) => this.reproduceInput(source, at, kind, send),
    sendFirst: (session, firstId, spec) => this.sendFirst(session, firstId, spec),
    compareStart: (sessionId, turnId) => this.fileRestore.compareStart(sessionId, turnId),
    duplicateCopies: (fromSessionId, toSessionId, attachments) => this.files.duplicateCopies(attachmentRoot(this.fileTargetDeps, fromSessionId), fromSessionId, toSessionId, attachments),
    readRestoreOp: id => this.store.readRestoreOp(id),
    saveSession: (session, inside) => this.store.save(session, inside),
    saveSessionWithWorktree: (session, value, inside) => this.store.saveSessionWithWorktree(session, value, inside),
    saveDraft: (sessionId, text, expectedRevision) => this.store.saveDraft(sessionId, text, expectedRevision),
    saveBranch: (fromSessionId, toSession, save) => this.memoryContext.saveBranch(fromSessionId, toSession, save),
    worktreeRecord: id => this.worktrees.get(id),
    commitWorktree: record => this.worktrees.commit(record),
    reportError: (text, i18n) => this.reportError(text, i18n),
    changed: () => this.changed(),
  };

  private readonly commandStartDeps: CommandStartDeps = {
    sessions: () => this.sessions,
    closing: () => this.closing,
    maintenance: () => Boolean(this.maintenance),
    ...this.languages,
    policySetting: () => this.delegationPolicy.setting(),
    commandDefaultMinutes: COMMAND_DEFAULT_MINUTES,
    outputFolder: OUTPUT_FOLDER,
    storeDirectory: () => this.store.directory,
    saveSession: (session, delegationId) => this.store.save(session, { delegationId }),
    storageSet: fault => this.storage.set(fault),
    delegationApproval: (sessionId, delegationId, request, idle) => this.delegationApproval(sessionId, delegationId, request, idle),
    requestApproval: (...args) => this.approvalRoute.requestApproval(...args),
    approvalClosed: (session, turn, signal) => this.approvalClosed(session, turn, signal),
    reserveWrite: (id, kind, sessionId, key) => this.reserveWrite(id, kind, sessionId, key),
    releaseWrite: id => this.releaseWrite(id),
    waitingForOf: holder => this.waitingForOf(holder),
    chargeBudget: (...args) => this.budget.charge(...args),
    delegationStarted: (...args) => this.budget.delegationStarted(...args),
    worktreeEnvFor: path => this.worktreeEnvFor(path),
    commandRunOf: id => this.delegationRuns.get(id)?.command,
    trackRun: (id, run) => { this.delegationRuns.set(id, run); },
    finishCommand: (sessionId, id, outcome) => this.finishCommand(sessionId, id, outcome),
    noSteerTail: (turn, session) => this.noSteerTail(turn, session),
    changed: () => this.changed(),
  };

  /** Record action counts, blocked navigation, and captures. Build model text and images plus internal structured results (src/backend/browser-call-result.ts). */
  private finishBrowserCall(session: Session, turn: Turn, action: BrowserAction, result: BrowserResult): Promise<BrowserCallReply> {
    return finishBrowserCall({ dataDirectory: () => this.store.directory, engineLanguageOf: this.languages.engineLanguageOf, saveSession: value => this.store.save(value),
      storageSet: error => this.storage.set(error), changed: sessionId => this.changed(sessionId), pruneEvidenceSoon: () => this.browserEvidence.pruneSoon() }, session, turn, action, result);
  }

  /**
   * On completion, failure, interruption, unknown outcome, or stop, cancel desktop commands for the attempt, settle pending calls, and clear attempt-only origins.
   * Shared by request finalization (run) and shutdown (close).
   */
  private endBrowser(sessionId: string, turn: Turn, reason: BrowserCancel['reason']): void {
    const attemptId = turn.attemptId;
    this.mcpRequests.end(turn.id, sessionId);
    this.browserStopped.delete(`${sessionId}:${turn.id}`);
    this.browserShotsPending.delete(turn.id);
    this.browserStepPending.delete(turn.id);
    // Signal cancellation to active upload preparation tasks. Each removes its own copy.
    // Leave copies placed in tabs for possible form submission after the request. The desktop manages their lifetime (src/desktop/browser/upload-copies.ts).
    for (const job of this.browserPrepares.get(turn.id) ?? []) job.abort.abort();
    if (attemptId) {
      for (const wait of [...this.browserWaits.values()]) if (wait.attemptId === attemptId) wait.finish('ended');
      this.browserAttemptOrigins.delete(attemptId);
      this.browserCowork.cancelHandoffs(attemptId);
      // On completion, failure, interruption, or unknown outcome, the desktop cleans up the session's agent tabs except those marked to keep.
      if (this.browserBridge) { try { this.browserBridge({ kind: 'browser-cancel', sessionId, turnId: turn.id, attemptId, reason }); } catch { /* If delivery fails, the desktop generation check blocks stale commands. */ } }
    }
    // Enforce total download retention after allowing the desktop time to cancel active downloads and remove partial files. Preserve all live request folders.
    const downloads = setTimeout(() => {
      // Recheck before each deletion to protect requests started during cleanup.
      const isActive = (path: string): boolean => {
        for (const [id, active] of this.active) if (join(this.store.directory, BROWSER_DOWNLOADS_FOLDER, id, active.turnId) === path) return true;
        return false;
      };
      void pruneDownloads(this.store.directory, isActive).catch(() => undefined);
    }, 3000);
    downloads.unref?.();
  }

  /** 'browser-stop' stops only browser tools for this request. The request continues. */
  private browserStop(request: Extract<AppRequest, { kind: 'browser-stop' }>): Snapshot {
    const session = this.sessions.get(request.sessionId);
    const turn = session?.turns.find(item => item.id === request.turnId);
    if (!session || !turn || !this.isCurrent(session, turn)) return this.snapshot(request.sessionId);
    this.browserStopped.add(`${session.id}:${turn.id}`);
    if (turn.attemptId) {
      this.browserCowork.cancelHandoffs(turn.attemptId);
      for (const wait of [...this.browserWaits.values()]) if (wait.attemptId === turn.attemptId) wait.finish('ended');
      // Also withdraw pending external origin and takeover approvals. Leave other approvals intact.
      let expired = false;
      for (const approval of turn.approvals ?? []) {
        if ((approval.kind !== 'browser-origin' && approval.kind !== 'browser-handoff' && approval.kind !== 'browser-action') || approval.status !== 'pending') continue;
        approval.status = 'expired';
        approval.resolvedAt = new Date().toISOString();
        this.releaseApproval(approval.id, 'cancel');
        expired = true;
      }
      if (expired && turn.status === 'waiting-approval' && !turn.approvals!.some(item => item.status === 'pending')) { turn.status = 'running'; setProgress(turn, '브라우저 승인 요청이 끝났고 실행 상태를 확인하고 있어.', wire('wireWork.progress.browserApprovalClosed')); }
      if (expired) { try { this.store.save(session); } catch (error) { this.storage.set(error); } }
      if (this.browserBridge) { try { this.browserBridge({ kind: 'browser-cancel', sessionId: session.id, turnId: turn.id, attemptId: turn.attemptId, reason: 'user' }); } catch { /* The desktop generation check covers delivery failure. */ } }
    }
    this.changed(session.id);
    return this.snapshot(session.id);
  }

  /**
   * For main model delegation calls, validate arguments, record the job, launch the worker in the background, and immediately return its ID.
   * Return rejection reasons to the model and let the request continue.
   */
  private async startDelegation(sessionId: string, turnId: string, args: Record<string, unknown>, signal: AbortSignal, policy: ResolvedPolicy, policyInvalid: boolean, retry: boolean | string = false, direct?: DirectInfo, earlierId?: string): Promise<{ text: string; isError?: boolean }> {
    const refuse = (text: string) => ({ text, isError: true });
    // The model reads tool acceptance and rejection messages. Users read direct delegation and retry messages.
    const heard = (Boolean(direct) || Boolean(retry) ? this.languages.textLanguageOf : this.languages.engineLanguageOf)(this.sessions.get(sessionId));
    const R = engineText(ENGINE_TEXT.delegateResults, heard);
    // Start the timeout before executable lookup and model checks. Set one deadlineAt here and give workers and handoff retries only the remaining time.
    const startedAt = Date.now();
    if (this.store.isTemporary(sessionId)) return refuse(engineText(SERVICE_ENGINE_TEXT.toolTemporary, heard));
    const session = this.sessions.get(sessionId);
    let setting =this.delegationPolicy.setting();
    if (!session || this.closing) return refuse(R.appChanged);
    if (this.maintenance) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, heard));
    if (!setting.enabled) return refuse(R.disabled);
    // AI delegations require a task card in the request budget. Direct user delegations and retries need none.
    const human = Boolean(direct) || Boolean(retry);
    const cardRefused = this.budget.cardGate(session, turnId, human);
    if (cardRefused) return refuse(cardRefused);
    // For continue, validate the previous delegation and inherit mode, folder, role, and target (delegation/followup.ts). Rejection creates no record.
    const prepared = args.continue === undefined ? undefined : await prepareFollowup({ language: this.languages.engineLanguageOf(session), direct: Boolean(direct), session: () => this.sessions.get(sessionId),
      applying: item => this.mainApplying.has(sessionId) || item.mainApply?.state === 'scheduled' || this.delegationRuns.has(item.id), recheckUnknown: () => this.checkUnknownCommands(),
      readBody: item => readDelegationBody(this.sessions, this.textTable, this.languages.engineLanguageOf, sessionId, item.id).result,view: item => viewDelegation(this.textTable, sessionId, item).item, carry: carryReport }, args);
    if (prepared && 'refuse' in prepared) return refuse(prepared.refuse);
    const followup = prepared?.plan;
    if (followup) args = followup.args;
    const parsed = delegationInput(args, policy, heard);
    if ('error' in parsed) return refuse(parsed.error);
    const { role, contract, requestedMode } = parsed;
    args = parsed.args;
    const askingTurn = human ? undefined : session.turns.find(item => item.id === turnId);
    if (args.mode === 'command') return startCommandRequest(this.commandStartDeps, sessionId, turnId, args, signal, retry);
    if (policyInvalid) return refuse(engineText(SERVICE_ENGINE_TEXT.policyUnreadable, heard));
    // Omit the enablement map to skip checks for inherited targets because continuation reuses an earlier selection.
    const parsedTarget = parseDelegateTarget(args.target, heard, followup ? undefined : engineEnabledMap(this.settings.engineEnabled));
    if (parsedTarget.error) return refuse(parsedTarget.error);
    const given = { target: parsedTarget.target, role, fromSchedule: this.scheduleOrigin(direct?.sentFrom) };
    if (role === 'screen') {
      if ((!askingTurn && !direct) || !screenAvailable(this.appActionsOn())) return refuse(engineText(DELEGATION_TEXT.screen, heard).unavailable);
      const picked = this.resolveTarget(session, policy, 'screen', given, askingTurn, heard);
      if (!picked.selected) return refuse(picked.error!);
      const provider = picked.selected.account && picked.selected.account !== DEFAULT_ACCOUNT ? this.accountById(picked.selected.account)?.provider : undefined;
      if (provider && !await screenToolsReady(picked.selected, provider, signal)) return refuse(engineText(DELEGATION_TEXT.screen, heard).noTools);
      const request = screenRequest(session, picked.selected, String(args.task), contract, heard);
      if (direct) return directScreen(sessionId, direct.requestId, request.args, next => this.handle(next, { sentFrom: direct.sentFrom }));
      return this.appActions.run(session, askingTurn!, request, signal);
    }
    if (requestedMode !== 'research' && requestedMode !== 'generate' && requestedMode !== 'write' && requestedMode !== 'check') return refuse(R.modeInvalid);
    if (requestedMode === 'write' && !policy.rules.allowWrite) return refuse(engineText(SERVICE_ENGINE_TEXT.policyNoWrite, heard));
    if (requestedMode === 'write') return this.writeRunner.startWrite(sessionId, turnId, args, signal, policy, given, retry, direct, startedAt, followup, earlierId);
    const sized = delegationMinutes(requestedMode, args.timeoutMinutes, heard);
    if (sized.error) return refuse(sized.error);
    const minutes = sized.minutes;
    const picked = this.resolveTarget(session, policy, requestedMode, given, direct ? undefined : session.turns.find(item => item.id === turnId), heard);
    if (!picked.selected) {
      if (direct && picked.errorI18n) throw new WireError(picked.errorI18n, picked.error, picked.errorCode); // Localize direct user rejections. Reserve model text for AI delegations.
      return refuse(picked.error!);
    }
    let selected: ResolvedTarget = picked.selected;
    setting = { ...setting, engine: selected.engine, model: selected.model };
    let worker = this.engines[setting.engine].runWorker?.bind(this.engines[setting.engine]);
    if (!worker) return refuse(R.appChanged);
    // Reject modes unsupported by the worker before launch.
    if (!this.engines[setting.engine].capabilities.workerModes?.includes(requestedMode)) return refuse(engineText(SERVICE_ENGINE_TEXT.modeUnsupported, heard)(ENGINE_LABELS[setting.engine], requestedMode));
    if (engineInstallJob(setting.engine)) return refuse(installingMessage(setting.engine, heard));
    const task = typeof args.task === 'string' ? args.task.trim() : '';
    const taskProblem = taskInputProblem(task, heard); if (taskProblem) return refuse(taskProblem);
    const mode = requestedMode;
    if (!mode) return refuse(R.modeInvalid);
    let target = session.projectPath;
    if (args.directory !== undefined && args.directory !== '') {
      if (typeof args.directory !== 'string') return refuse(R.directoryUnknown);
      target = resolve(session.projectPath, args.directory.trim());
      if (!within(delegationBase(session, target), target)) return refuse(R.directoryOutside);
      try { if (!(await lstat(target)).isDirectory()) return refuse(R.directoryNotFolder); }
      catch { return refuse(R.directoryMissing); }
    }
    // After selecting the path (defaulting to the session workspace), resolve its canonical path just before execution and verify it contains no link components
    // and stays inside the session workspace. Do not launch on failure.
    let directory: string;
    try { directory = delegationFolder(delegationBase(session, target), target); }
    catch (error) { return refuse(R.notStarted(message(error))); }
    // Verification takes a folder write claim like command delegation. Resolve the real path in this final await, then reserve synchronously below.
    let checkKey: string | undefined;
    if (requestedMode === 'check') {
      try { checkKey = await writeTargetKey(directory); } catch (error) { return refuse(R.realPath(message(error))); }
    }
    // Maintenance, caller or original request completion, or setting changes can occur during path checks. Recheck synchronously just before registering the run.
    if (this.maintenance) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, heard));
    // Direct delegation has no calling request (the direct record is the original). Only tool calls require an active caller.
    const callingTurn = direct ? undefined : session.turns.find(item => item.id === turnId);
    // User retries from cards skip liveness checks because the calling request has ended.
    if (signal.aborted || this.closing || this.sessions.get(sessionId) !== session || (!direct && (!callingTurn || (!retry && !RUNNING.has(callingTurn.status))))) return refuse(R.appChanged);
    this.refuseRestartWait();
    if (!this.settings.delegation?.enabled) return refuse(R.disabled);
    // After the last await, synchronously look up the session and prior delegation again, revalidate continuation, then immediately create the record below.
    const gate = followup?.gate();
    if (gate) return refuse(gate);
    const again = this.resolveTarget(session, policy, mode, given, callingTurn, heard);
    if (!again.selected) return refuse(again.error!);
    selected = again.selected;
    setting = { ...setting, engine: selected.engine, model: selected.model };
    worker = this.engines[setting.engine].runWorker!.bind(this.engines[setting.engine]);
    // If an engine update acquired the lock during path checks, reject before spawning a worker that would fail.
    if (engineUpdateRunning(setting.engine)) return refuse(installingMessage(setting.engine, heard));
    // Research workers inherit session web policy. As for the main run, reject engines unable to enforce site restrictions before starting restricted sessions.
    if (mode === 'research') { const webRefused = webRefusalKind(setting.engine, this.engines[setting.engine].capabilities, session.web); if (webRefused) return refuse(webRefused === 'acp' ? R.webSitesAcp : R.webSites); }
    // Use the target account or inherit the main account for the same engine. Recheck synchronously just before launch and reject unavailable accounts without falling back.
    const workerAccount = this.workerAccount(sessionId, turnId, setting.engine, targetAccountId({ engine: setting.engine, model: setting.model, account: selected.account }, this.delegationMain(session), policy.rules.delegationAccounts), !given.fromSchedule && (human || !this.fromSchedule(sessionId, turnId)));
    if (workerAccount.error) return refuse(human ? wireLocal(workerAccount.errorI18n, workerAccount.error, heard) : workerAccount.error);
    const recordRole = role ?? selected.listRole;
    const delegation: Delegation = { id: randomUUID(), turnId, engine: setting.engine, model: setting.model, mode, directory, task, timeoutMinutes: minutes,
      deadlineAt: new Date(startedAt + minutes * 60_000).toISOString(),
      ...selectionFields(selected, workerAccount.account, recordRole, direct, direct ? undefined : requestedInput(args, given)),
      ...(followup ? followupFields(followup.prev) : {}), ...retryLineage(session.delegations ?? [], earlierId),
      status: 'running', createdAt: new Date().toISOString(),
      runs: [openRun({ kind: followup ? 'followup' : 'initial', turnId, contract, engine: setting.engine, model: setting.model, effort: selected.effort, speed: selected.speed, account: workerAccount.account, assignedAt: new Date(startedAt).toISOString() })] };
    // Release claims only after confirming worker completion (finishDelegation). Do not start if another session holds an overlapping management claim.
    if (checkKey !== undefined) {
      const checkHolder = this.reserveWrite(delegation.id, 'command', sessionId, checkKey);
      if (checkHolder) return refuse(R.folderBusy(this.waitingForOf(checkHolder).title));
    }
    // Charge once immediately before worker launch. Count one delegation and also an audit or verification where applicable.
    const charged = this.budget.charge(session, turnId, human, { delegations: 1, reviews: recordRole === 'review' ? 1 : 0, checks: mode === 'check' ? 1 : 0 });
    if (charged.refuse) {
      this.releaseWrite(delegation.id);
      if (direct && charged.refuseI18n) throw new WireError(charged.refuseI18n); // Throw localized errors for direct delegations. Reserve model text for AI delegations.
      return refuse(human ? charged.refuseText! : charged.refuse);
    }
    if (charged.ref) delegation.budgetId = charged.ref.budgetId;
    session.delegations = [...(session.delegations ?? []), delegation];
    try { this.store.save(session, { delegationId: delegation.id }); }
    catch (error) {
      session.delegations = session.delegations.filter(item => item !== delegation);
      this.releaseWrite(delegation.id);
      this.storage.set(error);
      return refuse(R.saveFailed(message(error)));
    }
    const controller = new AbortController();
    // Workers lack app instructions. Embed the same response language line using the delegating request's effective language.
    const launch = (to: { engine: EngineId; model: string; effort?: string; speed?: string; ref?: AccountRef }): Promise<WorkerResult> => {
      // Handoff retries share the deadline. Time out when no time remains.
      const left = remainingMs(delegation);
      // From the second launch after handoff, add a reassign run and pass its ID in the worker contract template.
      const run = runForLaunch((this.sessions.get(sessionId)?.delegations?.find(entry => entry.id === delegation.id) ?? delegation).runs!, { engine: to.engine, model: to.model, effort: to.effort, speed: to.speed, account: delegation.account }, new Date().toISOString());
      if (left <= 0) return Promise.reject(new WorkerTimeoutError(minutes));
      // A new engine after handoff must also enforce the session web scope for research.
      const webRefused = mode === 'research' ? webRefusalKind(to.engine, this.engines[to.engine].capabilities, session.web) : undefined;
      if (webRefused) return Promise.reject(new Error(engineText(ENGINE_TEXT.delegateResults, this.languages.textLanguageOf(session))[webRefused === 'acp' ? 'webSitesAcp' : 'webSites']));
      // Build capabilities once for both adapter arguments and instruction text. Track first tool event time locally to this launch.
      const capabilities = effectiveCapabilities(to.engine, mode);
      const tracker = firstToolTracker();
      // Record the attempt first so an immediate onPid callback attaches the PID to this row.
      markLaunched(run, new Date().toISOString());
      const started = preparedWorker(this.engines[to.engine].runWorker!.bind(this.engines[to.engine]), (accountId, folder) => this.skills.prepareRun(to.engine, folder, accountId), to.engine, (home, id) => this.rules.commonRulesText(to.engine, directory, undefined, home, true, id))({ directory, model: to.model, effort: to.effort, ...(to.speed ? { speed: to.speed } : {}), mode, capabilities, task: workerTask({ task, folder: directory, mode, contract: run.contract, runId: run.id, language: this.languages.engineLanguageOf(session), capabilities, carry: followup?.carry, baseline: followup?.baseline }), signal: controller.signal,
        timeoutMs: Math.max(1000, left), ...this.languages.ofRun(session),...(to.ref ? { account: to.ref } : {}),
        // Only research receives session web policy (enabled if absent). Other modes omit the field so the engine worker disables web access.
        ...(mode === 'research' ? { web: session.web ?? {} } : {}),
        onActivity: tracker.wrap(item => this.delegationActivity.record(sessionId, delegation.id, item)), onActivityDropped: () => this.delegationActivity.markDropped(sessionId, delegation.id),
        // Record worker PID and start marker to check process survival after restart. Continue running even if saving fails.
        onPid: (pid, startedAt) => { void this.recordWorkerPid(sessionId, delegation.id, pid, run.id, startedAt); },
        ...(mode === 'check' ? { onApproval: request => checkDelegationCommandApproval({
          session: () => this.sessions.get(sessionId), closing: () => this.closing, textLanguageOf: this.languages.textLanguageOf,
          ask: shown => this.delegationApproval(sessionId, delegation.id, shown, false),
        }, turnId, directory, this.store.directory, request, direct?.approval),
          approval: direct?.approval ?? session.turns.find(item => item.id === turnId)?.execution?.approval ?? effectiveApproval(session, this.settings.newChat?.approval) } : {}),
        answerLanguageLine: this.languages.workerAnswerLine(callingTurn, session, task, earlierId) })
        // Record limits once per failure before deciding on handoff. Handoff retries also pass through launch.
        .then(result => tracker.stamp(result), error => { this.markWorkerLimited(to.engine, to.ref?.id, error); tracker.stampError(error, () => this.sessions.get(sessionId)?.delegations?.find(entry => entry.id === delegation.id)?.runs?.find(entry => entry.id === run.id)); throw error; });
      return started;
    };
    // On quota or overload without results, move only this delegation to the next list target. Explicit and configured defaults have no fallback and fail unchanged.
    const handoff: DelegationHandoff | undefined = mode !== 'check' && selected.listRole && selected.index !== undefined ? { policy, role: selected.listRole, used: new Set([selected.index]) } : undefined;
    const done = launch({ engine: setting.engine, model: setting.model, effort: selected.effort, ...(selected.speed ? { speed: selected.speed } : {}), ...(workerAccount.ref ? { ref: workerAccount.ref } : {}) })
      .catch(error => handoff ? this.handoffDelegation(sessionId, delegation.id, error, mode, handoff, controller.signal, launch) : Promise.reject(error))
      .then(result => this.finishDelegation(sessionId, delegation.id, { result }), error => this.finishDelegation(sessionId, delegation.id, { error }));
    this.delegationRuns.set(delegation.id, { sessionId, controller, done });
    this.budget.delegationStarted(sessionId, delegation.id);
    this.changed();
    return { text: R.accepted(delegation.id.slice(0, 8), ENGINE_LABELS[setting.engine], setting.model, mode === 'research' ? R.modeLabelResearch : mode === 'check' ? R.modeLabelCheck : R.modeLabelGenerate)
      + this.noSteerTail(callingTurn, session) + (followup?.ignoredNotice ? `\n${followup.ignoredNotice}` : '') };
  }

  /** Write delegation record and write fields, or undefined if absent. */
  private writeItem(sessionId: string, delegationId: string): { session: Session; item: Delegation; write: DelegationWrite } | undefined {
    const session = this.sessions.get(sessionId);
    const item = session?.delegations?.find(entry => entry.id === delegationId);
    return session && item?.write ? { session, item, write: item.write } : undefined;
  }

  private saveSessionQuietly(session: Session, delegationId?: string): void {
    try { this.store.save(session, delegationId ? { delegationId } : undefined); }
    catch (error) { this.storage.set(error); this.reportError(`위임 기록을 저장하지 못했어. ${message(error)}`); }
  }

  /** Sentence appended to acceptance when the calling engine cannot receive mid-request instructions. */
  private noSteerTail(turn: Turn | undefined, session: Session | undefined): string {
    const engine = turn?.execution?.engine;
    // Describe batch delivery after the request and all its delegations finish for engines supporting follow-ups, or delivery on the next request otherwise (delegation/texts.ts tool).
    const texts = engineText(DELEGATION_TEXT.tool, this.languages.engineLanguageOf(session));
    return engine ? ` ${this.engines[engine].capabilities.steer ? texts.acceptTail : texts.acceptTailNoSteer}` : '';
  }

  /**
   * Command outcomes are complete for exit code zero, failed for other codes, timed out at deadline, stopped from the card,
   * and interrupted on shutdown. Deliver all except interruptions with the output tail.
   */
  private finishCommand(sessionId: string, id: string, outcome: CommandOutcome): void {
    const entry = this.delegationRuns.get(id);
    clearTimeout(entry?.command?.timer);
    this.dropDelegationRun(id);
    // Command termination confirmed. Release the write claim and wake folder waiters.
    // Keep and flag the claim until restart if descendant cleanup is unconfirmed (reaped:false). The runner provides no child PID for verification.
    if (outcome.reaped) this.releaseWrite(id);
    else {
      const hold = this.writeHolds.get(id);
      if (hold) {
        const marked = { ...hold, unconfirmed: true as const };
        this.writeHolds.set(id, marked);
        this.markStuckWaiters(marked);
      }
    }
    const session = this.sessions.get(sessionId);
    const item = session?.delegations?.find(candidate => candidate.id === id);
    if (!session || !item || item.status !== 'running') return;
    const reason = entry?.command?.reason;
    item.completedAt = new Date().toISOString();
    // Classify shutdown stops as interrupted only with cleanup confirmation (reaped). Without termination evidence the outcome is unknown.
    // If the supervisor disappeared after launch without a final report (phase 'unconfirmed'), record unknown without inferring failure or stop.
    // Definite prelaunch failures (phase 'not-started') and legacy failures without phase remain failures.
    const unconfirmed = outcome.phase === 'unconfirmed';
    item.status = unconfirmed ? 'unknown' : outcome.failure ? 'failed' : reason === 'closing' || this.closing ? (outcome.reaped ? 'interrupted' : 'unknown') : reason === 'timeout' ? 'timeout'
      : reason === 'user' || reason === 'delete' ? 'stopped' : outcome.code === 0 ? 'completed' : 'failed';
    if (item.status === 'interrupted') { item.restartNotice = true; item.interruption = 'app-exit'; }
    // Record unknown with process unchecked until checkUnknownCommands runs below. Flag shutdown unknowns for one main notification after restart and skip delivery below.
    if (item.status === 'unknown') {
      const closingNow = reason === 'closing' || this.closing;
      if (closingNow) item.restartNotice = true;
      markUnknown(item, unconfirmed ? 'wireWork.unknown.noReport' : 'wireWork.unknown.notReaped', 'unchecked');
    }
    if (outcome.resultFileError) item.resultFileError = redactProviderKeys(outcome.resultFileError).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, '');
    if (!outcome.failure) item.exitCode = outcome.code;
    const tail = outcome.tail.slice(-OUTPUT_TAIL_CHARS).replace(/^[\uDC00-\uDFFF]/, '');
    if (tail) item.result = tail;
    if (outcome.truncated) item.outputTruncated = true;
    if (outcome.fileError) recordOutputFileError(item, outcome.fileError, outcome.fileErrorI18n);
    recordCommandEndError(item, { failure: outcome.failure, failureI18n: outcome.failureI18n, failed: item.status === 'failed', code: outcome.code, signal: outcome.signal, reaped: outcome.reaped, folderHeld: true });
    // Defer interrupted and unknown shutdown outcomes. Notify once on restart via restartNotice.
    const deliver = item.status !== 'interrupted' && !(item.status === 'unknown' && item.restartNotice === true);
    if (deliver) this.deliveryBatches.settle(session, id);
    // Save failures leave delegation status, exit code, and result in memory for retrySave to persist with all sessions.
    // If the app exits first, constructor recovery uses the supervisor result file at restart. Neither path reruns the command.
    try { this.store.save(session, { delegationId: id }); }
    catch (reason2) { this.storage.set(reason2); this.reportError(`위임 결과를 저장하지 못했어. ${message(reason2)}`, wire('wireWork.notice.delegationResultNotSaved', { reason: message(reason2) })); }
    this.changed();
    // For unknown outcomes promptly check and record supervisor and shell presence. Release claims if gone and retain them if alive or unverifiable.
    if (item.status === 'unknown') void this.checkUnknownCommands();
    // Run main applies waiting for this command before starting the queue.
    if (deliver) this.settleAllMainApplies();
    if (deliver) { this.steerDeliveries(session); this.drain(session); }
    this.budget.delegationDone(sessionId, id);
  }

  /**
   * For unknown outcomes check the supervisor-reported shell or onPid worker. A matching start marker means alive. A mismatch or absent process means gone.
   * Missing process details or incomparable markers mean unchecked. Gone does not prove termination. Leave processes untouched.
   */
  private async commandProcessState(item: Delegation): Promise<NonNullable<Delegation['unknownProcess']>> {
    const supervisor = item.mode === 'command' ? item.supervisor : item.worker;
    if (!supervisor) return 'unchecked';
    const now = await captureStartId(supervisor.pid, supervisor.startedAt);
    const exists = processExists(supervisor.pid);
    if (!exists && now === null) return 'gone';
    if (now !== null && supervisor.startedAt) return now === supervisor.startedAt ? 'alive' : 'gone';
    return 'unchecked';
  }

  /** Save worker PID from onPid with launchedAt and launches PID, then add the start marker after lookup. Save or lookup failures must not block execution. */
  private async recordWorkerPid(sessionId: string, id: string, pid: number, runId?: string, launchedAtMs?: number): Promise<void> {
    try {
      const find = (): Delegation | undefined => this.sessions.get(sessionId)?.delegations?.find(entry => entry.id === id);
      const first = find();
      if (!first || first.status !== 'running') return;
      first.worker = { pid };
      const run = runId ? first.runs?.find(entry => entry.id === runId) : undefined;
      if (run) recordLaunch(run, { pid, at: new Date(launchedAtMs ?? Date.now()).toISOString() });
      const session = this.sessions.get(sessionId);
      if (session) try { this.store.save(session, { delegationId: id }); } catch { /* Persist on next save. */ }
      const startedAt = await captureStartId(pid);
      const item = find();
      if (!item || item.status !== 'running' || item.worker?.pid !== pid || !startedAt) return;
      item.worker = { pid, startedAt };
      const live = this.sessions.get(sessionId);
      if (live) try { this.store.save(live, { delegationId: id }); } catch { /* Persist on next save. */ }
    } catch { /* Recording is optional. Continue execution. */ }
  }

  /** Release only the unknown delegation's unconfirmed write claim. Leave active claims untouched. */
  private releaseUnknownHold(id: string): void {
    if (this.writeHolds.get(id)?.unconfirmed) this.releaseWrite(id);
  }

  /**
   * Recheck unknown command shells after restart. A matching start marker for the saved PID means alive.
   * A mismatch or missing PID means gone without proving termination. An existing PID with incomparable markers means unchecked.
   * Replace the reason only for missing result files. If alive or unchecked, restore the unconfirmed claim to prevent other sessions writing there.
   * Never terminate processes, rerun commands, or throw.
   */
  private checkUnknownCommands(): Promise<void> {
    if (this.closing) return Promise.resolve();
    // Serialize checks. Calls during a check (e.g. before retry) schedule one more pass after completion and return the same promise.
    if (this.unknownRun) { this.unknownAgain = true; return this.unknownRun; }
    this.unknownRun = (async () => {
      try {
        do {
          this.unknownAgain = false;
          const boot = this.unknownBoot;
          this.unknownBoot = false;
          await this.checkUnknownOnce(boot);
        } while (this.unknownAgain && !this.closing);
      } finally { this.unknownRun = undefined; }
    })();
    return this.unknownRun;
  }

  /**
   * Check files and liveness separately. Skip gone processes. Check released ones until gone without reclaiming. Read files through UNKNOWN_RESULT_WATCH_MS after completion
   * with no deadline on first startup check. Skip retried delegations. On recovery of reported unknowns, deliver one correction (correctedAt).
   * Save and refresh only changes. Schedule no check if nothing remains.
   */
  private async checkUnknownOnce(boot: boolean): Promise<void> {
    try {
      let pending = false;
      let anyChange = false;
      const steerSessions: Session[] = [];
      // Iterate IDs and refetch current sessions and delegations at each item's start and after every await. Saving stale objects could overwrite a new request that cloned the session.
      for (const sessionId of [...this.sessions.keys()]) {
        let touched = false;
        for (const itemId of (this.sessions.get(sessionId)?.delegations ?? []).map(entry => entry.id)) {
          const found = currentDelegation(this.sessions, sessionId, itemId);
          if (!found) continue;
          let { session, item } = found;
          // Handle write delegations separately via candidate records.
          if (item.mode === 'write' || item.status !== 'unknown') continue;
          // Skip liveness checks for user-confirmed completion (unknownReleasedAt) or gone processes. Keep checking result files.
          const settled = Boolean(item.unknownReleasedAt) || item.unknownProcess === 'gone';
          // If the supervisor later supplies a missing result file, restore the terminal state using startup rules only when IDs match.
          if (item.mode === 'command') {
            const completed = Date.parse(item.completedAt ?? '');
            const watching = boot || !settled || (Number.isFinite(completed) && Date.now() - completed < UNKNOWN_RESULT_WATCH_MS);
            const again = (session.delegations ?? []).some(entry => entry.retryOf === (item.retryOf ?? item.id) && (entry.attempt ?? FIRST_ATTEMPT) > (item.attempt ?? FIRST_ATTEMPT));
            const result = watching && !again ? readCommandResult(item) : undefined;
            // A result file lacking cleanup confirmation has already been applied. Do not change values by replaying it.
            if (result && !(item.unknownReasonI18n?.key === 'wireWork.unknown.notReaped' && result.reaped === false)) {
              const before = item.status;
              const notified = Boolean(item.deliveredTurnId);
              const inFlight = !notified && inFlightDelivery(session, item.id);
              const reasonBefore = item.unknownReasonI18n?.key;
              const releasedAt = item.unknownReleasedAt;
              const processBefore = item.unknownProcess;
              restoreCommandEnd(item, new Date().toISOString());
              // Preserve user release and prior gone findings if the file still indicates unknown.
              if (item.status === 'unknown') { if (releasedAt) item.unknownReleasedAt = releasedAt; if (processBefore === 'gone') item.unknownProcess = 'gone'; }
              if (item.status !== before) {
                // Release the command claim only with cleanup confirmation.
                if (result.reaped) this.releaseUnknownHold(item.id);
                // If the main session already received the unknown outcome, send one correction to the original request without rerunning the task.
                if (notified && this.queueCorrection(session, item)) steerSessions.push(session);
                // If the engine has the initial notice but has yet to acknowledge it, mark only. Schedule correction when acknowledgment is recorded (steered).
                else if (!notified && item.correctedAt === undefined && inFlight) item.correctedAt = new Date().toISOString();
                touched = true;
                continue;
              }
              if (item.unknownReasonI18n?.key !== reasonBefore) touched = true;
            } else if (settled && watching && !again) pending = true;
          }
          // Keep checking released delegations until gone, then update the record and reason.
          if (item.unknownProcess === 'gone') continue;
          const state = await this.commandProcessState(item);
          const live = currentDelegation(this.sessions, session.id, item.id);
          if (!live || live.item.status !== 'unknown') continue;
          ({ session, item } = live);
          if (item.unknownProcess !== state) { item.unknownProcess = state; touched = true; }
          const key = item.unknownReasonI18n?.key ?? '';
          const next: UnknownReasonKey | undefined = key.startsWith('wireWork.unknown.fileMissing')
            ? (state === 'alive' ? 'wireWork.unknown.fileMissingAlive' : state === 'gone' ? 'wireWork.unknown.fileMissingGone' : 'wireWork.unknown.fileMissingUnchecked')
            : item.mode !== 'command' && key.startsWith('wireWork.unknown.worker') && key !== 'wireWork.unknown.workerNotReaped'
              ? (state === 'alive' ? 'wireWork.unknown.workerAlive' : state === 'gone' ? 'wireWork.unknown.workerGone' : 'wireWork.unknown.workerUnchecked') : undefined;
          if (next && next !== key) { markUnknown(item, next, state); touched = true; }
          if (state === 'gone') {
            // Record gone and release this delegation's unconfirmed claim. Keep the outcome unknown because absence does not prove termination.
            if (this.writeHolds.get(item.id)?.unconfirmed) touched = true;
            this.releaseUnknownHold(item.id);
            // Keep watching for late command result files until the deadline.
            if (item.mode === 'command') pending = true;
          } else {
            pending = true;
            // Only commands and verification (check) take claims. Research and generation workers do not write to the folder.
            if ((item.mode === 'command' || item.mode === 'check') && !item.unknownReleasedAt && !this.writeHolds.has(item.id)) {
              try {
                const holdKey = await writeTargetKey(item.mode === 'check' ? item.directory : session.projectPath);
                const again = currentDelegation(this.sessions, session.id, item.id);
                if (again && !this.writeHolds.has(item.id) && again.item.status === 'unknown' && !again.item.unknownReleasedAt) {
                  ({ session, item } = again);
                  const hold: WriteHold = { kind: 'command', sessionId: session.id, key: holdKey, at: Date.now(), unconfirmed: true };
                  this.writeHolds.set(item.id, hold);
                  this.markStuckWaiters(hold);
                  touched = true;
                }
              } catch { /* If the claim target cannot be resolved, keep only the reason without a claim. */ }
            }
          }
        }
        const saved = this.sessions.get(sessionId);
        if (touched) { anyChange = true; try { if (saved) this.store.save(saved); } catch { /* Persist on next save. */ } }
      }
      if (anyChange) this.changed();
      // After saving, append corrections only to active requests. Keep idle session queues held without starting requests.
      for (const session of steerSessions) this.steerDeliveries(session);
      // Recheck only while unknown processes are alive or unchecked or late files remain within the watch window.
      if (pending && !this.unknownRecheck && !this.closing) {
        this.unknownRecheck = setTimeout(() => { this.unknownRecheck = undefined; void this.checkUnknownCommands(); }, UNKNOWN_RECHECK_MS);
        this.unknownRecheck.unref?.();
      }
    } catch { /* Check failures do not affect app operation. */ }
  }

  /**
   * A previously reported unknown recovered a terminal state. Keep deliveredTurnId and mark correctedAt for one correction.
   * Queue as pending to append to an active request, otherwise as held to avoid forcing a main run. Never rerun the task.
   * Skip previously marked corrections. Return true if queued as pending.
   */
  private queueCorrection(session: Session, item: Delegation): boolean {
    if (item.correctedAt !== undefined) return false;
    item.correctedAt = new Date().toISOString();
    delete item.correctionDeliveredTurnId;
    return this.enqueueCorrection(session, item);
  }

  /**
   * Queue a marked correction unless its ID is already queued. Return true if queued as pending.
   * If recovery occurs during initial unknown delivery, mark first and call this on acknowledgment.
   */
  private enqueueCorrection(session: Session, item: Delegation): boolean {
    // Shutdown interruptions require a marker to qualify for delivery (undelivered).
    if (item.status === 'interrupted') item.restartNotice = true;
    const running = Boolean(this.steerTarget(session));
    queueDelivery(session, [item.id], running ? 'pending' : 'held', running ? undefined : '결과 불명으로 알렸던 위임의 결과가 뒤늦게 확인돼 정정 알림을 멈춰 뒀어. 이어서 실행하면 메인이 알아.',
      running ? undefined : wire('wireWork.held.correctedDelegation'));
    return running;
  }

  /**
   * Within this directory only, delete delegation output files pruned by the latest-50 read limit and files without references.
   * Run once at startup. Failures do not affect app operation.
   */
  private async sweepCommandOutputs(stale: string[]): Promise<void> {
    const folder = join(this.store.directory, OUTPUT_FOLDER);
    // New commands may start during cleanup. Consult current records immediately before each deletion instead of caching a set.
    try {
      for (const path of stale) if (dirname(path) === folder && !this.removalCleanup.referenced(path)) await rm(path, { force: true });
      for (const name of await readdir(folder)) {
        const path = join(folder, name);
        if (/^[a-f\d-]{36}\.log$/i.test(name) && !this.removalCleanup.referenced(path)) await rm(path, { force: true });
      }
    } catch { /* Retry next startup if the directory is missing or deletion fails. */ }
  }

  /** Record worker result and usage. Unless stopped by shutdown, queue the result and deliver immediately if idle. */
  private finishDelegation(sessionId: string, id: string, outcome: { result?: WorkerResult; error?: unknown }): void {
    const activity = this.delegationActivity.take(id);
    this.dropDelegationRun(id);
    // Clear pending worker approvals. Release verification folder claims only on confirmed completion. Unknown outcomes retain an unconfirmed claim.
    cancelDelegationApprovals(this.delegationApprovals, id);
    const session = this.sessions.get(sessionId);
    const item = session?.delegations?.find(entry => entry.id === id);
    if (!session || !item || item.status !== 'running') { this.releaseWrite(id); return; }
    const error = outcome.error;
    const worker = outcome.result ?? (error as { partial?: Partial<WorkerResult> } | undefined)?.partial;
    // Classify shutdown errors as interrupted only with confirmed worker process tree cleanup (treeReaped === true). Otherwise record unknown.
    const treeReaped = worker?.treeReaped ?? (error as { treeReaped?: boolean | null } | undefined)?.treeReaped;
    item.status = outcome.result ? 'completed' : this.closing ? (treeReaped === true ? 'interrupted' : 'unknown')
      : error instanceof WorkerTimeoutError ? 'timeout' : error instanceof Error && error.name === 'AbortError' ? 'stopped' : 'failed';
    item.completedAt = new Date().toISOString();
    if (item.status === 'interrupted') { item.restartNotice = true; item.interruption = 'app-exit'; }
    if (item.status === 'unknown') {
      item.restartNotice = true;
      markUnknown(item, 'wireWork.unknown.workerNotReaped', 'unchecked');
      const hold = this.writeHolds.get(id);
      if (hold) { const marked = { ...hold, unconfirmed: true as const }; this.writeHolds.set(id, marked); this.markStuckWaiters(marked); }
    } else this.releaseWrite(id);
    // Evaluate the last run. Reclassifying empty results as failures leaves delivery unchanged. Only interrupted and unknown outcomes skip delivery.
    const deliver = item.status !== 'interrupted' && item.status !== 'unknown';
    settleRun(item, { reply: outcome.result?.reply, partialReply: worker?.partialReply, endedAt: item.completedAt, language: this.languages.textLanguageOf(session), worker });
    if (!outcome.result && (item.status === 'failed' || item.status === 'timeout')) {
      item.error = message(error).slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '');
      const i18n = wireOf(error);
      if (i18n) item.errorI18n = i18n; else delete item.errorI18n;
    }
    keepWorkerOutput(item, worker, { completed: Boolean(outcome.result), error });
    // Retain engine-reported tool runs even without result text. Archive details outside the header like result text.
    attachActivity(item, activity);
    if (deliver) this.deliveryBatches.settle(session, id);
    // Failed saves leave delegation records in memory for retrySave. Engine workers lack result files, so exiting first yields unknown on restart.
    try { this.store.save(session, { delegationId: id }); }
    catch (reason) { this.storage.set(reason); this.reportError(`위임 결과를 저장하지 못했어. ${message(reason)}`, wire('wireWork.notice.delegationResultNotSaved', { reason: message(reason) })); }
    this.changed();
    if (deliver && item.mode === 'check') this.settleAllMainApplies();
    // On save errors the queue holds the result. Resume after retrying the save to deliver once.
    if (deliver) { this.steerDeliveries(session); this.drain(session); }
    this.budget.delegationDone(sessionId, id);
  }

  private steerDeliveries(live: Session): void { steerDeliveries(this.steerBatchDeps, live); }

  /**
   * apply_delegation only schedules work. Resolve ID prefixes among this session's write delegations and schedule each at most once.
   * Once commands and verification workers able to write there finish, runMainApplies follows the existing preview then apply path even mid-request.
   */
  private async scheduleMainApply(sessionId: string, turnId: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const refuse = (text: string) => ({ text, isError: true });
    const A = engineText(ENGINE_TEXT.applyTool, this.languages.engineLanguageOf(this.sessions.get(sessionId)));
    const R = engineText(ENGINE_TEXT.delegateResults, this.languages.engineLanguageOf(this.sessions.get(sessionId)));
    const session = this.sessions.get(sessionId);
    const turn = session?.turns.find(item => item.id === turnId);
    if (!session || !turn || this.closing || this.store.isTemporary(sessionId)) return refuse(R.appChanged);
    if (this.maintenance) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, this.languages.engineLanguageOf(this.sessions.get(sessionId))));
    const key = typeof args.id === 'string' ? args.id.trim().toLowerCase() : '';
    if (!/^[0-9a-f-]{8,36}$/.test(key)) return refuse(A.idInvalid);
    const number = args.attempt;
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return refuse(A.attemptInvalid);
    const matches = (session.delegations ?? []).filter(item => item.mode === 'write' && item.write && item.id.startsWith(key));
    if (!matches.length) return refuse(A.notFound(key));
    if (matches.length > 1) return refuse(A.ambiguous(key, matches.map(item => item.id.slice(0, 12))));
    const item = matches[0];
    const write = item.write!;
    if (args.merged === true) {
      const plan = item.mainApply;
      if (!plan?.conflicts || plan.attempt !== number || this.writeLocks.has(item.id) || write.outcome?.kind === 'discarded' || write.ops?.some(op => op.kind === 'undo')) return refuse(A.mergeInvalid);
      if (plan.state !== 'conflict' && !(plan.state === 'partial' && write.outcome?.kind === 'applied')) return refuse(A.mergeInvalid);
      try {
        this.mutateWrite(sessionId, item.id, (_write, target) => {
          target.mainApply = { attempt: number, at: new Date().toISOString(), state: 'done', detail: A.mergedDone };
        });
      } catch (error) { return refuse(A.saveFailed(message(error))); }
      return { text: A.mergedDone };
    }
    // Return existing scheduled or applied state to prevent duplicates. Report manual card application or discard.
    // Only verify legacy done applies lacking an outcome (nothing to write). Skip scheduling and applying. delegationChange runs verifyOnly under the same lock, claim, and validation.
    // Record a no-write outcome if already applied, otherwise change nothing. Reschedule conflict, stale, failed, and partial below as usual.
    if (item.mainApply?.state === 'done' && !write.outcome && !item.applyReview) {
      const target = write.attempts.find(candidate => candidate.index === number);
      if (!target) return refuse(A.attemptMissing(number, write.attempts.length));
      if (target.status !== 'completed') return refuse(A.nothingToApply(delegationStatusLabels(this.languages.engineLanguageOf(session))[target.status === 'preparing' ? 'running' : target.status]));
      try {
        const verified = await this.delegationChange({ kind: 'delegation-change', action: 'apply', sessionId, delegationId: item.id, attemptId: target.id, version: '' }, 'main', { verifyOnly: true });
        return verified.outcome === 'applied' ? { text: verified.message } : refuse(verified.message);
      } catch (error) { return refuse(message(error)); }
    }
    if (item.mainApply && (item.mainApply.state === 'scheduled' || item.mainApply.state === 'done' || write.outcome)) {
      if (item.mainApply.state !== 'scheduled') return { text: A.existing(item.mainApply.attempt, A.state[item.mainApply.state]) };
      // Include the reason for pending waits.
      // An apply already running under the delegation lock or in this session is not waiting.
      const waiting = !this.writeLocks.has(item.id) && !this.mainApplying.has(session.id) && !this.mainApplyReady(session).some(ready => ready.id === item.id);
      return { text: waiting ? `${A.alreadyScheduled(item.mainApply.attempt)} ${A.waitingOther}` : A.alreadyScheduled(item.mainApply.attempt) };
    }
    if (write.outcome?.kind === 'applied') return { text: A.userApplied(write.attempts.find(attempt => attempt.id === (write.outcome as { attemptId: string }).attemptId)?.index ?? number) };
    if (write.outcome?.kind === 'discarded') return { text: A.userDiscarded };
    if ((write.ops ?? []).some(op => op.kind === 'undo' && op.stage === 'done')) return { text: A.userUndone };
    if (item.status === 'running' || write.attempts.some(attemptLive)) return refuse(A.stillRunning);
    const attempt = write.attempts.find(candidate => candidate.index === number);
    if (!attempt) return refuse(A.attemptMissing(number, write.attempts.length));
    if (attempt.status !== 'completed') return refuse(A.nothingToApply(delegationStatusLabels(this.languages.engineLanguageOf(session))[attempt.status === 'preparing' ? 'running' : attempt.status]));
    try { this.mutateWrite(sessionId, item.id, (_write, target) => { target.mainApply = { attempt: number, at: new Date().toISOString(), state: 'scheduled' }; }); }
    catch (error) { return refuse(A.saveFailed(message(error))); }
    // Run immediately even mid-request.
    this.settleMainApplies(session);
    return { text: A.scheduled };
  }

  /** Runnable scheduled applies. Return none while commands, verification workers, or other session runs can write to the folder. */
  private mainApplyReady(session: Session): Delegation[] {
    // Exclude delegations locked for apply, undo, or discard-all. delegationChange retries after unlocking.
    const scheduled = (session.delegations ?? []).filter(item => item.mode === 'write' && item.write && item.mainApply?.state === 'scheduled' && !this.writeLocks.has(item.id));
    if (!scheduled.length || this.closing || this.maintenance) return [];
    if (this.preparing.has(session.id) && !this.active.has(session.id)) this.preparingSkipped.add(session.id);
    if (this.preparing.has(session.id) || this.restarting.has(session.id) || this.mainApplying.has(session.id)) return [];
    // Return none during post-turn checkpoints. afterRun retries schedules afterward.
    if (this.turnEnding.has(session.id)) return [];
    // Check app-wide write claims including other sessions' commands and verification workers, plus other active requests using the folder.
    // Main and automatic schedules skip this session's request claims and runs so they can proceed mid-request.
    const running = this.runningFolders();
    return scheduled.filter(item => !this.branchBlocked(item.write!.root, running, undefined, undefined, session.id));
  }

  /** If the request ends unsuccessfully, withdraw unapplied main schedules for possible rescheduling. Keep user and automatic schedules regardless of outcome. */
  private cancelMainApplies(session: Session): void {
    for (const item of session.delegations ?? []) {
      if (item.mode !== 'write' || item.mainApply?.state !== 'scheduled' || item.mainApply.by === 'user' || item.mainApply.by === 'auto') continue;
      try { this.mutateWrite(session.id, item.id, (_write, target) => { delete target.mainApply; }); } catch { /* Persist on next save. */ }
    }
  }

  /** On claim release check whether other sessions' main applies waiting for this folder can run. */
  private settleAllMainApplies(except?: string): void {
    for (const session of [...this.sessions.values()]) if (session.id !== except) this.settleMainApplies(session);
  }

  /** When command or verification helpers finish, run remaining schedules if idle. Call before queue start. */
  private settleMainApplies(live: Session): void {
    const session = this.sessions.get(live.id);
    if (!session || !this.mainApplyReady(session).length) return;
    const run: Promise<void> = this.runMainApplies(session)
      .catch(error => { logLine('backend', `메인 적용을 돌리지 못했어. ${message(error)}`); return new Set<string>(); })
      .then(handled => {
        if (this.mainApplyRuns.get(live.id) === run) this.mainApplyRuns.delete(live.id);
        const current = this.sessions.get(live.id);
        if (!current) return;
        // Rerun for schedules received during apply without waiting for request end.
        // Leave just-processed entries still scheduled after save failure for the next trigger. Do not automatically rerun them now.
        if (this.mainApplyReady(current).some(ready => !handled.has(ready.id))) this.settleMainApplies(current);
        else this.drain(current);
      });
    this.mainApplyRuns.set(live.id, run);
  }

  /** Run scheduled applies sequentially and queue results for delivery. Block this session's queue start meanwhile. */
  private async runMainApplies(live: Session): Promise<Set<string>> {
    const handled = new Set<string>();
    const session = this.sessions.get(live.id);
    if (!session) return handled;
    const items = this.mainApplyReady(session);
    if (!items.length) return handled;
    this.mainApplying.add(session.id);
    // Return delegation IDs processed in this run.
    try { for (const item of items) { handled.add(item.id); await this.executeMainApply(session.id, item.id); } }
    finally { this.mainApplying.delete(session.id); this.changed(); }
    return handled;
  }

  private async executeMainApply(sessionId: string, id: string): Promise<void> {
    const found = this.writeItem(sessionId, id);
    const plan = found?.item.mainApply;
    if (!found || !plan || plan.state !== 'scheduled') return;
    const A = engineText(ENGINE_TEXT.applyTool, this.languages.textLanguageOf(this.sessions.get(sessionId)));
    const attempt =found.write.attempts.find(candidate => candidate.index === plan.attempt);
    let conflicts = 0;
    let state: NonNullable<Delegation['mainApply']>['state'] = 'failed';
    let detail = A.resultFailed;
    const sessionNow = this.sessions.get(sessionId);
    if (!attempt) detail = `${A.resultHead(plan.attempt)} ${A.attemptMissing(plan.attempt, found.write.attempts.length)}`;
    else if ((found.write.ops ?? []).some(op => op.kind === 'undo' && op.stage === 'done')) detail = `${A.resultHead(plan.attempt)} ${A.userUndone}`;
    else {
      const head = A.resultHead(plan.attempt);
      try {
        // Report conflicts remaining after auto-merge to the main session.
        const skipArg = { skipConflicts: true as const };
        const view = () => this.delegationView({ kind: 'delegation-view', action: 'apply', sessionId, delegationId: id, attemptId: attempt.id, ...skipArg }, true);
        const change = (version: string) => this.delegationChange({ kind: 'delegation-change', action: 'apply', sessionId, delegationId: id, attemptId: attempt.id, version, ...skipArg }, 'main', { merge: true });
        // Write nothing if the schedule was canceled or replaced while awaiting preview.
        const planned = () => { const current = this.writeItem(sessionId, id)?.item.mainApply; return Boolean(current) && current!.state === 'scheduled' && current!.attempt === plan.attempt; };
        let preview = await view();
        if (!planned()) return;
        if (preview.error || preview.blocked) { state = 'failed'; detail = `${head} ${A.resultBlocked(preview.error ?? preview.blocked ?? '')}`; }
        else {
          let result = await change(preview.version);
          // If the folder changed after preview, restart from preview only once for main and automatic schedules.
          if (result.outcome === 'stale') {
            const again = await view();
            if (!planned()) return;
            if (!again.error && !again.blocked) { preview = again; result = await change(again.version); }
          }
          const placeDirNow = this.writeItem(sessionId, id)?.write.attempts.find(candidate => candidate.id === attempt.id)?.place?.dir;
          ({ state, detail, conflicts } = mainApplyOutcome(A, head, preview, result, placeDirNow, this.languages.textLanguageOf(sessionNow)));
        }
      } catch (error) { state = 'failed'; detail = `${head} ${A.resultFailed} ${message(error)}`; }
    }
    // If candidate results were already received, resend only the apply result. Save records together.
    const current = this.writeItem(sessionId, id);
    if (!current) return;
    const wasDelivered = Boolean(current.item.deliveredTurnId);
    try {
      this.mutateWrite(sessionId, id, (_write, item) => {
        item.mainApply = { attempt: plan.attempt, at: new Date().toISOString(), state, ...(conflicts ? { conflicts } : {}), detail: detail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), ...(plan.by ? { by: plan.by } : {}) };
        delete item.deliveredTurnId;
      });
    } catch (error) { this.reportError(`메인 적용 결과를 저장하지 못했어. ${message(error)}`); return; }
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (wasDelivered) this.applyOnlyDelivery.add(id); else this.applyOnlyDelivery.delete(id);
    // Check batching for undelivered candidate results. Otherwise queue only the apply result immediately.
    if (wasDelivered) queueDelivery(session, [id], 'pending'); else this.deliveryBatches.settle(session, id);
    // Attach results immediately if the active request's engine supports follow-ups.
    this.steerDeliveries(session);
    this.saveSessionQuietly(session);
    this.changed();
  }

  /**
   * Retry interrupted, failed, timed-out, or stopped delegations as new ones with identical instructions. Queue results for session delivery because the user initiated the retry.
   * Reselect targets using current policy and defaults. Reuse commands but obtain fresh approval.
   */
  private async retryDelegation(sessionId: string, delegationId: string, sentFrom?: SentFrom): Promise<Snapshot> {
    if (this.store.isTemporary(sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    let session = this.sessions.get(sessionId);
    let item = session?.delegations?.find(entry => entry.id === delegationId);
    if (!session || !item) throw new WireError(wire('wireRequests.service.delegationNotFound'), '위임을 찾지 못했어.');
    if (item.status === 'running' || item.status === 'completed' || this.delegationRuns.has(item.id)) throw new WireError(wire('wireRequests.service.delegationNotRetry'), '돌고 있거나 이미 끝난 위임은 다시 맡기지 않아.');
    if (this.delegationApprovals.get(item.id)?.pending) throw new WireError(wire('wireRequests.service.delegationWaitingApproval'), '이 위임은 명령 승인을 기다리는 중이야. 카드에서 허용이나 거절을 눌러 줘.');
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    // Avoid duplicate work for unknown commands or engine workers. Recheck now and allow retries only if gone. Block alive or unverifiable processes.
    // checkUnknownCommands also applies late files, records confirmed absence, and releases unconfirmed claims when gone.
    // Allow user-confirmed completion (unknownReleasedAt) without rechecking.
    if (item.status === 'unknown' && item.mode !== 'write' && !item.unknownReleasedAt) {
      await this.checkUnknownCommands();
      // Recheck may span a session clone. Evaluate and update current session and delegation objects.
      const live = currentDelegation(this.sessions, sessionId, delegationId);
      if (!live || live.item.status !== 'unknown' || this.delegationRuns.has(live.item.id) || this.closing) throw new WireError(wire('wireRequests.service.delegationChanged'), '위임 상태가 바뀌어 다시 맡기지 않았어. 카드를 확인해 줘.');
      ({ session, item } = live);
      const unknownRefusal = retryUnknownRefusal(item);
      if (unknownRefusal) throw new WireError(unknownRefusal);
    }
    // Block retry while an uncleaned write candidate copy remains because processes may still run. Allow after discard.
    const reapRefusal = retryReapRefusal(item);
    if (reapRefusal) throw new WireError(reapRefusal);
    const setting = this.delegationPolicy.forSession(session);
    if (!setting.enabled) throw new Error(engineText(ENGINE_TEXT.delegateResults, this.languages.textLanguageOf(session)).disabled);
    const policy = setting.resolve();
    if (item.mode === 'command') {
      // Command approval cards require the original request. Never borrow the last request.
      if (!session.turns.some(turn => turn.id === item.turnId)) throw new Error(engineText(ENGINE_TEXT.delegateResults, this.languages.textLanguageOf(session)).callerMissing);
      const args: Record<string, unknown> = { mode: 'command', command: item.command, ...(item.description ? { description: item.description } : {}), directory: item.directory, ...(item.timeoutMinutes ? { timeoutMinutes: item.timeoutMinutes } : {}) };
      // Human approval may take indefinitely. Wait only until the card shows pending approval or launch completes or is rejected, whichever comes first.
      // Notify of rejection or failure after entering the wait. Users answer on the card and see execution results on the new card.
      let wake: () => void = () => undefined;
      const waiting = new Promise<'waiting'>(resolve => { wake = () => resolve('waiting'); });
      this.approvalWatch.set(delegationId, wake);
      const start = this.startDelegation(sessionId, item.turnId, args, new AbortController().signal, policy, setting.policyInvalid, delegationId)
        .finally(() => { if (this.approvalWatch.get(delegationId) === wake) this.approvalWatch.delete(delegationId); });
      const first = await Promise.race([start, waiting]);
      if (first === 'waiting') {
        start.then(result => { if (result.isError) this.reportError(result.text); }, error => this.reportError(message(error)));
        return this.snapshot(sessionId);
      }
      if (first.isError) throw new Error(first.text);
      return this.snapshot(sessionId);
    }
    // Workers follow direct delegation. retryDirectFields selects explicit instructions, role, mode, folder, timeout, and target to reuse.
    // Pass only the prior record ID. During synchronous creation derive original ID, next round, and continuation lineage from current records. Preserve prior rounds.
    return this.delegateDirect({ kind: 'delegate-direct', sessionId, clientRequestId: randomUUID(), task: retryTask(item, held => archivedTask(this.textTable, sessionId, held)), ...retryDirectFields(item) },
      item.mode === 'write' && item.write ? item.write.attemptsRequested : undefined, item.mode === 'write' ? undefined : item.runs?.[0]?.contract, item.id, sentFrom);
  }

  /**
   * The user confirms process termination for an unknown delegation. Keep the outcome unknown without manufacturing termination evidence.
   * Record only unknownReleasedAt. Lift retry and restart blocks and release its unconfirmed write claim. Leave processes untouched and rerun nothing.
   */
  private async releaseUnknownDelegation(sessionId: string, delegationId: string): Promise<Snapshot> {
    if (this.store.isTemporary(sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    const session = this.sessions.get(sessionId);
    const item = session?.delegations?.find(entry => entry.id === delegationId);
    if (!session || !item) throw new WireError(wire('wireRequests.service.delegationNotFound'), '위임을 찾지 못했어.');
    if (item.status !== 'unknown' || item.mode === 'write' || this.delegationRuns.has(item.id)) throw new WireError(wire('wireRequests.service.delegationConfirmUnknownOnly'), '결과 불명인 위임만 끝난 것을 확인할 수 있어.');
    if (!item.unknownReleasedAt) {
      item.unknownReleasedAt = new Date().toISOString();
      this.releaseUnknownHold(item.id);
      this.saveSessionQuietly(session);
      this.changed();
    }
    return this.snapshot(sessionId);
  }

  /**
   * For user delegations from the composer, command palette, or card retry, save origin 'direct' and the request ID, instructions, time, approval mode, and selections.
   * This record is the original request. With no caller, notify the main session through its delivery queue and retain direct.requestId. Works even with no session requests.
   * Share startDelegation validation with the tool. Start once and return the same result per sessionId and clientRequestId pair.
   * Restart restores delivery only. Never relaunch workers. Shutdown interruptions remain interrupted.
   */
  private async delegateDirect(request: Extract<AppRequest, { kind: 'delegate-direct' }>, attempts?: number, contract?: { done: string[]; returns?: string }, earlierId?: string, sentFrom?: SentFrom): Promise<Snapshot> {
    const sessionId = request.sessionId;
    const R = engineText(ENGINE_TEXT.delegateResults, this.languages.textLanguageOf(this.sessions.get(sessionId)));
    if (this.store.isTemporary(sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    const session = this.sessions.get(sessionId);
    if (!session) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾지 못했어.');
    if (this.closing) throw new Error(R.appChanged);
    // Compare contents for matching request IDs with directSameKey.
    const requestKey = directSameKey(request);
    const existing = session.delegations?.find(item => item.direct?.clientRequestId === request.clientRequestId)?.direct;
    const flight = `${sessionId}:${request.clientRequestId}`;
    const accepting = this.directInFlight.get(flight);
    if (accepting) {
      if (accepting.sameAs !== requestKey) throw new Error(R.directRequestConflict);
      await accepting.accept; return this.snapshot(sessionId);
    }
    if (existing) {
      if (directSameKey(existing) !== requestKey) throw new Error(R.directRequestConflict);
      return this.snapshot(sessionId);
    }
    this.refuseRestartWait();
    const task = typeof request.task === 'string' ? request.task.trim() : '';
    const taskProblem = taskInputProblem(task, this.languages.textLanguageOf(this.sessions.get(sessionId))); if (taskProblem) throw new Error(taskProblem);
    const setting = this.delegationPolicy.forSession(session);
    if (!setting.enabled) throw new Error(R.disabled);
    const policy = setting.resolve();
    const { direct, args } = directArguments(request, task, this.approvalFor(session, sentFrom), sentFrom, attempts, contract);
    const accept = (async (): Promise<void> => {
      const result = await this.startDelegation(sessionId, direct.requestId, args, new AbortController().signal, policy, setting.policyInvalid, false, direct, earlierId);
      if (result.isError) throw new Error(result.text);
    })();
    this.directInFlight.set(flight, { accept, sameAs: requestKey });
    try { await accept; } finally { this.directInFlight.delete(flight); }
    return this.snapshot(sessionId);
  }

  /** Full delegation instructions and result text. Only remote phone reads enable detail (detailed snapshot). */
  readDelegation(sessionId: unknown, delegationId: unknown, detail = false): ReturnType<typeof readDelegationBody> {
    return readDelegationBody(this.sessions, this.textTable, this.languages.textLanguageOf, sessionId, delegationId, detail ? this.delegationViewLookups : undefined);
  }

  private readonly textTable: DelegationTextTable = { /* Delegation text table outside headers, passed to delegation-texts.ts */ put: (id, items) => this.store.putDelegationTexts(id, items), read: (id, delegationId) => this.store.readDelegationText(id, delegationId), readTask: (id, delegationId) => this.store.readDelegationTask(id, delegationId) };

  /** Move a session's completed delegation text to the table. Return true on changes. The caller saves the header. */
  private archiveDelegationTexts(session: Session, runningTurnIds = runningTurnIdSet(this.active.values())): boolean {
    return archiveDelegations(session, { table: this.textTable, temporary: this.store.isTemporary(session.id), storageError: Boolean(this.storage.error),
      runningDelegationIds: new Set(this.delegationRuns.keys()), runningTurnIds, now: new Date().toISOString() });
  }

  /** Original request text including prompt, answer, and full delegation results prefixed to the request (delivery). */
  readTurnText(sessionId: unknown, turnId: unknown, part: 'prompt' | 'answer' | 'delivery'): { text: string; status: Turn['status'] } { return readTurnPart(this.sessions, sessionId, turnId, part, (session, turn) => this.store.fillDetails(session, [turn])); }

  /** New session engine and model defaults computed in requests/app-settings.ts. */
  private newChatDefault(): Snapshot['newChatDefault'] { return this.appSettings.newChatDefault(); }

  /** Engine-reported model entry or undefined if unlisted. */
  private modelEntry(engine: EngineId, model: string, account?: string): EngineModel | undefined {
    // Match the UI's model-picker entryOf. Prefer the account's reported list when available, otherwise use the engine default.
    const own = account ? this.accountStatus.state(account).models : undefined;
    return engineListedModel(engine, own?.length ? own : engineModels(this.engineInfo[engine].models, this.engines[engine].fallbackModels), model);
  }

  /** On model change keep supported effort or return null for engine default. */
  private keepEffort(engine: EngineId, model: string, effort: string | null | undefined, account?: string): string | null {
    return effort ? supportedEffort(this.modelEntry(engine, model, account), effort) : null;
  }

  /** In strict mode reject explicit phone effort strings unsupported by the model. Desktop silently defaults to engine settings. */
  private explicitEffort(engine: EngineId, model: string, effort: string | null | undefined, account: string | undefined, strict: boolean): string | null {
    const kept = this.keepEffort(engine, model, effort, account);
    if (strict && typeof effort === 'string' && !kept) throw new WireError(wire('wireRequests.service.effortUnsupported'), '이 모델은 그 생각 강도를 지원하지 않아.');
    return kept;
  }

  /** Supply only callbacks needed for model, effort, speed changes and speed resolution (requests/session-model.ts). Speed uses only the account's own list. */
  private sessionModelDeps(): SessionModelDeps {
    return { accountModels: account => this.accountStatus.state(account).models, engineModels: engine => engineModels(this.engineInfo[engine].models, this.engines[engine].fallbackModels),
      engineOf: session => this.engineOf(session),
      engineEnabled: () => engineEnabledMap(this.settings.engineEnabled),
      keepEffort: (engine, model, effort, account) => this.keepEffort(engine, model, effort, account),
      explicitEffort: (engine, model, effort, account, strict) => this.explicitEffort(engine, model, effort, account, strict),
      assertPickable: account => this.accountAuth.assertPickable(account), accountEngine: account => this.accountById(account)?.engine,
      assertEngineLogin: engine => this.assertEngineLogin(engine, undefined, '대상'),
      invalidatePlanning: sessionId => this.invalidatePlanning(sessionId), cancelRecoveryIn: next => cancelRecoveryIn(next),
      save: next => this.store.save(next), saveHead: next => this.saveHead(next), forgetRecovery: (live, saved) => this.forgetRecovery(live, saved),
      changed: () => this.changed(), snapshot: sessionId => this.snapshot(sessionId) };
  }

  /**
   * Resolve effort at request start. Use the saved value when supported by the model.
   * Otherwise send the model default explicitly for Codex. If unknown, block sending when the resumed thread last received an explicit value.
   */
  private effortToSend(session: Session, engine: EngineId, slot: string): string | null {
    const entry = this.modelEntry(engine, session.model, session.account);
    const kept = supportedEffort(entry, session.effort);
    if (kept || engine !== 'codex') return kept;
    if (entry?.defaultEffort) return entry.defaultEffort;
    const last = session.engineThreads?.[slot];
    if (last?.threadId && last.lastEffort) throw new WireError(wire('wireRequests.service.effortDefaultUnknown'), '모델 기본 effort를 확인하지 못해 엔진 기본으로 되돌릴 수 없어. effort를 직접 골라 줘.');
    return null;
  }

  /** UI engine status. Include connector defaults if the engine reported no models. */
  private engineViews(includeUsage = true): Record<EngineId, EngineInfo> {
    const counts = includeUsage && this.accounts().length ? accountUseCounts(this.sessions) : undefined;
    return engineViews({ info: id => this.engineInfo[id], engine: id => this.engines[id], loginView: id => this.accountAuth.engineLoginView(id),
      accountViews: id => this.accounts(id).map(account => this.accountStatus.view(account, counts?.get(account.id) ?? 0)) });
  }

  /** Session engine. Default legacy records without a selection to Codex. Leave unknown engines empty. */
  private engineOf(session: Session): EngineId | undefined {
    const id = session.engine ?? 'codex';
    return ENGINE_IDS.includes(id) ? id : undefined;
  }

  /** Engine and additional account for the next request. Never substitute another account if the selection is missing. */
  private targetOf(session: Session): Target | undefined {
    const engine = this.engineOf(session);
    if (!engine) return undefined;
    if (!session.account) {
      // Block removed logins without silent substitution. Send, retry, queue, prelaunch, compaction, and summary all use this target.
      const removed = this.engineLoginBlocked(engine);
      return removed ? { engine, problem: removed.text, problemI18n: removed.i18n } : { engine };
    }
    const account = this.accountById(session.account);
    if (!account || account.engine !== engine) {
      return { engine, problem: `이 대화가 고른 ${ENGINE_LABELS[engine]} 계정을 찾지 못해 보내지 않았어. 입력칸 모델 단추에서 계정을 다시 골라 줘.`, problemI18n: wire('wireEngine.blocked.accountPickedMissing', { name: ENGINE_LABELS[engine] }) };
    }
    return { engine, account };
  }

  private targetInfo(engine: EngineId, account?: EngineAccount): EngineInfo {
    return account ? this.accountStatus.state(account.id) : this.engineInfo[engine];
  }

  private targetReady(target: Target): boolean {
    if (engineGateError(target.engine, target.account?.provider)) return false;
    if (target.account && this.accountAuth.blocked(target.account.id)) return false;
    if (target.problem) return false;
    // During updates startTurn queues requests even while engine checks run. Do not reject.
    if (engineUpdateRunning(target.engine)) return true;
    return this.targetInfo(target.engine, target.account).available;
  }

  /** Return rejection text for unlisted models on custom endpoint or local model accounts. Skip API key accounts whose lists come from the engine. */
  private providerModelProblem(target: Target, model: string): string | undefined {
    const config = target.account?.provider;
    if (!config || config.kind === 'api-key') return undefined;
    if (providerModelIds(target.engine, config).includes(model)) return undefined;
    return `${PROVIDER_MISSING_MODEL_MESSAGE} 입력칸 모델 단추에서 이 계정의 모델을 골라 줘. 보내지 않았어.`;
  }

  /** Blocked target error. Include a UI-readable code and wire text for installation or update in progress. */
  private targetBlockedError(target: Target): Error {
    const reason = this.targetBlockedReason(target);
    return typeof reason === 'string' ? new Error(reason) : reason;
  }

  private targetBlockedReason(target: Target): string | Error {
    if (engineGateError(target.engine, target.account?.provider)) return engineGateError(target.engine, target.account?.provider)!;
    if (target.account) {
      const blocked = this.accountAuth.blocked(target.account.id);
      if (blocked) {
        const name = `${ENGINE_LABELS[target.engine]} "${target.account.name}"`;
        if (this.accountAuth.removing(target.account.id)) return new WireError(wire('wireEngine.blocked.accountRemoving', { name }), `${name} 계정을 지우는 중이야. 끝난 뒤 다시 보내 줘.`);
        if (this.accountAuth.logoutHeld(target.account.id)) return new WireError(wire('wireEngine.blocked.accountLogoutHeld', { name }), `${name} 계정의 로그아웃이 끝나지 않아 보내지 않았어. 끝난 뒤 다시 보내 줘.`);
        if (this.accountAuth.exitHeld(target.account.id)) return new WireError(wire('wireEngine.blocked.accountExitHeld', { name }), `${name} 계정의 로그인이나 로그아웃이 아직 끝나지 않았어. 끝난 뒤 다시 보내 줘.`);
        return new WireError(this.accountAuth.blockedError(target.account.id, target.account).i18n, `${name} · ${blocked}`);
      }
    }
    if (target.problem) return target.problemI18n ? new WireError(target.problemI18n, target.problem) : target.problem;
    if (!target.account) return engineBlockedError(target.engine, this.engineInfo[target.engine], Boolean(this.engines[target.engine].login));
    const info = this.accountStatus.state(target.account.id);
    const name = `${ENGINE_LABELS[target.engine]} "${target.account.name}" 계정`;
    // Show provider account status verbatim and reject without switching accounts.
    if (target.account.provider || target.account.providerInvalid) return detailNotSentError(info, { engine: ENGINE_LABELS[target.engine], name: target.account.name });
    if (info.state === 'login-required') return new WireError(wire('wireEngine.blocked.accountLogin', { name: `${ENGINE_LABELS[target.engine]} "${target.account.name}"` }), `${name}에 로그인돼 있지 않아 보내지 않았어. 설정의 엔진 칸에서 로그인한 뒤 다시 보내 줘.`);
    return detailNotSentError(info, { engine: ENGINE_LABELS[target.engine], name: target.account.name });
  }

  /** Resolve execution environment by request or record account ID. Do not send if unlisted. */
  private refOf(id: string | undefined, turnId?: string): AccountRef | undefined {
    if (!id) return undefined;
    const blocked = this.accountAuth.blocked(id);
    if (blocked) throw this.accountAuth.removing(id) ? accountRemovingError('send') : this.accountAuth.blockedError(id);
    const account = this.accountById(id);
    if (!account) throw new WireError(wire('wireRequests.service.accountNotFound'), '이 요청을 보낼 계정을 찾지 못했어. 계정 목록을 확인해 줘.');
    if (account.providerInvalid) throw new WireError(wire('wireRequests.service.accountProviderInvalid', { name: account.name }), `${account.name} 계정의 연결 설정을 읽지 못해 쓰지 않았어.`);
    if (account.provider && this.serverEdition) throw new WireError(PROVIDER_SERVER_WIRE, PROVIDER_SERVER_MESSAGE);
    const frozen = turnId ? this.frozenProviders.get(turnId) : undefined;
    return account.provider && frozen ? { id: account.id, home: accountHome(this.store.directory, account.engine, account.id), provider: frozen } : this.accountRef(account);
  }

  /** Engine conversation binding key for the request. */
  private turnSlot(turn: Turn): string {
    return threadSlot(turn.execution!.engine, turn.execution!.account?.id);
  }

  private trusted(): boolean {
    return this.firstRun.trustedRoot !== undefined && this.workspace.path !== null && this.firstRun.trustedRoot === this.workspace.path;
  }

  private firstRequestStatus(record: FirstRunRecord): TurnStatus | 'missing' | undefined {
    const link = record.firstRequest;
    if (!link) return undefined;
    return this.sessions.get(link.sessionId)?.turns.find(turn => turn.id === link.turnId)?.status ?? 'missing';
  }

  /**
   * Name and status of the actual new session target, including the engine's selected default account if any. First-run navigation and readiness
   * check the same target. Shared executable checks, missing installations, and unsupported versions override additional account status,
   * even if folder errors prevent account checks. Local default login or quota issues do not block additional accounts.
   */
  private newChatTarget(engine: EngineId): { info: EngineInfo; label: string } {
    const accountId = this.newChatDefault().accounts[engine];
    const common = this.engineInfo[engine];
    // A null default or missing default due to removed login cannot serve new sessions. Never silently switch accounts.
    const removed = accountId === null ? undefined : this.engineLoginBlocked(engine, accountId, '대상');
    if (removed) return { info: { available: false, state: 'unknown', detail: removed.text, detailI18n: removed.i18n, minimumVersion: common.minimumVersion ?? '' }, label: ENGINE_LABELS[engine] };
    if (accountId === null) {
      return { info: { available: false, state: 'unknown', detail: `${ENGINE_LABELS[engine]} 새 대화 기본 계정이 없습니다. 계정을 고르세요.`, detailI18n: wire('wireRequests.service.newChatNoDefaultAccount', { engine: ENGINE_LABELS[engine] }), minimumVersion: common.minimumVersion ?? '' }, label: ENGINE_LABELS[engine] };
    }
    if (accountId) {
      const account = this.accountById(accountId);
      const blocked = this.accountAuth.blocked(accountId);
      if (blocked) {
        const label = account ? `${ENGINE_LABELS[engine]} "${account.name}" 계정` : ENGINE_LABELS[engine];
        const detail = account ? this.accountAuth.blockedMessage(accountId, account) : blocked;
        return { info: { available: false, state: 'unknown', detail, ...(account ? { detailI18n: this.accountAuth.blockedError(accountId, account).i18n } : {}), minimumVersion: common.minimumVersion ?? '' }, label };
      }
      if (account && !ENGINE_WIDE.has(common.state)) {
        return { info: this.targetInfo(engine, account), label: `${ENGINE_LABELS[engine]} "${account.name}" 계정` };
      }
    }
    return { info: common, label: ENGINE_LABELS[engine] };
  }

  /** Shared local readiness check for the UI and completion. Return one line explaining any blocker. */
  private firstRunBlocker(full = false): { text: string; i18n: WireText } | false | null {
    const { info, label } = this.newChatTarget(this.newChatDefault().engine);
    if (!info.available) return full ? { text: `${label} 준비가 끝나야 해. ${info.detail}`, i18n: wire('wireRequests.service.firstRunEngineNotReady', { label, detail: wireLocal(info.detailI18n, info.detail, 'ko'), ...{ detailEn: info.detailI18n ? wireLocal(info.detailI18n, info.detail, 'en') : info.detail } }) } : false;
    if (this.workspace.restartRequired) return full ? { text: '새 작업 폴더를 저장했어. 앱을 다시 시작해 적용한 뒤 마쳐 줘.', i18n: wire('wireRequests.service.firstRunRestartRequired') } : false;
    const problem = this.workspaceProblem();
    if (problem) return full ? { text: problem, i18n: wire('wireRequests.service.firstRunWorkspaceProblem', (() => { try { sessionPathWithin(this.workspace.path!, this.workspace.path!); } catch (error) { return wireReason(error); } return { reason: problem, reasonEn: problem }; })()) } : false;
    if (!this.trusted()) return full ? { text: '작업 폴더를 신뢰해야 해.', i18n: wire('wireRequests.service.firstRunTrustRequired') } : false;
    if (this.storage.error) return full ? { text: '기록 저장이 막혀 있어. 저장 문제를 먼저 해결해 줘.', i18n: wire('wireRequests.service.firstRunStorageBlocked') } : false;
    return null;
  }

  /** Classify setup blockers from the new session default account using newChatTarget criteria. */
  private firstRunAccountBlock(): FirstRunState['accountBlock'] {
    const engine = this.newChatDefault().engine;
    const accountId = this.newChatDefault().accounts[engine];
    if (accountId === null) return 'no-default';
    if (this.engineLoginBlocked(engine, accountId, '대상')) return 'engine-login-removed';
    if (!accountId) return undefined;
    const blocked = this.accountAuth.blocked(accountId);
    if (blocked) return this.accountAuth.removing(accountId) ? undefined : 'account-login-required';
    // Logged-out additional accounts also require login, matching newChatTarget's targetInfo check.
    const account = this.accountById(accountId);
    return account && !ENGINE_WIDE.has(this.engineInfo[engine].state) && !this.targetInfo(engine, account).available ? 'account-login-required' : undefined;
  }

  private firstRunState(): FirstRunState {
    const record = this.firstRun;
    const link = record.firstRequest;
    const accountBlock = this.firstRunAccountBlock();
    return { finished: record.finishedAt !== undefined, later: record.later === true, step: record.step, route: firstRunRoute(record), ready: this.firstRunBlocker() === null,
      ...(accountBlock ? { accountBlock } : {}),
      trustedRoot: record.trustedRoot ?? null, trusted: this.trusted(),
      firstRequest: link ? { sessionId: link.sessionId, turnId: link.turnId, title: this.sessions.get(link.sessionId)?.title ?? '',
        status: this.firstRequestStatus(record)! } : null };
  }

  /** Recheck prerequisites only when advancing. Always allow going back. */
  private async firstRunAction(request: Extract<AppRequest, { kind: 'first-run' }>): Promise<Snapshot> {
    // Only when advancing, await checks for the selected engine or new session default before revalidation.
    // Also await the engine's selected default account check because new sessions will use it. Going back saves immediately
    // without waiting. After waiting, reread and validate the current step and default account below.
    const chosen = request.action === 'go' ? request.engine ?? this.newChatDefault().engine : undefined;
    if (chosen && request.action === 'go' && request.step > this.firstRun.step) {
      { const checking = this.engineRequests.pendingCheck(chosen); if (checking) await checking; }
      const accountCheck = this.accountStatus.accountCheck(this.newChatDefault().accounts[chosen] ?? '');
      if (accountCheck) await accountCheck.done;
    }
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosingNoNew'), '앱 종료를 준비하고 있어. 새 요청은 받지 않아.');
    const current = this.firstRun;
    // Users can grant trust on the reopened setup board after completion or skipping. Skipping never grants trust.
    if (current.finishedAt && request.action !== 'trust') throw new WireError(wire('wireRequests.service.onboardingDone'), '첫 실행 안내는 이미 마쳤어.');
    const next: FirstRunRecord = structuredClone(current);
    if (request.action === 'go') {
      if (request.step > current.step) {
        const { info, label } = this.newChatTarget(chosen!);
        if (!info.available) throw new WireError(wire('wireRequests.service.onboardingNotReady', { label, detail: wireLocal(info.detailI18n, info.detail, 'ko'), ...{ detailEn: info.detailI18n ? wireLocal(info.detailI18n, info.detail, 'en') : info.detail } }), `${label} 준비가 끝나야 넘어갈 수 있어. ${info.detail}`);
        if (request.step === 3 && !this.trusted()) throw new WireError(wire('wireRequests.service.onboardingTrustFirst'), '작업 폴더를 신뢰한 뒤 넘어갈 수 있어.');
        // Save the step-one engine as the new session default with its default model. Never substitute another engine.
        if (request.engine && (!this.settings.newChat || this.settings.newChat.engine !== request.engine)) {
          this.appSettings.setNewChatDefault(request.engine, this.newChatDefault().models[request.engine]);
        }
      }
      next.step = request.step;
    } else if (request.action === 'trust') {
      // The board combines engine and folder setup, so accept trust at step one too. Advance to step three only when trust applies at step two as before.
      this.ensureSuggestedWorkspace(request.path);
      const canonical = validateWorkspace(request.path);
      this.setWorkspace(canonical);
      next.trustedRoot = canonical;
      if (current.step === 2 && this.workspace.path === canonical) next.step = 3;
    } else if (request.action === 'route') {
      // Change only the chosen path, preserving step, trust, and first request. Store null explicitly for back navigation
      // to distinguish missing legacy fields. Otherwise records reaching step two imply local setup and prevent returning to path selection.
      next.route = request.route;
    } else if (request.action === 'finish') {
      // Finish only when ready. Otherwise reject without writing anything.
      const blocker = this.firstRunBlocker(true);
      if (blocker) throw new WireError(wire('wireRequests.service.onboardingBlocked', { reason: wireLocal(blocker.i18n, blocker.text, 'ko'), ...{ reasonEn: wireLocal(blocker.i18n, blocker.text, 'en') } }), `아직 안내를 마칠 수 없어. ${blocker.text}`);
      next.finishedAt = new Date().toISOString();
      next.finishedWith = 'completed';
    } else {
      // An explicit user skip in the confirmation dialog completes setup regardless of readiness.
      next.finishedAt = new Date().toISOString();
      next.finishedWith = 'skipped';
      if (request.later) next.later = true;
    }
    this.store.saveFirstRun(next);
    this.firstRun = next;
    this.changed();
    return this.snapshot();
  }

  /** Record the step-three request as first unless a prior first request succeeded or is still running. */
  private linkFirstRequest(sessionId: string, turnId: string): void {
    const current = this.firstRun;
    if (current.finishedAt || current.step !== 3) return;
    // Never persist temporary session IDs in onboarding.
    if (this.store.isTemporary(sessionId)) return;
    const previous = this.firstRequestStatus(current);
    if (previous !== undefined && !RETRYABLE.has(previous)) return;
    const next: FirstRunRecord = { ...structuredClone(current), firstRequest: { sessionId, turnId } };
    // The request was accepted and saved. Failure to record this metadata must not roll it back.
    try { this.store.saveFirstRun(next); this.firstRun = next; }
    catch (error) { this.reportError(`첫 요청을 시작 안내에 연결하지 못했어. 요청은 그대로 진행해. ${message(error)}`); }
  }

  /** hideTemporary skips temporary sessions during remote default selection. forRemote handles remaining filtering. */
  snapshot(sessionId?: string, turnLimit = TURN_WINDOW, hideTemporary = false, recordScope?: RecordScopeRequest, reuseRows = false): Snapshot {
    // For AI action requests from the main process, return only a session ID marker and skip full UI state construction.
    if (leanScope.active()) return leanScope.stub(sessionId) as unknown as Snapshot;
    return this.withViewChecks((): Snapshot => {
    const sorted = sortedSessions(this.sessions, hideTemporary);
    const found = sessionId ? this.sessions.get(sessionId) : sorted[0];
    // Treat temporary sessions as missing for remote clients lacking access so the UI resets the pane to a new chat.
    const chosen = hideTemporary && found?.temporary ? undefined : found;
    const attention = new Map(sorted.map(session => [session.id, this.attentionOf(session)]));
    return { ...structuredClone({
      folders: sortedFolders(this.folders.values()),
      folderRoot: { path: this.folderRootPath(), custom: Boolean(this.settings.folderRoot), history: this.folderRootHistory() },
      projects: this.projectsForView(),
      // Preserve folder state key order across session activity changes.
      folderStatus: this.folderStatus.readSnapshot(this.workspace.path, this.projects.values(), this.folders.values(), this.sessions.values(), hideTemporary),
      worktrees: this.worktreeViews(),
      attention: this.attention([...attention.values()].flat()),
      schedules: this.scheduleRequests.views(), scheduleZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      notifications: { os: this.settings.osNotifications },
      tags: this.settings.tags ?? [],
      projectGroups: this.settings.projectGroups ?? [], projectFilters: this.settings.projectFilters ?? [],
      approvalConsented: Boolean(this.settings.approvalConsent),
      newChatDefault: this.newChatDefault(),
      ...(this.settings.engineLogins ? { engineLogins: structuredClone(this.settings.engineLogins) } : {}),
      appInstructions: { ...appInstructionsInfo(this.languages.engineLanguageOf(undefined), this.appActionsOn()), language: this.languages.engineLanguageOf(undefined), codex: appInstructionsInfo(this.languages.engineLanguageOf(undefined), this.appActionsOn(), { engine: 'codex' }) },
      answerLanguage: this.answerLanguageView(),
      ...appSettingViews(this.settings),
      subSessionRunning: runningLimitOf(this.settings),
      budgetUnit: budgetUnitOf(this.settings.requestBudget),
      releaseNotes: releaseNotesView(this.settings.releaseNotes),
      recovery: recoveryWithNote(this.settings.recovery),
      localProviders: { custom: this.settings.localProviders !== null, providers: this.localProviderRequests.views() },
      claudeUserMcp: this.settings.claudeUserMcp === true,
      mcp: this.mcpRequests.view(),
      appActionsEnabled: this.appActionsOn(),
      delegation: this.delegationPolicy.setting(),
      engine: this.engineInfo.codex, engines: this.engineViews(), engineUpdates: this.engineRequests.updatesView(), firstRun: this.firstRunState(),
      draft: chosen ? this.store.readDraft(chosen.id) : null,
      workspace: this.workspaceState(),
      storage: { error: this.storage.error, pendingResults: this.pendingResults.size, ...(this.storage.errorI18n ? { errorI18n: this.storage.errorI18n } : {}) },
      ...this.stamps.fields(),
      about: { version: process.env.LAIR_NEXT_APP_VERSION ?? '', build: process.env.LAIR_NEXT_APP_BUILD ?? '', packaged: process.env.LAIR_NEXT_PACKAGED === '1', storeVersion: STORE_VERSION,
        dataDir: this.store.directory, upgradeBackups: this.upgradeFolder || upgradeBackupFolder(this.store.directory), upgradeBackup: this.upgradeBackup,
          ...(this.appUpdate ? { update: this.appUpdate } : {}) },
    }),
    sessions: snapshotRows(sorted, session => this.summaryOf(session, attention.get(session.id)!, reuseRows), reuseRows),
    // Apply the same rules as streaming answer updates to visible session content.
    ...this.sessionState(chosen, turnLimit, recordScope) };
    }, new SnapshotPathChecks());
  }

  /**
   * Check each folder once per synchronous full state build. Prelaunch checks bypass the cache.
   * build must be synchronous. Clear the cache in finally even on exceptions. Nested calls reuse the active cache.
   */
  private withViewChecks<T>(build: () => T, workspacePaths?: SnapshotPathChecks): T {
    if (this.viewChecks) return build();
    this.viewChecks = workspacePaths ? Object.assign(new Map(), { workspacePaths }) : new Map();
    try { return build(); }
    finally { this.viewChecks = null; }
  }

  /** UI and remote project list. Omit raw policy (rolePolicyRaw) and retain only read status. */
  projectsForView(): Project[] {
    return [...this.projects.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(this.delegationPolicy.projectViewMapper());
  }


  /** Session row shared by full state and remote gateway listing. */
  private summaryOf(session: Session, attention: AttentionItem[], reuse = false): SessionSummary {
    return sessionSummary(session, attention, this.deleteSession.canDeleteWithSchedule, {
      approval: effectiveApproval(session, this.settings.newChat?.approval),
      locked: this.lockedFields(session),
      ending: this.ending.has(session.id),
      sourceRoot: session.worktreeId ? this.worktrees.get(session.worktreeId)?.sourceRoot : undefined,
      parentLive: session.parent !== undefined && this.sessions.has(session.parent.sessionId),
      running: this.subSessionDeps.isRunning(session.id),
      effectiveAutoCompact: this.autoCompactRequests.resolve(session),
    }, reuse);
  }


  /** Remote gateway listing handled by remote-rows.ts. */
  remoteRows(sessionIds: unknown): RemoteRows {
    return readRemoteRows(sessionIds, this.remoteRowsDeps);
  }

  /** Remote gateway session.open handled by remote-rows.ts. */
  remoteOpen(sessionId: unknown, turnLimit: unknown, recordScope?: RecordScopeRequest): RemoteOpen {
    return readRemoteOpen(sessionId, hidden => hidden ? this.sessionState(undefined, 1) : this.sessionView(sessionId, turnLimit, recordScope), this.remoteRowsDeps);
  }

  /** Shared callbacks for remote-rows.ts listing and session opening. Define RemoteRow shape here. */
  private readonly remoteRowsDeps: RemoteRowsDeps<RemoteRow> = {
    sessions: () => this.sessions.values(),
    session: id => this.sessions.get(id),
    isTemporary: id => this.store.isTemporary(id),
    scheduleViews: () => this.scheduleRequests.markSources(),
    row: (session) => {
      const attention = this.attentionOf(session);
      return { ...this.summaryOf(session, attention), ...(session.account ? { account: session.account } : {}), effort: session.effort ?? null, ...remoteRowTail(session, attention, session.worktreeId ? this.worktrees.get(session.worktreeId) : undefined, this.projects) };
    },
    draft: id => this.store.readDraft(id),
    folders: () => this.folders.values(),
    projects: () => this.projectsForView(),
    tags: () => this.settings.tags ?? [],
    folderStatus: paths => this.folderStatus.read(paths),
    workspacePath: () => this.workspace.path,
    projectPaths: () => [...this.projects.values()].map(project => project.path),
  };

  /** Remote gateway header includes attention items, engines, and settings. Omit the session list. */
  remoteMeta(): RemoteMeta {
    const attention = sortAttention(quietAutoResults([...this.sessions.values()].filter(session => !session.temporary).flatMap(session => this.attentionOf(session)), this.sessions), [...this.scheduleRequests.attention()]);
    return structuredClone({ attention,
      engines: phoneEngines(withoutSandboxCommands({ engines: this.engineViews() }).engines, engineEnabledMap(this.settings.engineEnabled)),
      settings: remoteMetaSettings({
        settings: this.settings, workspaceState: () => this.workspaceState(),
        newChatDefault: () => this.newChatDefault(), delegationSetting: () => this.delegationPolicy.setting(),
        engineLanguageOf: this.languages.engineLanguageOf, appActionsOn: () => this.appActionsOn(),
        answerLanguageView: () => this.answerLanguageView(), stampFields: () => this.stamps.fields(),
        mcpView: () => this.mcpRequests.view(),
        sessions: () => this.sessions.values(),
        storeDirectory: this.store.directory, upgradeFolder: this.upgradeFolder,
        upgradeBackup: this.upgradeBackup, appUpdate: this.appUpdate,
        storageError: this.storage.error, storageErrorI18n: this.storage.errorI18n,
        pendingResults: this.pendingResults.size }) });
  }

  /**
   * Look up receipt request IDs in current app records. Sends and retries appear as turn, merged queue, follow-up, or queue IDs.
   * Compaction, summary, and restart use compaction record IDs. Return matching IDs.
   */
  remoteFindRequests(items: unknown): string[] {
    return findRequestIds(items, this.sessions);
  }

  /**
   * Accept only existing sessions. Temporary sessions support preparation and lookup using the storage layer's in-memory ledger.
   * The name persistent is historical.
   */
  private requirePersistentSession(sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (!session || this.store.wasRemoved(sessionId)) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    return session;
  }

  private requireTrustedHost(): TrustedHostContext {
    if (!this.trustedHost) throw new WireError(wire('wireRequests.service.trustNotBound'), '이 컴퓨터의 신뢰 정보가 아직 묶이지 않아. prepare-send를 할 수 없어.');
    return this.trustedHost;
  }

  private receiptTarget(session: Session): ReceiptTarget {
    const target = this.targetOf(session);
    if (!target?.engine) throw this.lockFault(session) ?? new WireError(wire('wireRequests.service.notReadyToSend'), '보낼 준비가 되지 않았어.');
    return { engine: target.engine, model: session.model, ...(target.account ? { account: target.account.id } : {}) };
  }

  private canonicalSendPayload(session: Session, text: string, attachmentIds: string[],
    verified?: ReadonlyMap<string, { sha256: string; size: number }>, attachmentSource?: Attachment[]): { payload: Record<string, unknown>; hash: string; target: ReceiptTarget } {
    const target = this.receiptTarget(session);
    const attachments = attachmentIds.map(id => {
      const file = attachmentSource?.find(item => item.id === id) ?? session.pendingAttachments?.find(item => item.id === id);
      if (!file) throw new WireError(wire('wireRequests.service.pendingAttachMissing'), '이 대화의 대기 첨부를 찾을 수 없어. 접수를 준비하지 않았어.');
      const checked = verified?.has(id) ? verified.get(id)! : undefined;
      return { id: file.id,
        sha256: checked ? checked.sha256 : (typeof file.sha256 === 'string' ? file.sha256 : null),
        name: file.name, size: checked ? checked.size : file.size };
    });
    const payload = { v: 1, kind: 'send', sessionId: session.id, text, attachmentIds, attachments, ...target };
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return { payload, hash, target };
  }

  private preparedPayloadView(receipt: StoredReceipt): Pick<RequestReceiptView, 'text' | 'attachmentIds' | 'draftRevision' | 'target' | 'contentHash'> {
    const payload = JSON.parse(receipt.canonicalPayload) as { text?: unknown; attachmentIds?: unknown; engine?: unknown; model?: unknown; account?: unknown };
    const attachmentIds = Array.isArray(payload.attachmentIds)
      ? payload.attachmentIds.filter((id): id is string => typeof id === 'string' && identifier.test(id)) : [];
    const view: Pick<RequestReceiptView, 'text' | 'attachmentIds' | 'draftRevision' | 'target' | 'contentHash'> = { contentHash: receipt.contentHash };
    if (typeof payload.text === 'string') view.text = payload.text;
    if (attachmentIds.length) view.attachmentIds = attachmentIds;
    if (receipt.draftRevision !== undefined) view.draftRevision = receipt.draftRevision;
    if (typeof payload.engine === 'string' && ENGINE_IDS.includes(payload.engine as EngineId) && typeof payload.model === 'string') {
      view.target = { engine: payload.engine as EngineId, model: payload.model,
        ...(validAccountId(payload.account) ? { account: payload.account } : {}) };
    }
    return view;
  }

  private receiptView(session: Session | undefined, receipt: StoredReceipt | null, requestId: string, sessionId: string,
    expectedContentHash?: string): RequestReceiptView {
    const base: RequestReceiptView = { requestId, sessionId, kind: 'send', state: 'absent' };
    if (!receipt || receipt.sessionId !== sessionId) return base;
    if (!session || this.store.wasRemoved(sessionId)) return base;
    if (expectedContentHash && receipt.contentHash !== expectedContentHash) {
      return { ...base, state: 'content-mismatch', contentHash: receipt.contentHash, ...this.preparedPayloadView(receipt) };
    }
    const view: RequestReceiptView = { requestId: receipt.requestId, sessionId: receipt.sessionId, kind: 'send', state: receipt.state,
      contentHash: receipt.contentHash, preparedAt: receipt.preparedAt, ...(receipt.acceptedAt ? { acceptedAt: receipt.acceptedAt } : {}),
      ...(receipt.dispatchedAt ? { dispatchedAt: receipt.dispatchedAt } : {}), ...(receipt.completedAt ? { completedAt: receipt.completedAt } : {}),
      ...(receipt.executionId ? { executionId: receipt.executionId } : {}), ...(receipt.state === 'prepared' ? this.preparedPayloadView(receipt) : {}) };
    // Discarded receipts have no execution record to reconcile.
    if (receipt.state === 'discarded') return view;
    const turn = session.turns.find(item => item.id === requestId || item.merged?.some(part => part.id === requestId));
    const mergedPart = turn?.merged?.find(part => part.id === requestId);
    const queued = session.queue?.find(item => item.id === requestId);
    const steered = session.turns.flatMap(item => item.steers ?? []).find(item => item.id === requestId);
    const executionId = turn?.id ?? receipt.executionId;
    if (executionId && this.pendingResults.has(`${sessionId}:${executionId}`)) {
      view.state = 'persist-pending';
      view.executionId = executionId;
      return view;
    }
    if (receipt.state === 'completed') {
      view.state = 'completed';
      return view;
    }
    if (turn && (turn.id === requestId || mergedPart)) {
      if (turn.status === 'completed') view.state = receipt.state === 'dispatching' || receipt.state === 'running' ? 'running' : 'accepted';
      else if (turn.status === 'failed' || turn.status === 'interrupted') view.state = receipt.state === 'unknown' ? 'unknown' : 'accepted';
      else if (turn.status === 'unknown') view.state = 'unknown';
      else if (turn.dispatch === 'sent' || RUNNING.has(turn.status)) view.state = turn.dispatch === 'sent' && turn.status === 'running' ? 'running' : 'dispatching';
      else view.state = 'accepted';
      view.executionId = turn.id;
    } else if (queued) {
      view.state = queued.state === 'held' ? 'held' : 'queued';
    } else if (steered) {
      view.state = steered.status === 'unknown' ? 'unknown' : steered.status === 'delivered' ? 'accepted' : 'queued';
    } else if (receipt.state === 'unknown') {
      view.state = 'unknown';
    }
    return view;
  }

  requestReceipt(sessionId: unknown, requestId: unknown, expectedContentHash?: unknown): RequestReceiptView {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof requestId !== 'string' || !identifier.test(requestId)) {
      throw new WireError(wire('wireRequests.service.receiptLookupUnknown'), '접수 조회를 확인할 수 없어.');
    }
    if (expectedContentHash !== undefined && (typeof expectedContentHash !== 'string' || !/^[a-f\d]{64}$/i.test(expectedContentHash))) {
      throw new WireError(wire('wireRequests.service.receiptLookupUnknown'), '접수 조회를 확인할 수 없어.');
    }
    this.requirePersistentSession(sessionId);
    const host = this.requireTrustedHost();
    const session = this.sessions.get(sessionId);
    const receipt = this.store.readReceipt(host.hostId, requestId);
    return this.receiptView(session, receipt, requestId, sessionId, expectedContentHash);
  }

  listPrepared(sessionId: unknown): RequestReceiptView[] {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new WireError(wire('wireRequests.service.receiptListUnknown'), '접수 목록을 확인할 수 없어.');
    const host = this.requireTrustedHost();
    const session = this.requirePersistentSession(sessionId);
    return this.store.listPreparedReceipts(host.hostId, sessionId)
      .map(receipt => this.receiptView(session, receipt, receipt.requestId, sessionId));
  }

  /**
   * List all undismissed prepared receipts on this host across sessions in one pass.
   * Query storage once and reconcile each row with receiptView. Exclude deleted sessions and hide temporary ones when hideTemporary is set.
   */
  listPreparedAll(hideTemporary: boolean): RequestReceiptView[] {
    const host = this.requireTrustedHost();
    const views: RequestReceiptView[] = [];
    const keep = (receipt: StoredReceipt) => this.sessions.has(receipt.sessionId) && !this.store.wasRemoved(receipt.sessionId)
      && !(hideTemporary && this.store.isTemporary(receipt.sessionId));
    for (const receipt of this.store.listAllPreparedReceipts(host.hostId, keep)) {
      const session = this.sessions.get(receipt.sessionId)!;
      const view = this.receiptView(session, receipt, receipt.requestId, receipt.sessionId);
      if (view.state === 'absent') continue;
      views.push({ ...view, title: session.title });
    }
    return views;
  }

  /**
   * Discard only unsent receipts (waiting view). No await between history reconciliation and conditional update.
   * If state changed, return the current view unchanged, including post-acceptance state when another device just sent it.
   */
  private discardPrepared(sessionId: string, requestIds: string[]): PreparedChangeResult {
    const host = this.requireTrustedHost();
    const session = this.requirePersistentSession(sessionId);
    const ids = [...new Set(requestIds)];
    const results = new Map<string, PreparedChangeItem>();
    const waiting: string[] = [];
    const current = (requestId: string): RequestReceiptView => this.receiptView(session, this.store.readReceipt(host.hostId, requestId), requestId, sessionId);
    for (const requestId of ids) {
      const view = current(requestId);
      // Do not discard during attachment verification for a send that may be the same request.
      if (view.state === 'prepared' && !this.preparing.has(sessionId)) waiting.push(requestId);
      else results.set(requestId, { requestId, done: view.state === 'discarded', state: view.state });
    }
    const changed = new Set(this.store.discardReceipts(host.hostId, sessionId, waiting));
    for (const requestId of waiting) {
      results.set(requestId, changed.has(requestId) ? { requestId, done: true, state: 'discarded' } : { requestId, done: false, state: current(requestId).state });
    }
    if (changed.size) this.changed(sessionId);
    return { results: ids.map(requestId => results.get(requestId)!) };
  }

  /** Dismiss only from the list by setting dismissedAt. Preserve execution state and never dismiss unsent waiting receipts. */
  private dismissPrepared(sessionId: string, requestIds: string[]): PreparedChangeResult {
    const host = this.requireTrustedHost();
    const session = this.requirePersistentSession(sessionId);
    const ids = [...new Set(requestIds)];
    const results = new Map<string, PreparedChangeItem>();
    const dismissable: string[] = [];
    for (const requestId of ids) {
      const view = this.receiptView(session, this.store.readReceipt(host.hostId, requestId), requestId, sessionId);
      if (view.state === 'prepared' || view.state === 'absent' || view.state === 'content-mismatch') results.set(requestId, { requestId, done: false, state: view.state });
      else { dismissable.push(requestId); results.set(requestId, { requestId, done: true, state: view.state }); }
    }
    const changed = this.store.dismissReceipts(host.hostId, sessionId, dismissable);
    if (changed.length) this.changed(sessionId);
    return { results: ids.map(requestId => results.get(requestId)!) };
  }

  /** Reject discarded IDs to prevent delayed or cross-device sends with the same ID. */
  private refuseDiscardedRequest(sessionId: string, requestId: string): void {
    // In-memory withdrawn IDs enforce rejection when ledger writes fail.
    if (this.withdrawnRequests.get(sessionId)?.has(requestId)) {
      throw new WireError(wire('wireWork.request.preparedDiscarded'), '버린 요청이라 보내지 않았어. 새로 보내 줘.');
    }
    if (!this.trustedHost) return;
    const receipt = this.store.readReceipt(this.trustedHost.hostId, requestId);
    if (receipt && receipt.sessionId === sessionId && receipt.state === 'discarded') {
      throw new WireError(wire('wireWork.request.preparedDiscarded'), '버린 요청이라 보내지 않았어. 새로 보내 줘.');
    }
  }

  private async prepareSend(session: Session, request: Extract<AppRequest, { kind: 'prepare-send' }>): Promise<Snapshot> {
    this.refuseEnding(session.id);
    const host = this.requireTrustedHost();
    const temporary = session.temporary === true;
    if (temporary) this.preparingReceipts.set(session.id, (this.preparingReceipts.get(session.id) ?? 0) + 1);
    try {
      const attachmentIds = request.attachmentIds ?? [];
      const verified = new Map<string, { sha256: string; size: number }>();
      for (const id of attachmentIds) {
        const file = session.pendingAttachments?.find(item => item.id === id);
        if (!file) throw new WireError(wire('wireRequests.service.pendingAttachMissing'), '이 대화의 대기 첨부를 찾을 수 없어. 접수를 준비하지 않았어.');
        verified.set(id, await this.filesFor(session.id).verifyReceiptAttachment(attachmentRoot(this.fileTargetDeps, session.id), session.id, file));
      }
      const { payload, hash } = this.canonicalSendPayload(session, request.text, attachmentIds, verified);
      const now = new Date().toISOString();
      // Skip saving if the temporary session ended or began closing during the wait.
      if (temporary && (this.sessions.get(session.id) !== session || this.ending.has(session.id))) throw new WireError(ENDING_WIRE, ENDING_TEXT);
      this.store.prepareReceipt({ hostId: host.hostId, requestId: request.requestId, sessionId: session.id, kind: 'send', contentHash: hash,
        canonicalPayload: JSON.stringify(payload), ...(request.draftRevision !== undefined ? { draftRevision: request.draftRevision } : {}),
        bootGeneration: host.bootGeneration, state: 'prepared', preparedAt: now });
      return this.snapshot(session.id);
    } finally {
      if (temporary) {
        const left = (this.preparingReceipts.get(session.id) ?? 1) - 1;
        if (left > 0) this.preparingReceipts.set(session.id, left); else this.preparingReceipts.delete(session.id);
      }
    }
  }

  private receiptRefForRequest(sessionId: string, requestId: string): { hostId: string; requestId: string } | undefined {
    if (!this.trustedHost) return undefined;
    const receipt = this.store.readReceipt(this.trustedHost.hostId, requestId);
    if (!receipt || receipt.sessionId !== sessionId) return undefined;
    return { hostId: receipt.hostId, requestId: receipt.requestId };
  }

  private finishReceiptRefs(sessionId: string, turnId: string): Array<{ hostId: string; requestId: string }> {
    const session = this.sessions.get(sessionId);
    const turn = session?.turns.find(item => item.id === turnId);
    const ids = new Set<string>([turnId, ...(turn?.merged?.map(part => part.id) ?? [])]);
    const refs: Array<{ hostId: string; requestId: string }> = [];
    for (const id of ids) {
      const ref = this.receiptRefForRequest(sessionId, id);
      if (ref) refs.push(ref);
    }
    return refs;
  }

  private preparedSendContent(session: Session, preparedRequestId: string): { text: string; attachmentIds: string[]; draftRevision?: number } {
    const host = this.requireTrustedHost();
    const receipt = this.store.readReceipt(host.hostId, preparedRequestId);
    if (!receipt || receipt.sessionId !== session.id) {
      throw new WireError(wire('wireRequests.service.preparedNotFound'), '준비된 접수를 찾지 못했어. prepare-send를 다시 해 줘.');
    }
    if (receipt.state !== 'prepared') {
      throw new WireError(wire('wireRequests.service.preparedNotFound'), '준비된 접수를 찾지 못했어. prepare-send를 다시 해 줘.');
    }
    const payload = JSON.parse(receipt.canonicalPayload) as { text?: unknown; attachmentIds?: unknown };
    if (typeof payload.text !== 'string' || payload.text.length > 50_000) throw new WireError(wire('wireRequests.service.preparedContentUnknown'), '준비된 접수 내용을 확인할 수 없어.');
    const attachmentIds = Array.isArray(payload.attachmentIds) ? payload.attachmentIds.filter((id): id is string => typeof id === 'string' && identifier.test(id)) : [];
    return { text: payload.text, attachmentIds, ...(receipt.draftRevision !== undefined ? { draftRevision: receipt.draftRevision } : {}) };
  }

  private receiptRefsForIds(sessionId: string, requestIds: string[]): Array<{ hostId: string; requestId: string }> {
    const refs: Array<{ hostId: string; requestId: string }> = [];
    for (const id of requestIds) {
      const ref = this.receiptRefForRequest(sessionId, id);
      if (ref) refs.push(ref);
    }
    return refs;
  }

  private async verifyPreparedReceiptAtDispatch(session: Session, receiptRef: { hostId: string; requestId: string },
    spec: { id: string; text: string; attachments: Attachment[]; fromQueue?: QueuedRequest[]; startChoice?: TurnStartSpec['startChoice'] }): Promise<void> {
    const receipt = this.store.readReceipt(receiptRef.hostId, receiptRef.requestId);
    if (!receipt || receipt.sessionId !== session.id) return;
    if (receipt.state !== 'prepared' && receipt.state !== 'accepted' && receipt.state !== 'queued') return;
    const payload = JSON.parse(receipt.canonicalPayload) as { text?: unknown; attachmentIds?: unknown;
      attachments?: Array<{ id?: unknown; sha256?: unknown; size?: unknown }>; engine?: unknown; model?: unknown; account?: unknown };
    if (typeof payload.text !== 'string') throw new WireError(wire('wireRequests.service.preparedContentUnknown'), '준비된 접수 내용을 확인할 수 없어.');
    const attachmentIds = Array.isArray(payload.attachmentIds)
      ? payload.attachmentIds.filter((id): id is string => typeof id === 'string' && identifier.test(id)) : [];
    const queued = spec.fromQueue?.find(item => item.id === receiptRef.requestId);
    if (queued) {
      const queuedIds = (queued.attachments ?? []).map(file => file.id);
      if (queued.text !== payload.text || JSON.stringify(queuedIds) !== JSON.stringify(attachmentIds)) {
        throw new WireError(wire('wireRequests.service.preparedContentChanged'), '준비된 접수 내용이 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      }
    } else if (payload.text !== spec.text || JSON.stringify(attachmentIds) !== JSON.stringify(spec.attachments.map(file => file.id))) {
      throw new WireError(wire('wireRequests.service.preparedContentChanged'), '준비된 접수 내용이 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
    }
    const payloadAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const verified = new Map<string, { sha256: string; size: number }>();
    for (const id of attachmentIds) {
      const entry = payloadAttachments.find(item => typeof item.id === 'string' && item.id === id);
      const file = findDispatchAttachment(session, spec, id);
      if (!file) throw new WireError(wire('wireRequests.service.preparedAttachMissing'), '준비된 접수의 첨부를 찾지 못했어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      if (entry && entry.sha256 === null) {
        throw new WireError(wire('wireRequests.service.preparedAttachNoHash'), '준비된 접수에 첨부 확인 값이 없어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
      }
      const expectedSha = entry && typeof entry.sha256 === 'string' ? entry.sha256 : undefined;
      const expectedSize = entry && typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size >= 0
        ? entry.size : file.size;
      verified.set(id, await this.filesFor(session.id).verifyReceiptAttachment(attachmentRoot(this.fileTargetDeps, session.id), session.id, file,
        typeof expectedSha === 'string' ? { sha256: expectedSha, size: expectedSize } : { size: expectedSize }));
    }
    const live = this.sessions.get(session.id) ?? session;
    // Additional account IDs use acc_. Session identifier validation would drop them and reject all receipts for account sessions.
    const storedAccount = validAccountId(payload.account) ? payload.account : undefined;
    const { hash } = this.canonicalSendPayload(receiptHashSession(live, storedAccount, queued?.startChoice ?? spec.startChoice), payload.text, attachmentIds, verified, dispatchAttachmentSource(live, spec));
    if (hash !== receipt.contentHash) {
      throw new WireError(wire('wireRequests.service.preparedContentChanged'), '준비된 접수 내용이 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
    }
    if (typeof payload.engine !== 'string' || !ENGINE_IDS.includes(payload.engine as EngineId) || typeof payload.model !== 'string') {
      throw new WireError(wire('wireRequests.service.preparedContentUnknown'), '준비된 접수 내용을 확인할 수 없어.');
    }
    const current = this.receiptTarget(live);
    if (payload.engine !== current.engine || payload.model !== current.model || !receiptAccountKept(storedAccount, current.account, queued?.startChoice ?? spec.startChoice)) {
      throw new WireError(wire('wireRequests.service.preparedEngineChanged'), '준비된 접수의 엔진·모델·계정이 바뀌었어. prepared 자료는 그대로 두었어. 새 요청 번호를 골라 다시 보내 줘.');
    }
  }

  /**
   * Single-session UI state for panes receiving answer fragment notifications instead of full state.
   * Omit session lists, attention items, and engine status for cost independent of session count. Missing sessions yield null.
   */
  sessionView(sessionId: unknown, turnLimit: unknown, recordScope?: RecordScopeRequest, select?: (turns: Turn[]) => Turn[]): SessionState {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)
      || !Number.isInteger(turnLimit) || (turnLimit as number) < 1 || (turnLimit as number) > 100_000) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
    const id = sessionId;
    return this.withViewChecks(() => this.sessionState(this.sessions.get(id), turnLimit as number, recordScope, select));
  }

  /**
   * When navigating older requests, keep the pane's recent session window intact and fetch only surrounding requests
   * separately. Trim as for session state, omit missing IDs, and return in session order.
   */
  sessionTurns(sessionId: unknown, turnIds: unknown, withRecords = false): Turn[] | SessionTurnsWithRecords<Turn, Delegation, Compaction> {
    assertTurnsRequest(sessionId, turnIds);
    const wanted = new Set(turnIds as string[]);
    const owner = this.sessions.get(sessionId);
    const found = (owner?.turns ?? []).filter(turn => wanted.has(turn.id));
    const turns = structuredClone(owner ? this.store.viewTurns(owner, found) : found);
    this.slimTurns(turns);
    // With withRecords, include related delegations and compactions transformed as for session state (session-record-view.ts).
    return withRecords ? { turns, ...(owner ? recordsOfTurns(owner, wanted, this.delegationViewLookups) : { delegations: [], compactions: [] }) } : turns;
  }

  /**
   * Read-only pending check for revisited phone notifications. Leave session fields unchanged. Missing sources count as handled (pending false).
   * Return stateAt for terminal approvals. If supplied by the caller, require a match for pending status.
   */
  attentionPending(sessionId: unknown, query: unknown): { pending: boolean; stateAt?: string } {
    const q = (query && typeof query === 'object' ? query : {}) as Record<string, unknown>;
    const ids = ['turnId', 'approvalId', 'queueItemId', 'delegationId'] as const;
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof q.kind !== 'string'
      || ids.some(key => q[key] !== undefined && (typeof q[key] !== 'string' || !identifier.test(q[key] as string)))) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
    const session = this.sessions.get(sessionId);
    if (!session) return { pending: false };
    const unseen = (at: string) => !session.seenAt || Date.parse(at) > Date.parse(session.seenAt);
    if (q.terminal === true) {
      const terminal = session.terminal;
      if (!terminal) return { pending: false };
      if (q.kind === 'approval') {
        const stateAt = terminal.stateAt;
        return { pending: terminal.state === 'asking' && (typeof q.stateAt !== 'string' || q.stateAt === stateAt), ...(stateAt ? { stateAt } : {}) };
      }
      if (q.kind === 'result') return { pending: Boolean(terminal.doneAt && unseen(terminal.doneAt)) };
      return { pending: terminal.state === 'ended' };
    }
    if (q.kind === 'approval' || q.kind === 'question') {
      const turn = session.turns.find(item => item.approvals?.some(approval => approval.id === q.approvalId) || (!q.approvalId && item.id === q.turnId));
      const approval = q.approvalId ? turn?.approvals?.find(item => item.id === q.approvalId) : turn?.approvals?.find(item => item.status === 'pending');
      return { pending: Boolean(turn && RUNNING.has(turn.status) && approval?.status === 'pending') };
    }
    if (q.kind === 'held') return { pending: (session.queue ?? []).some(item => item.id === q.queueItemId && item.state === 'held') };
    if (q.kind === 'delegation') return { pending: typeof q.delegationId === 'string' && Boolean(this.delegationApprovals.get(q.delegationId)?.pending) };
    if (q.kind === 'failed' || q.kind === 'unknown' || q.kind === 'result') {
      const ended = latestEnded(session.turns);
      return { pending: Boolean(ended && ended.id === q.turnId && unseen(ended.completedAt ?? ended.createdAt)) };
    }
    return { pending: q.kind === 'budget' && session.budget?.state === 'halted' };
  }

  private slimTurns(turns: Turn[]) {
    // Omit full handoff text from UI state. Fetch with readHandoff on demand.
    for (const turn of turns) if (turn.handoff) delete turn.handoff.text;
    // Likewise fetch delivered result text on demand with readDelivery.
    for (const turn of turns) if (turn.delivery) delete turn.delivery.text;
    // Omit evidence fragments and citation excerpts from UI state. Fetch via source-view evidence on expansion or opening.
    for (const turn of turns) {
      if (!turn.evidence) continue;
      turn.evidence.itemsDropped = (turn.evidence.itemsDropped ?? 0) + turn.evidence.items.length;
      turn.evidence.items = [];
      for (const cite of turn.evidence.cited) delete cite.excerpt;
    }
    // Keep only included character counts for referenced session excerpts. Leave original stored records intact.
    for (const turn of turns) slimChatRefs(turn.chatRefs);
    // For built-in subagents include only the first 300 instruction characters and result presence. readDelegation fetches full text.
    for (const turn of turns) {
      for (const agent of turn.nativeAgents ?? []) {
        if (agent.result !== undefined) agent.hasResult = true;
        delete agent.result;
        if (agent.task && agent.task.length > 300) agent.task = agent.task.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
      }
    }
  }

  /**
   * Apply slimTurns reductions to shallow copies before cloning. Return unchanged requests directly and preserve stored records.
   * Calling slimTurns again after cloning gives the same result.
   */
  private viewTurn(turn: Turn): Turn {
    const handoffText = Boolean(turn.handoff && 'text' in turn.handoff);
    const delivery = turn.delivery?.text !== undefined;
    const evidence = Boolean(turn.evidence && (turn.evidence.items.length || turn.evidence.cited.some(cite => cite.excerpt !== undefined)));
    const refs = Boolean(turn.chatRefs?.some(ref => ref.excerpt !== undefined));
    const agents = Boolean(turn.nativeAgents?.some(agent => agent.result !== undefined || (agent.task && agent.task.length > 300)));
    if (!handoffText && !delivery && !evidence && !refs && !agents) return turn;
    const next: Turn = { ...turn };
    if (handoffText && turn.handoff) { const { text: _text, ...rest } = turn.handoff; next.handoff = rest as Turn['handoff']; }
    if (delivery && turn.delivery) { const { text: _text, ...rest } = turn.delivery; next.delivery = rest as Turn['delivery']; }
    if (evidence && turn.evidence) {
      next.evidence = { ...turn.evidence, itemsDropped: (turn.evidence.itemsDropped ?? 0) + turn.evidence.items.length, items: [],
        cited: turn.evidence.cited.map(({ excerpt: _excerpt, ...rest }) => rest as NonNullable<Turn['evidence']>['cited'][number]) };
    }
    if (refs) next.chatRefs = this.viewChatRefs(turn.chatRefs);
    if (agents && turn.nativeAgents) {
      next.nativeAgents = turn.nativeAgents.map(agent => {
        if (agent.result === undefined && !(agent.task && agent.task.length > 300)) return agent;
        const { result, ...rest } = agent;
        return { ...rest, ...(result !== undefined ? { hasResult: true } : {}), ...(rest.task && rest.task.length > 300 ? { task: rest.task.slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } : {}) };
      });
    }
    return next;
  }

  private viewChatRefs<T extends ChatRefRecord[] | undefined>(refs: T): T {
    if (!refs) return refs;
    return refs.map(ref => {
      if (ref.excerpt === undefined) return ref;
      const { excerpt, ...rest } = ref;
      return { ...rest, chars: ref.chars ?? excerpt.length };
    }) as T;
  }

  /** Session content displayed in a pane, shared by full and individual session state. */
  private sessionState(chosen: Session | undefined, turnLimit: number, recordScope?: RecordScopeRequest, select?: (turns: Turn[]) => Turn[]): SessionState {
    // Clone only recent requests in long sessions. Cloning the entire session throughout streaming delayed stops by several seconds.
    const cut = chosen ? Math.max(0, chosen.turns.length - turnLimit) : 0;
    const older = chosen && cut ? chosen.turns.slice(0, cut) : [];
    // Strip full delegation results, compaction summaries, and delivered text from shallow copies before cloning. They are removed below anyway.
    // This avoids copying and discarding megabytes per streamed fragment in long sessions. Preserve stored records.
    const shown = chosen ? (cut ? chosen.turns.slice(cut) : chosen.turns) : [];
    const visible = chosen ? this.store.viewTurns(chosen, select ? select(shown) : shown) : shown;
    // For recordScope 'view', filter delegations and compactions to the visible range before cloning and stripping bodies (session-record-view.ts).
    const scoped = chosen && recordScope ? pickRecords(chosen, shown, chosen.turns, id => Boolean(this.delegationApprovals.get(id)?.pending), recordScope) : undefined;
    const selected = chosen ? {
      ...chosen,
      turns: visible.map(turn => this.viewTurn(turn)),
      ...(chosen.branch?.first?.chatRefs?.some(ref => ref.excerpt !== undefined)
        ? { branch: { ...chosen.branch, first: { ...chosen.branch.first, chatRefs: this.viewChatRefs(chosen.branch.first.chatRefs) } } } : {}),
      ...bodylessParts(chosen, scoped),
    } : chosen;
    const locked = chosen ? this.lockReasonOf(chosen) : undefined, steer = chosen ? this.steerTarget(chosen) : undefined;
    const state: SessionState = structuredClone({
      session: selected ?? null, ...(chosen ? { usage: usageOf(chosen) } : {}), ...(scoped ? { recordScope: scoped.counts } : {}),
      ...(older.length ? { olderTurns: { ids: older.map(turn => turn.id),
        files: older.some(turn => Boolean(turn.attachments?.length || turn.resultFiles?.length)) } } : {}),
      sessionLockReason: locked?.text, sessionRelocatable: chosen ? this.relocatable(chosen) : false,
      ...(chosen ? { handoffPlan: this.handoffPlan(chosen) } : {}), steerable: steer !== undefined,
      ...(chosen ? { sessionRun: sessionRunOf({ locked, ending: this.ending.has(chosen.id), storageError: this.storage.error,
        steerFiles: Boolean(steer && this.engines[steer.turn.execution?.engine ?? 'codex'].capabilities.steerAttachments), pending: chosen.pendingAttachments?.length ?? 0 }) } : {}),
      ...(chosen ? (() => { const documents = this.documentsOf(chosen); return documents ? { documents } : {}; })() : {}),
    });
    if (state.session) {
      addSessionLayerFields(state.session, { projects: this.projects, revision: (id, project) => this.delegationPolicy.revision('session', id, project), autoCompact: view => this.autoCompactRequests.resolve(view) });
    }
    this.slimTurns(state.session?.turns ?? []);
    slimChatRefs(state.session?.branch?.first?.chatRefs);
    // Fetch delegation results and compaction summaries on demand with readDelegation and readCompaction. Include only the first 300 instruction characters (session-record-view.ts).
    slimDelegations(state.session?.delegations ?? [], this.delegationViewLookups);
    // Direct delegations lack matching requests. Supply IDs separately for standalone cards, oldest first.
    const directIds = (state.session?.delegations ?? []).filter(item => item.origin === 'direct').map(item => item.id);
    if (directIds.length) state.directDelegations = directIds;
    slimCompactions(state.session?.compactions ?? []);
    return state;
  }

  /**
   * Handle one request. The main process sets context.remote only for remote requests that passed common checks.
   * Remote requests cannot view or create temporary sessions by default. Exclude them from returned UI state.
   * The main process sets context.tempVisible only for gateway origins (full-access non-phone connections advertising remote-temp or AI app actions with local privileges).
   * With this flag, skip temporary session rejection and filtering.
   */
  async handle(value: unknown, context: { remote?: boolean; tempVisible?: boolean; sentFrom?: SentFrom; appAction?: boolean } = {}): Promise<AppRequestResult> {
    const remote = context.remote === true;
    const tempVisible = remote && context.tempVisible === true;
    if (remote && !tempVisible && (value as { kind?: unknown } | null)?.kind === 'end-temporary') throw new WireError(wire('wireRequests.service.temporaryLocalOnly'), TEMPORARY_LOCAL_ONLY);
    // Return compact results for AI mutations from the main process regardless of origin, including remote (app-actions.ts leanScope).
    // Preserve normal results for reads using the gateway's list. Compact remote mutations too so the 4 KiB limit cannot truncate new session IDs.
    const lean = context.appAction === true && !isViewRequestKind((value as { kind?: unknown } | null)?.kind);
    const run = (): Promise<AppRequestResult> => tempHiddenScope.run(remote && !tempVisible, () => this.handleRequest(value, remote, tempVisible, context.sentFrom));
    const result = await aiCallScope.run(context.appAction === true, () => (lean ? leanScope.run(run) : run()));
    const shown = lean ? leanResultOf(result) as AppRequestResult : result;
    return remote ? this.forRemoteDevice(shown, tempVisible) : shown;
  }

  /** Shared remote response filter. Always strip Codex isolation recovery commands. Skip temporary session filtering only for authorized viewers. */
  forRemoteDevice(result: AppRequestResult, tempVisible: boolean): AppRequestResult {
    if (!tempVisible) return forRemote(result, { isTemporary: id => this.store.isTemporary(id), sessions: () => this.sessions.values() });
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    return withoutHiddenRuleSources(withoutSandboxCommands(result as Partial<Snapshot>), id => this.sessions.has(id)) as AppRequestResult;
  }

  /**
   * Reject remote creation or references to temporary sessions unless visibility is granted. Check top-level sessionId and FileTarget fields
   * target.sessionId and targets[].sessionId for file previews, thumbnail sources, and file information.
   */
  private assertRemoteVisible(request: AppRequest, tempVisible = false): void {
    if (tempVisible) return;
    if (request.kind === 'create-session' && request.temporary) throw new WireError(wire('wireRequests.service.temporaryLocalOnly'), TEMPORARY_LOCAL_ONLY);
    if (request.kind === 'end-temporary') throw new WireError(wire('wireRequests.service.temporaryLocalOnly'), TEMPORARY_LOCAL_ONLY);
    // Allow snapshot because hideTemporary treats temporary sessions as missing.
    if (request.kind === 'snapshot') return;
    const loose = request as { sessionId?: unknown; target?: { sessionId?: unknown } | null; targets?: unknown };
    const ids = [loose.sessionId, loose.target?.sessionId,
      ...(Array.isArray(loose.targets) ? loose.targets.map(item => (item as { sessionId?: unknown } | null)?.sessionId) : [])]
      .filter((id): id is string => typeof id === 'string');
    if (ids.some(id => this.store.isTemporary(id))) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
  }


  private async handleRequest(value: unknown, remote: boolean, tempVisible = false, sentFrom?: SentFrom, scheduled?: NonNullable<Turn['requestSource']>['message']): Promise<AppRequestResult> {
    sentFrom = stampSenderApproval(sentFrom, (id, turnId) => this.sessions.get(id)?.turns.find(item => item.id === turnId)?.execution?.approval);
    const raw = value !== null && typeof value === 'object' ? value as { kind?: unknown; sessionId?: unknown } : {};
    // Other directory views and external application path checks are reads independent of session scope.
    if (raw.kind === 'list-folder') return await listFolderRequest(value as { root?: unknown; path?: unknown; query?: unknown }, this.folderRequestDeps()) as unknown as AppRequestResult;
    if (raw.kind === 'locate-path') return await locatePath((value as { path?: unknown }).path, this.folderRequestDeps()) as unknown as AppRequestResult;
    const result = await this.handleRequestCore(value, remote, tempVisible, sentFrom, scheduled);
    // Discard excluded scenes without siblings only after accepting a composer send. Multi-send bypasses composer consumption.
    const requestId = (value as { requestId?: unknown }).requestId;
    if (raw.kind === 'send' && typeof raw.sessionId === 'string' && !(typeof requestId === 'string' && this.sharedAttachments.has(requestId))) pruneExcludedScenes(this.pendingDeps(), raw.sessionId);
    return result;
  }

  /** Inputs for folder browsing and path lookup (folder-requests.ts). */
  private folderRequestDeps(): FolderRequestDeps {
    return { closing: this.closing, dataDir: this.store.directory, base: this.workspace.path, outsideProject: path => this.outsideProject(path) };
  }

  private async handleRequestCore(value: unknown, remote: boolean, tempVisible = false, sentFrom?: SentFrom, scheduled?: NonNullable<Turn['requestSource']>['message']): Promise<AppRequestResult> {
    const read = readAppRequest(value, this.requestInput);
    if (remote) this.assertRemoteVisible(read, tempVisible);
    // Full-access remote owners can use MCP and skills subject to gateway permissions. Remote replies cannot permanently allow a tool.
    if (remote && read.kind === 'respond-approval') delete read.remember;
    assertTemporaryAllowed(read, id => this.store.isTemporary(id));
    // Validate settings topic chips, then route them as sends bypassing the composer. Carry topic markers separately.
    const topic = read.kind === 'settings-topic-start' ? this.settingsHelper.topicSend(read) : undefined;
    const request = topic?.send ?? read;
    if (request.kind === 'end-temporary') return this.endTemporary(request);
    if (request.kind === 'snapshot') return this.snapshot(request.sessionId, request.turnLimit, remote && !tempVisible, request.recordScope, (value as { known?: unknown }).known !== undefined);
    if (request.kind === 'request-receipt') return this.requestReceipt(request.sessionId, request.requestId, request.expectedContentHash);
    if (request.kind === 'list-prepared') return this.listPrepared(request.sessionId);
    if (request.kind === 'list-prepared-all') return this.listPreparedAll(remote && !tempVisible);
    if (request.kind === 'worktree-status') return this.worktrees.status(request.worktreeId, this.workspace.path);
    if (request.kind === 'folder-status') return this.folderStatusOf(request.path);
    if (request.kind === 'browser-capture') {
      // Read only IDs registered in this request's captures, steps, and risky action approvals (browser-tools.ts captureListed).
      const owner = this.sessions.get(request.sessionId);
      const turn = owner?.turns.find(item => item.id === request.turnId);
      if (owner && turn) this.store.fillDetails(owner, [turn]); // Load approval records before checking image IDs.
      if (!captureListed(turn, request.captureId, request.thumb === true)) throw new WireError(wire('wireRequests.service.captureNotFound'), '캡처를 찾을 수 없어.');
      return await readCapture(this.store.directory, request.sessionId, request.turnId, request.captureId, request.thumb === true);
    }
    if (request.kind === 'session-images') {
      const session = this.sessions.get(request.sessionId);
      if (!session) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
      return sessionImages(session, request,
        turns => this.store.filledCopies(session, turns));
    }
    if (request.kind === 'browser-stop') return this.browserStop(request);
    if (request.kind === 'worktree-prep-view') return this.prepView(request);
    if (request.kind === 'branch-view') return this.branchView(request);
    if (request.kind === 'delegation-view') return this.delegationView(request);
    if (request.kind === 'worktree-merge-view') return this.mergeView(request);
    if (request.kind === 'copy-view') return this.copyView(request);
    if (request.kind === 'restore-plan') return this.fileRestore.plan(request.sessionId, request.turnId, request.opId, request.applyTurnId);
    if (request.kind === 'source-view') return this.sourceView(request, remote);
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosingNoNew'), '앱 종료를 준비하고 있어. 새 요청은 받지 않아.');
    if (request.kind === 'source-change') return this.sourceChange(request, remote);
    if (request.kind === 'worktree-prep') return this.prepChange(request);
    if (request.kind === 'branch-change') return this.branchChange(request);
    if (request.kind === 'worktree-merge') return this.mergeChange(request);
    if (request.kind === 'copy-change') return this.copyChange(request);
    if (request.kind === 'restore-trashed') return this.fileRestore.trashed(request.opId, request.results);
    if (request.kind === 'discard-prepared') return this.discardPrepared(request.sessionId, request.requestIds);
    if (request.kind === 'dismiss-prepared') return this.dismissPrepared(request.sessionId, request.requestIds);
    if (request.kind === 'stop') {
      this.stop(request.sessionId, true);
      return this.snapshot(request.sessionId);
    }
    if (request.kind === 'send-cancel') {
      cancelSent(this.withdrawDeps, { id: request.sessionId }, { turnId: request.turnId, ...(request.steerId ? { steerId: request.steerId } : {}) });
      return this.snapshot(request.sessionId);
    }
    if (request.kind === 'retry-save') return this.retrySave();
    // Multi-send staging and sending span sessions. Normal send repeats all checks per target.
    if (request.kind === 'multi-send' || request.kind === 'multi-stage-add' || request.kind === 'multi-stage-remove' || request.kind === 'multi-stage-clear') return this.multiSend.handle(request, remote, tempVisible, sentFrom) as Promise<AppRequestResult>;
    // Assert the full AppRequest shape once for narrower table entries. Lookup solely by kind ensures each request matches.
    if (inAppRequests(this.appRequests, request)) return (this.appRequests[request.kind] as (request: AppRequest, remote: boolean, tempVisible: boolean, caller?: SentFrom) => AppRequestResult | Promise<AppRequestResult>)(request, remote, tempVisible, sentFrom);
    // Accept new folder settings during save errors or pending workspace restart because they only record settings. Propagate save failures. The table above handles nine basic settings, two delegation and role policies, and three settings helpers (app-settings.ts, delegation-policy.ts, settings-helper.ts).
    if (request.kind === 'set-folder-root') return this.setFolderRoot(request.path);
    if (request.kind === 'set-recovery') return this.setRecovery(request.recovery);
    if (request.kind === 'stop-delegation') { stopDelegationRun(this.delegationRuns, this.delegationApprovals, this.sessions, this.orphanRecovered, request.sessionId, request.delegationId); return this.snapshot(request.sessionId); }
    // request-gate restricts remote delegation card approvals to full-access devices. Remote approvals apply once only.
    if (request.kind === 'delegation-approval') {
      return this.delegationApprovalDecide(request.sessionId, request.delegationId, request.approvalId, request.decision);
    }
    // request-gate permits remote retries only from full-access devices.
    if (request.kind === 'delegation-retry') {
      return this.retryDelegation(request.sessionId, request.delegationId, sentFrom);
    }
    // User confirmation of unknown delegation termination follows stop-delegation permissions. request-gate rejects read-only devices for mutations.
    // Allow remote confirmation because it only records acknowledgment without touching processes or rerunning work, making it safer than delegation-retry.
    if (request.kind === 'delegation-release') return this.releaseUnknownDelegation(request.sessionId, request.delegationId);
    // request-gate limits remote direct delegation (composer, command palette, card) to full-access devices.
    if (request.kind === 'delegate-direct') {
      return this.delegateDirect(request, undefined, undefined, undefined, sentFrom);
    }
    if (request.kind === 'delegation-change') return this.delegationChange(request);
    if (request.kind === 'mark-all-seen') return this.markAllSeen();
    // Codex terminal UI signals only record display state.
    if (request.kind === 'terminal-signal') return this.terminalSignal(request.sessionId, request.signal);
    if (request.kind === 'mark-seen') {
      const target = this.sessions.get(request.sessionId);
      if (!target) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
      return this.markSeen(target, request.through);
    }
    this.refuseUnsaved();
    if (request.kind === 'first-run') return this.firstRunAction(request);
    if (request.kind === 'set-workspace') return this.setWorkspace(request.path, aiCallScope.active() && sentFrom?.via === 'ai' ? sentFrom : undefined);
    this.refuseRestartWait();
    // Rewind, undo, and apply write files. As for normal runs, first check save errors, pending restart above, and current workspace scope.
    // Apply the same checks to branches with file scope (startOp) or initial requests (input.send). Composer-only branches touch neither files nor execution.
    if (request.kind === 'restore-run') {
      this.fileWorkGate(request.sessionId, request.apply ? 'apply' : 'rewind');
      return this.fileRestore.run({ kind: request.apply ? 'apply' : 'rewind', sessionId: request.sessionId, turnId: request.turnId, requestId: request.requestId, planHash: request.planHash, overwrite: request.overwrite });
    }
    if (request.kind === 'restore-undo') {
      this.fileWorkGate(request.sessionId, 'undo', request.opId);
      return this.fileRestore.run({ kind: 'undo', sessionId: request.sessionId, opId: request.opId, requestId: request.requestId, planHash: request.planHash, overwrite: request.overwrite });
    }
    if (request.kind === 'branch-create') {
      // Create once per concurrent request ID because asynchronous attachment copying can overlap.
      const running = this.branchRuns.get(request.requestId);
      if (running) return running;
      if (request.startOp !== undefined || request.input?.send) this.fileWorkGate(request.sessionId, request.startOp !== undefined ? 'rewind' : 'branch');
      const run = this.createBranch(request, sentFrom).finally(() => { this.branchRuns.delete(request.requestId); });
      this.branchRuns.set(request.requestId, run);
      return run;
    }
    if (request.kind === 'create-session-folder' && request.place !== undefined) return this.placeSessionFolder(undefined, request.name, request.place);
    if (request.kind === 'set-session-folder-path') {
      const target = this.folders.get(request.folderId);
      if (!target) throw new WireError(wire('wireRequests.service.sessionFolderNotFound'), '대화 폴더를 찾을 수 없어.');
      return this.placeSessionFolder(target, target.name, request.place);
    }
    if (request.kind === 'create-session-folder' || request.kind === 'rename-session-folder') {
      const existing = request.kind === 'rename-session-folder' ? this.folders.get(request.folderId) : undefined;
      if (request.kind === 'rename-session-folder' && !existing) throw new WireError(wire('wireRequests.service.sessionFolderNotFound'), '대화 폴더를 찾을 수 없어.');
      // Exclude automatic default organization folders from duplicate name checks because IDs distinguish identical names.
      if ([...this.folders.values()].some(folder => !folder.auto && folder.id !== existing?.id && folder.name.toLowerCase() === request.name.toLowerCase())) {
        throw new WireError(wire('wireRequests.service.sessionFolderNameTaken'), '같은 이름의 대화 폴더가 있어. 다른 이름을 입력해 줘.');
      }
      // Rename only. Preserve the linked directory path.
      const folder: SessionFolder = existing ? { ...existing, name: request.name }
        : { id: randomUUID(), name: request.name, createdAt: new Date().toISOString() };
      this.store.saveFolder(folder);
      this.folders.set(folder.id, folder);
      this.changed();
      return this.snapshot();
    }
    if (request.kind === 'remove-session-folder') {
      removeSessionFolder(this.sessionFolderRemoveDeps(), request.folderId);
      return this.snapshot();
    }
    if (request.kind === 'reorder-session-folders') { reorderSessionFolders({ folders: this.folders, saveFolder: folder => this.store.saveFolder(folder), changed: () => this.changed() }, request.folderIds); return this.snapshot(); }
    if (request.kind === 'add-project') return addProject(this.projectDeps(), request);
    if (request.kind === 'remove-project') return removeProject(this.projectDeps(), request);
    if (request.kind === 'inspect-imported-folders') return inspectImportedFolders(this.importedFoldersDeps());
    if (request.kind === 'map-imported-folders') return mapImportedFolders(this.importedFoldersDeps(), request.items, request.trust);
    if (request.kind === 'list-chat-folder-projects') return this.chatFolderProjects();
    if (request.kind === 'create-session') {
      const scheduled = this.scheduleOrigin(sentFrom);
      const policySessionId = sentFrom?.via === 'ai' ? sentFrom.sessionId : undefined;
      return (scheduled ? this.scheduledCreator : this.creator).create(request, policySessionId);
    }
    if (request.kind === 'delete-session') return this.deleteSession.removeHeld(request.sessionId);
    if (request.kind === 'undo-delete-session') return this.undoDelete(request.sessionId);
    if (request.kind === 'respond-approval') return respondApproval(this.approvalRespondDeps(), request, sentFrom);
    const session = this.sessions.get(request.sessionId);
    if (!session) throw new WireError(wire('wireDoor.refuse.sessionNotFound'), '대화를 찾을 수 없어.');
    // Legacy UIs unable to show approval chips cannot start or pass turns to sessions unless approval is set to always ask.
    // Follow-ups and queued requests attached to active turns must also check the approval mode frozen at turn start.
    const runningTurn = this.active.has(session.id) ? session.turns.find(item => item.id === this.active.get(session.id)!.turnId) : undefined;
    const ownApproval = effectiveApproval(session, this.settings.newChat?.approval);
    const gateApproval: ApprovalMode = ownApproval !== 'ask' ? ownApproval : runningTurn?.execution?.approval ?? 'ask';
    if (gateApproval !== 'ask' && (value as { noApprovalMode?: unknown } | null)?.noApprovalMode === true
      && ['send', 'repeat-turn', 'queue-send', 'queue-resume', 'recovery-now', 'continue-with-account'].includes(request.kind)) {
      throw new WireError(wire(gateApproval === 'full' ? 'wireRequests.service.approvalModeOldFull' : 'wireRequests.service.approvalModeOldAuto'), `이 대화는 승인 방식이 '${gateApproval === 'full' ? '전체 허용' : '작업 폴더 안은 자동'}'이야. 이 화면은 그걸 표시하지 못하는 옛 버전이라 보내기를 막았어. 앱을 새로 고치거나 새 버전으로 바꿔 줘.`);
    }
    if (request.kind === 'resolve-unknown') return this.resolveUnknown(session, request.turnId);
    if (request.kind === 'recovery-cancel') return this.recoveryCancel(session, request.turnId);
    if (request.kind === 'relocate-session') return relocateSessionTo(this.relocationDeps(), session, request, { ai: aiCallScope.active(), ...(sentFrom?.via === 'ai' ? { sessionId: sentFrom.sessionId, turnId: sentFrom.turnId } : {}) }) as AppRequestResult;
    if (request.kind === 'move-session-folder' || request.kind === 'set-session-project') return moveSession(this.sessionMoveDeps(), session, request);
    // requests/session-model.ts handles session engine, model, account, effort, and speed changes.
    if (request.kind === 'set-session-model') return setSessionModel(this.sessionModelDeps(), session, request);
    if (request.kind === 'set-session-effort') return setSessionEffort(this.sessionModelDeps(), session, request);
    if (request.kind === 'set-session-speed') return setSessionSpeed(this.sessionModelDeps(), session, request);
    if (request.kind === 'set-session-sources') {
      // Project source inclusion takes effect next request. Active requests recheck when building the source bundle.
      if ((session.sourcesOff === true) === request.off) return this.snapshot(session.id);
      const next = { ...session };
      if (request.off) next.sourcesOff = true; else delete next.sourcesOff;
      this.saveHead(next);
      if (request.off) session.sourcesOff = true; else delete session.sourcesOff;
      this.changed();
      return this.snapshot(session.id);
    }
    if (request.kind === 'set-session-web') {
      // Session web search policy can retain scope while disabled. Active requests finish with their initial policy. Changes apply next request.
      const same = JSON.stringify(session.web ?? null) === JSON.stringify(request.web);
      if (same) return this.snapshot(session.id);
      const next = { ...session };
      if (request.web) next.web = request.web; else delete next.web;
      this.saveHead(next);
      if (request.web) session.web = request.web; else delete session.web;
      this.changed();
      return this.snapshot(session.id);
    }
    if (request.kind === 'set-session-memory') return this.memoryContext.setSessionMemory(session, request.off);
    if (request.kind === 'session-children' || request.kind === 'session-detach-parent' || request.kind === 'session-set-parent' || request.kind === 'report-to-parent' || request.kind === 'local-handoff-draft') return this.sessionParent.handle(request, sentFrom);
    if (request.kind === 'set-session-mcp') return this.mcpRequests.setSessionMcp(session, request);
    if (request.kind === 'rename-session' || request.kind === 'set-session-pinned') {
      return setSessionDisplay({ saveHead: head => this.saveHead(head), changed: () => this.changed(), changedList: () => this.changed(undefined, undefined, 'list'), snapshot: id => this.snapshot(id) }, session, request);
    }
    if (request.kind === 'queue-edit' || request.kind === 'queue-cancel' || request.kind === 'queue-resume' || request.kind === 'queue-clear') {
      return this.queueAction(session, request, sentFrom);
    }
    if (request.kind === 'queue-send') return this.queueSend(session, request, sentFrom);
    if (request.kind === 'compact') return this.compact(session, request);
    if (request.kind === 'summarize-handoff') return this.summarizeHandoff(session, request);
    if (request.kind === 'restart-session') return this.restartSession(session, request);
    if (request.kind === 'prepare-send') return await this.prepareSend(this.requirePersistentSession(request.sessionId), request);
    if (request.kind === 'send') {
      if (judgeSendBeforeRun(session, request, {
        refuseDiscarded: (sessionId, requestId) => this.refuseDiscardedRequest(sessionId, requestId),
        storedReceipt: requestId => this.trustedHost ? this.store.readReceipt(this.trustedHost.hostId, requestId) : undefined,
        receiptState: (target, receipt, requestId) => this.receiptView(target, receipt, requestId, target.id).state,
        preparedContent: (target, preparedRequestId) => this.preparedSendContent(target, preparedRequestId),
      })) return this.snapshot(session.id);
    }
    const engineId = this.engineOf(session);
    if (!engineId) throw this.lockFault(session) ?? new Error();
    // After pending engine checks, reevaluate the entire request from scratch to avoid stale session state.
    const checking = this.engineRequests.pendingCheck(engineId);
    const accountCheck = checking || !session.account ? undefined : this.accountStatus.accountCheck(session.account);
    if (checking || accountCheck) {
      const pending = checking ?? accountCheck!.done;
      if (request.kind !== 'send') { await pending; return this.handleRequestCore(value, remote, tempVisible, sentFrom, scheduled); }
      // Keep a cancellation flag while sends await checks so stop can reach them.
      // Reuse existing preparation flags. Remove our own before reentry so startTurn can set it again.
      // Never inherit canceled flags or new sends after a stop would also be canceled.
      const existing = this.sendPreparing.get(session.id);
      const mark = existing && !existing.cancelled ? existing : { cancelled: false };
      const own = mark !== existing;
      if (own) this.sendPreparing.set(session.id, mark);
      try { await pending; }
      finally { if (own && this.sendPreparing.get(session.id) === mark) this.sendPreparing.delete(session.id); }
      if (mark.cancelled) {
        // Discard the web-prepared receipt to prevent it remaining available for resend in the review list.
        if (request.preparedRequestId && this.trustedHost) {
          try { this.store.discardReceipts(this.trustedHost.hostId, session.id, [request.preparedRequestId]); this.changed(session.id); } catch { /* Any remaining receipt is rechecked under the same ID. */ }
        }
        throw sendCancelledError();
      }
      return this.handleRequestCore(value, remote, tempVisible, sentFrom, scheduled);
    }
    if (request.kind === 'repeat-turn') return this.repeatTurn(session, request, engineId, sentFrom);
    if (request.kind === 'recovery-now') return this.recoveryNow(session, request.turnId);
    if (request.kind === 'continue-with-account') return this.continueWithAccount(session, request);
    if (request.kind === 'send') return await this.finishSend(session, request, sentFrom, topic?.topic, scheduled);
    throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
  }

  private async finishSend(session: Session, request: Extract<AppRequest, { kind: 'send' }>, sentFrom?: SentFrom, settingsTopic?: string, scheduled?: NonNullable<Turn['requestSource']>['message']): Promise<Snapshot> {
    // Recheck the actual request ID at final acceptance because it may have been discarded since the earlier check.
    this.refuseDiscardedRequest(session.id, request.requestId);
    let sendRequest = request;
    if (request.preparedRequestId) {
      const prepared = this.preparedSendContent(session, request.preparedRequestId);
      sendRequest = { ...request, text: prepared.text, attachmentIds: prepared.attachmentIds,
        ...(prepared.draftRevision !== undefined ? { draftRevision: prepared.draftRevision } : {}) };
    }
    const target = this.targetOf(session)!;
    // Include a UI-readable code and wire text for installations and updates in progress.
    if (!this.targetReady(target)) throw this.targetBlockedError(target);
    const modelProblem = this.providerModelProblem(target, session.model);
    if (modelProblem) throw new WireError(PROVIDER_MISSING_MODEL_PICK_WIRE, modelProblem);
    const receiptRef = sendRequest.preparedRequestId
      ? { hostId: this.requireTrustedHost().hostId, requestId: sendRequest.preparedRequestId } : undefined;
    if (this.active.has(session.id)) return this.browserCowork.waits.humanSent(session, sentFrom, this.acceptFollowUp(session, sendRequest, receiptRef, sentFrom, settingsTopic, scheduled));
    return this.browserCowork.waits.humanSent(session, sentFrom, await this.startTurn(session, { id: sendRequest.requestId, text: sendRequest.text, ...(settingsTopic ? { settingsTopic } : {}),
      attachments: selectedAttachments(session, sendRequest.attachmentIds, sendRequest.requestId, this.sharedAttachments), draftRevision: sendRequest.draftRevision, receiptRef,
      ...incomingRequestSource(session, sentFrom, sendRequest.text, sendRequest.requestTitle, scheduled),
      ...(sentFrom ? { sentFrom } : {}), ...(sentFrom?.via === 'ai' ? { aiWritten: true as const } : {}), ...(sendRequest.budgetSize ? { budgetSize: sendRequest.budgetSize } : {}),
      ...(sendRequest.omitMissingFolders ? { omitMissingFolders: true as const } : {}),
    }));
  }

  /** Accept and start manual sends and automatic queued runs. Remove queued entries in the same save. */
  private async startTurn(session: Session, spec: TurnStartSpec): Promise<Snapshot> {
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    const locked = this.lockFault(session);
    if (locked) throw locked;
    this.refuseEnding(session.id);
    // Every path starting an engine request passes here. Reject effective full access without consent.
    // Resolve approval once for consent, logging, and isolation. Keep it even if session settings change while awaiting attachments.
    // Prevent privilege escalation for AI instructions by freezing the narrower of sender request and receiver session approval modes.
    // Use the queued item's frozen origin. drain merges only matching origins.
    // For batches containing child results, use the result chain limit even with a sender and the narrower of result and current origin approvals. Stop before launch if over limit.
    const start = deliveryStart(session, spec.fromQueue ?? [], spec.sentFrom, this.subSessionDeps, spec.originApproval);
    if (start.hold) {
      this.saveHead({ ...session, queue: start.hold });
      session.queue = start.hold;
      this.changed();
      return this.snapshot(session.id);
    }
    const { origin, approval } = start;
    if (approval === 'full' && !this.settings.approvalConsent) {
      throw new WireError(wire('wireWork.sessionApproval.noConsent'));
    }
    if (!session.noFolder) this.checkedProject(session.projectPath);
    if (this.preparing.has(session.id)) throw new SendReceiptPendingError('첨부 파일을 확인하고 있어. 같은 요청 번호를 유지하고 완료 뒤 다시 확인해 줘.');
    // Resolve the request budget. If stopped, hold the queue without starting. Recovery timers, queue wakeups, result delivery, and continuation all pass here.
    const budgetRef = this.budget.startRef(session, spec);
    if (this.budget.budgets.isHalted(budgetRef)) { this.budget.holdForHalt(session, budgetRef, spec); this.changed(); return this.snapshot(session.id); }
    this.preparing.add(session.id);
    const sendMark = { cancelled: false, budget: budgetRef };
    this.sendPreparing.set(session.id, sendMark);
    let cancelledBeforeSend = false;
    let haltedBeforeSend = false;
    const refuseIfCancelled = (): void => {
      if (!sendMark.cancelled) return;
      haltedBeforeSend = this.budget.budgets.isHalted(budgetRef);
      cancelledBeforeSend = !haltedBeforeSend;
      throw sendCancelledError();
    };
    const receiptRefs = spec.receiptRefs ?? (spec.receiptRef ? [spec.receiptRef] : []);
    // Reserved write claim ID. Release on failure before takeover. After takeover run releases it at request end.
    let occupied: string | undefined;
    let childSlotted = false;
    try {
      if (spec.attachments.length) await this.filesFor(session.id).verifyForSend(attachmentRoot(this.fileTargetDeps, session.id), session.id, spec.attachments, refuseIfCancelled);
      if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachCheckStateChanged'), '첨부 확인 중 앱 상태가 바뀌었어. 전송하지 않았어.');
      this.refuseEnding(session.id);
      for (const ref of receiptRefs) { await this.verifyPreparedReceiptAtDispatch(session, ref, spec); refuseIfCancelled(); }
      if (this.active.has(session.id)) throw new WireError(wire('wireRequests.service.otherRequestFirst'), '다른 요청이 먼저 시작됐어. 전송하지 않았어.');
      // Create any reserved session folder and switch to it before determining claim and checkpoint scope. Failure need not block.
      // For noFolder sessions recreate and run in the neutral directory without session folder setup, workspace checks, or Git key lookup.
      const chatNotice = session.noFolder ? undefined : await this.chatFolders.makeChatFolder(session, spec.text);
      refuseIfCancelled();
      if (session.noFolder) session.projectPath = await prepareNoFolder(this.store.directory, session.id);
      else this.checkedProject(session.projectPath);
      // Resolve the claim's real path on each admission. Await only here, then check overlap and reserve synchronously below.
      let writeKey = session.noFolder ? '' : await writeKeyOrExplain(session.projectPath);
      refuseIfCancelled();
      // Continuations and per-request runs use the request target through the final admission check, regardless of session selection.
      // Save the selected account only if automatic quota switching is allowed and target and web checks below pass.
      const sendPick = pickSendStart(session, spec, this.startAccount);
      const pinned = spec.recovery?.to ?? spec.execution;
      const target = pinned ? this.recoveryTargetOf(pinned.engine, pinned.account) : this.targetOf(sendPick ? { ...session, account: sendPick.account } : session)!;
      if (target.problem) throw target.problemI18n ? new WireError(target.problemI18n, target.problem) : new Error(target.problem);
      if (spec.sentFrom?.via === 'ai' && this.fromSchedule(spec.sentFrom.sessionId, spec.sentFrom.turnId) && await settleScheduleSend(() => this.scheduleRequests.limitSpends(target.engine, target.account?.id), () => this.closing) === 'spends') throw new WireError(wire('wireWork.schedule.limitStoppedSend'));
      const engineId = target.engine;
      if (session.temporary && isAcpEngine(engineId)) throw new WireError(wire('wireWork.request.temporaryAcp'));
      // Validate and freeze additional project folders once at request start.
      const projectFolders = session.noFolder ? undefined : pinRunFolders(engineId, session.projectId ? this.projects.get(session.projectId) : undefined, spec.omitMissingFolders === true, { dataDirectory: this.store.directory });
      // Model for this request. Continuations use the selected execution target's model.
      const model = pinned?.model ?? session.model;
      const webRefusal = webRefusalKind(engineId, this.engines[engineId].capabilities, session.web);
      if (webRefusal) throw webRefusalError(webRefusal);
      if (sendPick) {
        setSessionModel(this.sessionModelDeps(), session, { kind: 'set-session-model', sessionId: session.id, model: session.model, account: sendPick.account ?? null });
        logTargetSwitch(session.id, sendPick.choice);
      }
      // Create any reserved but missing isolation worktree before starting. On failure explain why and leave the request unstarted.
      // The newly created workspace cannot overlap other sessions.
      let worktreeNotice: string | undefined = chatNotice;
      if (session.isolation && !session.worktreeId && !session.temporary && !session.noFolder) {
        worktreeNotice = await this.makeWorktree(session, spec, session.isolation);
        refuseIfCancelled();
        this.checkedProject(session.projectPath);
        writeKey = await writeKeyOrExplain(session.projectPath);
        refuseIfCancelled();
      }
      const prepared = await this.engineInputDeps.output(session, engineId);
      refuseIfCancelled();
      const outputFolder = 'path' in prepared ? prepared.path : undefined;
      const outputNotice = 'problem' in prepared ? this.noticeWith(prepared.problem.text, prepared.problem.i18n) : undefined;
      // Reserve a write claim. Queue behind overlapping management operations (rewind, branch, merge, etc.) without blocking other sessions.
      if (!session.noFolder) {
        // Block runs in pending or failed worktrees even before reconciliation or after losing claims. Restore setup claims so overlap checks queue folder waits.
        const unready = this.worktrees.containing(writeKey);
        if (unready && unready.kind === 'worktree' && (unready.stage === 'setup-failed' || unready.stage === 'preparing')) {
          // If cleanup or merge already holds a management claim there, reject without restoring setup claims or queuing waits to avoid leftover claims after cleanup.
          for (const hold of this.writeHolds.values()) {
            if (hold.kind === 'admin' && !hold.sessionId.startsWith(PREP_HOLD) && (within(hold.key, writeKey) || within(writeKey, hold.key))) throw new WireError(wire('wireRequests.service.worktreeTidying'), '작업트리를 정리하는 중이야.');
          }
          this.restorePrepHold(unready);
        }
        // If another session overlaps at launch, start a rewound branch's first request (startOp) in a separate worktree with the restored files.
        // Otherwise never create a worktree or wait because of another session.
        const startOpPeers = session.branch?.startOp ? this.writePeers(session.id, writeKey) : [];
        if (startOpPeers.length) {
          const made = await this.startOpWorktree(session, spec, this.waitingForOf(startOpPeers[0]).title);
          refuseIfCancelled();
          if (made) {
            worktreeNotice = made;
            writeKey = await writeKeyOrExplain(session.projectPath);
            refuseIfCancelled();
          }
        }
        // Wait for overlapping management claims to end. Otherwise check and reserve atomically and start immediately.
        // During actual engine updates, queue new runs for that engine in the same synchronous block.
        const holder = this.engineUpdateHold(engineId) ?? this.reserveWrite(spec.id, 'request', session.id, writeKey);
        // Never turn continuations into folder waits. The caller defers them two minutes. Drop automatic continuation attempts without queuing.
        if (holder && (spec.recovery || (spec.autoContinue && spec.autoContinue.round > 0))) throw new RecoveryBusyError(wire('wireWork.recovery.folderBusy'), '폴더를 다른 작업이 쓰고 있어 이어 가기를 미뤘어.');
        if (holder) {
          // Final check before accepting a folder wait. No claim reserved yet.
          refuseIfCancelled();
          return waitForFolder(this.folderWaitDeps, session, { ...spec, ...(sendPick ? { startChoice: sendPick.choice } : {}), ...(origin ? { sentFrom: origin } : {}) }, holder, worktreeNotice);
        }
        occupied = spec.id;
      } else {
        const updating = this.engineUpdateHold(engineId);
        if (updating && (spec.recovery || (spec.autoContinue && spec.autoContinue.round > 0))) throw new RecoveryBusyError(wire('wireWork.recovery.engineUpdating'), '엔진을 갱신하고 있어 이어 가기를 미뤘어.');
        if (updating) { refuseIfCancelled(); return waitForFolder(this.folderWaitDeps, session, { ...spec, ...(sendPick ? { startChoice: sendPick.choice } : {}), ...(origin ? { sentFrom: origin } : {}) }, updating, worktreeNotice); }
      }
      // Restore deferred creation notices and reregister their localization fields when a first request starts after setup.
      const waited = worktreeNotice ? undefined : this.pendingNotices.get(session.id);
      if (waited) worktreeNotice = waited.i18n ? this.noticeWith(waited.title, waited.i18n) : waited.title;
      // At the sibling concurrency limit, release the write claim and queue the child session to wait for its parent.
      const childSlot = this.childIndex.claim(session, this.subSessionDeps);
      childSlotted = childSlot === 'held';
      if (childSlot === 'full') {
        if (spec.recovery || (spec.autoContinue && spec.autoContinue.round > 0)) throw new RecoveryBusyError(wire('wireWork.recovery.childrenBusy'), '같은 부모의 하위 대화가 동시 상한만큼 돌고 있어 이어 가기를 미뤘어.');
        // Nobody observed the claim acquired and released synchronously. Release without waking to avoid repeated folder wakeups until a slot opens.
        if (occupied) {
          this.releaseWrite(occupied, false);
          occupied = undefined;
        }
        refuseIfCancelled();
        return waitForFolder(this.folderWaitDeps, session, { ...spec, ...(sendPick ? { startChoice: sendPick.choice } : {}), ...(origin ? { sentFrom: origin } : {}) }, childWait(session, this.subSessionDeps), worktreeNotice);
      }
      // Build handoff text for prior history on another engine or account. Reject admission if protected content exceeds the limit.
      const handoff = this.handoffFor(session, session.turns, engineId, false, target.account?.id);
      const slot = threadSlot(engineId, target.account?.id);
      // For continuations targeting a different selection, resolve effort against that model. Leave empty if engine default is unknown.
      // Per-request runs use spec.execution.effort even for the same target, independent of session effort.
      const selected = !pinned || (!spec.execution && pinned.engine === this.engineOf(session) && model === session.model && pinned.account === session.account);
      let effort: string | null;
      if (selected) effort = this.effortToSend(session, engineId, slot);
      else {
        const pinnedSession = { ...session, engine: engineId, model, account: pinned!.account, effort: spec.execution?.effort };
        // Reject per-request runs if effort cannot be resolved safely. Leave empty only for existing recovery requests.
        if (spec.execution) effort = this.effortToSend(pinnedSession, engineId, slot);
        else { try { effort = this.effortToSend(pinnedSession, engineId, slot); } catch { effort = null; } }
      }
      // Account continuation preserves the limited request's effort. continueWithAccount already checked support.
      const keptEffort = spec.recovery?.effort;
      if (keptEffort) effort = keptEffort;
      // For session selections or same-model account switches, include only account-supported speed. Omit for per-request execution.
      const requestedSpeed = selected ? session.speed : spec.recovery?.speed;
      const speed = spec.execution ? null : keepSpeed(this.sessionModelDeps(), engineId, model, requestedSpeed, target.account?.id);
      // Freeze approval mode and Codex isolation once at request start.
      const sandbox = this.engines[engineId].capabilities.sandbox === 'read-only'
        ? approval === 'full' ? 'full-access' : approval === 'workspace' ? 'workspace-write' : 'read-only' : 'none';
      const turn: Turn = { id: spec.id, attemptId: randomUUID(), approvals: [],
        ...(spec.requestSource ? { requestSource: spec.requestSource } : {}),
        ...(sendPick?.choice ?? spec.startChoice ? { startChoice: sendPick?.choice ?? spec.startChoice } : {}),
        attachments: spec.attachments, resultFiles: [],
        execution: { engine: engineId, model, projectPath: session.projectPath,
          approvalPolicy: 'on-request', sandbox, approval,
          ...(target.account ? { account: { id: target.account.id, name: target.account.name } }
            : this.engineLoginName(engineId) ? { engineLoginName: this.engineLoginName(engineId)! } : {}), effort, ...(speed ? { speed } : {}),
          ...(spec.execution ? { requestScoped: true as const } : {}),
          ...(projectFolders ? { folders: projectFolders } : {}),
          ...(outputFolder ? { outputFolder } : {}),
        },
        ...(origin ? { sentFrom: structuredClone(origin) } : {}),
        prompt: spec.text, status: 'running', reply: '', dispatch: 'pending',
        progress: `${withJosa(ENGINE_LABELS[engineId], '을/를')} 준비하고 있어.`, progressI18n: wire('wireWork.progress.preparing', { engine: ENGINE_LABELS[engineId] }), usage: null, createdAt: new Date().toISOString(),
        rules: { app: { ...this.appRulesInfo(session, engineId, { threadId: session.engineThreads?.[threadSlot(engineId, target.account?.id)]?.threadId }),...(this.narrationDelivered(session, engineId, target.account?.id) ? { narration: true as const } : {}) } } };
      if (handoff) turn.handoff = handoff;
      // Prepend a progress notice if a worktree was just created.
      // Also prepend a notice if another session already writes to this folder.
      const concurrent = concurrentNoticeOf(this.concurrentHolds.get(spec.id)?.values() ?? [], this.writeHolds.get(spec.id)?.key, id => this.sessions.get(id)?.title);
      const notices = [...[worktreeNotice, outputNotice].map(text => text ? { title: text, ...(this.noticeI18n.get(text) ? { i18n: this.noticeI18n.get(text) } : {}) } : undefined), concurrent].filter((item): item is { title: string; sessionId?: string; i18n?: WireText } => Boolean(item));
      if (notices.length) {
        turn.activity = notices.map(item => ({ id: `worktree:${randomUUID().slice(0, 8)}`, kind: 'notice' as const, status: 'completed' as const, title: item.title, ...(item.i18n ? { titleI18n: item.i18n } : {}),
          ...(item.sessionId ? { sessionId: item.sessionId } : {}), startedAt: turn.createdAt, completedAt: turn.createdAt }));
      }
      // Record the restart ID for requests created from AI-provided next instructions.
      const continued = (spec.fromQueue ?? []).find(item => item.continuation);
      if (continued) turn.continuation = continued.continuation;
      if (spec.recovery) turn.recovery = structuredClone(spec.recovery.chain);
      if (spec.autoContinue) turn.autoContinue = { of: spec.autoContinue.of, round: spec.autoContinue.round };
      // quietStart computes parent notification suppression at launch. Check the originating turn for delegation results and omit the flag if human requests are mixed in.
      if (quietStart(session, spec) || childQuiet(session, spec, origin)) turn.noParentReport = true;
      // Include the destination on the first request after a workspace move. Repeat it if the previous request ended before delivery.
      const unsent = (session.relocations ?? []).filter(item => !dispatchedTurn(session, item.deliveredTurnId));
      if (unsent.length && !samePath(unsent[0].from, session.projectPath)) turn.relocated = { from: unsent[0].from, to: session.projectPath };
      const queuedDeliveries = queuedDeliveriesForStart(session, spec);
      const delivery = composeDelivery(this.deliveryDeps, session, [...(spec.fromQueue ?? []), ...queuedDeliveries].flatMap(item => item.delivery ?? []),
        { cutLong: canReadMoreOn(this.appActionsOn(), session, engineId, { threadId: session.engineThreads?.[this.turnSlot(turn)]?.threadId }) });
      const carried = applyTurnDelivery(session, turn, spec, delivery);
      if (!turn.prompt && !spec.attachments.length && !turn.delivery) throw new WireError(wire('wireWork.request.nothingToSend'));
      // Resolve and record the effective response language per request. App-generated requests do not count as user text.
      // These include automatic continuations, first-turn branch replays (retry or alternate model), delegation-only results, and AI request.send text.
      const branchFirst = session.branch?.first?.id === spec.id ? session.branch.first : undefined;
      // Retry and alternate-model first requests are app-generated. For edited resends use the user's edited text.
      // Fall back to the replayed request's effective language if text is inconclusive or the app generated the branch's first request.
      const appMade = Boolean(continued || spec.recovery || spec.autoContinue || (branchFirst && (session.branch!.kind === 'regenerate' || session.branch!.kind === 'compare')) || (turn.delivery && !turn.prompt.trim()) || spec.aiWritten === true);
      const reproduced = branchFirst?.answerLanguage && branchFirst.answerLanguage in ANSWER_LANGUAGE_NAMES ? branchFirst.answerLanguage : undefined;
      // Continuations preserve the stopped request's effective response language.
      // Automatic continuations likewise preserve the completed request's effective language.
      const inheritedLanguage = spec.recovery?.answerLanguage ?? spec.autoContinue?.answerLanguage;
      turn.answerLanguage = inheritedLanguage ? structuredClone(inheritedLanguage) : this.answerLanguageFor(session, turn.prompt, appMade, reproduced);
      const userItems = (spec.fromQueue ?? []).filter(item => !item.delivery);
      if (userItems.length > 1) {
        turn.merged = userItems.map(item => ({ id: item.id, text: item.text, createdAt: item.createdAt, requestSource: item.requestSource,
          ...(item.attachments?.length ? { attachmentIds: item.attachments.map(file => file.id) } : {}) }));
      }
      // Recheck continuation scheduling synchronously just before admission. Remove the schedule and accept the request in one save.
      if (spec.recovery && (session.turns.at(-1)?.id !== spec.recovery.turnId || (spec.recovery.pendingId !== undefined && session.recovery?.id !== spec.recovery.pendingId))) {
        throw new WireError(wire('wireWork.recovery.pendingChanged'), '이어 가기 예약이 바뀌어 시작하지 않았어.');
      }
      // Just before auto-continuation admission, synchronously recheck the latest request, open budget, working card, stop and continuation flags, and wait reasons including held queue resumption.
      if (spec.autoContinue && spec.autoContinue.round > 0 && !autoContinueStillHolds(this.autoContinueDeps, session, spec.autoContinue.from, budgetRef)) throw new RecoveryBusyError(wire('wireWork.recovery.chatBusy'), '지금은 이 대화가 다른 일을 하고 있어 자동 이어가기를 미뤘어.');
      // Preparation may exhaust the budget. Recheck synchronously at admission and hold without starting if stopped.
      if (this.budget.budgets.isHalted(budgetRef)) { haltedBeforeSend = true; throw new Error('budget halted'); }
      turn.budget = { ...budgetRef };
      if (spec.settingsTopic) turn.settingsTopic = spec.settingsTopic;
      // Apply the selected size at turn admission so earlier preparation failures never raise the cap. store.accept soon persists this session's own budget.
      this.budget.raise(budgetRef, this.budget.startSize(spec), budgetRef.sessionId === session.id);
      const accepted = this.store.copyForSave(session);
      // Transfer open browser waits from the previous request when starting without human text (delegation results, automatic queue runs, etc.).
      this.browserCowork.waits.moveOpen(accepted, turn);
      accepted.turns.push(turn);
      if (accepted.recovery) {
        // Accepting a new request cancels the schedule unless it is a continuation, which consumes it.
        // On cancellation replace the chain's hold reason with generic failure text.
        if (spec.recovery) delete accepted.recovery; else cancelRecoveryIn(accepted);
      }
      if (spec.recovery?.select) {
        accepted.engine = engineId; accepted.model = model;
        if (target.account) accepted.account = target.account.id; else delete accepted.account;
        if (keptEffort) accepted.effort = keptEffort; else delete accepted.effort;
      }
      // Clear the branch copy now that the request carries the delivery text.
      if (branchFirst) clearBranchSource(accepted.branch?.first, carried);
      if (branchFirst && turn.chatRefs && accepted.branch?.first) delete accepted.branch.first.chatRefs;
      if (turn.relocated) {
        for (const item of accepted.relocations ?? []) if (!dispatchedTurn(session, item.deliveredTurnId)) item.deliveredTurnId = turn.id;
      }
      if (spec.fromQueue) {
        const ids = new Set(spec.fromQueue.map(item => item.id));
        accepted.queue = (accepted.queue ?? []).filter(item => !ids.has(item.id));
        if (delivery.deferred.length) {
          accepted.queue.push({ id: randomUUID(), text: '', createdAt: turn.createdAt, state: 'pending', delivery: delivery.deferred });
        }
      }
      else {
        // Consume composer attachments and remove queued delegation results in the same admission save. Leave omitted results queued.
        accepted.pendingAttachments = (accepted.pendingAttachments ?? []).filter(file => !spec.attachments.some(attachment => attachment.id === file.id));
        const taken = new Set(queuedDeliveries.map(item => item.id));
        if (taken.size) {
          accepted.queue = (accepted.queue ?? []).flatMap(item => {
            if (!taken.has(item.id)) return [item];
            const rest = item.delivery!.filter(id => !delivery.included.includes(id) && undelivered(session, id));
            return rest.length ? [{ ...item, delivery: rest }] : [];
          });
        }
      }
      if (accepted.queue && !accepted.queue.length) delete accepted.queue;
      accepted.updatedAt = turn.createdAt;
      // Branches already have a title derived from the original. Preserve it on the first request even without copied requests.
      if (accepted.turns.length === 1 && !accepted.customTitle && !accepted.branch && !accepted.temporary && !accepted.scheduled) accepted.title = cutTitle(chatRefPlain(turn.prompt) || spec.attachments[0]?.name || wireText.in(this.newChatLanguage(), 'wireWork.title.fileCheck'));
      const beforeAccept = pinned ? this.recoveryTargetOf(pinned.engine, pinned.account) : this.targetOf(session)!;
      if ((spec.recovery?.to.credit && !recoveryCreditReady(spec.recovery.to, this.startAccount))
        || !this.targetReady(beforeAccept) || beforeAccept.engine !== target.engine || beforeAccept.account?.id !== target.account?.id) {
        throw this.targetBlockedError(beforeAccept);
      }
      const acceptModelProblem = this.providerModelProblem(beforeAccept, model);
      if (acceptModelProblem) throw new WireError(PROVIDER_MISSING_MODEL_PICK_WIRE, acceptModelProblem);
      // Skip admission and execution if the temporary session began closing during preparation.
      this.refuseEnding(session.id);
      const receiptAccepts: ReceiptAccept[] = receiptRefs.map(ref => ({ hostId: ref.hostId, requestId: ref.requestId, state: 'accepted' as const, executionId: turn.id,
        // Queued text returned undelivered from the prior turn because delivered follow-ups leave the queue. Rebind it to this run.
        ...(spec.fromQueue?.some(item => item.id === ref.requestId) ? { rebind: true as const } : {}) }));
      if (!appMade) this.budget.budgets.startHumanRequest(budgetRef, accepted, !spec.budget && !spec.fromQueue?.some(item => item.budget)); // Clear the auto-continuation flag and prior card from the accepted copy for a new request.
      this.store.accept(accepted, spec.draftRevision, spec.text, receiptAccepts.length ? receiptAccepts : undefined);
      if (spec.recovery) logTargetSwitch(accepted.id, spec.recovery.chain);
      else if (spec.execution && spec.startChoice) logTargetSwitch(accepted.id, spec.startChoice);
      this.clearRecoveryTimer(accepted.id);
      if (!spec.recovery) this.invalidatePlanning(accepted.id);
      this.sessions.set(accepted.id, accepted);
      this.linkFirstRequest(accepted.id, turn.id);
      if (accepted.worktreeId) this.worktrees.touch(accepted.worktreeId);
      const controller = new AbortController();
      // Register the reservation before launch so repeated clicks and cancellation target the same run.
      // Exit leanScope to keep running requests from inheriting compact app action replies.
      // Freeze connection settings and key at acceptance. run clears them on completion.
      this.frozenProviders.freeze(turn.id, beforeAccept.account);
      const done = leanScope.exit(() => Promise.resolve().then(() => withRunOwner(accepted.id, () => this.run(accepted, turn, controller))));
      // Only ordinary direct sends can be withdrawn.
      const withdrawable = !spec.fromQueue && !turn.merged && !turn.delivery && !turn.recovery
        && turn.sentFrom?.via !== 'ai' && !turn.continuation && session.branch?.first?.id !== spec.id;
      this.active.set(accepted.id, { controller, done, turnId: turn.id, attemptId: turn.attemptId!, withdrawable });
      if (accepted.parent) syncChildPane(accepted, this.subSessionDeps);
      this.budget.turnStarted(turn, accepted, this.steerBatchDeps);
      this.pendingNotices.delete(accepted.id);
      occupied = undefined;
      childSlotted = false;
      this.changed();
      return this.snapshot(accepted.id);
    } catch (error) {
      if (occupied) this.releaseWrite(occupied);
      if (childSlotted) {
        this.childIndex.release(session.id);
        wakeFolderWaiters(this.folderWakeDeps);
      }
      // On cancellation discard only prepared receipts (prepared to discarded). Still throw the cancellation rejection if discard fails.
      if (cancelledBeforeSend && receiptRefs.length) {
        try { for (const ref of receiptRefs) this.store.discardReceipts(ref.hostId, session.id, [ref.requestId]); this.changed(session.id); } catch { /* Any remaining receipt is rechecked under the same ID. */ }
      }
      if (haltedBeforeSend) { this.budget.holdForHalt(session, budgetRef, spec); this.changed(); return this.snapshot(session.id); }
      throw error;
    } finally {
      if (this.sendPreparing.get(session.id) === sendMark) this.sendPreparing.delete(session.id);
      this.donePreparing(session.id);
      this.budget.maybeClose(this.sessions.get(session.id) ?? session); // Close the newly opened empty budget if launch failed. Leave it open while running.
    }
  }

  /**
   * Write claims overlap on identical or ancestor and descendant target keys. Claims in the same session do not block each other.
   * Other sessions' requests, commands, and terminals also do not block. Return overlapping admin claims without registering.
   * All overlapping claims block management operations. Otherwise register and record overlapping cross-session claims in each other's concurrent history.
   * No await separates check and registration. The operation is atomic.
   */
  private reserveWrite(id: string, kind: WriteHold['kind'], sessionId: string, key: string): WriteHold | undefined {
    const peers: Array<[string, WriteHold]> = [];
    for (const [holdId, hold] of this.writeHolds) {
      if (hold.sessionId === sessionId || !(within(hold.key, key) || within(key, hold.key))) continue;
      if (hold.kind === 'admin' || kind === 'admin') return hold;
      peers.push([holdId, hold]);
    }
    this.writeHolds.set(id, { kind, sessionId, key, at: Date.now() });
    // Log overlapping claims from other sessions per request throughout the claim lifetime. Mirror the entry if the other claim is a request.
    if (kind !== 'admin') {
      for (const [holdId, hold] of peers) {
        if (hold.kind === 'admin') continue;
        // Record temporary status now so notices remain possible after the other session disappears.
        const theirTemp = this.sessions.get(hold.sessionId)?.temporary ? { temporary: true as const } : {};
        const ownTemp = this.sessions.get(sessionId)?.temporary ? { temporary: true as const } : {};
        if (kind === 'request') this.noteConcurrent(id, { sessionId: hold.sessionId, holdId, kind: hold.kind, key: hold.key, ...theirTemp });
        if (hold.kind === 'request') this.noteConcurrent(holdId, { sessionId, holdId: id, kind: kind as ConcurrentHold['kind'], key, ...ownTemp });
      }
    }
    // Same-session command delegations and engine terminals claiming the request scope can mix their changes with its own.
    if (kind === 'command' || kind === 'terminal') {
      for (const [holdId, hold] of this.writeHolds) {
        if (hold.kind === 'request' && hold.sessionId === sessionId && (within(hold.key, key) || within(key, hold.key))) this.mixedRequests.add(holdId);
      }
    }
    return undefined;
  }

  /** Record each other claim ID once in this request's concurrent history. */
  private noteConcurrent(turnId: string, entry: ConcurrentHold): void {
    const map = this.concurrentHolds.get(turnId) ?? new Map<string, ConcurrentHold>();
    if (!map.has(entry.holdId)) {
      if (map.size >= CONCURRENT_LIMIT) this.concurrentOverflow.add(turnId);
      else map.set(entry.holdId, entry);
    }
    this.concurrentHolds.set(turnId, map);
  }

  /** Find overlapping write claims from other sessions excluding management operations. Do not register. */
  private writePeers(sessionId: string, key: string): WriteHold[] {
    return [...this.writeHolds.values()].filter(hold => hold.kind !== 'admin' && hold.sessionId !== sessionId && (within(hold.key, key) || within(key, hold.key)));
  }

  /**
   * Check for other claims on this scope at checkpoint time (same-session commands, engine terminals, or unconfirmed commands).
   * reserveWrite tracks claims acquired and released mid-request in mixedRequests.
   */
  private mixedAt(turnId: string, key: string, ignoreHold?: string): boolean {
    if (this.mixedRequests.has(turnId)) return true;
    const own = this.writeHolds.get(turnId)?.sessionId;
    for (const [holdId, hold] of this.writeHolds) {
      // Other sessions' writes belong in concurrentHolds and do not count as mixed changes.
      // Exclude ignoreHold because it is the mid-request apply's own management claim.
      if (holdId === turnId || holdId === ignoreHold || hold.kind === 'request' || (hold.kind !== 'admin' && hold.sessionId !== own)) continue;
      if (within(hold.key, key) || within(key, hold.key)) return true;
    }
    return false;
  }

  /** Main request checkpoints before and after execution (checkpoint-turn.ts). Pass only current claims, history, and storage. */
  private checkpointTurn(session: Session, turn: Turn, stage: 'before' | 'after', onTaking?: () => void): Promise<void> {
    return checkpointTurn({ hold: this.writeHolds.get(turn.id), mixedAt: key => this.mixedAt(turn.id, key),
      concurrent: () => ({ peers: this.concurrentHolds.get(turn.id), overflow: this.concurrentOverflow.has(turn.id) }),
      store: this.store, vault: this.checkpoints, gitHead: gitHeadState, onSaveFailed: error => this.storage.set(error) }, session, turn, stage, onTaking);
  }

  /**
   * Recover interrupted writes at startup. Terminate only surviving workers' process groups with matching start times. Snapshot existing copies to derive
   * changed files. On failure retain copies as unknown. Queue each delegation's outcome for the next request, then remove untracked copy folders.
   */
  private async recoverWriteDelegations(): Promise<void> {
    await Promise.resolve();
    for (const entry of this.writeRecoveries.splice(0)) {
      if (this.closing) return;
      try {
        await this.reconcileOps(entry.sessionId, entry.delegationId, entry.ops);
        for (const attemptId of entry.attemptIds) {
          const found = this.writeItem(entry.sessionId, entry.delegationId);
          const attempt = found?.write.attempts.find(candidate => candidate.id === attemptId);
          if (!found || !attempt) continue;
          // Finalize only after confirming surviving workers have exited. Without PID records, consider only candidates lacking copies confirmed.
          const confirmed = attempt.pid !== undefined && attempt.pidStartedAt !== undefined ? workerGone(await killStale(attempt.pid, attempt.pidStartedAt)) : !attempt.place;
          await this.writeRunner.captureAttempt(entry.sessionId, entry.delegationId, attemptId, 'interrupted', '앱이 꺼져 멈춘 결과', true, confirmed);
        }
        await this.writeRunner.finishWrite(entry.sessionId, entry.delegationId, true);
      } catch (error) { this.reportError(`앱이 꺼져 멈춘 쓰기 위임을 정리하지 못했어. ${message(error)}`); }
      finally { this.writeLocks.delete(entry.delegationId); this.changed(); }
    }
    await this.retention.sweepPlaces();
  }

  /** Reconcile pending files from shutdown-interrupted applies and undos with actual files and save. */
  private async reconcileOps(sessionId: string, delegationId: string, entries: Array<{ id: string; wasWriting: boolean }>): Promise<void> {
    for (const entry of entries) {
      const found = this.writeItem(sessionId, delegationId);
      const op = found?.write.ops?.find(candidate => candidate.id === entry.id);
      if (!found || !op || !op.files.some(file => file.result === 'pending')) continue;
      const write = found.write;
      const index = (write.ops ?? []).indexOf(op);
      const earlier = (write.ops ?? []).slice(0, index);
      const sources = op.kind === 'undo' ? undoSources({ ops: earlier }) : [];
      const copy = structuredClone(op);
      const changed = await reconcileInterrupted({ vault: this.checkpoints, root: write.root, baseId: write.baseCheckpoint ?? '',
        afterOf: attemptId => write.attempts.find(candidate => candidate.id === attemptId)?.afterCheckpoint }, copy, entry.wasWriting, sources);
      if (!changed) continue;
      try { this.mutateWrite(sessionId, delegationId, target => { const slot = target.ops?.findIndex(candidate => candidate.id === entry.id) ?? -1; if (slot >= 0) target.ops![slot] = copy; }); }
      catch (error) { this.reportError(`중단된 적용 작업의 파일 확인을 저장하지 못했어. ${message(error)}`); }
    }
  }

  /** Find a write delegation candidate or throw. */
  private writeTarget(sessionId: string, delegationId: string, attemptId?: string): { session: Session; item: Delegation; write: DelegationWrite; attempt?: DelegationAttempt } {
    const found = this.writeItem(sessionId, delegationId);
    if (!found) throw new WireError(wire('wireRequests.service.delegationWriteNotFound'), '쓰기 위임을 찾을 수 없어.');
    const attempt = attemptId === undefined ? undefined : found.write.attempts.find(candidate => candidate.id === attemptId);
    if (attemptId !== undefined && !attempt) throw new WireError(wire('wireRequests.service.delegationAttemptNotFound'), '쓰기 위임 후보를 찾을 수 없어.');
    return { ...found, ...(attempt ? { attempt } : {}) };
  }

  /** Apply changes to a copy and save before updating memory. On save failure throw and leave memory untouched. */
  private mutateWrite(sessionId: string, delegationId: string, change: (write: DelegationWrite, item: Delegation) => void): void {
    const found = this.writeItem(sessionId, delegationId);
    if (!found) throw new WireError(wire('wireRequests.service.delegationWriteNotFound'), '쓰기 위임을 찾을 수 없어.');
    const next = this.store.copyForSave(found.session);
    const nextItem = next.delegations!.find(entry => entry.id === delegationId)!;
    change(nextItem.write!, nextItem);
    this.store.save(next);
    change(found.write, found.item);
    this.changed();
  }

  /** Read base and candidate result snapshots. Explain if deleted. */
  private async writeRecords(write: DelegationWrite, attempt: DelegationAttempt): Promise<{ base: CheckpointRecord; start: CheckpointRecord; after: CheckpointRecord } | ChangeRefusal> {
    const base = write.baseCheckpoint ? this.store.readCheckpoint(write.baseCheckpoint) : undefined;
    const start = attempt.startCheckpoint ? this.store.readCheckpoint(attempt.startCheckpoint) : undefined;
    const after = attempt.afterCheckpoint ? this.store.readCheckpoint(attempt.afterCheckpoint) : undefined;
    if (!base || !start || !after) return CHANGE_REFUSED.noSnapshotRecord;
    for (const record of [base, start, after]) if (!await this.checkpoints.hasCommit(record)) return CHANGE_REFUSED.snapshotPruned;
    return { base, start, after };
  }


  private runningFolders(): Map<string, string> {
    const running = new Map<string, string>();
    for (const sessionId of this.active.keys()) {
      const session = this.sessions.get(sessionId);
      if (session) running.set(sessionId, session.projectPath);
    }
    return running;
  }

  /** Preview candidate application by reading each original file's current state directly. */
  private async delegationView(request: Extract<AppRequest, { kind: 'delegation-view' }>, byMain?: boolean): Promise<DelegationApplyPreview> {
    const { item, write, attempt } = this.writeTarget(request.sessionId, request.delegationId, request.attemptId);
    const skip = request.skipConflicts === true;
    const refused = (refusal: ChangeRefusal): DelegationApplyPreview => ({ error: refusal.message, version: '', items: [], write: 0, remove: 0, same: 0, conflicts: 0, blocked: refusal.message, ...(refusal.messageI18n ? { blockedI18n: refusal.messageI18n } : {}) });
    if (this.writeLocks.has(item.id)) return refused(CHANGE_REFUSED.busy);
    const fixed = applyProblem(item, write, attempt!);
    if (fixed) return refused(fixed);
    const records = await this.writeRecords(write, attempt!);
    if ('message' in records) return refused(records);
    const judged = await judgeAttempt({ vault: this.checkpoints, root: write.root, base: records.base, after: records.after, attempt: attempt!, skipConflicts: skip });
    // Report conflicts only via items and conflicts. The UI lists them and offers to skip conflicting files. Execution rejects default applies with conflicts.
    // Main and automatic paths skip this session's request claims and runs.
    const blocked = this.branchBlocked(write.root, this.runningFolders(), 'apply', undefined, byMain ? request.sessionId : undefined);
    return { ...applyPreviewOf(judged.items, judged.version, blocked?.text), ...(blocked ? { blockedI18n: blocked.i18n } : {}) };
  }

  /** Write delegation apply, undo, and discard-all. Hold a root management claim from reevaluation through record persistence for apply and undo. */
  private async delegationChange(request: Extract<AppRequest, { kind: 'delegation-change' }>, by?: 'main', options?: { merge?: boolean; verifyOnly?: boolean }): Promise<DelegationChangeResult> {
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    // Serialize apply, undo, and discard-all with an exclusive per-delegation lock.
    if (this.writeLocks.has(request.delegationId)) return { outcome: 'blocked', ...CHANGE_REFUSED.busy };
    this.writeLocks.add(request.delegationId);
    let result: DelegationChangeResult;
    try { result = await this.delegationChangeLocked(request, by, options); }
    finally { this.writeLocks.delete(request.delegationId); this.changed(); }
    // Run eligible schedules immediately after unlocking because preview rejects busy targets while locked.
    const live = this.sessions.get(request.sessionId);
    if (live) this.settleMainApplies(live);
    return result;
  }

  /**
   * Clear schedules and conflict waits only for the manually applied or discarded delegation. Others in this session may be applying automatically.
   */
  private clearUserSchedule(sessionId: string, delegationId: string): void {
    const plan = this.writeItem(sessionId, delegationId)?.item.mainApply;
    if (plan?.state !== 'scheduled' && !plan?.conflicts) return;
    try { this.mutateWrite(sessionId, delegationId, (_write, target) => { delete target.mainApply; }); } catch { /* Persist on next save. */ }
  }

  private async delegationChangeLocked(request: Extract<AppRequest, { kind: 'delegation-change' }>, by?: 'main', options?: { merge?: boolean; verifyOnly?: boolean }): Promise<DelegationChangeResult> {
    const { session, item, write, attempt } = this.writeTarget(request.sessionId, request.delegationId, request.action === 'apply' || request.action === 'schedule-apply' ? request.attemptId : undefined);
    const at = () => new Date().toISOString();
    // keepAttemptId preserves the copy needed for the main session to resolve skipped conflicts. Keep reapFailed copies too until discard-all.
    const dropPlaces = async (reason: string, keepAttemptId?: string): Promise<void> => {
      const places = write.attempts.flatMap(candidate => candidate.place && candidate.id !== keepAttemptId && !candidate.reapFailed ? [candidate.place] : []);
      this.mutateWrite(session.id, item.id, target => {
        for (const candidate of target.attempts) if (candidate.place && candidate.id !== keepAttemptId && !candidate.reapFailed) { candidate.placeRemoved = { at: at(), reason }; delete candidate.place; }
      });
      for (const place of places) await removePlace(this.store.directory, place, write.root).catch(() => undefined);
    };
    if (request.action === 'discard') {
      const keptOnly = write.outcome?.kind === 'applied' && write.attempts.some(candidate => candidate.place);
      if (write.outcome && !keptOnly) {
        return { outcome: 'blocked', ...(write.outcome.kind === 'applied' ? CHANGE_REFUSED.alreadyApplied : CHANGE_REFUSED.alreadyDiscarded) };
      }
      if (item.status === 'running' || write.attempts.some(attemptLive)) return { outcome: 'blocked', message: '아직 도는 후보가 있습니다. 끝나거나 중지한 뒤 버리세요.', messageI18n: wire('wireWork.change.runningDiscard') };
      if ((write.ops ?? []).some(op => op.stage === 'preparing' || op.stage === 'writing')) return { outcome: 'blocked', message: '적용 작업이 아직 쓰는 중입니다. 끝난 뒤 버리세요.', messageI18n: wire('wireWork.change.writingDiscard') };
      if (keptOnly) {
        // Preserve the apply outcome and remove only retained candidate copies.
        try {
          const places = write.attempts.flatMap(candidate => candidate.place ? [candidate.place] : []);
          this.mutateWrite(session.id, item.id, (target, record) => {
            if (record.mainApply) delete record.mainApply.conflicts;
            for (const candidate of target.attempts) if (candidate.place) { candidate.placeRemoved = { at: at(), reason: 'discarded' }; delete candidate.place; }
          });
          for (const place of places) await removePlace(this.store.directory, place, write.root).catch(() => undefined);
        } catch (error) { return { outcome: 'failed', message: `사본을 지운 기록을 저장하지 못했습니다. ${message(error)}`, messageI18n: wire('wireWork.change.copyRemoveRecordFailed', { detail: message(error), ...{ detailEn: wireReason(error).reasonEn } }) }; }
        return { outcome: 'discarded', message: '남은 후보 사본을 지웠습니다. 원래 폴더는 그대로입니다.', messageI18n: wire('wireWork.change.keptCopiesRemoved') };
      }
      try {
        const places = write.attempts.flatMap(candidate => candidate.place ? [candidate.place] : []);
        this.mutateWrite(session.id, item.id, (target, record) => {
          if (record.mainApply) delete record.mainApply.conflicts;
          target.outcome = { kind: 'discarded', at: at() };
          for (const candidate of target.attempts) if (candidate.place) { candidate.placeRemoved = { at: at(), reason: 'discarded' }; delete candidate.place; }
        });
        for (const place of places) await removePlace(this.store.directory, place, write.root).catch(() => undefined);
      } catch (error) { return { outcome: 'failed', message: `버린 기록을 저장하지 못했습니다. ${message(error)}`, messageI18n: wire('wireWork.change.discardRecordFailed', { detail: message(error), ...{ detailEn: wireReason(error).reasonEn } }) }; }
      this.clearUserSchedule(session.id, item.id);
      return { outcome: 'discarded', message: '모든 후보 사본을 버렸습니다. 원래 폴더는 그대로입니다.', messageI18n: wire('wireWork.change.allDiscarded') };
    }
    if (request.action === 'schedule-apply') {
      // Record consent even if blocked now. After the session finishes, the existing main apply path rechecks conflicts before applying.
      // Cannot change a running scheduled apply. Otherwise replace any schedule, including the main session's, with the user's selected candidate.
      if (this.mainApplying.has(session.id)) return { outcome: 'blocked', message: '예약한 적용을 이미 돌리는 중입니다. 끝난 뒤 다시 확인하세요.', messageI18n: wire('wireWork.change.scheduleRunning') };
      const fixed = applyProblem(item, write, attempt!);
      if (fixed) return { outcome: 'blocked', ...fixed };
      if (attempt!.status !== 'completed') return { outcome: 'blocked', message: '끝난 후보만 적용을 예약할 수 있습니다.', messageI18n: wire('wireWork.change.onlyCompleted') };
      try {
        this.mutateWrite(session.id, item.id, (_write, target) => {
          target.applyReview = 'main';
          target.mainApply = { attempt: attempt!.index, at: at(), state: 'scheduled', by: 'auto' };
        });
      }
      catch (error) { return { outcome: 'failed', message: `적용 예약을 저장하지 못했습니다. ${message(error)}`, messageI18n: wire('wireWork.change.scheduleSaveFailed', { detail: message(error), ...{ detailEn: wireReason(error).reasonEn } }) }; }
      return { outcome: 'scheduled', message: `후보 ${attempt!.index} 적용을 예약했습니다. 충돌을 검사한 뒤 적용합니다. 같은 폴더에서 다른 대화나 명령 위임이 도는 중이면 끝날 때까지 기다리고, 적용 결과는 위임 카드에서 확인할 수 있습니다.`, messageI18n: wire('wireWork.change.scheduled', { index: attempt!.index }) };
    }
    if (request.action === 'cancel-schedule') {
      const plan = item.mainApply;
      if (plan?.state !== 'scheduled' || !aiCallScope.active()) return { outcome: 'blocked', message: '취소할 적용 예약이 없습니다.', messageI18n: wire('wireWork.change.noSchedule') };
      if (this.mainApplying.has(session.id)) return { outcome: 'blocked', message: '예약한 적용을 이미 돌리는 중이라 취소할 수 없습니다.', messageI18n: wire('wireWork.change.scheduleRunningCancel') };
      try {
        this.mutateWrite(session.id, item.id, (_write, target) => {
          delete target.mainApply;
          target.applyReview = 'canceled';
        });
      } catch (error) { return { outcome: 'failed', message: `예약 취소를 저장하지 못했습니다. ${message(error)}`, messageI18n: wire('wireWork.change.cancelSaveFailed', { detail: message(error) }) }; }
      return { outcome: 'nothing', message: '적용 예약을 취소했습니다.', messageI18n: wire('wireWork.change.scheduleCancelled') };
    }
    const claim = this.claimRestoreScope(write.root, by === 'main' ? session.id : undefined, request.action === 'apply' ? 'apply' : 'undo');
    if ('blocked' in claim) return { outcome: 'blocked', message: claim.blocked, messageI18n: claim.blockedI18n };
    try {
      // On the main path return this session's active turn if it claims this scope and has only a pre-turn checkpoint.
      // Also return the request claim key to check for mixed changes.
      // Evaluate once immediately after claiming and keep constant. No request-end check.
      const midTurnId = (): { turnId: string; key: string } | undefined => {
        if (by !== 'main') return undefined;
        const turnId = this.active.get(session.id)?.turnId;
        const turn = turnId ? session.turns.find(entry => entry.id === turnId) : undefined;
        if (!turnId || !turn?.checkpoint?.before || turn.checkpoint.after) return undefined;
        for (const hold of this.writeHolds.values()) {
          if (hold.kind === 'request' && hold.sessionId === session.id && (within(hold.key, write.root) || within(write.root, hold.key))) return { turnId, key: hold.key };
        }
        return undefined;
      };
      const mid = midTurnId();
      const deps = (turnId: string) => ({
        vault: this.checkpoints, root: write.root,
        persist: (op: DelegationApplyOp) => this.mutateWrite(session.id, item.id, target => {
          const ops = [...(target.ops ?? [])];
          const index = ops.findIndex(entry => entry.id === op.id);
          const copy = structuredClone(op);
          if (index >= 0) ops[index] = copy; else ops.push(copy);
          target.ops = ops;
        }),
        // Mark pre-apply state external and post-apply state as an app operation (op) so versions attribute the change to this app, matching file-restore.ts.
        // Attribute mid-request main pre-apply snapshots to the request so rewind includes earlier request edits.
        snapshot: (phase: 'before' | 'after', opId: string) => {
          // Record mixed if same-session commands or terminals used this scope. Exclude this apply's management claim.
          const own = phase === 'before' ? mid : undefined;
          return this.checkpoints.snapshot({ key: write.root, dir: write.root, sessionId: session.id, turnId: own?.turnId ?? turnId, stage: 'op', opId, opPhase: phase,
            ...(phase === 'before' ? { owner: own ? 'request' as const : 'outside' as const } : {}),
            ...(own && this.mixedAt(own.turnId, own.key, claim.holdId) ? { mixed: true as const } : {}) });
        },
      });
      if (request.action === 'apply') {
        const skip = request.skipConflicts === true;
        const fixed = applyProblem(item, write, attempt!);
        if (fixed) return { outcome: 'blocked', ...fixed };
        const records = await this.writeRecords(write, attempt!);
        if ('message' in records) return { outcome: 'blocked', ...records };
        const judged = await judgeAttempt({ vault: this.checkpoints, root: write.root, base: records.base, after: records.after, attempt: attempt!, skipConflicts: skip });
        // Persist a no-write outcome and its operation (done without checkpoints) in one mutateWrite so neither can stand alone.
        // Run under writeLocks and the management claim with the same applyProblem validation as normal application.
        const recordNoWrite = async (files: DelegationApplyOp['files'], doneMessage: string, mainDetail?: string): Promise<DelegationChangeResult> => {
          const doneAt = at();
          const op: DelegationApplyOp = { id: randomUUID(), kind: 'apply', attemptId: attempt!.id, ...(by ? { by } : {}), ...(skip ? { skipConflicts: true } : {}), stage: 'done', files, startedAt: doneAt, completedAt: doneAt };
          try {
            this.mutateWrite(session.id, item.id, (target, delegation) => {
              target.ops = [...(target.ops ?? []), structuredClone(op)];
              target.outcome = { kind: 'applied', attemptId: attempt!.id, opId: op.id, at: doneAt, ...(by ? { by } : {}) };
              if (mainDetail !== undefined) delegation.mainApply = { attempt: attempt!.index, at: doneAt, state: 'done', detail: mainDetail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''), ...(delegation.mainApply?.by ? { by: delegation.mainApply.by } : {}) };
            });
          } catch (error) { return { outcome: 'failed', message: `결과 기록을 저장하지 못했습니다. 파일은 쓰지 않았습니다. ${message(error)}` }; }
          try { await dropPlaces('applied'); } catch { /* Record finalized. Clean leftover copies at next startup. */ }
          if (!by) this.clearUserSchedule(session.id, item.id);
          return { outcome: 'applied', op, message: doneMessage };
        };
        if (options?.verifyOnly) {
          // Verify without writing. Every item must already match the original folder (same) or yield identical bytes and type after a three-way merge of a conflicting write.
          // apply (current equals base), deletions, links, read failures, and missing snapshots fail verification. If any fail, write and change nothing.
          const T = engineText(ENGINE_TEXT.applyTool, this.languages.engineLanguageOf(session));
          if ((write.ops ?? []).some(op => op.kind === 'undo' && op.stage === 'done')) return { outcome: 'blocked', message: T.userUndone };
          if (!judged.items.length) return { outcome: 'nothing', message: T.verifyDiffers };
          const contained = judged.items.some(entry => entry.state === 'conflict')
            ? await containedConflicts({ vault: this.checkpoints, root: write.root, base: records.base, after: records.after, items: judged.items }) : new Set<string>();
          const reflected = judged.items.every(entry => entry.state === 'same' || (entry.state === 'conflict' && entry.action === 'write' && contained.has(entry.path)));
          if (!reflected) return { outcome: 'nothing', message: T.verifyDiffers };
          const files: DelegationApplyOp['files'] = judged.items.map(entry => ({ path: entry.path, action: entry.action, result: 'skipped' as const, reason: entry.state === 'same' ? '이미 같습니다.' : '이미 반영되어 있습니다.', reasonI18n: entry.state === 'same' ? wire('wireWork.deleg.item.same') : wire('wireWork.deleg.change.alreadyReflected'), ...(entry.state === 'same' ? { skip: 'same' as const } : {}) }));
          return recordNoWrite(files, T.verifiedReply(attempt!.index), verifiedMainDetail(engineText(ENGINE_TEXT.applyTool, this.languages.textLanguageOf(session)), attempt!.index));
        }
        if (judged.version !== request.version) return { outcome: 'stale', message: '미리보기를 연 뒤 원래 폴더나 후보가 바뀌었습니다. 미리보기를 다시 여세요.', messageI18n: wire('wireWork.change.stale') };
        if (!skip && judged.items.some(entry => entry.state === 'conflict')) return { outcome: 'blocked', message: '충돌 파일이 있어 적용하지 않았습니다. 충돌 파일을 빼고 적용하거나 그만두세요.', messageI18n: wire('wireWork.change.conflict') };
        const merged = options?.merge && skip ? await mergeConflicts({ vault: this.checkpoints, root: write.root, base: records.base, after: records.after, items: judged.items }) : undefined;
        const plan = applyPlan(judged, records.base.id, records.after.id, merged);
        if (!plan.steps.some(Boolean)) {
          // If all items match, record a no-write apply outcome. Leave conflicts undecided for user selection.
          if (judged.items.length && judged.items.every(entry => entry.state === 'same')) {
            return recordNoWrite(judged.items.map(entry => ({ path: entry.path, action: entry.action, result: 'skipped' as const, reason: '이미 같습니다.', reasonI18n: wire('wireWork.deleg.item.same'), skip: 'same' as const })),
              `후보 ${attempt!.index}의 결과가 이미 원래 폴더와 같아 쓴 파일 없이 적용으로 기록했습니다.`);
          }
          return { outcome: 'nothing', message: '적용할 파일이 없습니다(이미 같거나 모두 충돌입니다).', messageI18n: wire('wireWork.change.nothingToApply') };
        }
        const op: DelegationApplyOp = { id: randomUUID(), kind: 'apply', attemptId: attempt!.id, ...(by ? { by } : {}), ...(skip ? { skipConflicts: true } : {}), stage: 'preparing', files: plan.files, startedAt: at() };
        const ran = await runChange(deps(item.turnId), op, plan.steps);
        const written = ran.op.files.filter(file => file.result === 'written').length;
        const deleted = ran.op.files.filter(file => file.result === 'deleted').length;
        const skipped = ran.op.files.filter(file => file.result === 'skipped').length;
        const summary = `반영 ${written}개 · 삭제 ${deleted}개 · 건너뜀 ${skipped}개.`;
        if (ran.op.stage !== 'done' || !ran.saved) {
          // On post-apply snapshot or record save failure, neither mark success nor delete copies.
          const counts = { written, deleted, skipped };
          return { outcome: ran.op.stage === 'partial' || written + deleted > 0 ? 'partial' : 'failed', op: ran.op,
            message: `${ran.op.error ?? '일부만 적용했습니다.'} ${summary} 사본은 그대로 두었습니다.`.trim(),
            messageI18n: ran.op.error ? wire('wireWork.change.applyStoppedDetail', { detail: ran.op.error, ...{ detailEn: wireLocal(ran.op.errorI18n, ran.op.error, 'en') }, ...counts }) : wire('wireWork.change.applyStopped', counts) };
        }
        try { this.mutateWrite(session.id, item.id, target => { target.outcome = { kind: 'applied', attemptId: attempt!.id, opId: op.id, at: at(), ...(by ? { by } : {}) }; }); }
        catch (error) { return { outcome: 'failed', op: ran.op, message: `파일은 적용했지만 결과 기록을 저장하지 못했습니다. ${summary} 사본은 그대로 두었습니다. ${message(error)}`,
          messageI18n: wire('wireWork.change.appliedRecordFailed', { written, deleted, skipped, detail: message(error) }) }; }
        // If main or automatic application skipped conflicts, retain the applied candidate's copy and delete the others.
        const conflictLeft = Boolean(by) && skip && ran.op.files.some(file => file.result === 'skipped' && file.skip === 'conflict');
        try { await dropPlaces('applied', conflictLeft ? attempt!.id : undefined); } catch { /* Record finalized. Clean leftover copies at next startup. */ }
        if (!by) this.clearUserSchedule(session.id, item.id);
        return { outcome: 'applied', op: ran.op, message: `후보 ${attempt!.index}를 원래 폴더에 적용했습니다. ${summary}`,
          messageI18n: wire('wireWork.change.applied', { index: attempt!.index, written, deleted, skipped }) };
      }
      // Undo together all paths written or deleted by applies since the last undo, including partial, failed, and interrupted operations. A done undo closes the batch.
      const sources = undoSources(write);
      if (!sources.length) return { outcome: 'nothing', message: '되돌릴 적용이 없습니다.', messageI18n: wire('wireWork.change.noUndo') };
      if ((write.ops?.length ?? 0) >= WRITE_OPS_MAX) return { outcome: 'blocked', ...CHANGE_REFUSED.opsFull };
      if (!write.baseCheckpoint) return { outcome: 'blocked', message: '기준 스냅숏 기록이 없습니다.', messageI18n: wire('wireWork.change.noBaseSnapshot') };
      const needed = [write.baseCheckpoint, ...sources.flatMap(source => [source.beforeCheckpoint, write.attempts.find(candidate => candidate.id === source.attemptId)?.afterCheckpoint])];
      for (const id of needed) {
        const record = id ? this.store.readCheckpoint(id) : undefined;
        if (!record) return { outcome: 'blocked', message: '되돌리는 데 필요한 스냅숏 기록이 없습니다.', messageI18n: wire('wireWork.change.noUndoSnapshot') };
        if (!await this.checkpoints.hasCommit(record)) return { outcome: 'blocked', message: '보존 한도가 지나 스냅숏이 지워져 되돌릴 수 없습니다.', messageI18n: wire('wireWork.change.undoSnapshotPruned') };
      }
      const plan = await undoPlan(this.checkpoints, sources, write.baseCheckpoint, attemptId => write.attempts.find(candidate => candidate.id === attemptId)?.afterCheckpoint);
      if (!plan.steps.length) return { outcome: 'nothing', message: '되돌릴 파일이 없습니다.', messageI18n: wire('wireWork.change.noUndoFiles') };
      const last = sources[sources.length - 1];
      const op: DelegationApplyOp = { id: randomUUID(), kind: 'undo', attemptId: last.attemptId, undoOf: last.id, stage: 'preparing', files: plan.files, startedAt: at() };
      const ran = await runChange(deps(item.turnId), op, plan.steps);
      const restored = ran.op.files.filter(file => file.result === 'written' || file.result === 'deleted').length;
      const skipped = ran.op.files.filter(file => file.result === 'skipped').length;
      const summary = `되돌린 ${restored}개 · 건너뜀 ${skipped}개(적용 뒤 바뀐 파일은 건드리지 않았습니다).`;
      if (ran.op.stage === 'done' && ran.saved) return { outcome: 'undone', op: ran.op, message: `적용을 되돌렸습니다. ${summary}`, messageI18n: wire('wireWork.change.undone', { restored, skipped }) };
      return { outcome: ran.op.stage === 'partial' || restored > 0 ? 'partial' : 'failed', op: ran.op, message: `${ran.op.error ?? '일부만 되돌렸습니다.'} ${summary}`.trim(),
        messageI18n: ran.op.error ? wire('wireWork.change.undoStoppedDetail', { detail: ran.op.error, ...{ detailEn: wireLocal(ran.op.errorI18n, ran.op.error, 'en') }, restored, skipped }) : wire('wireWork.change.undoStopped', { restored, skipped }) };
    } finally { claim.release(); this.changed(); }
  }

  /** Changes between candidate start and result. Snapshots keep them visible after copy removal. */
  private async delegationFiles(sessionId: string, delegationId: string, attemptId: string): Promise<BaseChanges> {
    const { write, attempt } = this.writeTarget(sessionId, delegationId, attemptId);
    const records = await this.writeRecords(write, attempt!);
    if ('message' in records) throw records.messageI18n ? new WireError(records.messageI18n, records.message) : new Error(records.message);
    if (!attempt!.files) throw attempt!.filesError ? new Error(attempt!.filesError) : new WireError(wire('wireRequests.service.fileListMissing'), '바뀐 파일 목록이 없어.');
    const entries: BaseChangeEntry[] = attempt!.files.filter(file => file.kind !== 'unknown').map(file => ({ path: file.path, kind: file.kind as BaseChangeEntry['kind'],
      ...(file.added !== undefined ? { added: file.added } : {}), ...(file.removed !== undefined ? { removed: file.removed } : {}), ...(file.binary ? { binary: true } : {}) }));
    return { base: '후보 시작', mergeBase: records.start.commit.slice(0, 7), head: records.after.commit.slice(0, 7), entries: entries.slice(0, 500), dropped: Math.max(0, entries.length - 500) };
  }

  /** One write candidate file before and after execution. */
  private async delegationFile(sessionId: string, delegationId: string, attemptId: string, path: string): Promise<BaseFileView> {
    if (!safeParts(path)) throw new WireError(wire('wireRequests.service.filePathUnknown'), '파일 경로를 확인할 수 없어.');
    const { write, attempt } = this.writeTarget(sessionId, delegationId, attemptId);
    const records = await this.writeRecords(write, attempt!);
    if ('message' in records) throw records.messageI18n ? new WireError(records.messageI18n, records.message) : new Error(records.message);
    const [before, now] = await Promise.all([this.checkpoints.readFile(records.start.id, path), this.checkpoints.readFile(records.after.id, path)]);
    if (!before && !now) throw new WireError(wire('wireRequests.service.candidateFileMissing'), '후보 시작과 결과 모두에 없는 파일이야.');
    const kind: BaseChangeEntry['kind'] = !before ? 'added' : !now ? 'deleted' : 'modified';
    if (before && now && before.kind === now.kind && before.bytes.equals(now.bytes)) throw new WireError(wire('wireRequests.service.candidateFileUnchanged'), '후보가 바꾼 파일이 아니야.');
    const limit = 2 * 1024 * 1024;
    if ((before?.bytes.length ?? 0) > limit || (now?.bytes.length ?? 0) > limit) return { path, kind, before: '', after: '', viewable: false, reason: '2 MiB 를 넘는 파일이라 비교를 보이지 않아.' };
    if (before?.bytes.includes(0) || now?.bytes.includes(0)) return { path, kind, before: '', after: '', viewable: false, reason: '텍스트 파일이 아니라 비교를 보이지 않아.' };
    return { path, kind, before: before?.bytes.toString('utf8') ?? '', after: now?.bytes.toString('utf8') ?? '', viewable: true };
  }

  /**
   * File rewind claims scope as an independent admin owner. If any writer (request, same-session command, terminal,
   * or other management operation) or running session uses it, return a reason without claiming. Resolve paths first, then check and register without awaiting.
   */
  private claimRestoreScope(key: string, ownSession?: string, verb: BranchVerb = 'undo'): { blocked: string; blockedI18n: WireText } | { release: () => void; holdId: string } {
    const running = new Map<string, string>();
    for (const sessionId of this.active.keys()) {
      const session = this.sessions.get(sessionId);
      if (session) running.set(sessionId, session.projectPath);
    }
    const blocked = this.branchBlocked(key, running, verb, undefined, ownSession);
    if (blocked) return { blocked: blocked.text, blockedI18n: blocked.i18n };
    const holdId = `restore:${randomUUID()}`;
    this.writeHolds.set(holdId, { kind: 'admin', sessionId: holdId, key, at: Date.now() });
    return { release: () => this.releaseWrite(holdId), holdId };
  }

  /** Clean expired checkpoints and those from deleted sessions in the background. Requests at the storage limit wait for completion. */
  private pruneCheckpoints(): Promise<void> {
    return expireDelegationUndo(this.store.directory, this.sessions, id => this.store.recentCheckpointRequests(id), session => this.store.save(session), () => this.changed()).then(() => this.checkpoints.prune(new Set(this.sessions.keys()))).catch(error => logLine('backend', `checkpoint cleanup failed: ${error}`));
  }

  /** Finish attachment verification and wake any folder waits skipped during preparation. */
  private donePreparing(sessionId: string): void {
    this.preparing.delete(sessionId);
    if (this.wakeSkipped.delete(sessionId)) wakeFolderWaiters(this.folderWakeDeps);
    // Defer skipped scheduled applies and queue starts one tick so caller error and hold handling finishes first.
    if (!this.preparingSkipped.delete(sessionId)) return;
    setTimeout(() => {
      const session = this.sessions.get(sessionId);
      if (!session || this.closing || this.active.has(sessionId)) return;
      // If another preparation has begun, restore the flag for its donePreparing.
      if (this.preparing.has(sessionId)) { this.preparingSkipped.add(sessionId); return; }
      if (this.mainApplyReady(session).length) this.settleMainApplies(session);
      else this.drain(session);
    }, 0);
  }

  /** Create a missing setup claim on the worktree directory. Its own claim ID is the owner, blocking all sessions. */
  private restorePrepHold(record: WorktreeRecord): void {
    const id = this.prepHoldId(record.id);
    if (!this.writeHolds.has(id)) this.writeHolds.set(id, { kind: 'admin', sessionId: id, key: record.dir, at: Date.now() });
  }

  /** Release a claim and wake waiting folder requests and main applies. Skip folder wakeups when wake is false. Ignore missing IDs. */
  private releaseWrite(id: string, wake = true): void {
    const hold = this.writeHolds.get(id);
    if (!this.writeHolds.delete(id)) return;
    if (wake) wakeFolderWaiters(this.folderWakeDeps);
    // mainApplying makes mainApplyReady empty during application to prevent duplicate runs.
    // For request claims, leave this session's schedules to afterRun, which orders cancellation and application.
    this.settleAllMainApplies(hold?.kind === 'request' ? hold.sessionId : undefined);
  }

  /**
   * When a rewound branch's first run (startOp) overlaps another session, start in a separate worktree reproducing the restored state and return a notice.
   * If reproduction or creation fails, including outside Git, continue in the current folder and explain the fallback. Return undefined for later requests. Never throw.
   */
  private async startOpWorktree(session: Session, spec: { id: string; text: string; fromQueue?: QueuedRequest[] }, peerTitle: string): Promise<string | undefined> {
    const own = new Set([spec.id, ...(spec.fromQueue ?? []).map(item => item.id)]);
    // Count only the first real request, excluding copied requests.
    const first = session.turns.every(copiedTurn) && !session.worktreeId && !session.isolation && (session.queue ?? []).every(item => own.has(item.id));
    if (!first || session.terminal || session.temporary || !session.branch?.startOp) return undefined;
    const fallback = (reason: string) => `되돌린 파일 상태를 따로 만들 수 없어 지금 폴더에서 시작했어. 다른 대화가 그사이 바꾼 파일이 섞일 수 있어. ${reason}`;
    try {
      const top = await gitScopeTop(session.projectPath);
      if (!top) return fallback('Git 저장소가 아니라 따로 작업트리를 만들 수 없어.');
      // Recreate restored changes including uncommitted edits and new files from the post-rewind snapshot and HEAD at rewind time.
      const found = await this.restoredStart(session, top, session.branch.startOp);
      if (typeof found === 'string') return fallback(found);
      return await this.makeWorktree(session, spec, { kind: 'worktree', auto: true, from: found }, peerTitle);
    } catch (error) { return fallback(message(error)); }
  }

  /**
   * Build isolation.from from the post-rewind snapshot and Git HEAD at startOp. Return a reason if unavailable.
   * Require a completed rewind in the same folder, a retained post-rewind snapshot, and its HEAD commit still present in this repository.
   */
  private async restoredStart(session: Session, top: string, opId: string): Promise<NonNullable<Session['isolation']>['from'] | string> {
    const op = this.store.readRestoreOp(opId);
    if (!op || op.stage !== 'done') return '되돌리기 작업 기록을 찾을 수 없거나 끝나지 않았어.';
    if (op.dir !== session.projectPath) return '되돌린 폴더와 이 대화의 폴더가 달라.';
    if (!op.git) return '되돌릴 때의 Git HEAD 기록이 없어(옛 기록이거나 Git 저장소가 아니었어).';
    if (!op.git.head) return '되돌릴 때 Git 저장소에 커밋이 없었어.';
    const after = op.after ? this.store.readCheckpoint(op.after) : undefined;
    if (!after) return '되돌린 뒤의 파일 상태(스냅숏)를 남기지 못했어.';
    if (!await this.checkpoints.hasCommit(after)) return '보존 한도가 지나 되돌린 뒤의 파일 상태가 지워졌어.';
    if (!await hasGitCommit(top, op.git.head)) return '되돌릴 때의 Git 커밋이 이 저장소에 없어.';
    return { oid: op.git.head, checkpointId: after.id, rel: op.git.rel };
  }

  /**
   * Create and attach a worktree. Commit 'ready', session projectPath, and worktreeId in one save.
   * Update the in-memory session only after saving. Return notice text. Throw on failure with the record marked 'broken'.
   */
  private async makeWorktree(session: Session, spec: { id: string; text: string }, isolation: NonNullable<Session['isolation']>, autoTitle?: string): Promise<string> {
    if (!this.workspace.path) throw noWorkspaceError();
    const input = { sessionId: session.id, requestId: spec.id, text: spec.text, ...(isolation.base !== undefined ? { base: isolation.base } : {}),
      ...(isolation.from ? { baseOid: isolation.from.oid } : {}), folder: session.projectPath, appRoot: this.workspace.path, ...(this.settings.worktreeRoot ? { worktreeRoot: this.settings.worktreeRoot } : {}), projects: [...this.projects.values()].map(item => ({ id: item.id, path: item.path })) };
    // For non-Git isolation create a copy here without setup commands, ports, or branches.
    const copy = isolation.kind === 'copy';
    // Serialize Git worktree creation with other management operations using a brief repository lock.
    const record = copy ? await this.worktrees.createCopy(input) : await this.withRepoLock(session.projectPath, () => this.worktrees.create(input));
    const ready = { ...record, stage: 'ready' as const, sessionIds: [...new Set([...record.sessionIds, session.id])], lastUsedAt: new Date().toISOString() };
    // For alternate-model comparisons reproduce the original pre-request snapshot within worktree scope, then snapshot that starting state as the comparison baseline.
    // Do this before attachment so failure preserves session isolation and marks the worktree broken. Setup commands follow.
    let started: { baseline: string; note: StartNote } | undefined;
    if (isolation.from) {
      try { started = await this.makeStartState(ready, isolation.from, session, spec.id); }
      catch (error) {
        const failed = new WireError(wire('wireRequests.service.worktreeCreateBeforeRequest', { ...wireReason(error) }), `그 요청 앞 상태를 작업트리에 만들지 못했어. ${message(error)}`);
        this.worktrees.fail(record, failed.message, failed.i18n);
        throw failed;
      }
    }
    const next = this.store.copyForSave(session);
    next.projectPath = ready.dir;
    if (isolation.from?.rel) {
      const inner = join(ready.dir, ...isolation.from.rel.split('/'));
      if (await stat(inner).then(info => info.isDirectory(), () => false)) next.projectPath = inner;
    }
    next.worktreeId = ready.id;
    delete next.isolation;
    if (started && next.branch?.compare) { next.branch.compare.baseline = started.baseline; next.branch.compare.worktreeId = ready.id; }
    try { this.store.saveSessionWithWorktree(next, ready); }
    catch (error) {
      const failed = new WireError(wire('wireWork.worktree.err.recordSaveFailed', wireReason(error)), `작업트리를 만들었지만 기록을 저장하지 못했어. ${message(error)}`);
      this.worktrees.fail(record, failed.message, failed.i18n);
      throw failed;
    }
    this.worktrees.commit(ready);
    session.projectPath = next.projectPath;
    session.worktreeId = next.worktreeId;
    delete session.isolation;
    if (next.branch) session.branch = next.branch;
    this.changed();
    if (copy) return this.noticeWith(copyNotice(ready), copyNoticeWire(ready));
    // Append notices for approved ignored-file copies and setup commands.
    const prepared = await prepareNotes(ready, this.worktrees.settings(ready.prepRoot ?? ready.sourceRoot), command => this.startSetup(ready, command));
    const extras = [...(started ? [started.note] : []), ...prepared];
    const head = worktreeNotice(ready, autoTitle);
    return this.noticeWith([head, ...extras.map(extra => extra.text)].join(' '), worktreeNoticeWire(ready, autoTitle, extras.map(extra => extra.i18n)));
  }

  /**
   * For alternate-model comparisons, create the worktree at the original pre-request HEAD and reproduce the pre-request snapshot through writes and deletions
   * (worktrees.ts reproduceStartState). Snapshot the worktree as baseline and compare paths, contents, and types, omitting exclusions on either side.
   * Throw on any difference. Return baseline ID and notice text.
   */
  private async makeStartState(record: WorktreeRecord, from: NonNullable<Session['isolation']>['from'] & object, session: Session, turnId: string): Promise<{ baseline: string; note: StartNote }> {
    const origin = this.store.readCheckpoint(from.checkpointId);
    if (!origin || !await this.checkpoints.hasCommit(origin)) throw new WireError(wire('wireRequests.service.checkpointBeforeGone'), '원래 요청 앞 체크포인트가 지워졌어.');
    const made = await reproduceStartState(record.dir, origin, this.checkpoints);
    if (made.skipped.length) throw new WireError(wire('wireRequests.service.restoreSkipped', { count: made.skipped.length, list: made.skipped.slice(0, 3).map(item => `${item.path}: ${item.reason}`).join(' · '), ...{ listEn: made.skipped.slice(0, 3).map(item => `${item.path}: ${item.reasonI18n ? wireLocal(item.reasonI18n, item.reason, 'en') : item.reason}`).join(' · ') } }), `파일 ${made.skipped.length}개를 같게 만들지 못했어(${made.skipped.slice(0, 3).map(item => `${item.path}: ${item.reason}`).join(' · ')}).`);
    const key = await writeTargetKey(record.dir);
    const taken = await this.checkpoints.snapshot({ key, dir: record.dir, worktreeId: record.id, sessionId: session.id, turnId, stage: 'op',
      opId: `compare-start-${record.id}`, opPhase: 'before', owner: 'outside' });
    if (!taken.ok) throw new WireError(wire('wireRequests.service.snapshotNotSaved', { reason: taken.reasonI18n ? wireLocal(taken.reasonI18n, taken.reason, 'ko') : taken.reason, ...{ reasonEn: taken.reasonI18n ? wireLocal(taken.reasonI18n, taken.reason, 'en') : taken.reason } }), `시작 상태를 스냅숏으로 남기지 못했어. ${taken.reason}`);
    const baseline = taken.record;
    const [wanted, got] = await Promise.all([this.checkpoints.listTree(origin.id), this.checkpoints.listTree(baseline.id)]);
    const inside = (record: CheckpointRecord, path: string) => record.excluded.some(item => item.path === path || (item.path.endsWith('/') && path.startsWith(item.path)));
    const differ: string[] = [];
    for (const [path, entry] of wanted) {
      const other = got.get(path);
      if (!other ? !inside(baseline, path) : other.oid !== entry.oid || other.kind !== entry.kind) differ.push(path);
    }
    for (const path of got.keys()) if (!wanted.has(path) && !origin.excludedTruncated && !inside(origin, path)) differ.push(path);
    if (differ.length) throw new WireError(wire('wireRequests.service.snapshotDiffers', { count: differ.length, list: differ.slice(0, 3).join(', ') }), `시작 상태가 원래 요청 앞 스냅숏과 달라(${differ.length}개: ${differ.slice(0, 3).join(', ')}).`);
    return { baseline: baseline.id, note: startStateNote({ written: made.written, deleted: made.deleted }, session.branch?.kind === 'compare') };
  }

  /**
   * Serialize worktree creation, branch switches, merges, cleanup, and base sync by real Git common directory path.
   * Hold this lock only during the operation, separately from ordinary engine folder claims. After reading the key, check and register without awaiting.
   */
  private async withRepoLock<T>(folder: string, run: () => Promise<T>): Promise<T> {
    let key: string;
    try { key = await gitCommonDir(folder); }
    catch (error) { throw new WireError(wire('wireRequests.service.repoCheckFailed', wireReason(error)), `저장소를 확인하지 못해 관리 작업을 하지 않았어. ${message(error)}`); }
    if (process.platform !== 'linux') key = key.toLowerCase();
    if (this.repoLocks.has(key)) throw new WireError(wire('wireRequests.service.repoBusy'), '같은 저장소의 다른 관리 작업이 끝난 뒤 다시 해 줘.');
    this.repoLocks.add(key);
    try { return await run(); } finally { this.repoLocks.delete(key); }
  }

  /** Setup claim ID for a worktree ID. */
  private prepHoldId(worktreeId: string): string { return `${PREP_HOLD}${worktreeId}`; }

  /**
   * Mark 'preparing', acquire or retain a system worktree claim, then run setup in that directory.
   * Return true on launch or a reason on failure, including a wire key for built-in notices. Use only commands configured by the user.
   */
  private startSetup(record: WorktreeRecord, command: string): true | SetupRefusal {
    if (this.setupRuns.has(record.id)) return { reason: '이미 준비 명령이 돌고 있어.', note: wire('wireWork.worktree.note.setupAlreadyRunning') };
    if (this.maintenance) return { reason: MAINTENANCE_TEXT, note: wire('wireWork.worktree.note.setupMaintenance') };
    const holdId = this.prepHoldId(record.id);
    if (!this.writeHolds.has(holdId)) {
      const holder = this.reserveWrite(holdId, 'admin', holdId, record.dir);
      if (holder) return { reason: '이 작업트리를 쓰는 요청이나 명령이 돌고 있어 지금은 시작할 수 없어.', note: wire('wireWork.worktree.note.setupBusy') };
    }
    const logFile = join(this.store.directory, 'worktree-setup', `${record.id}.log`);
    const now = new Date().toISOString();
    const next: WorktreeRecord = { ...withoutError(record), stage: 'preparing', setup: { command, startedAt: now, logFile }, lastUsedAt: now };
    try { this.worktrees.update(next); }
    catch (error) { this.releaseWrite(holdId); return { reason: `기록을 저장하지 못했어. ${message(error)}`, note: wire('wireWork.worktree.note.setupRecordFailed', wireReason(error)) }; }
    this.changed();
    void this.runSetup(next, command, logFile);
    return true;
  }

  private async runSetup(record: WorktreeRecord, command: string, logFile: string): Promise<void> {
    try { await mkdir(dirname(logFile), { recursive: true, mode: 0o700 }); } catch { /* The runner reports file creation errors for recording as failures. */ }
    const run = runCommand({ command, cwd: record.dir, outputFile: logFile, env: worktreeEnv(record) });
    const timer = setTimeout(() => { const entry = this.setupRuns.get(record.id); if (entry) { entry.reason ??= 'timeout'; entry.run.stop(); } }, SETUP_MINUTES * 60_000);
    timer.unref?.();
    this.setupRuns.set(record.id, { run, timer });
    const outcome = await run.done;
    this.finishSetup(record.id, outcome);
  }

  /** On setup success mark 'ready', release the claim, and wake waiters. On failure retain the claim pending user choice. */
  private finishSetup(worktreeId: string, outcome: CommandOutcome): void {
    const entry = this.setupRuns.get(worktreeId);
    clearTimeout(entry?.timer);
    this.setupRuns.delete(worktreeId);
    const record = this.worktrees.get(worktreeId);
    // Leave records unchanged during shutdown. Startup reconciliation will mark failure.
    if (!record || record.stage !== 'preparing' || this.closing || entry?.reason === 'closing') return;
    const finishedAt = new Date().toISOString();
    const setup = { ...record.setup!, finishedAt };
    const ok = !outcome.failure && outcome.code === 0 && entry?.reason !== 'timeout';
    let next: WorktreeRecord;
    if (ok) {
      delete setup.exitCode;
      setup.exitCode = 0;
      next = { ...withoutError(record), stage: 'ready', setup };
    } else {
      const lines = outcome.tail.split(/\r?\n/);
      const tail = lines.slice(-SETUP_TAIL_LINES).join('\n').slice(-20_000).replace(/^[\uDC00-\uDFFF]/, '');
      // Send a key for the built-in prefix and preserve untranslated runner output (outcome.failure) as an argument.
      const [why, whyI18n]: [string, WireText | undefined] = entry?.reason === 'timeout' ? [`준비 명령이 ${SETUP_MINUTES}분 안에 끝나지 않아 멈췄어`, wire('wireWork.worktree.err.setupTimeout', { minutes: SETUP_MINUTES })]
        : outcome.failure ? [`준비 명령을 실행하지 못했어. ${outcome.failure}`, wire('wireWork.worktree.err.setupRunFailed', { reason: outcome.failure })]
        : outcome.code === null ? [`준비 명령이 신호(${outcome.signal ?? '알 수 없음'})로 끝났어`, outcome.signal ? wire('wireWork.worktree.err.setupSignal', { signal: outcome.signal }) : wire('wireWork.worktree.err.setupSignalUnknown')]
        : [`준비 명령이 실패했어(종료 코드 ${outcome.code})`, wire('wireWork.worktree.err.setupExit', { code: outcome.code })];
      if (outcome.code !== null && !outcome.failure) setup.exitCode = outcome.code; else delete setup.exitCode;
      if (tail) setup.tail = tail; else delete setup.tail;
      next = { ...withError(record, 'setup-failed', why, whyI18n), setup };
    }
    try { this.worktrees.update(next); }
    catch (error) { this.reportError(`작업트리 준비 결과를 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.worktreePrepNotSaved', wireReason(error))); this.worktrees.commit(next); }
    this.changed();
    if (ok) this.releaseWrite(this.prepHoldId(worktreeId));
  }

  /** Environment variables (LAIR_PORT) for the containing worktree. Empty outside worktrees. */
  private worktreeEnvFor(path: string): Record<string, string> { return worktreeEnv(this.worktrees.containing(path)); }

  /** Resolve the repository's real top-level path for setup. Allow only repositories inside the app workspace root or matching registered projects. */
  private async prepRoot(path: string): Promise<string> {
    const top = await gitScopeTop(path);
    if (!top) throw new WireError(wire('wireRequests.service.notGitRepo'), 'Git 저장소가 아니야.');
    const root = this.workspace.path ? await realpath(this.workspace.path).catch(() => this.workspace.path!) : undefined;
    const known = (root && within(root, top)) || [...this.projects.values()].some(item => within(item.path, top) || within(top, item.path));
    if (!known) throw new WireError(wire('wireRequests.service.repoOutsideKnown'), '앱 작업 폴더나 등록한 프로젝트 밖의 저장소야.');
    return top;
  }

  /** Setup reads cover settings, copy list preview, setup output, and folder environment variables. */
  private async prepView(request: Extract<AppRequest, { kind: 'worktree-prep-view' }>): Promise<WorktreePrepResult> {
    if (request.action === 'env') {
      const real = await realpath(request.cwd).catch(() => undefined);
      return { env: real ? this.worktreeEnvFor(real) : {} };
    }
    if (request.action === 'output') {
      const record = this.worktrees.get(request.worktreeId);
      if (!record?.setup) throw new WireError(wire('wireRequests.service.worktreeSetupOutputMissing'), '이 작업트리의 준비 출력이 없어.');
      return { output: await readSetupLog(record.setup.logFile) };
    }
    const top = await this.prepRoot(request.sourceRoot);
    const settings = this.worktrees.settings(top);
    if (request.action === 'settings') return { settings };
    return { settings, preview: await includePreview(top, settings.includeApproval) };
  }

  /** Setup mutations save commands, approve copy lists, retry setup, or skip and start. */
  private async prepChange(request: Extract<AppRequest, { kind: 'worktree-prep' }>): Promise<WorktreePrepResult> {
    if (request.action === 'save-command') return { settings: this.worktrees.saveSetupCommand(await this.prepRoot(request.sourceRoot), request.command) };
    if (request.action === 'approve') return await this.worktrees.approveInclude(await this.prepRoot(request.sourceRoot), request.hash);
    const record = this.worktrees.get(request.worktreeId);
    if (!record) throw new WireError(wire('wireRequests.service.worktreeNotFound'), '작업트리를 찾을 수 없어.');
    if (record.kind === 'copy') throw new WireError(wire('wireRequests.service.copyNoSetup'), '격리 복사본에는 준비 명령이 없어.');
    if (request.action === 'skip') {
      if (record.stage !== 'setup-failed') throw new WireError(wire('wireRequests.service.setupOnlyFailedSkip'), '준비 명령이 실패한 작업트리만 건너뛸 수 있어.');
      const next: WorktreeRecord = { ...withoutError(record), stage: 'ready', setup: { ...record.setup!, skipped: true } };
      this.worktrees.update(next);
      this.changed();
      this.releaseWrite(this.prepHoldId(record.id));
      return {};
    }
    if (record.stage !== 'ready' && record.stage !== 'setup-failed') throw new WireError(wire('wireRequests.service.setupNotRerunnable'), '지금은 준비를 다시 실행할 수 없는 작업트리야.');
    const command = this.worktrees.settings(record.prepRoot ?? record.sourceRoot).setupCommand;
    if (!command) throw new WireError(wire('wireRequests.service.setupCommandMissing'), '프로젝트의 작업트리 설정에 준비 명령이 없어.');
    if (!await stat(record.dir).then(info => info.isDirectory(), () => false)) throw new WireError(wire('wireRequests.service.worktreeDirMissing'), '작업트리 폴더가 없어.');
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    const started = this.startSetup(record, command);
    if (started !== true) throw started.note ? new WireError(started.note, started.reason) : new Error(started.reason);
    return {};
  }

  /** Require branch request folders inside the app workspace or a registered project. Return the containing Git worktree's real top-level path. */
  private async branchRoot(folder: string): Promise<string> {
    let checked: string;
    try { checked = this.checkedProject(folder, '연 폴더'); }
    catch (error) { throw Object.assign(new WireError(wire('wireRequests.service.folderCheckFailed', wireReason(error)), `폴더를 확인할 수 없어. ${message(error)}`), { code: (error as { code?: unknown }).code }); }
    const top = await gitScopeTop(checked);
    if (!top) throw new WireError(wire('wireRequests.service.notGitFolder'), 'Git 저장소가 아닌 폴더야.');
    return top;
  }

  /** Base comparisons require a usable worktree record and existing folder under the app workspace root. */
  private async baseRecord(worktreeId: string): Promise<WorktreeRecord> {
    const record = this.worktrees.get(worktreeId);
    if (!record) throw new WireError(wire('wireRequests.service.worktreeNotFound'), '작업트리를 찾을 수 없어.');
    if (record.kind === 'copy') throw new WireError(wire('wireRequests.service.copyNoGitBase'), '격리 복사본에는 Git 기준 대비가 없어.');
    if (record.stage !== 'ready' && record.stage !== 'preparing' && record.stage !== 'setup-failed') throw record.error ? (record.errorI18n ? new WireError(record.errorI18n, record.error) : new Error(record.error)) : new WireError(wire('wireRequests.service.worktreeNotUsable'), '아직 쓸 수 없는 작업트리야.');
    if (this.workspace.path && !within(this.workspace.path, record.dir)) throw new WireError(wire('wireRequests.service.worktreeOutsideRoot'), '앱 작업 루트 밖의 작업트리라 열지 않아.');
    if (!await stat(record.dir).then(info => info.isDirectory(), () => false)) throw new WireError(wire('wireRequests.service.worktreeDirMissing'), '작업트리 폴더가 없어.');
    return record;
  }

  /** Branch views include local branches, files changed from base, and before and after versions of one file. */
  private async branchView(request: Extract<AppRequest, { kind: 'branch-view' }>): Promise<BranchResult> {
    if (request.action === 'list') return await listBranches(await this.branchRoot(request.folder));
    if (request.action === 'compare-files') return { baseChanges: await this.compareChanges(request.sessionId, request.turnId) };
    if (request.action === 'compare-file') return { baseFile: await this.compareFile(request.sessionId, request.path, request.after) };
    if (request.action === 'delegation-files') return { baseChanges: await this.delegationFiles(request.sessionId, request.delegationId, request.attemptId) };
    if (request.action === 'delegation-file') return { baseFile: await this.delegationFile(request.sessionId, request.delegationId, request.attemptId, request.path) };
    const record = await this.baseRecord(request.worktreeId);
    if (request.action === 'base-files') return { baseChanges: await baseChanges(record) };
    return { baseFile: await baseFile(record, request.path) };
  }

  /**
   * For alternate-model branch comparisons, file-restore.ts compareDiffBase prefers the first real request's pre-checkpoint, then the baseline (possibly including setup changes).
   * Use afterId if given, otherwise the last real request's post-snapshot if complete and in scope, falling back to a fresh worktree snapshot.
   */
  private async compareBasis(sessionId: string, afterId?: string, turnId?: string): Promise<{ session: Session; diffBase: CheckpointRecord; after: CheckpointRecord; live: boolean; prepMixed: boolean; turnId?: string }> {
    const session = this.sessions.get(sessionId);
    const compare = session?.branch?.compare;
    if (!session || session.branch?.kind !== 'compare' || compare?.where !== 'worktree' || !compare.baseline) throw new WireError(wire('wireRequests.service.compareNotBranch'), '다른 모델로 실행해 받은 비교 갈래가 아니야.');
    this.checkedProject(session.projectPath);
    const picked = compareDiffBase(session, id => this.store.readCheckpoint(id));
    const diffBase = picked.record;
    if (!diffBase) throw new WireError(wire('wireRequests.service.compareBaseGone'), '비교 기준 체크포인트가 지워졌어.');
    if (!await this.checkpoints.hasCommit(diffBase)) throw new WireError(wire('wireRequests.service.compareBaseExpired'), '보존 한도가 지나 비교 기준 체크포인트가 지워졌어.');
    if (afterId !== undefined) {
      const after = this.checkpoints.readRecord(afterId);
      if (!after || after.key !== diffBase.key || !await this.checkpoints.hasCommit(after)) throw new WireError(wire('wireRequests.service.compareAfterMissing'), '비교할 뒤 스냅숏을 찾을 수 없어. 목록을 다시 열어 줘.');
      return { session, diffBase, after, live: after.stage === 'op', prepMixed: picked.prepMixed };
    }
    // Pin result card comparisons to the selected answer's post-request checkpoint by request ID, regardless of later requests.
    if (turnId !== undefined) {
      const turnPicked = session.turns.find(turn => turn.id === turnId && !copiedTurn(turn));
      if (!turnPicked) throw new WireError(wire('wireRequests.service.compareTurnMissing'), '비교할 답을 이 갈래에서 찾지 못했어.');
      const pickedAfter = turnPicked.status === 'completed' && turnPicked.checkpoint?.after ? this.store.readCheckpoint(turnPicked.checkpoint.after) : undefined;
      if (!pickedAfter) throw new WireError(wire('wireRequests.service.comparePickedAfterMissing'), '그 답 뒤의 체크포인트가 없어 그 답 기준으로 비교하지 못했어.');
      if (pickedAfter.key !== diffBase.key || !await this.checkpoints.hasCommit(pickedAfter)) throw new WireError(wire('wireRequests.service.comparePickedAfterUnusable'), '그 답 뒤의 체크포인트를 쓸 수 없어(다른 폴더이거나 보존 한도가 지났어).');
      return { session, diffBase, after: pickedAfter, live: false, prepMixed: picked.prepMixed, turnId: turnPicked.id };
    }
    const last = [...session.turns].reverse().find(turn => !copiedTurn(turn));
    const stored = last && last.status === 'completed' && last.checkpoint?.after ? this.store.readCheckpoint(last.checkpoint.after) : undefined;
    if (stored && stored.key === diffBase.key && await this.checkpoints.hasCommit(stored)) return { session, diffBase, after: stored, live: false, prepMixed: picked.prepMixed, ...(last ? { turnId: last.id } : {}) };
    // Snapshot the current worktree if the selected answer lacks a post-snapshot.
    const key = await writeKeyOrExplain(session.projectPath);
    if (key !== diffBase.key) throw new WireError(wire('wireRequests.service.compareLocationDiffers'), '작업트리 위치가 비교 기준과 달라 비교하지 않아.');
    // Exclude viewSnapshot from decision chains, history, and discontinuity markers so it cannot affect active rewind or apply decisions.
    const taken = await this.checkpoints.viewSnapshot({ key, dir: session.projectPath, ...(session.worktreeId ? { worktreeId: session.worktreeId } : {}), sessionId: session.id,
      turnId: last?.id ?? session.id, stage: 'op', opId: `compare-view-${randomUUID()}`, opPhase: 'after', owner: 'outside' });
    if (!taken.ok) throw new WireError(wire('wireRequests.service.compareNotRecorded', { reason: taken.reasonI18n ? wireLocal(taken.reasonI18n, taken.reason, 'ko') : taken.reason, ...{ reasonEn: taken.reasonI18n ? wireLocal(taken.reasonI18n, taken.reason, 'en') : taken.reason } }), `지금 작업트리를 기록하지 못해 비교하지 못했어. ${taken.reason}`);
    return { session, diffBase, after: taken.record, live: true, prepMixed: picked.prepMixed };
  }

  /** Compare branch baseline to final state. Ignore apparent removals caused by checkpoint exclusions on either side (size, ignored paths, etc.). */
  private async compareChanges(sessionId: string, turnId?: string): Promise<BaseChanges> {
    const { diffBase, after, live, prepMixed, turnId: basis } = await this.compareBasis(sessionId, undefined, turnId);
    const entries: BaseChangeEntry[] = [];
    for (const item of await this.checkpoints.diffSnapshots(diffBase, after)) {
      const kind = NAME_STATUS_KIND[item.status[0] ?? ''];
      if (!kind) continue;
      if (kind === 'deleted' && (after.excludedTruncated || excludedAt(after, item.path))) continue;
      if (kind === 'added' && (diffBase.excludedTruncated || excludedAt(diffBase, item.path))) continue;
      entries.push({ path: item.path, kind });
    }
    entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { base: '그 요청 앞 상태', mergeBase: diffBase.commit.slice(0, 7), head: live ? '지금' : after.commit.slice(0, 7), entries: entries.slice(0, 500), dropped: Math.max(0, entries.length - 500),
      compare: { after: after.id, live, prepMixed, ...(basis ? { turnId: basis } : {}) } };
  }

  /** Read a comparison file from hidden storage at baseline and at the post-snapshot reported by compareChanges. Show link target text for links. */
  private async compareFile(sessionId: string, path: string, afterId: string): Promise<BaseFileView> {
    const parts = path.split('/');
    if (!path || path.includes('\\') || path.includes('\0') || parts.some(part => !part || part === '.' || part === '..') || parts[0].toLowerCase() === '.git') throw new WireError(wire('wireRequests.service.filePathUnknown'), '파일 경로를 확인할 수 없어.');
    const { diffBase, after } = await this.compareBasis(sessionId, afterId);
    const [before, now] = await Promise.all([this.checkpoints.readFile(diffBase.id, path), this.checkpoints.readFile(after.id, path)]);
    const kind: BaseChangeEntry['kind'] = !before ? 'added' : !now ? 'deleted' : 'modified';
    if (!before && !now) throw new WireError(wire('wireRequests.service.compareFileMissing'), '비교 기준과 뒤 상태 모두에 없는 파일이야.');
    if (before && now && before.kind === now.kind && before.bytes.equals(now.bytes)) throw new WireError(wire('wireRequests.service.compareFileUnchanged'), '비교 기준 대비로 바뀐 파일이 아니야.');
    const limit = 2 * 1024 * 1024;
    if ((before?.bytes.length ?? 0) > limit || (now?.bytes.length ?? 0) > limit) return { path, kind, before: '', after: '', viewable: false, reason: '2 MiB 를 넘는 파일이라 비교를 보이지 않아.' };
    if (before?.bytes.includes(0) || now?.bytes.includes(0)) return { path, kind, before: '', after: '', viewable: false, reason: '텍스트 파일이 아니라 비교를 보이지 않아.' };
    return { path, kind, before: before?.bytes.toString('utf8') ?? '', after: now?.bytes.toString('utf8') ?? '', viewable: true };
  }

  /**
   * Hold an admin worktree claim during branch creation, switching, and renaming. Block if any claim uses the worktree or its subdirectories
   * or a session using that workspace has an active request. Never auto-stash.
   */
  private async branchChange(request: Extract<AppRequest, { kind: 'branch-change' }>): Promise<BranchResult> {
    const top = await this.branchRoot(request.folder);
    const name = await checkBranchName(top, request.name);
    const from = request.action === 'rename' && request.from !== undefined ? await checkBranchName(top, request.from) : undefined;
    // Await real paths of active workspaces first, then check and reserve atomically as in reserveWrite.
    const running = new Map<string, string>();
    for (const sessionId of this.active.keys()) {
      const session = this.sessions.get(sessionId);
      if (session) running.set(sessionId, await realpath(session.projectPath).catch(() => session.projectPath));
    }
    return await this.withRepoLock(top, async () => {
    // PR creation holds the same repository lock. Recheck under lock to avoid overlap.
    if (await isCreatingPrIn(top)) throw new WireError(wire('wireRequests.service.prCreating'), 'PR 을 만드는 중이야. 끝난 뒤에 브랜치를 바꿔 줘.');
    const holdId = `branch:${randomUUID()}`;
    const blocked = this.branchBlocked(top, running, 'change');
    if (blocked) throw new WireError(blocked.i18n, blocked.text);
    this.writeHolds.set(holdId, { kind: 'admin', sessionId: holdId, key: top, at: Date.now() });
    try {
      const head = await gitHead(top);
      if (request.action === 'create') {
        await createBranch(top, name);
        this.changed();
        return { branch: name, done: `새 브랜치(${name})를 만들어 옮겼어. 커밋 안 한 변경은 그대로 가져왔어.` };
      }
      const others = await this.otherWorktreeBranches(top);
      if (request.action === 'switch') {
        if (head.branch === name) throw new WireError(wire('wireRequests.service.branchAlready'), '이미 이 브랜치야.');
        const dir = others.get(name);
        if (dir) throw new WireError(wire('wireRequests.service.branchInOtherWorktree', { name, dir }), `브랜치(${name})는 다른 작업트리(${dir})에서 쓰고 있어 전환하지 않았어.`);
        if (await trackedDirty(top)) throw new WireError(wire('wireRequests.service.branchDirty'), '커밋 안 한 변경이 있어 전환하지 않았어. 커밋하거나 되돌린 뒤 전환해. 변경을 가지고 가려면 새 브랜치를 만들어.');
        await switchBranch(top, name);
        const record = this.worktrees.containing(top);
        if (record) this.worktrees.touch(record.id);
        this.changed();
        return { branch: name, done: `${name} 브랜치로 옮겼어.` };
      }
      const old = from ?? head.branch;
      if (!old) throw new WireError(wire('wireRequests.service.branchDetached'), '지금 브랜치가 없어(커밋에 붙어 있어). 이름을 바꿀 브랜치를 골라 줘.');
      if (old === name) throw new WireError(wire('wireRequests.service.branchSameName'), '같은 이름이야.');
      const dir = others.get(old);
      if (dir) throw new WireError(wire('wireRequests.service.branchRenameInOtherWorktree', { name: old, dir }), `브랜치(${old})는 다른 작업트리(${dir})에서 쓰고 있어 이름을 바꾸지 않았어.`);
      await renameBranch(top, old, name);
      let recorded = '';
      try { this.worktrees.renameOwned(top, old, name); }
      catch (error) { recorded = ` 이름은 바꿨지만 작업트리 기록을 저장하지 못했어. ${message(error)}`; }
      this.changed();
      return { branch: head.branch === old ? name : head.branch, done: `${old} 브랜치의 이름을 ${name}(으)로 바꿨어.${recorded}` };
    } finally { this.releaseWrite(holdId); }
    });
  }

  /** Merge and base sync require worktrees inside the app workspace root. Cleanup also accepts worktrees left outside after moves. */
  private mergeRecord(worktreeId: string, outsideOk: boolean): WorktreeRecord {
    const record = this.worktrees.get(worktreeId);
    if (!record) throw new WireError(wire('wireWork.worktree.err.notFound'), '작업트리를 찾을 수 없어.');
    if (record.kind === 'copy') throw new WireError(wire('wireWork.worktree.err.copyNoGit'), '격리 복사본은 Git 합치기·정리를 쓰지 않아. 원래 폴더에 반영·정리를 써 줘.');
    if (!outsideOk && this.workspace.path && !within(this.workspace.path, record.dir)) throw new WireError(wire('wireWork.worktree.err.outsideRoot'), '앱 작업 루트 밖의 작업트리라 합치지 않아.');
    return record;
  }

  /** Read-only merge and cleanup previews take no claims. */
  private async mergeView(request: Extract<AppRequest, { kind: 'worktree-merge-view' }>): Promise<WorktreeMergePreview | WorktreeCleanPreview> {
    this.mergeRecord(request.worktreeId, request.action === 'clean');
    return request.action === 'merge' ? await this.worktrees.previewMerge(request.worktreeId) : await this.worktrees.previewClean(request.worktreeId);
  }

  /**
   * Merge claims both original root and worktree as admin. Base sync, cleanup, and recovery rechecks claim the worktree.
   * Block on claims or active requests using those folders. Check and register synchronously as in branchChange.
   */
  private async mergeChange(request: Extract<AppRequest, { kind: 'worktree-merge' }>): Promise<WorktreeMergeResult> {
    const record = this.mergeRecord(request.worktreeId, request.action === 'clean' || request.action === 'recheck');
    const both = request.action === 'merge';
    const verb: BranchVerb = request.action === 'merge' ? 'merge' : request.action === 'clean' ? 'clean' : request.action === 'sync-base' ? 'syncBase' : 'recheck';
    const keys = both ? [record.sourceRoot, record.dir] : [record.dir];
    // Read aiCallScope before awaiting the lock to include remote AI actions. Local-only leanScope would lose the exemption for remote plan merges.
    const viaAppAction = aiCallScope.active();
    // For cleanup locate and lock the main repository via the Git common directory even if sourceRoot disappeared or is a worktree.
    const lockRoot = request.action === 'clean' ? await this.worktrees.managedSourceRoot(record) : record.sourceRoot;
    return await this.withRepoLock(lockRoot, async () => {
    const running = new Map<string, string>();
    for (const sessionId of this.active.keys()) {
      const session = this.sessions.get(sessionId);
      if (session) running.set(sessionId, await realpath(session.projectPath).catch(() => session.projectPath));
    }
    // For setup-failed worktrees with no running command, cleanup atomically converts its setup claim into a management claim.
    // No await separates the check and registration below, preventing queued starts in between.
    const prepId = this.prepHoldId(record.id);
    const takeOver = request.action === 'clean' && this.worktrees.get(record.id)?.stage === 'setup-failed' && !this.setupRuns.has(record.id) && this.writeHolds.has(prepId);
    // Exclude only the session of the current plan executor merge step from claim checks. Otherwise leave the exemption empty.
    const exempt = this.takeAppActionMergeExempt(request, viaAppAction);
    for (const key of keys) {
      const blocked = this.branchBlocked(key, running, verb, takeOver ? prepId : undefined, exempt);
      if (blocked) throw new WireError(blocked.i18n, blocked.text);
    }
    // Block base sync while write delegations rooted here are running, awaiting selection, or scheduled for main apply because syncing would create candidate conflicts.
    // Check synchronously between the claim check above and registration below.
    if (request.action === 'sync-base') {
      const pending = this.syncBaseDelegationBlock(record.dir);
      if (pending) throw new WireError(pending.i18n, pending.text);
    }
    const holdIds = keys.map(key => {
      const id = `merge:${randomUUID()}`;
      this.writeHolds.set(id, { kind: 'admin', sessionId: id, key, at: Date.now() });
      return id;
    });
    if (takeOver) this.writeHolds.delete(prepId);
    let syncConflict = false;
    let releaseKept: (() => void) | undefined;
    try {
      // Before cleanup close retained engine connections working inside the target directory and prevent retention during deletion.
      if (request.action === 'clean') releaseKept = await this.keepalive.hold(scope => within(record.dir, scope.projectPath));
      let result: WorktreeMergeResult;
      if (request.action === 'merge') result = await this.worktrees.merge(request.worktreeId, { method: request.method, message: request.message, expectHead: request.expectHead });
      else if (request.action === 'sync-base') { result = await this.worktrees.syncBase(request.worktreeId); syncConflict = result.outcome === 'sync-conflict'; }
      else if (request.action === 'clean') result = await this.worktrees.clean(request.worktreeId, { discard: request.discard, deleteBranch: request.deleteBranch });
      else result = await this.worktrees.recheck(request.worktreeId);
      this.changed();
      return result;
    } finally {
      releaseKept?.();
      this.changed();
      // If cleanup remains incomplete in setup-failed state, restore the setup claim before releasing the management claim so queued requests cannot slip in.
      const left = this.worktrees.get(record.id);
      if (takeOver && left && left.stage === 'setup-failed') this.restorePrepHold(left);
      // Release remaining setup claims on the target after successful worktree removal.
      if (request.action === 'clean' && this.worktrees.get(record.id)?.stage === 'removed') { this.writeHolds.delete(prepId); this.forgetBrowser([], [record.dir], []); }
      // On base sync conflicts hold folder waits in this worktree before releasing the claim. Waking after release could start requests amid conflicts.
      // Await key computation first, then evaluate holds and release synchronously to include newly queued items.
      const folderKeys = syncConflict ? await this.folderWaiterKeys().catch(error => { logLine('backend', `기준 받기 충돌 뒤 폴더 대기 키를 구하지 못했어. ${message(error)}`); return new Map<string, string>(); }) : new Map<string, string>();
      try { if (syncConflict) this.holdFolderWaitersIn(record.dir, new Set(holdIds), folderKeys); }
      catch (error) { logLine('backend', `기준 받기 충돌 뒤 폴더 대기를 멈추지 못했어. ${message(error)}`); }
      for (const id of holdIds) this.releaseWrite(id);
    }
    });
  }

  /** Synchronously check all sessions for write delegations rooted in overlapping paths that block base sync. Return a reason or undefined. */
  private syncBaseDelegationBlock(dir: string): { text: string; i18n: WireText } | undefined {
    for (const session of this.sessions.values()) {
      const real = session.title.trim(), title = real || '제목 없는 대화';
      for (const item of session.delegations ?? []) {
        const write = item.write;
        if (item.mode !== 'write' || !write || (!within(write.root, dir) && !within(dir, write.root))) continue;
        if (item.status === 'running' || write.attempts.some(attemptLive)) return { text: `이 작업트리에서 쓰기 위임이 도는 중이라(${title}) 기준을 받지 않았어. 끝난 뒤 다시 해 줘.`, i18n: real ? wire('wireWork.blocked.syncBaseWrite.running', { title: real }) : wire('wireWork.blocked.syncBaseWrite.runningUntitled') };
        if (item.mainApply?.state === 'scheduled') return { text: `이 작업트리에 메인 적용이 예약된 쓰기 위임(${title})이 있어 기준을 받지 않았어. 적용이 끝난 뒤 다시 해 줘.`, i18n: real ? wire('wireWork.blocked.syncBaseWrite.scheduled', { title: real }) : wire('wireWork.blocked.syncBaseWrite.scheduledUntitled') };
        if (writeWaitingPick(item)) return { text: `이 작업트리에 고르지 않은 쓰기 위임 결과(${title})가 있어 기준을 받지 않았어. 메인 대화에서 결과를 처리해 줘.`, i18n: real ? wire('wireWork.blocked.syncBaseWrite.pick', { title: real }) : wire('wireWork.blocked.syncBaseWrite.pickUntitled') };
      }
    }
    return undefined;
  }

  /** Resolve all session workspace keys (writeTargetKey), falling back to projectPath. Await separately before evaluating holds. */
  private async folderWaiterKeys(): Promise<Map<string, string>> {
    const keys = new Map<string, string>();
    for (const session of [...this.sessions.values()]) keys.set(session.id, await writeTargetKey(session.projectPath).catch(() => session.projectPath));
    return keys;
  }

  /**
   * Move waiting automatic folder requests to held if their workspace overlaps dir in either direction or they awaited the management claim just acquired.
   * Match writeTargetKey overlap rules at request start. Leave engine update waiters alone and allow new sends.
   */
  private holdFolderWaitersIn(dir: string, holdIds: Set<string>, keys: Map<string, string>): void {
    for (const session of [...this.sessions.values()]) {
      const waiting = (session.queue ?? []).filter(item => item.state === 'waiting' && !item.waitingFor?.sessionId.startsWith(ENGINE_UPDATE_HOLD));
      if (!waiting.length) continue;
      const key = keys.get(session.id) ?? session.projectPath;
      const overlaps = within(key, dir) || within(dir, key);
      for (const item of waiting) {
        if (!overlaps && !(item.waitingFor && holdIds.has(item.waitingFor.sessionId))) continue;
        holdWaiting(this.folderWakeDeps, this.sessions.get(session.id) ?? session, item.id, '기준 받기가 충돌로 끝나 작업트리에 충돌이 남아 있어 멈춰 뒀어. 충돌을 풀고 커밋한 뒤 다시 보내 줘.', wire('wireWork.held.syncConflict'));
      }
    }
  }

  /** Apply isolated copies only inside the app workspace root. Cleanup may also handle copies left outside after moves. */
  private copyRecord(worktreeId: string, outsideOk: boolean): WorktreeRecord {
    const record = this.worktrees.get(worktreeId);
    if (!record) throw new WireError(wire('wireRequests.service.copyNotFound'), '격리 복사본을 찾을 수 없어.');
    if (record.kind !== 'copy') throw new WireError(wire('wireRequests.service.notCopy'), '격리 복사본이 아니야.');
    if (!outsideOk && this.workspace.path && !within(this.workspace.path, record.dir)) throw new WireError(wire('wireRequests.service.copyOutsideRoot'), '앱 작업 루트 밖의 복사본이라 반영하지 않아.');
    return record;
  }

  /** Read-only isolated copy apply and cleanup previews take no claims. */
  private async copyView(request: Extract<AppRequest, { kind: 'copy-view' }>): Promise<CopyApplyPreview | CopyCleanPreview> {
    this.copyRecord(request.worktreeId, request.action === 'clean');
    return request.action === 'apply' ? await this.worktrees.previewCopyApply(request.worktreeId) : await this.worktrees.previewCopyClean(request.worktreeId);
  }

  /**
   * Apply claims both original and copy as admin. Cleanup claims only the copy. Block if claims or running requests use those folders.
   * Follow mergeChange synchronous rules. Recheck creation permissions before applying. The original must still be under the app workspace root or match a registered project.
   */
  private async copyChange(request: Extract<AppRequest, { kind: 'copy-change' }>): Promise<CopyChangeResult> {
    const record = this.copyRecord(request.worktreeId, request.action === 'clean');
    const apply = request.action === 'apply';
    if (apply) {
      const root = this.workspace.path ? await realpath(this.workspace.path).catch(() => this.workspace.path!) : undefined;
      if (!(root && within(root, record.sourceRoot)) && ![...this.projects.values()].some(item => samePath(record.sourceRoot, item.path))) {
        throw new WireError(wire('wireRequests.service.copyOriginOutside'), '원래 폴더가 앱 작업 폴더나 등록한 프로젝트 밖이라 반영하지 않아.');
      }
    }
    const verb: BranchVerb = apply ? 'copyApply' : 'clean';
    const keys = apply ? [record.sourceRoot, record.dir] : [record.dir];
    const running = new Map<string, string>();
    for (const sessionId of this.active.keys()) {
      const session = this.sessions.get(sessionId);
      if (session) running.set(sessionId, await realpath(session.projectPath).catch(() => session.projectPath));
    }
    for (const key of keys) {
      const blocked = this.branchBlocked(key, running, verb);
      if (blocked) throw new WireError(blocked.i18n, blocked.text);
    }
    const holdIds = keys.map(key => {
      const id = `copy:${randomUUID()}`;
      this.writeHolds.set(id, { kind: 'admin', sessionId: id, key, at: Date.now() });
      return id;
    });
    let releaseKept: (() => void) | undefined;
    try {
      // Before isolated copy cleanup also close and release retained connections working inside the target directory.
      if (request.action === 'clean') releaseKept = await this.keepalive.hold(scope => within(record.dir, scope.projectPath));
      const result = request.action === 'apply' ? await this.worktrees.applyCopy(request.worktreeId, request.expect)
        : await this.worktrees.cleanCopy(request.worktreeId, { discard: request.discard }, this.workspace.path ?? '');
      this.changed();
      return result;
    } finally {
      releaseKept?.();
      this.changed();
      for (const id of holdIds) this.releaseWrite(id);
    }
  }

  /**
   * Return a blocker for claims of any kind or active session requests using this worktree.
   * Management claims block for ancestors and descendants. Other claims and sessions block only at or below the folder. Parent sessions trigger neither blocks nor warnings.
   * Scan once without file reads.
   */
  private branchBlocked(top: string, running: Map<string, string>, verb: BranchVerb = 'change', ignoreHold?: string, ownSession?: string | ReadonlySet<string>): BranchBlocked | undefined {
    const isOwn = (sessionId: string): boolean => typeof ownSession === 'string' ? sessionId === ownSession : ownSession?.has(sessionId) === true;
    const ko = BRANCH_VERB_KO[verb];
    // Use a separate localized key for untitled sessions.
    // Pass only actual session titles as title. Choose separate keys for the Korean untitled fallback and unknown command outcome suffix.
    const runningBlock = (shown: string, title: string, unconfirmed?: boolean): BranchBlocked => ({
      text: `이 폴더를 쓰는 대화(${shown})가 실행 중이라 ${ko} 않았어.`,
      i18n: unconfirmed ? wire(`wireWork.blocked.runningUnconfirmed.${verb}` as const, { title: title || '-' })
        : title ? wire(`wireWork.blocked.running.${verb}` as const, { title }) : wire(`wireWork.blocked.runningUntitled.${verb}` as const) });
    for (const [holdId, hold] of this.writeHolds) {
      if (holdId === ignoreHold) continue;
      // ownSession skips only this session's request claims and runs for main and automatic applies. Commands, terminals, other sessions, and management claims still block.
      if (ownSession && hold.kind === 'request' && isOwn(hold.sessionId)) continue;
      const inside = within(top, hold.key);
      const above = !inside && within(hold.key, top);
      if (!inside && !above) continue;
      if (hold.kind === 'admin') return { text: `이 작업트리에서 다른 관리 작업이 도는 중이라 ${ko} 않았어. 끝난 뒤 다시 해 줘.`, i18n: wire(`wireWork.blocked.admin.${verb}` as const) };
      if (above) continue;
      const hidden = tempHiddenScope.active() && this.store.isTemporary(hold.sessionId);
      return runningBlock(hidden ? HIDDEN_HOLDER_TITLE : this.waitingForOf(hold).title, hidden ? '' : this.sessions.get(hold.sessionId)?.title.trim() ?? '', hold.unconfirmed);
    }
    for (const sessionId of this.active.keys()) {
      if (isOwn(sessionId)) continue;
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      const path = running.get(sessionId) ?? session.projectPath;
      if (within(top, path)) return tempHiddenScope.active() && this.store.isTemporary(sessionId) ? runningBlock(HIDDEN_HOLDER_TITLE, '') : runningBlock(session.title.trim() || '제목 없는 대화', session.title.trim());
    }
    return undefined;
  }

  /** Branches checked out by other worktrees and their directories. */
  private async otherWorktreeBranches(top: string): Promise<Map<string, string>> {
    const used = new Map<string, string>();
    for (const item of await listGitWorktrees(top)) {
      if (!item.branch) continue;
      const path = await realpath(item.path).catch(() => item.path);
      if (!samePath(path, top)) used.set(item.branch, path);
    }
    return used;
  }

  /** Save the reason on all queue items waiting for unconfirmed command claims so the UI retains it after session deletion. */
  private markStuckWaiters(holder: WriteHold): void {
    const stuck = this.waitingForOf(holder).stuck;
    if (!stuck) return;
    let touched = false;
    for (const session of this.sessions.values()) {
      const items = (session.queue ?? []).filter(item => item.state === 'waiting' && item.waitingFor && !item.waitingFor.prep && item.waitingFor.sessionId === holder.sessionId);
      if (!items.length) continue;
      const next = this.store.copyForSave(session);
      for (const item of next.queue ?? []) if (item.state === 'waiting' && item.waitingFor && !item.waitingFor.prep && item.waitingFor.sessionId === holder.sessionId) item.waitingFor.stuck = stuck;
      try { this.store.save(next); } catch { continue; }
      session.queue = structuredClone(next.queue);
      touched = true;
    }
    if (touched) this.changed();
  }

  private waitingForOf(holder: WriteHold): NonNullable<QueuedRequest['waitingFor']> {
    return waitingForOf(holder, this.sessions);
  }

  /** Insert incoming input into the active run if possible, otherwise queue it for the next run. */
  private acceptFollowUp(session: Session, request: SendRequest, receiptRef?: { hostId: string; requestId: string }, sentFrom?: SentFrom, settingsTopic?: string, scheduled?: NonNullable<Turn['requestSource']>['message']): Snapshot {
    const locked = this.lockFault(session);
    if (locked) throw locked;
    this.refuseEnding(session.id);
    this.checkedProject(session.projectPath);
    if (receiptRef) {
      this.refuseDiscardedRequest(session.id, receiptRef.requestId);
      const receipt = this.store.readReceipt(receiptRef.hostId, receiptRef.requestId);
      if (receipt && receipt.sessionId === session.id && receipt.state !== 'prepared') return this.snapshot(session.id);
    }
    if (this.preparing.has(session.id)) throw new SendReceiptPendingError('첨부 파일을 확인하고 있어. 같은 요청 번호를 유지하고 완료 뒤 다시 확인해 줘.');
    const attachments = selectedAttachments(session, request.attachmentIds, request.requestId, this.sharedAttachments);
    const active = this.active.get(session.id)!;
    const turn = session.turns.find(item => item.id === active.turnId);
    const steerCapabilities = this.engines[turn?.execution?.engine ?? 'codex'].capabilities;
    const sender = this.budget.callerBudget(sentFrom, session);
    const parentSent = sentFrom?.via === 'ai' && sentFrom.sessionId === session.parent?.sessionId;
    const budgetRef = sender ?? (!parentSent && turn?.budget && !this.budget.turnHalted(turn) ? { ...turn.budget } : undefined);
    // Queue settings topic chips with noSteer so the marker reaches its own turn.
    const steerable = !settingsTopic && Boolean(active.steer) && steerCapabilities.steer
      && !active.steerClosed && (!attachments.length || Boolean(steerCapabilities.steerAttachments))
      && (request.text.trim().length > 0 || attachments.length > 0)
      // Never insert text containing session references mid-run. Resolve only at request start.
      && !hasChatRef(request.text)
      && (turn?.status === 'running' || turn?.status === 'waiting-approval')
      && !(session.queue ?? []).some(item => item.state === 'pending' && !(item.delivery && !item.text && !item.attachments?.length))
      // Queue other origins except human input on originless turns and, on AI turns, same-device human input or the initiating session's first instruction in a new chain.
      && steerableOrigin(turn, this.steerChains.get(active)?.claim, sentFrom, () => this.approvalFor(session, sentFrom), () => sender);
    // Include pending delegation results before user text in the same request.
    if (steerable) this.steerDeliveries(session);
    const now = new Date().toISOString();
    // Raise same-session budgets before copying for admission. Save other budget owners separately after acceptance.
    const ownBudget = budgetRef?.sessionId === session.id;
    if (ownBudget) this.budget.raise(budgetRef, request.budgetSize, true);
    const next = steerable ? this.store.copyForSave(session) : { ...session };
    const source = incomingRequestSource(session, sentFrom, request.text, request.requestTitle, scheduled);
    next.pendingAttachments = (next.pendingAttachments ?? []).filter(file => !attachments.some(item => item.id === file.id));
    next.updatedAt = now;
    if (steerable) {
      const nextTurn = next.turns.find(item => item.id === turn!.id)!;
      nextTurn.steers = [...(nextTurn.steers ?? []), { ...source, id: request.requestId, text: request.text, createdAt: now, status: 'sending',
        ...(attachments.length ? { attachments } : {}), ...(sentFrom ? { sentFrom: structuredClone(sentFrom) } : {}) }];
    } else {
      next.queue = [...(next.queue ?? []), { ...source, id: request.requestId, text: request.text, createdAt: now, state: 'pending',
        ...(attachments.length ? { attachments } : {}), ...(sentFrom ? { sentFrom: structuredClone(sentFrom) } : {}), ...(sentFrom?.via === 'ai' ? { aiWritten: true as const } : {}), ...(budgetRef ? { budget: budgetRef } : {}),
        ...(request.budgetSize ? { budgetSize: request.budgetSize } : {}), ...(settingsTopic ? { settingsTopic } : {}) }];
    }
    const receipt: ReceiptAccept | undefined = receiptRef
      ? { hostId: receiptRef.hostId, requestId: receiptRef.requestId, state: steerable ? 'accepted' : 'queued', executionId: steerable ? turn!.id : undefined }
      : undefined;
    this.store.accept(next, request.draftRevision, request.text, receipt, this.queueTurn(next));
    // Mirror changes on the active object so final persistence cannot overwrite them.
    session.pendingAttachments = next.pendingAttachments;
    session.updatedAt = now;
    if (steerable) turn!.steers = structuredClone(next.turns.find(item => item.id === turn!.id)!.steers);
    else session.queue = next.queue;
    if (!ownBudget) this.budget.raise(budgetRef, request.budgetSize); // Save external budget owners after acceptance. Leave one unit or unspecified size unchanged.
    this.changed();
    if (steerable) void this.deliverSteer(session, turn!, request.requestId, request.text, active, undefined, attachments, receiptRef ? [receiptRef] : undefined, sentFrom, budgetRef, sentFrom?.via === 'ai' ? true : undefined);
    return this.snapshot(session.id);
  }

  /**
   * Repeat a completed answer's request text and attachments under a new ID. Omit previously prefixed delegation results and handoff text.
   * Preserve drafts and pending attachments. During runs append to the queue without inserting mid-run.
   */
  private async repeatTurn(session: Session, request: RepeatTurnRequest, engineId: EngineId, sentFrom?: SentFrom): Promise<Snapshot> {
    const source = session.turns.find(turn => turn.id === request.turnId);
    if (!source || source.status !== 'completed') throw new WireError(wire('wireRequests.service.retryCompletedMissing'), '다시 요청할 완료된 답을 찾을 수 없어.');
    // Copied requests are read-only.
    if (copiedTurn(source)) throw new WireError(wire('wireRequests.service.retryCopiedReadOnly'), '갈래가 복사해 온 요청은 읽기 전용이야. 이 대화에서 새로 보내 줘.');
    this.refuseDiscardedRequest(session.id, request.requestId);
    const text = source.prompt;
    const attachments = structuredClone(source.attachments ?? []);
    if (!text.trim() && !attachments.length) throw new WireError(wire('wireRequests.service.retryNothingToSend'), '이 답에는 다시 보낼 요청 글이나 첨부가 없어.');
    // Avoid duplicate creation on retries with accepted IDs. Search inside merged requests for queued items started together.
    const prior = receivedRequest(session, request.requestId);
    const queued = session.queue?.find(item => item.id === request.requestId);
    if (prior || queued) {
      const ids = prior ? prior.attachmentIds : (queued!.attachments ?? []).map(file => file.id);
      if ((prior?.text ?? queued!.text) !== text || JSON.stringify(ids) !== JSON.stringify(attachments.map(file => file.id))) {
        throw new WireError(wire('wireRequests.receipt.sameIdOtherContent'), '같은 요청 번호에 다른 내용이나 첨부가 들어왔어.');
      }
      return this.snapshot(session.id);
    }
    const target = this.targetOf(session) ?? { engine: engineId };
    // Include a UI-readable code and wire text during installation or update.
    if (!this.targetReady(target)) throw this.targetBlockedError(target);
    if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.preparingOtherAttach'), '다른 요청의 첨부를 확인하고 있어. 끝난 뒤 다시 눌러 줘.');
    if (!this.active.has(session.id)) return this.startTurn(session, { id: request.requestId, text, attachments, ...(sentFrom ? { sentFrom } : {}) });
    const locked = this.lockFault(session);
    if (locked) throw locked;
    this.checkedProject(session.projectPath);
    const now = new Date().toISOString();
    const next = { ...session };
    next.queue = [...(next.queue ?? []), { id: request.requestId, text, createdAt: now, state: 'pending',
      ...(attachments.length ? { attachments } : {}), ...(sentFrom ? { sentFrom: structuredClone(sentFrom) } : {}) }];
    next.updatedAt = now;
    this.store.accept(next, undefined, undefined, undefined, this.queueTurn(next));
    // Mirror changes on the active object so final persistence cannot overwrite them.
    session.queue = next.queue;
    session.updatedAt = now;
    this.changed();
    return this.snapshot(session.id);
  }

  /** Return the current run and request if follow-up insertion is possible. */
  private steerTarget(session: Session): { active: ActiveRun; turn: Turn } | undefined {
    const active = this.active.get(session.id);
    const turn = active && session.turns.find(item => item.id === active.turnId);
    if (!active?.steer || active.steerClosed || !turn || (turn.status !== 'running' && turn.status !== 'waiting-approval')
      || !this.engines[turn.execution?.engine ?? 'codex'].capabilities.steer) return undefined;
    return { active, turn };
  }

  /** Insert one queued item into the current run regardless of position. */
  private queueSend(session: Session, request: QueueSendRequest, sentFrom?: SentFrom): Snapshot {
    const item = session.queue?.find(entry => entry.id === request.itemId);
    if (!item) throw new WireError(wire('wireRequests.service.queueItemMissing'), '대기 항목을 찾을 수 없어. 이미 실행을 시작했을 수 있어.');
    this.refuseDiscardedRequest(session.id, item.id);
    // AI-provided next instructions require standalone requests. Inserting mid-run would lose continuation.
    if (item.continuation) throw new WireError(wire('wireRequests.service.queueContinuationNoSteer'), 'AI가 남긴 다음 지시는 지금 끼워 보낼 수 없어. 다음 차례로 보내거나 지워 줘.');
    // Send-now cannot wake waiting items. Match rejection text to the wait type via waitingSendRefusal, including child concurrency limits.
    if (item.state === 'waiting') throw waitingSendRefusal(item.waitingFor);
    const target = this.steerTarget(session);
    if (!target || item.execution || this.preparing.has(session.id) || (!item.text.trim() && !item.attachments?.length)) {
      throw new WireError(wire('wireRequests.service.queueSteerNotNow'), '지금 실행에 넣을 수 없어. 다음 차례로 기다릴게.');
    }
    if (item.attachments?.length && !this.engines[target.turn.execution?.engine ?? 'codex'].capabilities.steerAttachments) {
      throw new WireError(wire('wireRequests.service.queueSteerNoAttach'), '이 엔진은 돌고 있는 요청에 첨부를 받지 못해. 다음 차례로 기다릴게.');
    }
    if (hasChatRef(item.text)) throw new WireError(wire('wireRequests.service.queueSteerChatRef'), '참조한 대화가 든 글은 지금 끼워 보낼 수 없어. 다음 차례로 기다릴게.');
    // Never insert items whose sender differs from the active request's.
    // For AI-origin sends compare using that AI origin. UI and remote sends preserve the item's origin.
    const origin = sentFrom?.via === 'ai' ? sentFrom : item.sentFrom;
    if (!steerableOrigin(target.turn, this.steerChains.get(target.active)?.claim, origin, () => this.approvalFor(session, origin), () => this.budget.callerBudget(origin, session))) throw new WireError(wire('wireRequests.service.queueSteerOriginDiffers'), '보낸 곳이 다른 글이라 지금 끼워 보낼 수 없어. 다음 차례로 기다릴게.');
    const { active, turn } = target;
    this.steerDeliveries(session);
    const now = new Date().toISOString();
    // Apply the selected budget size before removing the item. Raise local budgets before copying for store.save and save external owners separately.
    const ownBudget = turn.budget?.sessionId === session.id;
    this.budget.raise(turn.budget, item.budgetSize, ownBudget);
    const next = this.store.copyForSave(session);
    next.queue = (next.queue ?? []).filter(entry => entry.id !== item.id);
    if (!next.queue.length) delete next.queue;
    const nextTurn = next.turns.find(entry => entry.id === turn.id)!;
    nextTurn.steers = [...(nextTurn.steers ?? []), { id: item.id, text: item.text, createdAt: now, status: 'sending', requestSource: item.requestSource,
      ...(item.attachments?.length ? { attachments: item.attachments } : {}), ...(origin ? { sentFrom: structuredClone(origin) } : {}) }];
    next.updatedAt = now;
    this.store.save(next);
    // Mirror changes on the active object so final persistence cannot overwrite them.
    session.queue = structuredClone(next.queue);
    if (!session.queue) delete session.queue;
    session.updatedAt = now;
    turn.steers = structuredClone(nextTurn.steers);
    this.changed();
    void this.deliverSteer(session, turn, item.id, item.text, active, undefined, item.attachments, this.receiptRefsForIds(session.id, [item.id]), origin, item.budget, item.aiWritten, item.startChoice);
    return this.snapshot(session.id);
  }

  /** Record insertion outcomes. Return rejections to the front of the next queue and mark unanswered deliveries unknown. */
  private deliverSteer(session: Session, turn: Turn, id: string, text: string, active: ActiveRun, delivery?: string[],
    attachments?: Attachment[], receiptRefs?: Array<{ hostId: string; requestId: string }>, sentFrom?: SentFrom, budget?: BudgetRef, aiWritten?: true, startChoice?: SteerStep['startChoice']): void {
    // Serialize follow-up writes per request using one stage list and one worker. Call order determines engine write order so delegation results always precede user text.
    // Bind the list to ActiveRun. At request end releaseSteers returns stages whose writes have yet to start to the queue.
    let chain = this.steerChains.get(active);
    if (!chain) { chain = { steps: [], working: false, seq: 0, restored: new Map(), started: new Map() }; this.steerChains.set(active, chain); }
    enqueueSteer(chain, { session, turn, id, text, delivery, ...(attachments?.length ? { attachments, receiptRefs } : {}), ...(sentFrom ? { sentFrom: structuredClone(sentFrom) } : {}), ...(budget ? { budget: { ...budget } } : {}), ...(aiWritten ? { aiWritten } : {}), ...(startChoice ? { startChoice } : {}), seq: chain.seq++ });
    claimOrigin(chain, turn, sentFrom);
    void this.workSteers(active, chain);
  }

  private async workSteers(active: ActiveRun, chain: SteerChain): Promise<void> {
    if (chain.working) return;
    chain.working = true;
    try {
      for (let step = chain.steps.shift(); step; step = chain.steps.shift()) {
        try { await this.writeSteer(step, active, chain); } catch (error) { this.reportError(`추가 지시를 처리하지 못했어. ${message(error)}`); }
      }
    } finally { chain.working = false; }
  }

  private async writeSteer(step: SteerStep, active: ActiveRun, chain: SteerChain): Promise<void> {
    const { session: origin, turn: originTurn, id, text, delivery, attachments, receiptRefs, startChoice } = step;
    let outcome: SteerOutcome | undefined;
    let started: string | undefined;
    // If earlier rejection closed the channel, follow the rejection path without writing to the engine.
    if (active.steerClosed) outcome = { kind: 'rejected', reason: '앞 추가 지시가 거절돼 통로가 닫혔어.' };
    else {
      if (attachments?.length) {
        // Perform startTurn attachment and receipt checks before writing. On any failure skip writing, close the channel as for engine rejection, and requeue.
        try {
          for (const file of attachments) await this.filesFor(origin.id).resolve(attachmentRoot(this.fileTargetDeps, origin.id), origin.id, file);
          for (const ref of receiptRefs ?? []) await this.verifyPreparedReceiptAtDispatch(origin, ref, { id, text, attachments, startChoice });
        } catch (error) {
          outcome = { kind: 'rejected', reason: message(error) };
          this.reportError(`첨부를 확인하지 못해 추가 지시를 대기로 되돌렸어. ${message(error)}`);
        }
      }
      if (!outcome) try { if (delivery) started = markSteerStart(chain, id); outcome = await active.steer!({ id, text, ...(attachments?.length ? { attachments: await sheetAttachments(attachments) } : {}) }); } catch { outcome = undefined; }
    }
    // Use only the current session object at response time because it may have changed after completion.
    const session = this.sessions.get(origin.id);
    const turn = session?.turns.find(item => item.id === originTurn.id);
    if (!session || !turn) return;
    if (outcome?.kind === 'accepted' && attachments?.length) void noteSteerImages(turn, turn.execution?.engine ?? 'codex', attachments).then(noted => { if (noted) this.changed(session.id); });
    const steer = turn.steers?.find(item => item.id === id);
    if (!steer) return;
    // Only engine-accepted human text supplies an originless turn's origin. Save just the origin if already delivered. Leave unset on rejection or silence.
    const adopt = outcome?.kind === 'accepted' && this.active.get(session.id) === active && turn.id === active.turnId && adoptableOrigin(turn, chain.claim, step.sentFrom);
    const sending = steer.status === 'sending';
    if (!sending && !adopt) return;
    if (outcome?.kind === 'rejected') active.steerClosed = true;
    const next = this.store.copyForSave(session);
    const nextTurn = next.turns.find(item => item.id === turn.id)!;
    if (adopt) nextTurn.sentFrom = structuredClone(step.sentFrom!);
    // Preserve delivered state if the event arrived first. Include only the origin change in the same save below.
    if (sending && outcome?.kind === 'accepted') {
      const accepted = nextTurn.steers!.find(item => item.id === id)!;
      accepted.status = 'accepted';
      // Cancel pending restart if user text was accepted after invocation.
      cancelAskForSteer(nextTurn, accepted);
      // Clear parent notification suppression on accepted human follow-ups. Keep it for delegation and child result delivery stages.
      if (!delivery && clearsOnSteer(session, step.sentFrom)) delete nextTurn.noParentReport;
    } else if (sending && outcome?.kind === 'rejected') {
      nextTurn.steers = nextTurn.steers!.filter(item => item.id !== id);
      if (!nextTurn.steers.length) delete nextTurn.steers;
      restoreSteer(next, chain, step, steer.createdAt);
      releaseClaim(chain, step);
    } else if (sending) nextTurn.steers!.find(item => item.id === id)!.status = 'unknown';
    // For delegation writes record explicit rejection as refused and silence or exceptions as unknown. Skip unsent connector refusals (sent false). The steered event records accepted.
    if (sending && started && delivery && outcome?.kind !== 'accepted' && !(outcome?.kind === 'rejected' && outcome.sent === false)) recordSteerAttempts([next, session], delivery, turn.id, started, outcome ? 'refused' : 'unknown', this.applyOnlyDelivery);
    // Engine acceptance of human text stands even if saving fails. Update the active turn first so final save or retry includes it.
    if (adopt) turn.sentFrom = structuredClone(step.sentFrom!);
    try { this.store.save(next); }
    catch (error) {
      this.storage.set(error);
      this.reportError(`추가 지시의 전달 결과를 저장하지 못했어. ${message(error)}`);
      if (outcome?.kind === 'rejected' || !outcome) { steer.status = 'unknown'; this.changed(); }
      return;
    }
    turn.steers = structuredClone(nextTurn.steers);
    if (!turn.steers) delete turn.steers;
    if (nextTurn.restartAsk) turn.restartAsk = structuredClone(nextTurn.restartAsk);
    if (!nextTurn.noParentReport) delete turn.noParentReport;
    session.queue = structuredClone(next.queue);
    this.changed();
    // For late rejection after finalization, run the queue on successful completion of the last request and hold otherwise.
    if (outcome?.kind === 'rejected' && !this.active.has(session.id)) { const last = session.turns.at(-1); if (last) this.afterRun(session, last); }
  }

  /**
   * After normal completion run the first queue entry. Hold all on interruption, failure, or unknown outcome. If automatic compaction begins,
   * defer queue handling until it finishes.
   */
  private afterRun(session: Session, turn: Turn): void {
    this.deliveryBatches.runEnded(session, turn); // Check this request's delegation batches before releasing or holding queued items.
    // Run scheduled applies before queue processing so the next request receives results. Withdraw schedules if the main request failed to complete.
    if (turn.status !== 'completed') this.cancelMainApplies(session);
    // Recheck other sessions' applies after folder release. Run this session's schedules first below and skip active applies to prevent duplicates.
    for (const other of [...this.sessions.values()]) if (other.id !== session.id) this.settleMainApplies(other);
    if (this.mainApplyReady(session).length) {
      void this.runMainApplies(session).catch(error => logLine('backend', `메인 적용을 돌리지 못했어. ${message(error)}`))
        .then(() => { const live = this.sessions.get(session.id); if (live) this.afterRunCore(live, turn); });
      return;
    }
    this.afterRunCore(session, turn);
  }

  private afterRunCore(session: Session, turn: Turn): void {
    // On successful continuation release items held by that chain first, then resume normal processing.
    if (turn.status === 'completed' && turn.recovery) this.releaseHeldFor(session, turn.recovery.origin);
    // Evaluate automatic restart before automatic compaction and queue processing.
    // Temporary sessions have no engine conversation, so skip restart and compaction.
    if (!session.temporary && this.maybeAutoRestart(session, turn)) return;
    // Evaluate continuation after restart and before compaction. Run in the background for possible quota refresh waits, then resume processing.
    if (this.recoveryEligible(session, turn)) {
      void this.planRecovery(session, turn).then(planned => {
        const live = this.sessions.get(session.id);
        if (!live || live.turns.at(-1)?.id !== turn.id) return;
        this.afterRunRest(live, turn, planned);
      }).catch(error => {
        logLine('backend', `이어 가기 판정에 실패했어. ${message(error)}`);
        const live = this.sessions.get(session.id);
        if (live && live.turns.at(-1)?.id === turn.id) this.afterRunRest(live, turn, false);
      });
      return;
    }
    this.afterRunRest(session, turn, false);
  }

  /** Remaining afterRun steps cover compaction and queue release or hold. waiting indicates scheduled continuation, so only hold without compaction. */
  private afterRunRest(session: Session, turn: Turn, waiting: boolean): void {
    if (!waiting && !session.temporary && this.maybeAutoCompact(this.sessions.get(session.id) ?? session, turn)) return;
    // If compaction did not start and context reached 250,000, open a fresh engine conversation with a summary handoff before the next request.
    if (!waiting && !session.temporary && restartAtCap(this.sessions.get(session.id) ?? session, turn, this.capRestartDeps)) return;
    // Continue unfinished Codex task cards automatically. Skip queue handling on launch. Silently drop failed attempts and process the queue below (auto-continue.ts).
    if (!waiting && startAutoContinue(this.autoContinueDeps, this.sessions.get(session.id) ?? session, turn, () => this.afterRunQueue(this.sessions.get(session.id) ?? session, turn, waiting))) return;
    this.afterRunQueue(session, turn, waiting);
  }

  /** Queue release, hold, and finalization for afterRunRest. */
  private afterRunQueue(session: Session, turn: Turn, waiting: boolean): void {
    if (!this.closing && (session.queue ?? []).some(item => item.state === 'pending')) {
      if (turn.status === 'completed' || queuedOnlyAfterEnd(turn, session.queue)) this.drain(session, this.budget.segmentEnded(turn)); // Prioritize user text after interrupted turns.
      else {
        // Skip separate queue hold notifications. Failure and unknown outcomes already triggered completion notices, and users initiated stops.
        const why = queueHoldAfter(turn, waiting);
        this.holdQueue(session, why.text, false, turn.status === 'failed' ? turn.recovery?.origin ?? turn.id : undefined, why.i18n);
      }
    }
    this.budget.afterQueue(this.autoContinueDeps, this.sessions.get(session.id) ?? session, turn); // Open continuation first after interruption and report to the parent only after it finishes. Once the queue is held and idle, close failed request budgets without scheduled recovery.
    if (!this.closing) checkReport(session.id, this.subSessionDeps);
  }

  /**
   * When idle with queued work, combine non-held items into one request.
   * Join text with blank lines up to 50,000 characters and 16 attachments. Hold the queue if execution is unavailable.
   */
  private drain(live: Session, userFirst = false): void {
    const session = this.sessions.get(live.id);
    // Pause automatic sends during maintenance without changing the queue. cancelMaintenance wakes it on release.
    if (!session || this.closing || this.maintenance || this.ending.has(session.id) || this.active.has(session.id)) return;
    if (this.preparing.has(session.id)) { this.preparingSkipped.add(session.id); return; }
    if (this.restarting.has(session.id) || this.mainApplying.has(session.id)) return;
    // Start nothing in sessions with scheduled continuation. Preserve queued items.
    if (session.recovery || this.planning.has(session.id)) return;
    // Drop delegation result entries already delivered in full.
    const stale = (session.queue ?? []).filter(item => item.delivery && !item.delivery.some(id => undelivered(session, id)));
    if (stale.length) {
      session.queue = (session.queue ?? []).filter(item => !stale.includes(item));
      if (!session.queue.length) delete session.queue;
      try { this.store.save(session); } catch (error) { this.storage.set(error); return; }
    }
    const batch = takeQueueBatch(session.queue, userFirst);
    const head = batch[0];
    if (!head) return;
    // Check run eligibility against any per-request target.
    const target = head.execution ? this.recoveryTargetOf(head.execution.engine, head.execution.account) : this.targetOf(session);
    const blocked = this.storage.error ? { text: '저장이 끝나지 않아 멈춰 뒀어.', i18n: wire('wireWork.held.storagePending') }
      : !target ? this.lockReasonOf(session)
        : engineInstallOnlyJob(target.engine) ? { text: installingMessage(target.engine), i18n: installingError(target.engine).i18n }
        : !this.targetReady(target) ? (() => {
          const info = target.problem ? undefined : this.targetInfo(target.engine, target.account);
          const problem = target.problem ?? info?.detail ?? '';
          return { text: `${ENGINE_LABELS[target.engine]} 준비가 필요해 멈춰 뒀어. ${problem}`, i18n: wire('wireWork.held.engineNotReady', { engine: ENGINE_LABELS[target.engine], problem: wireLocal(target.problemI18n ?? info?.detailI18n, problem, 'ko'), ...{ problemEn: wireLocal(target.problemI18n ?? info?.detailI18n, problem, 'en') } }) };
        })()
          : this.lockReasonOf(session);
    if (blocked) { this.holdQueue(session, blocked.text, true, undefined, blocked.i18n); return; }
    const receiptRefs = this.receiptRefsForIds(session.id, batch.map(item => item.id));
    for (const ref of receiptRefs) {
      const receipt = this.store.readReceipt(ref.hostId, ref.requestId);
      if (receipt && receiptHasLegacyNullAttachmentSha(receipt)) {
        this.holdQueue(session, '접수에 첨부 확인 값이 없어. prepare-send로 새 접수를 준비해 줘.', true, undefined, wire('wireWork.held.prepareSend'));
        return;
      }
    }
    void this.startTurn(session, queuedTurnSpec(batch, receiptRefs))
      .catch(error => this.holdQueue(this.sessions.get(session.id) ?? session, `다음 요청을 시작하지 못해 멈춰 뒀어. ${message(error)}`, true, undefined, wire('wireWork.held.nextStartFailed', wireReason(error))));
  }

  /** Hold all unstarted items. Block automatic runs even if saving fails. Post an attention notice if announce is set. */
  private holdQueue(session: Session, reason: string, announce = true, heldFor?: string, reasonI18n?: WireText): void {
    if (!(session.queue ?? []).some(item => item.state === 'pending')) return;
    const next = this.store.copyForSave(session);
    // heldFor identifies the failed chain's origin. Release only those items when continuation finishes.
    for (const item of next.queue ?? []) if (item.state === 'pending') { item.state = 'held'; item.heldReason = reason; if (reasonI18n) item.heldReasonI18n = reasonI18n; else delete item.heldReasonI18n; if (heldFor) item.heldFor = heldFor; }
    try { this.store.save(next); }
    catch (error) { this.reportError(`대기를 멈춘 상태를 저장하지 못했어. 자동으로 보내지는 않아. ${message(error)}`, wire('wireWork.notice.queueHoldNotSaved', { reason: message(error) })); }
    session.queue = structuredClone(next.queue);
    this.changed();
    const first = session.queue?.find(item => item.state === 'held');
    if (announce && first) this.announce(session, heldNotice(first.id, reason, reasonI18n));
    checkReport(session.id, this.subSessionDeps);
  }

  // ---- Automatic interruption recovery and quota continuation ----

  /** In-memory continuation timer per session. initialize rearms it from Session.recovery on restart. */
  private recoveryTimers = new Map<string, NodeJS.Timeout>();

  private recoverySettings(): RecoverySettings { return recoverySettingsOf(this.settings.recovery); }

  private clearRecoveryTimer(sessionId: string): void {
    const timer = this.recoveryTimers.get(sessionId);
    if (timer) { clearTimeout(timer); this.recoveryTimers.delete(sessionId); }
  }

  /** Set a timer for the scheduled time or after delay when supplied for overdue or deferred runs. */
  private armRecovery(live: Session, delay?: number): void {
    this.clearRecoveryTimer(live.id);
    const pending = live.recovery;
    if (!pending || this.closing) return;
    const wait = Math.min(2_000_000_000, delay ?? Math.max(0, Date.parse(pending.dueAt) - Date.now()));
    const timer = setTimeout(() => {
      this.recoveryTimers.delete(live.id);
      void this.attemptRecovery(live.id, pending.id, false).catch(error => logLine('backend', `이어 가기를 시작하지 못했어. ${message(error)}`));
    }, wait);
    timer.unref();
    this.recoveryTimers.set(live.id, timer);
  }

  /** Rearm pending session timers on startup. Wait 60 seconds for overdue schedules. */
  private rearmRecoveries(): void {
    for (const session of this.sessions.values()) {
      if (!session.recovery) continue;
      this.armRecovery(session, Date.parse(session.recovery.dueAt) <= Date.now() ? RECOVERY_REBOOT_MS : undefined);
    }
  }

  /** Clear the live session schedule to match the saved copy only after successful persistence. */
  private forgetRecovery(live: Session, saved: Session): void {
    const stale = live.recovery ? live.turns.find(item => item.id === live.recovery!.turnId) : undefined;
    const end = stale ? saved.turns.find(item => item.id === stale.id)?.recoveryEnd : undefined;
    if (stale && end) stale.recoveryEnd = end;
    if (live.recovery) releaseHoldText(live, live.recovery.next.origin);
    delete live.recovery;
    this.clearRecoveryTimer(live.id);
  }

  /** One in-memory decision flag per session during quota reads. Clear on selection, settings changes, admission, or deletion to prevent late scheduling. */
  private planning = new Map<string, { turnId: string; engine: EngineId | undefined; model: string; account: string | undefined; settings: string }>();

  private invalidatePlanning(sessionId: string): void { this.planning.delete(sessionId); }

  /** Clear and save the schedule, recording end on the stopped request if supplied. Return false if nothing was cleared. */
  private dropRecovery(live: Session, end?: RecoveryEnd): boolean {
    const session = this.sessions.get(live.id) ?? live;
    if (!session.recovery) return false;
    const next = this.store.copyForSave(session);
    if (end) cancelRecoveryIn(next, end); else delete next.recovery;
    try { this.store.save(next); }
    catch (error) { this.reportError(`이어 가기 예약을 지운 상태를 저장하지 못했어. ${message(error)}`); return false; }
    if (end) this.forgetRecovery(session, next); else { delete session.recovery; this.clearRecoveryTimer(session.id); }
    this.changed();
    checkReport(session.id, this.subSessionDeps);
    return true;
  }

  /** Record only why the stopped request did not continue. Leave schedules untouched. */
  private markRecoveryEnd(live: Session, turnId: string, end: RecoveryEnd): void {
    const session = this.sessions.get(live.id) ?? live;
    const turn = session.turns.find(item => item.id === turnId);
    if (!turn || turn.recoveryEnd === end) return;
    const next = this.store.copyForSave(session);
    next.turns.find(item => item.id === turnId)!.recoveryEnd = end;
    try { this.store.save(next); }
    catch (error) { this.reportError(`이어 가기를 하지 않은 까닭을 저장하지 못했어. ${message(error)}`); return; }
    turn.recoveryEnd = end;
    this.changed();
  }

  /** After a continuation completes, release only items held by that chain to pending. */
  private releaseHeldFor(live: Session, origin: string): void {
    const session = this.sessions.get(live.id) ?? live;
    if (!(session.queue ?? []).some(item => item.state === 'held' && item.heldFor === origin)) return;
    const next = this.store.copyForSave(session);
    for (const item of next.queue ?? []) if (item.state === 'held' && item.heldFor === origin) { item.state = 'pending'; delete item.heldReason; delete item.heldReasonI18n; delete item.heldFor; }
    try { this.store.save(next); }
    catch (error) { this.reportError(`보류한 대기를 푼 상태를 저장하지 못했어. 자동으로 보내지는 않아. ${message(error)}`); return; }
    session.queue = structuredClone(next.queue);
    this.changedGlobal(session.id);
  }

  /** Build an engine target by account ID or default login if unspecified. Never substitute a missing selection. */
  private recoveryTargetOf(engine: EngineId, accountId?: string): Target {
    if (!accountId) {
      // Recovery and alternate-account continuation also exclude removed logins.
      const removed = this.engineLoginBlocked(engine, undefined, '대상');
      return removed ? { engine, problem: removed.text, problemI18n: removed.i18n } : { engine };
    }
    const account = this.accountById(accountId);
    if (!account || account.engine !== engine) return { engine, problem: `이어 갈 ${ENGINE_LABELS[engine]} 계정을 찾지 못했어.`, problemI18n: wire('wireWork.recovery.accountMissing', { engine: ENGINE_LABELS[engine] }) };
    return { engine, account };
  }

  /** Actual execution target. */
  private executionTarget(turn: Turn): RecoveryTarget {
    const exec = turn.execution!;
    return { engine: exec.engine, model: exec.model, ...(exec.account ? { account: exec.account.id } : {}) };
  }

  /** Inherit the stopped request's chain, starting at zero with its engine and account for a new chain. */
  private recoveryChainOf(turn: Turn): TurnRecovery {
    return recoveryChainFor(turn, item => this.turnSlot(item));
  }

  /** Whether eligibility and settings call for continuation. */
  private recoveryEligible(session: Session, turn: Turn): boolean {
    if (this.closing || session.temporary || !turn.execution) return false;
    if (turn.status !== 'failed' || turn.persistenceError || copiedTurn(turn) || session.turns.at(-1)?.id !== turn.id) return false;
    const settings = this.recoverySettings();
    if (turn.failure === 'retry-later') return settings.autoResume || (turn.failureCause === 'overloaded' && settings.overloadFallback);
    if (turn.failure === 'usage-limit') return settings.onLimit !== 'stop';
    return false;
  }

  /** Narrow dependencies for reset time decisions (recoveryResetAt and readLimitsCapped in recovery-account.ts). */
  private get recoveryLimitDeps(): RecoveryLimitDeps {
    return {
      accountLimits: accountId => this.accountStatus.accountLimits(accountId),
      engineLimits: engine => this.accountStatus.engineLimits(engine),
      info: (engine, accountId) => accountId ? this.accountStatus.info(accountId) : this.engineInfo[engine],
    };
  }

  /** Resume a slot's engine conversation only if it has an ID and T was its last sent request. */
  private resumableThread(session: Session, turn: Turn): boolean {
    const thread = session.engineThreads?.[this.turnSlot(turn)];
    return Boolean(thread?.threadId) && thread?.lastTurnId === turn.id;
  }

  /** Explain blocked destinations. Stop requests carrying delegation results on slot changes. Same-slot continuation needs an engine conversation unless resending unsent original text. */
  private recoveryBlock(session: Session, turn: Turn, target: RecoveryTarget, chain: TurnRecovery): RecoveryEnd | undefined {
    const slot = threadSlot(target.engine, target.account);
    if (chain.deliverySlot && slot !== chain.deliverySlot) return 'delivery';
    if (slot !== this.turnSlot(turn)) return undefined;
    return this.resumableThread(session, turn) || turn.dispatch === 'pending' || recoveryIdle(turn) ? undefined : 'no-thread';
  }

  /** Decide recovery action. Return pending for scheduling or end with a reason if unavailable. */
  private async decideRecovery(session: Session, turn: Turn): Promise<{ pending?: PendingRecovery; end?: RecoveryEnd }> {
    const settings = this.recoverySettings();
    return decideRecoveryTable(turn, settings, this.recoveryChainOf(turn), this.executionTarget(turn), {
      step: (chain, canContinue) => recoveryStep(settings, chain, turn, this.startAccount, canContinue, (engine, account, model) => {
        const target = this.recoveryTargetOf(engine, account);
        return this.targetReady(target) && !this.providerModelProblem(target, model);
      }),
      block: (target, chain) => this.recoveryBlock(session, turn, target, chain),
      resetAt: (engine, account) => recoveryResetAt(this.recoveryLimitDeps, engine, account),
    });
  }

  /** Evaluate and persist scheduling. Return true if scheduled, otherwise record the reason on the stopped request and return false. */
  private async planRecovery(live: Session, turn: Turn): Promise<boolean> {
    const settingsKey = recoveryPlanKey(this.recoverySettings(), turn.failure);
    const mark = { turnId: turn.id, engine: this.engineOf(live), model: live.model, account: live.account, settings: settingsKey };
    this.planning.set(live.id, mark);
    try {
      return await this.planRecoveryChecked(live, turn, mark, settingsKey);
    } finally {
      // Clear only our own flag when evaluation finishes regardless of scheduling. A new evaluation may have replaced an invalidated one.
      if (this.planning.get(live.id) === mark) this.planning.delete(live.id);
      this.budget.maybeClose(this.sessions.get(live.id) ?? live); // Close budgets held open during evaluation only if no continuation was scheduled.
    }
  }

  private async planRecoveryChecked(live: Session, turn: Turn, mark: { engine: EngineId | undefined; model: string; account: string | undefined }, settingsKey: string): Promise<boolean> {
    const decision = await this.decideRecovery(live, turn);
    // Reject admission if the session changed during quota lookup.
    const session = this.sessions.get(live.id);
    if (!session || this.closing || session.turns.at(-1)?.id !== turn.id || this.active.has(session.id) || this.preparing.has(session.id) || session.recovery) return false;
    // Skip scheduling if request admission or model, account, or settings changes occurred during evaluation.
    if (this.planning.get(session.id) !== mark || mark.engine !== this.engineOf(session) || mark.model !== session.model || mark.account !== session.account
      || settingsKey !== recoveryPlanKey(this.recoverySettings(), turn.failure)) {
      this.markRecoveryEnd(session, turn.id, 'cancelled');
      return false;
    }
    if (!decision.pending) {
      if (decision.end) this.markRecoveryEnd(session, turn.id, decision.end);
      return false;
    }
    const next = this.store.copyForSave(session);
    next.recovery = decision.pending;
    holdForRecovery(next, decision.pending.next.origin);
    try { this.store.save(next); }
    catch (error) { this.reportError(`이어 가기 예약을 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.recoveryNotSaved', { reason: message(error) })); return false; }
    session.recovery = structuredClone(decision.pending);
    holdForRecovery(session, decision.pending.next.origin);
    this.armRecovery(session);
    this.changed();
    return true;
  }

  /** Start a due or manually triggered continuation after the same checks. */
  private async attemptRecovery(sessionId: string, pendingId: string, manual: boolean): Promise<Snapshot | undefined> {
    const session = this.sessions.get(sessionId);
    const pending = session?.recovery;
    if (!session || !pending || pending.id !== pendingId || this.closing) return undefined;
    const postpone = (delay = RECOVERY_BUSY_MS): undefined => postponeRecovery({ save: next => this.store.save(next), changed: () => this.changed(), arm: ms => this.armRecovery(session, ms) }, session, pendingId, delay);
    const busy = this.maintenance !== null || this.active.has(sessionId) || this.preparing.has(sessionId) || this.restarting.has(sessionId) || this.ending.has(sessionId);
    if (busy) { if (manual) throw recoveryBusyChat(); return postpone(); }
    const turn = session.turns.find(item => item.id === pending.turnId);
    if (!turn || session.turns.at(-1)?.id !== turn.id || turn.status !== 'failed' || !turn.execution) { this.dropRecovery(session); return undefined; }
    const settings = this.recoverySettings();
    const allowed = recoveryAllowed(pending, settings);
    if (!allowed) { this.dropRecovery(session, 'cancelled'); return undefined; }
    const to = pending.target ?? this.executionTarget(turn);
    const target = this.recoveryTargetOf(to.engine, to.account);
    if (target.problem || !this.targetReady(target)) { this.dropRecovery(session, 'not-ready'); return undefined; }
    if (!manual && this.fromSchedule(session.id, turn.id)) {
      const spend = this.scheduleRequests.limitSpends(target.engine, target.account?.id);
      if (recoveryShouldWait(pending.id, spend)) return postpone(RECOVERY_UNDECIDED_MS);
      if (spend === 'spends') { this.dropRecovery(session, 'not-ready'); return undefined; }
    }
    try {
      return await this.startRecovery(session, turn, { chain: pending.next, to, pendingId: pending.id, select: pending.kind === 'fallback' && !turn.execution.requestScoped });
    } catch (error) {
      if (manual) throw error;
      if (error instanceof RecoveryBusyError || error instanceof SendReceiptPendingError) return postpone();
      logLine('backend', `이어 가기를 시작하지 못했어. ${message(error)}`);
      if (this.sessions.get(sessionId)?.recovery?.id === pendingId) this.dropRecovery(session, 'not-ready');
      return undefined;
    }
  }

  /** Start continuation with fixed instructions for the reason. If the engine never received the request, resend original text and attachments unchanged. */
  private startRecovery(session: Session, turn: Turn, start: Pick<RecoveryStart, 'chain' | 'to' | 'pendingId' | 'select' | 'effort' | 'redeliver'>): Promise<Snapshot> {
    return this.startTurn(session, recoveryTurnSpec(turn, start));
  }

  /** Partial recovery settings update handled by requests/recovery-settings.ts. */
  private setRecovery(value: RecoveryPatch): Snapshot { return this.recoverySettingsRequests.save(value); }

  /** Cancel automatic continuation from the card. Clear the schedule and record cancellation on the stopped request. Keep queue holds. */
  private recoveryCancel(session: Session, turnId: string): Snapshot {
    if (session.recovery?.turnId !== turnId) throw new WireError(wire('wireWork.recovery.noPendingCancel'), '취소할 이어 가기 예약이 없어.');
    this.dropRecovery(session, 'cancelled');
    return this.snapshot(session.id);
  }

  /** Manual continuation from the card runs the same checks and starts without waiting for the schedule. */
  private async recoveryNow(session: Session, turnId: string): Promise<Snapshot> {
    const pending = session.recovery;
    if (!pending || pending.turnId !== turnId) throw new WireError(wire('wireWork.recovery.noPendingNow'), '지금 이어 갈 예약이 없어.');
    const result = await this.attemptRecovery(session.id, pending.id, true);
    return result ?? this.snapshot(session.id);
  }

  /** Switch session accounts and send continuation only on explicit user action from the quota card. The attempt cap does not apply. */
  private async continueWithAccount(session: Session, request: Extract<AppRequest, { kind: 'continue-with-account' }>): Promise<Snapshot> {
    // recovery-account.ts checks the target request, same account, new account quota, and effort, then collects deliveries to resend.
    const { turn, chain, to, effort, redeliver } = planAccountContinue({
      assertIdle: () => { if (this.active.has(session.id) || this.preparing.has(session.id)) throw recoveryBusyChat(); },
      assertPickable: account => this.accountAuth.assertPickable(account),
      assertTargetReady: (engine, account) => {
        const target = this.recoveryTargetOf(engine, account);
        if (target.problem) throw target.problemI18n ? new WireError(target.problemI18n, target.problem) : new Error(target.problem);
        // Include a UI-readable code and wire text during installation or update.
        if (!this.targetReady(target)) throw this.targetBlockedError(target);
      },
      infoOf: (engine, account) => account ? this.accountStatus.info(account) : this.engineInfo[engine],
      creditUseOf: (engine, account) => account ? this.accountById(account)?.creditUse === true : this.settings.engineLogins?.[engine]?.creditUse === true,
      fill: turns => this.store.filledCopies(session, turns), chainOf: item => this.recoveryChainOf(item),
    }, session, session.turns.find(item => item.id === request.turnId), request.account);
    return this.startRecovery(session, turn, { chain: { ...chain, kind: 'account', from: this.executionTarget(turn), to,
      visited: [...chain.visited, recoveryKey(to.engine, to.model, to.account)], accounts: { ...chain.accounts, [to.engine]: request.account } }, to, select: !turn.execution!.requestScoped,
    ...(effort ? { effort } : {}), ...(redeliver ? { redeliver } : {}) });
  }

  /** Edit, cancel, resume, or clear only unstarted queue items. */
  private queueAction(session: Session, request: QueueRequest, sentFrom?: SentFrom): Snapshot {
    const next = request.kind === 'queue-resume' ? this.store.copyForSave(session) : { ...session };
    const queue = next.queue ?? [];
    if (request.kind === 'queue-edit' || request.kind === 'queue-cancel') {
      // Freeze queued items during send attachment checks. They will either leave the queue or remain unchanged.
      if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.queueCancelPreparing'), '대기를 보내기 시작해 첨부를 확인하고 있어. 잠시 뒤 다시 시도해 줘.');
      const removed = changeQueuedItem(next, request, sentFrom);
      if (removed) dropResults(next, [removed], new Date().toISOString());
    } else if (request.kind === 'queue-resume') {
      if (!queue.some(entry => entry.state === 'held')) return this.snapshot(session.id);
      // On AI resume, assign the AI origin to released items so drain/startTurn enforce narrower approval and chain limits.
      for (const item of queue) if (item.state === 'held') {
        item.state = 'pending'; delete item.heldReason; delete item.heldReasonI18n; delete item.heldFor;
        if (sentFrom?.via === 'ai') resumeQueuedAsAi(item, sentFrom);
      }
      // Clear scheduled continuation when the user resumes the queue.
      this.invalidatePlanning(session.id);
      cancelRecoveryIn(next);
    } else {
      next.queue = queue.filter(entry => entry.state !== 'held');
      dropResults(next, queue.filter(entry => entry.state === 'held'), new Date().toISOString());
    }
    if (next.queue && !next.queue.length) delete next.queue;
    if (request.kind === 'queue-resume') this.store.save(next); else this.saveHead(next, this.queueTurn(next));
    session.queue = next.queue;
    if (!session.queue) delete session.queue;
    session.pendingAttachments = structuredClone(next.pendingAttachments);
    if (next.childResults !== session.childResults && request.kind !== 'queue-resume') session.childResults = next.childResults;
    if (!next.recovery && session.recovery) this.forgetRecovery(session, next);
    this.changed();
    if (request.kind === 'queue-resume') this.drain(session);
    else if (request.kind !== 'queue-edit') { checkReport(session.id, this.subSessionDeps); this.budget.maybeClose(session); } // Run the same closure check after cancel or clear.
    return this.snapshot(session.id);
  }

  /** Block new admissions and queued runs while temporary sessions close. */
  private refuseEnding(sessionId: string): void {
    if (this.ending.has(sessionId)) throw new WireError(ENDING_WIRE, ENDING_TEXT);
  }

  private requireFileMutation(session: Session): void {
    this.refuseEnding(session.id);
    if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachChangeBlocked'), '현재는 첨부를 변경할 수 없어. 저장 상태를 확인해 줘.');
    if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.attachWaitFiles'), '파일 준비가 끝난 뒤 첨부해 줘.');
    const locked = this.lockFault(session);
    if (locked) throw locked;
  }

  /** Bindings for pending attachment storage (pending-attachments.ts). */
  private pendingDeps(): PendingAttachmentDeps {
    return { session: id => this.sessions.get(id), saveHead: next => this.saveHead(next), active: id => this.active.has(id), setSession: next => { this.sessions.set(next.id, next); }, changed: () => this.changed(), aiCall: () => aiCallScope.active() };
  }

  /** Update and save pending attachments via pending-attachments.ts. */
  private commitPendingAttachments(sessionId: string, build: (current: Session) => Attachment[]): Session {
    return commitPending(this.pendingDeps(), sessionId, build);
  }

  /** Reject new runs if saving is incomplete. */
  private refuseUnsaved(): void {
    if (this.storage.error) throw new WireError(wire('wireRequests.service.storageIncomplete', { reason: this.storage.error, ...{ reasonEn: this.storage.errorEn } }), `저장이 완료되지 않아 새 실행을 멈췄어. ${this.storage.error}`);
  }

  /** Reject new runs pending workspace restart. */
  private refuseRestartWait(): void {
    if (this.workspace.restartRequired) throw new WireError(wire('wireRequests.service.workspaceRestartRun'), '새 작업 폴더를 저장했어. 앱을 다시 시작한 뒤 실행해 줘.');
  }
  saveDraft(sessionId: unknown, text: unknown, expectedRevision: unknown): Draft {
    if (this.closing) throw new WireError(wire('wireRequests.service.draftClosing'), '앱 종료를 준비하고 있어. 초안을 저장하지 못했어.');
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || !this.sessions.has(sessionId)
      || typeof text !== 'string' || text.length > 50000 || typeof expectedRevision !== 'number'
      || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new WireError(wire('wireRequests.service.draftCheck'), '저장할 대화와 초안을 확인해 줘.');
    const draft = this.store.saveDraft(sessionId, text, expectedRevision);
    return this.store.isTemporary(sessionId) ? { ...draft, temporary: true } : draft;
  }

  async importImage(sessionId: unknown, bytes: unknown, name?: unknown): Promise<Snapshot> {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new WireError(wire('wireRequests.service.imageSessionCheck'), '이미지를 첨부할 대화를 확인해 줘.');
    const session = this.sessions.get(sessionId);
    if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
    this.requireFileMutation(session);
    if ((session.pendingAttachments?.length ?? 0) >= ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
    this.preparing.add(session.id);
    try {
      const file = await (await this.writableFilesFor(session.id)).importImage(attachmentRoot(this.fileTargetDeps, session.id), session.id, bytes, name);
      if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachStateChanged'), '가져오는 동안 앱 상태가 바뀌어 첨부를 확정하지 않았어.');
      if (!session.noFolder || this.workspace.path) this.checkedProject(session.projectPath);
      const next = this.commitPendingAttachments(session.id, appendPendingAttachments([file]));
      this.startReads(next, [file]);
      return this.snapshot(next.id);
    } finally { this.donePreparing(session.id); }
  }

  /** Attach terminal output as a text file copy following the image paste procedure. */
  async importText(sessionId: unknown, name: unknown, text: unknown): Promise<Snapshot> {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new WireError(wire('wireRequests.service.textSessionCheck'), '글을 첨부할 대화를 확인해 줘.');
    const session = this.sessions.get(sessionId);
    if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
    this.requireFileMutation(session);
    if ((session.pendingAttachments?.length ?? 0) >= ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
    this.preparing.add(session.id);
    try {
      const file = await (await this.writableFilesFor(session.id)).importText(attachmentRoot(this.fileTargetDeps, session.id), session.id, name, text);
      if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachStateChanged'), '가져오는 동안 앱 상태가 바뀌어 첨부를 확정하지 않았어.');
      if (!session.noFolder || this.workspace.path) this.checkedProject(session.projectPath);
      const next = this.commitPendingAttachments(session.id, appendPendingAttachments([file]));
      this.startReads(next, [file]);
      return this.snapshot(next.id);
    } finally { this.donePreparing(session.id); }
  }

  /** Search the whole session for an attachment ID the main process derived from an upload ID at remote gateway confirmation (src/backend/attachment-pick.ts). */
  findUpload(sessionId: unknown, uploadId: unknown): { attachmentId: string | null } | null {
    return findUpload(this.sessions, sessionId, uploadId);
  }

  async importFiles(sessionId: unknown, paths: unknown, uploadId?: unknown, names?: readonly string[], scenes?: readonly (AttachmentScene | undefined)[]): Promise<Snapshot> {
    return (await importAttachmentFiles(this.attachmentImportDeps(), sessionId, paths, uploadId, names, scenes)).snapshot;
  }

  /** Narrow interface for attachment-import.ts. */
  private attachmentImportDeps(): AttachmentImportDeps {
    return {
      session: id => this.sessions.get(id),
      requireFileMutation: session => this.requireFileMutation(session),
      prepare: id => { this.preparing.add(id); return () => this.donePreparing(id); },
      copy: async (id, paths, names) => (await this.writableFilesFor(id)).import(attachmentRoot(this.fileTargetDeps, id), id, paths, names),
      assertStillWritable: session => {
        if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachStateChanged'), '가져오는 동안 앱 상태가 바뀌어 첨부를 확정하지 않았어.');
        if (!session.noFolder || this.workspace.path) this.checkedProject(session.projectPath);
      },
      commit: (id, build) => this.commitPendingAttachments(id, build),
      startReads: (session, files) => this.startReads(session, files),
      snapshot: id => this.snapshot(id),
    };
  }

  // ---- Document understanding and project sources ----

  private documentsCacheDir(): string { return join(this.store.directory, 'documents'); }
  private projectSourcesRoot(): string { return join(this.store.directory, 'project-sources'); }
  private projectSourceFolder(projectId: string, sourceId: string): string { return join(this.projectSourcesRoot(), projectId, sourceId); }

  /** Temporary session source directory inside temporary storage (0700). Never use persistent storage. */
  private async tempDocumentsDir(sessionId: string): Promise<string> {
    await this.writableFilesFor(sessionId);
    const dir = join(this.tempArea.root, 'documents', sessionId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Start and track one read in memory. Relay reader status changes to the UI. */
  private beginRead(input: { key: string; path: string; name: string; temporary: boolean; tempDir?: string; sessionId?: string; attachmentId?: string; projectId?: string; sourceId?: string;
    size?: number; mtimeMs?: number }, force: boolean): DocRead {
    const owner: DocOwner = { ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.temporary ? { temporary: true } : {}),
      ...(input.projectId ? { projectId: input.projectId, sourceId: input.sourceId } : {}) };
    const job = this.documents.read({ path: input.path, name: input.name, owner, ...(force ? { force: true } : {}), ...(input.tempDir ? { tempDir: input.tempDir } : {}) });
    const { tempDir: _tempDir, ...kept } = input;
    const entry: DocRead = { ...kept, job, settled: false,
      status: this.documents.status(job.id) ?? { id: job.id, name: input.name, kind: this.documents.kindOf(input.name), state: 'queued', missing: [], notes: [] } };
    this.docReads.set(input.key, entry);
    this.docByJob.set(job.id, input.key);
    void job.done.then(status => this.settleRead(entry, status));
    // Evict completed reads first to limit accumulation of in-memory display state.
    if (this.docReads.size > 3000) for (const [key, old] of this.docReads) { if (this.docReads.size <= 2500) break; if (old.settled && old !== entry) this.docReads.delete(key); }
    return entry;
  }

  private onDocStatus(status: DocStatus): void {
    const key = this.docByJob.get(status.id);
    const entry = key ? this.docReads.get(key) : undefined;
    if (!entry || entry.settled) return;
    entry.status = status;
    this.changed(entry.sessionId);
  }

  private settleRead(entry: DocRead, status: DocStatus): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.status = status;
    this.docByJob.delete(status.id);
    if (entry.projectId) this.recordProjectRead(entry, status);
    this.changed(entry.sessionId);
  }

  /**
   * Start reads for supported pending attachments from picking, dropping, pasting files or text, workspace files, and confirmed remote uploads.
   * Check files through FileAccess.info. Start once per attachment. Preserve attachments on failure and retry at request time.
   */
  private ensureAttachmentRead(session: Session, file: Attachment, force = false): Promise<DocRead | undefined> {
    const key = `a:${session.id}:${file.id}`;
    const live = this.docStarts.get(key);
    if (live && !force) return live;
    const start = (async (): Promise<DocRead | undefined> => {
      try {
        const info = await this.filesFor(session.id).info(attachmentRoot(this.fileTargetDeps, session.id), session.id, file);
        // References outside the workspace root are view-only. Never start text extraction for the engine.
        if (info.outside) throw new Error('outside');
        const temporary = session.temporary === true;
        const tempDir = temporary ? await this.tempDocumentsDir(session.id) : undefined;
        if (this.ending.has(session.id) || this.closing) return undefined;
        return this.beginRead({ key, path: info.path, name: file.name, temporary, ...(tempDir ? { tempDir } : {}), sessionId: session.id, attachmentId: file.id, size: info.size }, force);
      } catch { this.docStarts.delete(key); return undefined; }
    })();
    this.docStarts.set(key, start);
    return start;
  }

  private startReads(session: Session, files: Attachment[]): void {
    for (const file of files) if (!(skipsOcr(session.engine ?? 'codex', file.name))) void this.ensureAttachmentRead(session, file);
  }

  /** Read status for all attachments in the displayed session. */
  private documentsOf(session: Session): SnapshotDocuments | undefined {
    const out: Record<string, DocStateView> = {};
    const add = (files?: Attachment[]) => {
      for (const file of files ?? []) {
        const entry = this.docReads.get(`a:${session.id}:${file.id}`);
        if (entry) out[file.id] = docStateView(entry.status);
      }
    };
    add(session.pendingAttachments);
    for (const item of session.queue ?? []) add(item.attachments);
    for (const turn of session.turns) add(turn.attachments);
    return Object.keys(out).length ? { attachments: out } : undefined;
  }

  // ---- Project sources ----

  /** Resolve project source real path, size, and modification time. Require regular files inside the copy directory for copies or project directory for references. Enforce boundary and link checks. Throw the reason on failure. */
  private async projectSourceFile(record: ProjectSourceRecord): Promise<{ path: string; size: number; mtimeMs: number }> {
    if (record.mode === 'copy') {
      // Recompute copy locations from the current app data directory instead of trusting stored absolute paths so relocated restores still open.
      // Require real folder and file paths to match exact locations under the real app data directory. Forbid intermediate links.
      const dataReal = await realpath(this.store.directory).catch(() => { throw new WireError(wire('wireRequests.service.copyAppDataFolder'), '앱 데이터 폴더를 열 수 없어.'); });
      const expected = join(dataReal, 'project-sources', record.projectId, record.id);
      const folderReal = await realpath(this.projectSourceFolder(record.projectId, record.id)).catch(() => null);
      if (!folderReal) throw new WireError(wire('wireRequests.service.copyMissing'), '사본 파일이 없어.');
      if (folderReal !== expected) throw new WireError(wire('wireRequests.service.copyLocationInvalid'), '사본 위치가 올바르지 않아.');
      const path = join(expected, basename(record.name));
      const info = await lstat(path).catch(() => null);
      if (!info) throw new WireError(wire('wireRequests.service.copyMissing'), '사본 파일이 없어.');
      if (!info.isFile() || info.isSymbolicLink()) throw new WireError(wire('wireRequests.service.copyNotRegular'), '사본이 일반 파일이 아니야.');
      if (await realpath(path).catch(() => null) !== path) throw new WireError(wire('wireRequests.service.copyLocationInvalid'), '사본 위치가 올바르지 않아.');
      return { path, size: info.size, mtimeMs: info.mtimeMs };
    }
    const project = this.projects.get(record.projectId);
    if (!project) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
    // Match workspacePath boundaries. Require originals inside the trusted registered project's real path and forbid links leading outside.
    const root = await realpath(this.checkedProject(project.path)).catch(() => { throw new WireError(wire('wireRequests.service.projectFolderOpen'), '프로젝트 폴더를 열 수 없어.'); });
    const real = await realpath(record.path).catch(() => { throw new WireError(wire('wireRequests.service.originalMissing'), '원본 파일이 없어.'); });
    if (!withinPath(root, real, false)) throw new WireError(wire('wireRequests.service.originalMoved'), '원본이 프로젝트 폴더 밖으로 옮겨졌어.');
    const info = await this.files.info(root, null, { path: real });
    const modified = await stat(real);
    return { path: info.path, size: info.size, mtimeMs: modified.mtimeMs };
  }

  /**
   * Current project source status shared by listing and request preparation.
   * Check size, modification time, original and stored extraction availability, and extractor version. Mark repeated failures for the same candidate failedSame to suppress automatic retries.
   */
  private async projectSourceCheck(record: ProjectSourceRecord): Promise<{ health: ProjectSourceHealth; size?: number; archived: boolean; failedSame: boolean }> {
    let file: { size: number; mtimeMs: number } | undefined;
    try { file = await this.projectSourceFile(record); } catch { return { health: 'original-missing', archived: false, failedSame: false }; }
    const changed = record.size !== undefined && (record.size !== file.size || (record.mtimeMs !== undefined && Math.abs(record.mtimeMs - file.mtimeMs) > 1));
    const archived = Boolean(record.version) && await Promise.all(ARCHIVE_FILES.map(name => access(join(this.documentsCacheDir(), record.version!, name)).then(() => true, () => false))).then(all => all.every(Boolean));
    let health: ProjectSourceHealth = changed ? 'changed' : 'ok';
    if (!record.version) health = 'unread';
    else if (!changed && (!archived || record.extractor !== extractorVersionFor(record.kind))) health = 'needs-reread';
    const failedSame = health !== 'ok' && (record.state === 'failed' || record.state === 'unsupported') && record.failedSize === file.size
      && record.failedMtimeMs !== undefined && Math.abs(record.failedMtimeMs - file.mtimeMs) <= 1;
    return { health, size: file.size, archived, failedSame };
  }

  /** Accumulate chunks in registration order. Exclude source IDs exceeding DOC_LIMITS.projectChunks from search and inclusion. */
  private projectOverLimit(projectId: string): Set<string> {
    const over = new Set<string>();
    let total = 0;
    for (const record of this.store.readProjectSources(projectId)) {
      if (!record.version || !record.chunkCount) continue;
      if (total + record.chunkCount > DOC_LIMITS.projectChunks) over.add(record.id); else total += record.chunkCount;
    }
    return over;
  }

  private projectSourceViews(projectId: string): Promise<ProjectSourceView[]> {
    return projectSourceViews(this.projectSourceViewsDeps, projectId);
  }

  /** List sources and start background reads for possible changes, unread sources, and deleted extractions. */
  private async projectSourceList(projectId: string, kick: boolean): Promise<ProjectSourceList> {
    const items = await this.projectSourceViews(projectId);
    if (kick && !this.closing) {
      const records = new Map(this.store.readProjectSources(projectId).map(record => [record.id, record]));
      for (const item of items) {
        const record = records.get(item.id);
        if (record && (item.health === 'unread' || item.health === 'needs-reread' || item.health === 'changed')) void this.kickProjectRead(record);
      }
    }
    return { projectId, items, limit: PROJECT_SOURCE_LIMIT };
  }

  private async kickProjectRead(record: ProjectSourceRecord, force = false): Promise<void> {
    const key = `p:${record.projectId}:${record.id}`;
    if (this.projectKicks.has(key)) return;
    const live = this.docReads.get(key);
    if (live && !live.settled) return;
    this.projectKicks.add(key);
    try {
      const file = await this.projectSourceFile(record);
      if (this.closing || !this.projects.has(record.projectId) || !this.store.readProjectSources(record.projectId).some(item => item.id === record.id)) return;
      this.beginRead({ key, path: file.path, name: record.name, temporary: false, projectId: record.projectId, sourceId: record.id, size: file.size, mtimeMs: file.mtimeMs }, force);
      this.changed();
    } catch { /* The list reports missing or inaccessible originals as original-missing. */ }
    finally { this.projectKicks.delete(key); }
  }

  /** Save the latest version and summary after reading unless the source was removed meanwhile. Preserve prior versions on failure or cancellation. */
  private recordProjectRead(entry: DocRead, status: DocStatus): void {
    recordProjectRead(this.projectReadRecordDeps, entry, status);
  }

  /** Delete stored extractions only when no project source, read, or active request uses them. */
  private versionInUse(version: string): boolean {
    if (this.store.readProjectSources().some(record => record.version === version)) return true;
    if ([...this.docReads.values()].some(entry => entry.status.version === version && !entry.temporary)) return true;
    return [...this.sourceBundles.values()].some(bundle => bundle.refs.some(ref => ref.version === version && !ref.root));
  }

  /** Delete copy folders and unused extractions for removed or unregistered project sources. Log failures only in the app log and retry later. */
  private async dropSourceFiles(records: ProjectSourceRecord[], wholeProject?: string): Promise<void> {
    for (const record of records) this.docReads.delete(`p:${record.projectId}:${record.id}`);
    try {
      if (wholeProject) await rm(join(this.projectSourcesRoot(), wholeProject), { recursive: true, force: true });
      else for (const record of records) if (record.mode === 'copy') await rm(this.projectSourceFolder(record.projectId, record.id), { recursive: true, force: true });
      for (const record of records) {
        if (record.version && !this.versionInUse(record.version)) await this.documents.purge({ version: record.version });
      }
    } catch (error) { this.reportError(`프로젝트 자료의 파일을 지우지 못했어. ${message(error)}`); }
  }

  private async sourceChange(request: Extract<AppRequest, { kind: 'source-change' }>, remote: boolean): Promise<ProjectSourceList> {
    const project = this.projects.get(request.projectId);
    if (!project) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
    if (request.action === 'add') return this.projectSourceAdd.add(project, request.path, remote);
    const record = this.store.readProjectSources(project.id).find(item => item.id === request.sourceId);
    if (!record) throw new WireError(wire('wireRequests.service.sourceRecordMissing'), '프로젝트 자료를 찾을 수 없어. 목록을 새로 열어 줘.');
    if (request.action === 'reread') {
      this.projectKicks.delete(`p:${project.id}:${record.id}`);
      await this.kickProjectRead(record, true);
      return this.projectSourceList(project.id, false);
    }
    // Exclude removed sources starting next request. Keep included excerpts in request history and delete copies and extractions separately.
    this.store.removeProjectSource(project.id, record.id);
    this.changed();
    await this.dropSourceFiles([record]);
    return this.projectSourceList(project.id, false);
  }

  // ---- Opening evidence and viewing documents ----

  /** Find an attachment by ID in this session and its request ID if no longer pending. */
  private findAttachment(session: Session, attachmentId: string): { file: Attachment; turnId?: string } | undefined {
    for (const turn of session.turns) {
      const file = turn.attachments?.find(item => item.id === attachmentId);
      if (file) return { file, turnId: turn.id };
    }
    const pending = session.pendingAttachments?.find(item => item.id === attachmentId);
    return pending ? { file: pending } : undefined;
  }

  /** Resolve source, location, and excerpt for evidence ID s-c, searching this request then earlier ones in reverse order. */
  private findEvidence(session: Session, turn: Turn, s: number, c: number): { source: EvidenceSource; loc: DocLocView; excerpt?: string; excerptAt?: EvidenceCite['excerptAt']; definedIn: string; recordedIn: string } | undefined {
    const at = session.turns.findIndex(item => item.id === turn.id);
    const turns = session.turns.slice(0, at < 0 ? undefined : at + 1).reverse();
    let loc: DocLocView | undefined;
    let recordedIn = '';
    let excerpt: string | undefined;
    let excerptAt: EvidenceCite['excerptAt'];
    for (const item of turns) {
      const evidence = item.evidence;
      if (!evidence) continue;
      const cite = evidence.cited.find(entry => entry.s === s && entry.c === c);
      const placed = evidence.items.find(entry => entry.s === s && entry.c === c);
      if (!loc && (cite || placed)) { loc = cite?.loc ?? placed?.loc; recordedIn = item.id; }
      if (!excerpt && cite?.excerpt) { excerpt = cite.excerpt; excerptAt = cite.excerptAt; }
      if (loc && excerpt) break;
    }
    for (const item of turns) {
      const source = item.evidence?.sources.find(entry => entry.n === s);
      if (source && loc) return { source, loc, ...(excerpt ? { excerpt, ...(excerptAt ? { excerptAt } : {}) } : {}), definedIn: item.id, recordedIn };
    }
    return undefined;
  }

  private async evidenceOpen(request: Extract<AppRequest, { kind: 'source-view'; action: 'evidence' }>): Promise<EvidenceOpen> {
    const session = this.sessions.get(request.sessionId);
    if (!session) throw new WireError(wire('wireRequests.comments.sessionNotFound'), '대화를 찾을 수 없어.');
    const turn = session.turns.find(item => item.id === request.turnId);
    if (!turn?.evidence) throw new WireError(wire('wireRequests.service.evidenceNone'), '이 요청에는 근거 기록이 없어.');
    const found = this.findEvidence(session, turn, request.s, request.c);
    if (!found) throw new WireError(wire('wireRequests.service.evidenceNumberMissing'), '이 번호는 근거 기록에 없어.');
    const { source, loc, definedIn } = found;
    let excerpt = found.excerpt;
    const base = { s: request.s, c: request.c, name: source.name, kind: source.kind, origin: source.origin, loc, definedIn, sourceVersion: source.sourceVersion };
    // Fall back to stored chunks for missing excerpts. Leave empty if unavailable.
    const stored = async (): Promise<string | undefined> => {
      if (excerpt) return excerpt;
      try {
        const root = session.temporary ? await this.tempDocumentsDir(session.id) : undefined;
        const chunk = await this.documents.chunk({ version: source.version, ...(root ? { root } : {}) }, request.c);
        return chunk?.text.slice(0, EVIDENCE_LIMITS.excerpt).replace(/[\uD800-\uDBFF]$/, '') || undefined;
      } catch { return undefined; }
    };
    const withExcerpt = async <T extends object>(value: T): Promise<T & { excerpt?: string; excerptAt?: EvidenceCite['excerptAt'] }> => {
      excerpt = await stored();
      return excerpt ? { ...value, excerpt, ...(found.excerpt && found.excerptAt ? { excerptAt: found.excerptAt } : {}) } : value;
    };
    try {
      if (source.origin === 'project') {
        const record = this.store.readProjectSources(source.projectId!).find(item => item.id === source.sourceId);
        if (!record) return await withExcerpt({ ...base, match: false, reason: 'removed' as const, reasonText: '이 자료는 프로젝트에서 빠졌어.' });
        const file = await this.projectSourceFile(record).catch(() => null);
        if (!file) return await withExcerpt({ ...base, match: false, reason: 'missing' as const, reasonText: '자료 파일이 없어졌어.' });
        const target: DocTarget = { projectId: record.projectId, sourceId: record.id };
        if (await hashFile(file.path) === source.sourceVersion) return request.excerpt ? await withExcerpt({ ...base, match: true, target }) : { ...base, match: true, target };
        return await withExcerpt({ ...base, match: false, reason: 'changed' as const, reasonText: '이 근거를 뽑은 뒤 파일이 바뀌었어.', current: target });
      }
      const located = this.findAttachment(session, source.attachmentId!);
      if (!located) return await withExcerpt({ ...base, match: false, reason: 'removed' as const, reasonText: '이 첨부를 찾을 수 없어.' });
      const target: FileTarget = located.turnId ? { sessionId: session.id, turnId: located.turnId, attachmentId: located.file.id } : { sessionId: session.id, attachmentId: located.file.id };
      let sha: string | undefined;
      try { sha = (await this.filesFor(session.id).currentSha256(attachmentRoot(this.fileTargetDeps, session.id), session.id, located.file)).sha256; } catch { sha = undefined; }
      if (!sha) return await withExcerpt({ ...base, match: false, reason: 'missing' as const, reasonText: '첨부 파일이 없어졌거나 열 수 없어.' });
      if (sha === source.sourceVersion) return request.excerpt ? await withExcerpt({ ...base, match: true, target }) : { ...base, match: true, target };
      return await withExcerpt({ ...base, match: false, reason: 'changed' as const, reasonText: '이 근거를 뽑은 뒤 파일이 바뀌었어.', current: target });
    } catch (error) {
      return await withExcerpt({ ...base, match: false, reason: 'unavailable' as const, reasonText: `원본을 확인하지 못했어. ${message(error)}` });
    }
  }

  /** Resolve document targets with existing file boundary, real path, and link checks. Use IDs for project sources and standard file targets for attachments, results, and workspace files. */
  private async resolveDocTarget(target: DocTarget): Promise<{ path: string; name: string; sessionId?: string; temporary: boolean; owner: DocOwner; outside?: true }> {
    if ('projectId' in target) {
      const record = this.store.readProjectSources(target.projectId).find(item => item.id === target.sourceId);
      if (!record) throw new WireError(wire('wireRequests.service.sourceNotFound'), '프로젝트 자료를 찾을 수 없어.');
      const file = await this.projectSourceFile(record);
      return { path: file.path, name: record.name, temporary: false, owner: { projectId: record.projectId, sourceId: record.id } };
    }
    // Resolve documents in read-only view mode so view-only answer paths and inline images can open even for docx, tables, and large text.
    const { sessionId, file, root } = await resolvedTarget(this.fileTargetDeps, target, true);
    const info = await this.filesFor(sessionId).info(root ?? this.fileRoot(file), sessionId, file);
    const temporary = sessionId !== null && this.store.isTemporary(sessionId);
    return { path: info.path, name: info.name, ...(sessionId ? { sessionId } : {}), temporary, owner: { ...(sessionId ? { sessionId } : {}), ...(temporary ? { temporary: true } : {}) },
      ...(info.outside ? { outside: true as const } : {}) };
  }

  private async documentView(request: Extract<AppRequest, { kind: 'source-view'; action: 'document' }>, remote = false): Promise<DocumentView> {
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    const resolved = await this.resolveDocTarget(request.target);
    // Allow remote viewing of external documents only when the main process supplies an enabled remote setting. Log each opening.
    // Reject if the value is absent, including server paths that omit it.
    if (remote && resolved.outside) {
      const marked = request as { remoteOutsideOk?: unknown; byDevice?: unknown };
      if (marked.remoteOutsideOk !== true) throw new WireError(wire('wireWork.fileNote.outsideRemoteOff'), '원격에서 작업 폴더 밖 파일 보기가 꺼져 있어.');
    }
    const { name, path } = resolved;
    const view = request.view;
    try {
      if (view.kind === 'sheet') {
        const result = await this.documents.sheetWindow({ path, name, ...(view.sheet !== undefined ? { sheet: view.sheet } : {}), ...(view.row !== undefined ? { row: view.row } : {}),
          ...(view.col !== undefined ? { col: view.col } : {}), ...(view.rows !== undefined ? { rows: view.rows } : {}), ...(view.cols !== undefined ? { cols: view.cols } : {}),
          ...(request.expectSource ? { expectSource: request.expectSource } : {}) });
        return { kind: 'sheet', ok: result.ok, ...(result.reason ? { reason: result.reason } : {}), ...(result.reasonI18n ? { reasonI18n: result.reasonI18n } : {}), name, ...(result.sourceVersion ? { sourceVersion: result.sourceVersion } : {}),
          sheets: result.sheets, sheet: result.sheet, row: result.row, col: result.col, rowCount: result.rowCount, colCount: result.colCount, totalRows: result.totalRows, totalCols: result.totalCols,
          cells: result.cells, cut: result.cut };
      }
      if (view.kind === 'text') {
        const result = await this.documents.textAround({ path, line: view.line, ...(view.before !== undefined ? { before: view.before } : {}), ...(view.after !== undefined ? { after: view.after } : {}),
          ...(request.expectSource ? { expectSource: request.expectSource } : {}) });
        return { kind: 'text', ok: result.ok, ...(result.reason ? { reason: result.reason } : {}), ...(result.reasonI18n ? { reasonI18n: result.reasonI18n } : {}), name, ...(result.sourceVersion ? { sourceVersion: result.sourceVersion } : {}),
          totalLines: result.totalLines, from: result.from, to: result.to, target: result.target, text: result.text, truncated: result.truncated,
          ...(result.targetTruncated ? { targetTruncated: true } : {}) };
      }
      // Build docx previews from the stored extraction's location map. Read first if missing, reusing stored identical bytes.
      const tempDir = resolved.temporary && resolved.sessionId ? await this.tempDocumentsDir(resolved.sessionId) : undefined;
      const job = this.documents.read({ path, name, owner: resolved.owner, ...(tempDir ? { tempDir } : {}) });
      const status = await Promise.race([job.done, new Promise<DocStatus | undefined>(done => setTimeout(() => done(undefined), 60_000).unref())]);
      if (!status) return { kind: 'docx', ok: false, reason: '문서를 읽는 데 시간이 걸려 미리보기를 만들지 못했어. 잠시 뒤 다시 열어 줘.', reasonI18n: wire('wireWork.documents.preview.pending'), name, html: '', blocks: 0 };
      if (request.expectSource && status.sourceVersion && status.sourceVersion !== request.expectSource) return { kind: 'docx', ok: false, reason: 'changed', name, html: '', blocks: 0 };
      if (!status.ref) return { kind: 'docx', ok: false, reason: status.reason ?? '이 문서를 읽지 못했어.', ...(status.reason ? (status.reasonI18n ? { reasonI18n: status.reasonI18n } : {}) : { reasonI18n: wire('wireWork.documents.preview.unreadable') }), name, html: '', blocks: 0 };
      const preview = await this.documents.docxPreview(status.ref);
      return { kind: 'docx', ok: preview.ok, ...(preview.reason ? { reason: preview.reason } : {}), ...(preview.reasonI18n ? { reasonI18n: preview.reasonI18n } : {}), name, html: preview.html, blocks: preview.blocks };
    } catch (error) {
      const reason = message(error);
      const reasonI18n = wireOf(error);
      if (view.kind === 'sheet') return { kind: 'sheet', ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), name, sheets: [], sheet: '', row: 1, col: 1, rowCount: 0, colCount: 0, totalRows: 0, totalCols: 0, cells: [], cut: [] };
      if (view.kind === 'text') return { kind: 'text', ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), name, totalLines: 0, from: 0, to: 0, target: view.line, text: '', truncated: false };
      return { kind: 'docx', ok: false, reason, ...(reasonI18n ? { reasonI18n } : {}), name, html: '', blocks: 0 };
    }
  }

  private async sourceView(request: Extract<AppRequest, { kind: 'source-view' }>, remote = false): Promise<ProjectSourceList | EvidenceOpen | DocumentView> {
    if (request.action === 'list') {
      if (!this.projects.has(request.projectId)) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
      return this.projectSourceList(request.projectId, true);
    }
    if (request.action === 'evidence') return this.evidenceOpen(request);
    return this.documentView(request, remote);
  }

  // ---- Source preparation ----

  /**
   * Prepare sources after the pre-request checkpoint and before engine invocation. Log one progress line and wait up to 20 seconds total for ongoing reads,
   * honoring stop signals. Freeze text in sourceBundles and evidence in turn.evidence. Preparation errors must not fail the request.
   * Reuse the same bundle when resending after ThreadLost.
   */
  private async prepareSources(session: Session, turn: Turn, controller: AbortController): Promise<void> {
    if (this.sourceBundles.has(turn.id)) return;
    const index = session.turns.findIndex(item => item.id === turn.id);
    const prior = index < 0 ? session.turns.slice() : session.turns.slice(0, index);
    const sent = this.active.get(session.id)?.turnId === turn.id ? this.active.get(session.id)!.imageFit?.delivered : undefined;
    const requestFiles = (turn.attachments ?? []).filter(file => !sent?.has(file.id));
    const reattached = session.temporary ? (await priorAttachmentsFor(this.engineRunDeps(), session, turn).catch(() => [] as Attachment[])).filter(file => !sent?.has(file.id)) : [];
    const projectOn = Boolean(session.projectId && !session.sourcesOff && this.projects.has(session.projectId));
    const projectHas = projectOn && this.store.readProjectSources(session.projectId!).length > 0;
    if (!requestFiles.length && !reattached.length && !projectHas) return;
    const startedAt = new Date().toISOString();
    const list = turn.activity ??= [];
    const line: Activity = { id: `sources:${randomUUID().slice(0, 8)}`, kind: 'notice', status: 'running', title: SOURCES_TITLE, titleI18n: wire('wireWork.sources.preparing'), startedAt };
    if (list.length < ACTIVITY_LIMIT) list.push(line); else turn.activityDropped = (turn.activityDropped ?? 0) + 1;
    this.changed(session.id);
    const finishLine = (status: Activity['status'], detail?: string, detailI18n?: WireText) => {
      line.status = status; line.completedAt = new Date().toISOString();
      if (detail) line.detail = detail.slice(0, ACTIVITY_DETAIL_LIMITS.chars).replace(/[\uD800-\uDBFF]$/, '');
      if (detailI18n) line.detailI18n = detailI18n;
      this.changed(session.id);
    };
    try {
      const built = await this.buildSourceBundle(session, turn, prior, requestFiles, reattached, projectOn, controller, (this.chatRefContext(turn, session)?.length ?? 0) + 2);
      if (!built) { finishLine('declined', '중지해서 자료 준비를 멈췄어.', wire('wireDocs.summary.stopped')); return; }
      if (built.empty) {
        // No usable sources. Omit the progress entry.
        const at = list.indexOf(line);
        if (at >= 0) list.splice(at, 1); else turn.activityDropped = Math.max(0, (turn.activityDropped ?? 1) - 1);
        if (turn.evidence?.web) turn.evidence = { sources: [], items: [], cited: [], unknown: [], web: turn.evidence.web }; else delete turn.evidence;
        this.changed(session.id);
        return;
      }
      if (built.bundle) {
        this.sourceBundles.set(turn.id, built.bundle);
        for (const ref of built.bundle.refs) this.documents.pin(ref, turn.id);
      }
      // Write only document fields. Preserve turn.evidence.web.
      const keptWeb = turn.evidence?.web;
      const evidence = normalizeEvidence({ ...built.evidence, ...(keptWeb ? { web: keptWeb } : {}) }, new Set(prior.map(item => item.id)));
      if (evidence) turn.evidence = evidence; else delete turn.evidence;
      applySourceSummary(line, built, SOURCES_TITLE);
      finishLine('completed', built.summary);
    } catch (error) {
      if (error instanceof SourceAborted) { finishLine('declined', '중지해서 자료 준비를 멈췄어.', wire('wireDocs.summary.stopped')); return; }
      finishLine('failed', `자료를 준비하지 못해 첨부 경로만 보냈어. ${message(error)}`, wire('wireDocs.summary.failed', wireReason(error)));
    }
  }

  /**
   * Resolve session references (@[title](chat:id)) in request text and store excerpts in turn.chatRefs.
   * Skip existing excerpts on branch copies or resends. Consult only in-memory sessions. Never block the request.
   */
  private prepareChatRefs(session: Session, turn: Turn): void {
    if (turn.chatRefs) return;
    const targets: { title: string; id: string }[] = [];
    for (const ref of parseChatRefs(turn.prompt)) if (!targets.some(item => item.id === ref.id)) targets.push(ref);
    if (!targets.length) return;
    const T = engineText(ENGINE_TEXT.chatRefContext, this.languages.engineLanguageOf(session));
    const readAt = new Date().toISOString();
    const index = session.turns.findIndex(item => item.id === turn.id);
    const prior = index < 0 ? session.turns.slice() : session.turns.slice(0, index);
    // Reference allowance is min(8,000, available context). Deduct the header first and fill in reference order.
    let room = Math.min(CHAT_REF_BUDGET, sourceBudget(session, this.turnSlot(turn), prior).chars) - CHAT_REF_INTRO(T).length;
    const records: ChatRefRecord[] = [];
    let loadedCount = 0;
    let trimmedAny = false;
    targets.forEach((target, at) => {
      const base = { id: target.id, title: target.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), readAt };
      if (at >= CHAT_REF_LIMIT) { records.push({ ...base, missing: 'over-limit' }); return; }
      if (target.id === session.id) { records.push({ ...base, missing: 'self' }); return; }
      const other = this.sessions.get(target.id);
      if (!other) { records.push({ ...base, missing: 'not-found' }); return; }
      if (other.temporary) { records.push({ ...base, missing: 'temporary' }); return; }
      const title = (other.title || target.title).slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
      let excerpt = this.chatRefExcerpt(other, loadedCount + 1, title, this.languages.engineLanguageOf(session));
      let trimmed = false;
      const left = room - 2;
      if (excerpt.length > left) {
        // Truncate starting at this reference if needed. Omit it if even the heading and truncation notice exceed the remaining allowance.
        const head = excerpt.slice(0, excerpt.indexOf('\n') < 0 ? excerpt.length : excerpt.indexOf('\n'));
        if (left < head.length + 1 + T.trimmedNote.length) { records.push({ ...base, title, missing: 'no-room' }); return; }
        trimmed = true;
        excerpt = left >= head.length + T.trimmedNote.length + 40 ? `${excerpt.slice(0, left - T.trimmedNote.length - 1).replace(/[\uD800-\uDBFF]$/, '')}\n${T.trimmedNote}` : `${head}\n${T.trimmedNote}`;
      }
      room -= excerpt.length + 2;
      loadedCount += 1;
      trimmedAny ||= trimmed;
      records.push({ ...base, title, excerpt, chars: excerpt.length, ...(trimmed ? { trimmed: true as const } : {}) });
    });
    turn.chatRefs = records.slice(0, 10);
    // Log a progress notice and continue the request.
    const list = turn.activity ??= [];
    const notice = (title: string, detail?: string, titleI18n?: WireText) => {
      const line: Activity = { id: `chatref:${randomUUID().slice(0, 8)}`, kind: 'notice', status: 'completed', title, ...(titleI18n ? { titleI18n } : {}), ...(detail ? { detail: detail.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') } : {}), startedAt: readAt, completedAt: readAt };
      if (list.length < ACTIVITY_LIMIT) list.push(line); else turn.activityDropped = (turn.activityDropped ?? 0) + 1;
    };
    const loaded = records.filter(ref => !ref.missing);
    if (loaded.length) notice(`참조한 대화 ${loaded.length}개를 실었습니다`, loaded.map(ref => ref.title).join('\n'), wire('wireWork.chatRef.loaded', { n: loaded.length }));
    if (trimmedAny) notice('참조한 대화 일부만 실었습니다', undefined, wire('wireWork.chatRef.partial'));
    for (const ref of records) {
      if (ref.missing === 'over-limit') notice(`참조는 한 요청에 ${CHAT_REF_LIMIT}개까지 싣습니다: ${ref.title}`, undefined, wire('wireWork.chatRef.overLimit', { limit: CHAT_REF_LIMIT, title: ref.title }));
      else if (ref.missing === 'self') notice('이 대화 자신은 참조로 싣지 않았습니다', undefined, wire('wireWork.chatRef.self'));
      else if (ref.missing === 'no-room') notice(`문맥 여유가 없어 참조한 대화를 싣지 못했습니다: ${ref.title}`, undefined, wire('wireWork.chatRef.noRoom', { title: ref.title }));
      else if (ref.missing) notice(`참조한 대화를 찾지 못했습니다: ${ref.title}`, undefined, wire('wireWork.chatRef.notFound', { title: ref.title }));
    }
    this.changed(session.id);
  }

  /** Session excerpt up to 4,000 characters including title, engine, model, project, last activity, latest compaction summary, three recent requests, and last answer. */
  private chatRefExcerpt(other: Session, n: number, title: string, language: InstructionLanguage): string {
    const T = engineText(ENGINE_TEXT.chatRefContext, language);
    const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : text);
    const lastRun = [...other.turns].reverse().find(item => item.execution);
    const engine = lastRun?.execution?.engine ?? other.engine ?? 'codex';
    const project = other.projectId ? this.projects.get(other.projectId)?.name : undefined;
    const summary = [...(other.compactions ?? [])].reverse().find(item => item.summary?.trim())?.summary?.trim();
    const requests = other.turns.filter(item => item.prompt?.trim()).slice(-3).map(item => `- ${cut(asyncReplyDisplay(item.prompt).trim(), 300)}`);
    const reply = [...other.turns].reverse().find(item => item.reply?.trim())?.reply.trim();
    const lines = [T.head(n, title), T.engine(`${originLabel(engine, language)} ${other.model}`.trim()), ...(project ? [T.project(project)] : []), T.lastActive(other.updatedAt),
      ...(summary ? [`${T.summary}:`, cut(summary, 1500)] : []), ...(requests.length ? [`${T.requests}:`, ...requests] : []), ...(reply ? [`${T.reply}:`, cut(reply, 1500)] : [])];
    const text = lines.join('\n');
    return text.length > CHAT_REF_EACH ? `${text.slice(0, CHAT_REF_EACH - T.cut.length - 1).replace(/[\uD800-\uDBFF]$/, '')}\n${T.cut}` : text;
  }

  /** Build engine context excerpts from turn.chatRefs each time to preserve identical text on resend after conversation loss. */
  private chatRefContext(turn: Turn, session: Session): string | undefined {
    const excerpts = (turn.chatRefs ?? []).filter(ref => !ref.missing && ref.excerpt).map(ref => ref.excerpt!);
    return excerpts.length ? [CHAT_REF_INTRO(engineText(ENGINE_TEXT.chatRefContext, this.languages.engineLanguageOf(session))), ...excerpts].join('\n\n') : undefined;
  }

  /** Prepare sources. Return undefined on stop. Without sources the record may contain only skipped items and no bundle. */
  private buildSourceBundle(session: Session, turn: Turn, prior: Turn[], requestFiles: Attachment[], reattached: Attachment[], projectOn: boolean, controller: AbortController, reserve = 0):
    ReturnType<typeof buildSourceBundle> {
    return buildSourceBundle(this.sourceBundleDeps, session, turn, prior, requestFiles, reattached, projectOn, controller, reserve);
  }

  /** Unpin completed request bundles and discard cached data. */
  private releaseSourceBundle(turnId: string): void {
    this.memoryContext.forgetPin(turnId);
    this.sentContexts.forget(turnId);
    const bundle = this.sourceBundles.get(turnId);
    if (!bundle) return;
    for (const ref of bundle.refs) this.documents.unpin(ref, turnId);
    this.sourceBundles.delete(turnId);
  }

  // ---- Finalizing evidence ----

  /**
   * Build web evidence from the collector and answer URLs. Record searches and sources, extract answer URLs, evaluate against current and earlier session records, then trim storage.
   * Require a collector and at least one of collected data, HTTP(S) links in the answer, or nondefault policy (default enabled and unrestricted). Otherwise return undefined.
   */
  private webEvidenceOf(session: Session, turn: Turn, prior: Turn[], texts: string[]): WebEvidence | undefined {
    const collector = this.webCollectors.get(turn.id);
    if (!collector) return undefined;
    const policy = collector.policy;
    const urls: string[] = [];
    for (const text of texts) for (const url of extractAnswerUrls(text)) if (!urls.includes(url)) urls.push(url);
    const records = collectWebRecords([...collector.events.values()], policy);
    const custom = Boolean(policy?.off || policy?.sites?.length);
    if (!records.searches.length && !records.sources.length && !urls.length && !custom) return undefined;
    // Supply earlier web records oldest first. judgeCitations reads newest first.
    const earlier = prior.flatMap(item => (item.evidence?.web ? [{ turnId: item.id, web: item.evidence.web }] : []));
    const cited = judgeCitations(urls, { searches: records.searches, sources: records.sources, trimmed: records.trimmed || collector.overflow }, earlier, policy?.off ? undefined : policy?.sites);
    const engine = turn.execution?.engine ?? session.engine ?? 'codex';
    const control: WebSiteControl = this.engines[engine].capabilities.web?.sites ?? 'none';
    const web: WebEvidence = { policy: { ...(policy?.off ? { off: true as const } : policy?.sites?.length ? { sites: [...policy.sites] } : {}), control },
      searches: records.searches, sources: records.sources, cited };
    return fitWebEvidence(web);
  }

  /**
   * After all outcomes converge and before cloning for persistence, mark answer evidence IDs found in current or prior requests cited (400-character excerpt) and others unknown.
   * Never modify the received answer or throw. Evidence errors must not fail answers. Temporary sessions update only memory.
   */
  private async finalizeEvidence(session: Session, turn: Turn): Promise<void> {
    try {
      const bundle = this.sourceBundles.get(turn.id);
      const index = session.turns.findIndex(item => item.id === turn.id);
      const prior = index < 0 ? session.turns.slice() : session.turns.slice(0, index);
      // Check earlier answers turned into intermediate progress notes by follow-ups too. The UI already adds chips to intermediate text.
      const texts = [...(turn.activity ?? []).filter(item => item.kind === 'note').map(item => item.detail || item.title || ''), turn.reply];
      // Isolate web finalization errors from document evidence and write both judgments together below.
      let web: WebEvidence | undefined;
      try { web = this.webEvidenceOf(session, turn, prior, texts); } catch (error) { this.reportError(`웹 출처 기록을 정리하지 못했어. 답은 그대로 저장해. ${message(error)}`); }
      // Classify IDs even without current sources if the session has prior evidence. Leave unrelated sessions undecorated.
      // Skip document ID classification for web-only records with empty document sources.
      const hasPast = prior.some(item => item.evidence?.sources.length || item.evidence?.cited.length || item.evidence?.unknown.length || item.evidence?.skipped?.length);
      if (!turn.evidence && !hasPast && !web) return;
      const docs = Boolean(turn.evidence) || hasPast;
      const own = turn.evidence;
      const cited: EvidenceCite[] = [];
      const unknown: string[] = [];
      let dropped = 0;
      const root = docs && session.temporary ? await this.tempDocumentsDir(session.id).catch(() => undefined) : undefined;
      const seenCites = new Set<string>();
      const found = (docs ? texts.flatMap(text => uniqueCitations(text)) : []).filter(cite => { const id = `${cite.s}-${cite.c}`; if (seenCites.has(id)) return false; seenCites.add(id); return true; });
      // Use the answer sentence preceding each ID's first occurrence to select the excerpt window.
      const sentences = new Map<string, string>();
      for (const text of texts) for (const hit of findCitations(text)) { const id = `${hit.s}-${hit.c}`; if (!sentences.has(id)) sentences.set(id, sentenceBefore(text, hit.start)); }
      for (const cite of found) {
        const key = `${cite.s}-${cite.c}`;
        const here = own?.sources.find(source => source.n === cite.s);
        const placed = here ? own?.items.find(item => item.s === cite.s && item.c === cite.c) : undefined;
        if (here && placed) {
          if (cited.length >= EVIDENCE_LIMITS.cited) { dropped += 1; continue; }
          const chunkText = bundle?.excerpts.get(key);
          const picked = chunkText ? pickExcerpt(chunkText, sentences.get(key) ?? '', placed.loc) : undefined;
          cited.push({ s: cite.s, c: cite.c, loc: placed.loc, ...(picked?.excerpt ? { excerpt: picked.excerpt, ...(picked.excerptAt ? { excerptAt: picked.excerptAt } : {}) } : {}) });
          continue;
        }
        // If an omitted chunk's ID occurs earlier in the session, reference that earlier record. Identical sources share IDs.
        const prev = this.findEvidence(session, turn, cite.s, cite.c);
        if (!prev || prev.recordedIn === turn.id) { if (unknown.length < EVIDENCE_LIMITS.unknown) unknown.push(`S${cite.s}-${cite.c}`); continue; }
        if (cited.length >= EVIDENCE_LIMITS.cited) { dropped += 1; continue; }
        let excerpt = prev.excerpt;
        let excerptAt = prev.excerptAt;
        if (!excerpt) {
          const chunk = await Promise.race([this.documents.chunk({ version: prev.source.version, ...(root ? { root } : {}) }, cite.c).catch(() => null),
            new Promise<null>(done => setTimeout(() => done(null), 3000).unref())]);
          const picked = chunk?.text ? pickExcerpt(chunk.text, sentences.get(key) ?? '', prev.loc) : undefined;
          excerpt = picked?.excerpt || undefined;
          excerptAt = picked?.excerptAt;
        }
        cited.push({ s: cite.s, c: cite.c, loc: prev.loc, ...(excerpt ? { excerpt, ...(excerptAt ? { excerptAt } : {}) } : {}), turnId: prev.recordedIn });
      }
      const merged = { ...(own ?? { sources: [], items: [] }), cited, unknown, ...(dropped ? { citedDropped: dropped } : {}), ...(web ? { web } : {}) };
      const evidence = normalizeEvidence(merged, new Set(prior.map(item => item.id)));
      if (evidence) turn.evidence = evidence; else delete turn.evidence;
    } catch (error) {
      this.reportError(`근거 기록을 정리하지 못했어. 답은 그대로 저장해. ${message(error)}`);
    } finally {
      this.releaseSourceBundle(turn.id);
      this.webCollectors.delete(turn.id);
    }
  }

  /** Before deleting temporary storage, block and cancel this session's reads, confirm completion, then remove source storage, indexes, and previews. */
  private async endTemporaryDocuments(sessionId: string): Promise<void> {
    await this.documents.cancelOwner(sessionId, { block: true });
    const dir = join(this.tempArea.root, 'documents', sessionId);
    await this.documents.purge({ tempDir: dir });
    await rm(dir, { recursive: true, force: true });
  }

  /**
   * Resolve { projectId, sourceId } to storage. Copies must reside in project-sources/<project>/<source>/ and originals in the project folder.
   * Trust only the folder's real path as root. On open the file layer rechecks links, regular file status, and path replacement.
   */
  private async projectSourceTarget(value: object): Promise<{ sessionId: null; file: { path: string }; root: string }> {
    const target = value as { projectId?: unknown; sourceId?: unknown };
    if (typeof target.projectId !== 'string' || !identifier.test(target.projectId)
      || typeof target.sourceId !== 'string' || !identifier.test(target.sourceId)) throw new WireError(wire('wireRequests.service.sourceIdInvalid'), '프로젝트 자료 번호가 올바르지 않아.');
    const record = this.store.readProjectSources(target.projectId).find(item => item.id === target.sourceId);
    if (!record) throw new WireError(wire('wireRequests.service.sourceNotFound'), '프로젝트 자료를 찾을 수 없어.');
    const found = await this.projectSourceFile(record);
    // Trust only roots verified by projectSourceFile for copies (real app data location) and references (real registered project path).
    if (record.mode === 'copy') return { sessionId: null, file: { path: found.path }, root: dirname(found.path) };
    const project = this.projects.get(record.projectId);
    if (!project) throw new WireError(wire('wireRequests.skills.projectNotFound'), '프로젝트를 찾을 수 없어.');
    return { sessionId: null, file: { path: found.path }, root: await realpath(this.checkedProject(project.path)).catch(() => { throw new WireError(wire('wireRequests.service.projectFolderOpen'), '프로젝트 폴더를 열 수 없어.'); }) };
  }

  /** File previews and information with targets resolved in src/backend/file-targets.ts. */
  async previewFile(value: unknown): Promise<FilePreview> { return previewFileOf(this.fileTargetDeps, value); }

  async fileInfo(value: unknown): Promise<FileInfo> { return fileInfoOf(this.fileTargetDeps, value); }

  /** Verify file browser thumbnail originals (src/backend/file-targets.ts). */
  async thumbnailSource(value: unknown, imageBytes = false): Promise<ThumbnailSource> { return thumbnailSourceOf(this.fileTargetDeps, value, imageBytes); }

  /**
   * Find the session directory or the chosen new chat directory only under the workspace root for workspace browsing.
   * Listing and automatic refresh watchers share checks.
   */
  workspaceFolder(scope: unknown): string {
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    const value = scope && typeof scope === 'object' ? scope as { sessionId?: unknown; projectPath?: unknown } : {};
    if (typeof value.sessionId === 'string') {
      if (!identifier.test(value.sessionId)) throw new WireError(wire('wireRequests.service.sessionIdInvalid'), '대화 번호가 올바르지 않아.');
      const session = this.sessions.get(value.sessionId);
      if (!session) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
      return this.checkedProject(session.projectPath);
    }
    if (typeof value.projectPath === 'string' && isAbsolute(value.projectPath) && value.projectPath.length <= 32768) {
      return this.checkedProject(value.projectPath);
    }
    throw new WireError(wire('wireRequests.service.folderLookupCheck'), '찾을 작업 폴더를 확인해 줘.');
  }

  async listWorkspaceFiles(scope: unknown, query: unknown): Promise<WorkspaceListing> {
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    if (typeof query !== 'string' || query.length > SEARCH_NAME_MAX) refuseSearchName();
    return listWorkspace(this.workspaceFolder(scope), query);
  }

  /** Collect session attachments and results for the all-files view. Verify they are inside the workspace root or app-managed copies. */
  async listSessionFiles(sessionId: unknown, filterValue: unknown, from = 0): Promise<SessionFileList> {
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    const filter = sessionFileFilter(filterValue);
    let sessions: Session[] = [];
    // Regardless of scope, show only copies unused by every session in the unused files view.
    if (filter.forRestart && (typeof sessionId !== 'string' || filter.unused)) throw new WireError(wire('wireRequests.service.restartLookupOneSession'), '새로 시작 조회는 대화 하나에서만 쓸 수 있어.');
    if (filter.unused) sessions = [];
    else if (sessionId === null || sessionId === undefined) sessions = [...this.sessions.values()].filter(session => !session.temporary);
    else {
      if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new WireError(wire('wireRequests.service.sessionIdInvalid'), '대화 번호가 올바르지 않아.');
      const session = this.sessions.get(sessionId);
      // Return an empty list if the pinned session was deleted.
      if (!session && (this.store.wasRemoved(sessionId) || this.kept.has(sessionId))) return { items: [], total: 0, broken: 0, deleted: true };
      if (!session) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
      sessions = [session];
    }
    const listed = filter.unused ? await this.unusedFileItems() : sessions.flatMap(session => this.sessionFileItems(session, sessionId === null || sessionId === undefined));
    // Fingerprint records before filtering. On a match with the UI's previous fingerprint report unchanged without disk checks.
    // Include change to detect classifications added after request completion.
    // Include event sequence, request state, and completion time to detect repeat edits even when path records stay identical.
    const events = filter.unused ? '' : sessions.map(session => [session.id, this.fileEventSeq.get(session.id) ?? 0,
      ...session.turns.map(turn => `${turn.id}:${turn.status}:${turn.completedAt ?? ''}`)].join('\u0003')).join('\n');
    const stamp = filter.unused ? undefined : createHash('sha1')
      .update(listed.map(item => [item.key ?? '', item.resultSource ?? '', item.via ?? '', item.change ?? ''].join('\u0002')).join('\n'))
      .update('\u0004').update(events).digest('hex').slice(0, 16);
    // Include the latest request only for single-session queries. IDs, states, and completion times in the fingerprint already detect new and updated requests.
    const lastSession = !filter.unused && typeof sessionId === 'string' ? sessions[0] : undefined;
    const lastEntry = lastSession?.turns[lastSession.turns.length - 1];
    const lastTurn = lastSession && lastEntry
      ? { lastTurn: { id: lastEntry.id, index: lastSession.turns.length, status: lastEntry.status, createdAt: lastEntry.createdAt, prompt: asyncReplyDisplay(lastEntry.prompt).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') } }
      : {};
    if (stamp && filter.since === stamp) return { items: [], total: 0, broken: 0, unchanged: true, stamp, listed: listed.length, at: new Date().toISOString(), ...lastTurn };
    // Filter before limiting to the latest 1,000 so older files remain searchable across the full scope.
    const items = listed.filter(item => (!filter.source || (filter.source === 'changed' ? item.change !== undefined : item.kind === filter.source))
      && (!filter.kind || fileKind(item.name) === filter.kind) && (matchesFileName(item.name, filter.query) || matchesFileName(item.path, filter.query)));
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const root = this.workspace.path;
    // Inspect all filtered items to count and hide inaccessible files before limiting to 1,000.
    await checkSessionFileItems(items, { root, forRestart: filter.forRestart, dataDir: this.store.directory, outsideProject: path => this.outsideProject(path) });
    const broken = items.reduce((count, item) => count + (item.available ? 0 : 1), 0);
    const visible = filter.hideBroken ? items.filter(item => item.available) : items;
    const size = filter.unused ? { size: visible.reduce((sum, item) => sum + (item.size ?? 0), 0) } : {};
    const shown = visible.slice(from, from + 1000);
    if (!filter.unused) await placeFileItems(shown, sessions.map(session => ({ id: session.id, projectPath: session.projectPath })));
    return { items: shown, total: visible.length, broken, ...size, ...(stamp ? { stamp } : {}), listed: listed.length, at: new Date().toISOString(), ...lastTurn };
  }

  /**
   * Session attachments and results share counting rules between file listings and per-session scope menu counts.
   * Include follow-up attachments, queued attachments, and generated images. Assign each item a stable key.
   */
  private sessionFileItems(session: Session, hideCopies = false): SessionFileItem[] {
    const items: SessionFileItem[] = [];
    const base = { sessionId: session.id, sessionTitle: session.title };
    // Result and generated image paths for sessions continued on another device belong there. Never resolve them locally.
    for (const [at, turn] of session.turns.entries()) {
      // In global scope skip copied requests whose originals remain to prevent duplicate files.
      if (hideCopies && this.copyKept(turn)) continue;
      const prompt = asyncReplyDisplay(turn.prompt).slice(0, 300).replace(/[\uD800-\uDBFF]$/, '');
      // Add request ID, status, and time only to request items. Omit for queued requests and pending attachments.
      const from = items.length;
      const turnIndex = at + 1;
      const stampTurn = () => { for (const item of items.slice(from)) { item.turnIndex = turnIndex; item.turnStatus = turn.status; item.turnAt = turn.createdAt; } };
      for (const file of turn.attachments ?? []) items.push({ ...base, turnId: turn.id, kind: 'attachment', attachmentId: file.id, name: file.name,
        path: file.path, mode: file.mode, size: file.size, createdAt: turn.createdAt, available: false, prompt });
      for (const steer of turn.steers ?? []) for (const file of steer.attachments ?? []) items.push({ ...base, turnId: turn.id, kind: 'attachment', via: 'steer',
        steerId: steer.id, attachmentId: file.id, name: file.name, path: file.path, mode: file.mode, size: file.size, createdAt: steer.createdAt, available: false, prompt });
      // Prefer checkpoint file lists over request change summaries. Classify only creations and edits.
      const changed: Array<{ path: string; kind: string }> = turn.checkpoint?.files ?? turn.changes ?? [];
      const results: SessionFileItem[] = [];
      for (const file of turn.resultFiles ?? []) {
        const kind = changed.find(change => change.path === file.path)?.kind;
        const item: SessionFileItem = { ...base, turnId: turn.id, kind: 'result', name: basename(file.path), path: file.path,
          resultSource: file.source, size: null, createdAt: turn.completedAt || turn.createdAt, available: false, prompt };
        if (kind === 'added' || kind === 'modified') item.change = kind;
        results.push(item);
      }
      // Include files detected only by checkpoints (e.g. shell edits) to match the result card's changed files. Exclude deletions.
      for (const file of turn.checkpoint?.files ?? []) {
        if (file.kind === 'deleted' || results.some(item => item.path === file.path)) continue;
        results.push({ ...base, turnId: turn.id, kind: 'result', name: basename(file.path), path: file.path, resultSource: 'changed',
          change: file.kind, size: null, createdAt: turn.completedAt || turn.createdAt, available: false, prompt });
      }
      // If a generated image also appears in the same request's results, keep one entry classified as a generated image.
      for (const image of turn.generated ?? []) {
        const same = results.find(item => item.path === image.path);
        if (same) same.via = 'generated';
        else results.push({ ...base, turnId: turn.id, kind: 'result', via: 'generated', name: basename(image.path), path: image.path,
          size: null, createdAt: image.at, available: false });
      }
      items.push(...results);
      stampTurn();
    }
    for (const queued of session.queue ?? []) for (const file of queued.attachments ?? []) items.push({ ...base, kind: 'attachment', via: 'queue',
      queueId: queued.id, attachmentId: file.id, name: file.name, path: file.path, mode: file.mode, size: file.size, createdAt: queued.createdAt, available: false });
    for (const file of session.pendingAttachments ?? []) items.push({ ...base, kind: 'attachment', via: 'pending', attachmentId: file.id, name: file.name,
      path: file.path, mode: file.mode, size: file.size, createdAt: file.createdAt, available: false });
    for (const item of items) item.key = fileItemKey(item.sessionId, item.turnId ?? '', item.via ?? item.kind, item.steerId ?? item.queueId ?? '', item.attachmentId ?? item.path);
    return items;
  }

  /** Attachment copies retained from deleted sessions without titles or request text. */
  private keptFileItems(): SessionFileItem[] {
    return [...this.kept].flatMap(([sessionId, kept]) => kept.files.map(file => ({ sessionId, sessionTitle: '', kind: 'attachment' as const,
      attachmentId: file.id, name: file.name, path: file.path, mode: file.mode, size: file.size, createdAt: file.createdAt, available: false,
      key: fileItemKey('unused', sessionId, file.id, '') })));
  }

  /**
   * Collect copy locations for request, queued, and pending attachments. With withKept include retained deleted session copies
   * to cover all recorded copies.
   */
  private copyKeys(withKept: boolean): Set<string> {
    const keys = new Set<string>();
    const add = (sessionId: string, list: Attachment[] | undefined) => {
      for (const file of list ?? []) if (file.mode === 'copy') keys.add(copyKey(sessionId, file.id));
    };
    for (const session of this.sessions.values()) {
      for (const turn of session.turns) {
        add(session.id, turn.attachments);
        for (const steer of turn.steers ?? []) add(session.id, steer.attachments);
      }
      for (const item of session.queue ?? []) add(session.id, item.attachments);
      add(session.id, session.pendingAttachments);
      add(session.id, session.excludedScenes);
    }
    if (withKept) for (const [sessionId, kept] of this.kept) add(sessionId, kept.files);
    return keys;
  }

  /**
   * Unused files include retained deleted session copies and unrecorded copies.
   * Exclude folders preparing attachments and unrecorded copies during production Lair imports because records may still be pending.
   */
  private async unusedFileItems(): Promise<SessionFileItem[]> {
    const items = this.keptFileItems();
    if (this.importing) return items;
    const recorded = this.copyKeys(true);
    const loose = await this.files.scanCopies((sessionId, attachmentId) =>
      this.preparing.has(sessionId) || recorded.has(copyKey(sessionId, attachmentId)));
    return items.concat(loose.map(copy => ({ sessionId: copy.sessionId, sessionTitle: '', kind: 'attachment' as const, attachmentId: copy.attachmentId,
      name: copy.name, path: copy.path, mode: 'copy' as const, size: copy.size, createdAt: copy.modifiedAt, available: false, loose: true,
      key: fileItemKey('unused', copy.sessionId, copy.attachmentId, 'loose') })));
  }

  /**
   * Recheck session usage at deletion time for selected unused copies. Report results per file.
   * Remove only deleted portions from retained session records. Drop empty rows.
   */
  async removeUnusedFiles(value: unknown): Promise<UnusedCleanup> {
    if (this.closing) throw new WireError(wire('wireWork.share.closing'));
    if (this.storage.error) throw new WireError(wire('wireWork.unused.storageFailed', { detail: this.storage.error, ...{ detailEn: this.storage.errorEn } }));
    if (this.backingUp) throw new WireError(wire('wireWork.unused.backingUp'));
    if (this.importing) throw new WireError(wire('wireWork.unused.importing'));
    if (this.exporting) throw new WireError(wire('wireWork.unused.exporting'));
    if (this.cleaning) throw new WireError(wire('wireWork.save.cleaningLocked'));
    const targets = unusedTargets(value);
    const used = this.copyKeys(false);
    // Disable session undo after removing even one recently deleted session copy because restoring would leave missing attachments.
    // undoDelete blocks restoration throughout cleanup so sessions cannot reappear during deletion.
    const slot = this.undoable;
    let slotTouched = false;
    this.cleaning = true;
    const result: UnusedCleanup = { removed: 0, failed: [] };
    const gone = new Map<string, Set<string>>();
    try {
      for (const target of targets) {
        const keptFiles = [...this.kept].find(([sessionId]) => sessionId.toLowerCase() === target.sessionId.toLowerCase());
        const record = keptFiles?.[1].files.find(file => file.id.toLowerCase() === target.attachmentId.toLowerCase());
        const name = record?.name ?? target.name;
        if (used.has(copyKey(target.sessionId, target.attachmentId))) { result.failed.push(unusedFailure(name, new WireError(wire('wireWork.unused.inUse')))); continue; }
        if ([...this.preparing].some(id => id.toLowerCase() === target.sessionId.toLowerCase())) {
          result.failed.push(unusedFailure(name, new WireError(wire('wireWork.unused.preparing'))));
          continue;
        }
        const live = [...this.sessions.keys()].some(id => id.toLowerCase() === target.sessionId.toLowerCase());
        try {
          // For missing retained copies remove only the record. Never count already absent unrecorded copies as deleted.
          if (await this.files.removeCopy(target.sessionId, target.attachmentId, name, !live) === 'missing' && !record) {
            result.failed.push(unusedFailure(name, new WireError(wire('wireWork.unused.missing'))));
            continue;
          }
          result.removed++;
          if (slot && target.sessionId.toLowerCase() === slot.session.id.toLowerCase()) slotTouched = true;
          if (keptFiles && record) {
            const ids = gone.get(keptFiles[0]) ?? new Set<string>();
            ids.add(record.id.toLowerCase());
            gone.set(keptFiles[0], ids);
          }
        } catch (error) { result.failed.push(unusedFailure(name, error)); }
      }
    } finally {
      this.cleaning = false;
      if (slotTouched && this.undoable === slot) {
        this.undoable = null;
        this.undoLost = slot!.session.id;
      }
      if (gone.size) {
        const changes = [...gone].map(([sessionId, ids]) => {
          const current = this.kept.get(sessionId);
          const files = (current?.files ?? []).filter(file => !ids.has(file.id.toLowerCase()));
          return { sessionId, kept: current && files.length ? { ...current, files } : null };
        });
        // Files are already deleted. If reconciliation fails the next listing shows missing files. Deleting again removes only records.
        this.store.updateKept(changes);
        for (const change of changes) {
          if (change.kept) this.kept.set(change.sessionId, change.kept);
          else this.kept.delete(change.sessionId);
        }
      }
    }
    return result;
  }

  /** List only sessions with files in the scope menu, most recent file first. Skip disk access. */
  listFileSessions(): SessionFileCount[] {
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    const rows: SessionFileCount[] = [];
    for (const session of this.sessions.values()) {
      if (session.temporary) continue;
      const items = this.sessionFileItems(session);
      if (!items.length) continue;
      const lastAt = items.reduce((latest, item) => item.createdAt > latest ? item.createdAt : latest, '');
      rows.push({ sessionId: session.id, title: session.title, count: items.length, lastAt });
    }
    return rows.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  /** App menu history backup. Accept only destinations selected through the desktop OS folder picker. */
  async backupRecords(destination: unknown, onFolder?: (folder: string) => void): Promise<RecordsBackup> {
    if (this.closing) throw new WireError(wire('wireRequests.service.backupAppClosing'), '앱 종료를 준비하고 있어. 백업을 시작하지 않았어.');
    if (this.backingUp) throw new WireError(wire('wireRequests.service.backupInProgress'), '진행 중인 기록 백업이 끝난 뒤 다시 시도해 줘.');
    if (typeof destination !== 'string') throw new WireError(wire('wireRequests.service.backupFolderPick'), '백업을 저장할 폴더를 다시 골라 줘.');
    this.backingUp = true;
    const job = new BackupJob();
    job.onFolder = onFolder;
    const run = createRecordsBackup(this.store, destination, undefined, job);
    const entry = { done: run.then(() => undefined, () => undefined), job };
    this.backupRun = entry;
    try { return await run; }
    finally {
      // Late completion of a backup released at deadline must not alter state after close.
      if (!job.retired) { this.backingUp = false; if (this.backupRun === entry) this.backupRun = null; }
    }
  }

  /** Attach workspace browser selections by original reference. Accept only files inside this session's directory. */
  async attachWorkspaceFiles(sessionId: unknown, paths: unknown): Promise<Snapshot> {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || !Array.isArray(paths) || !paths.length || paths.length > ATTACHMENTS_PER_REQUEST
      || !paths.every(path => typeof path === 'string' && isAbsolute(path) && path.length <= PATH_MAX)) {
      throw new WireError(wire('wireExtra.session.attachWorkspacePick', { limit: ATTACHMENTS_PER_REQUEST }), `첨부할 작업 폴더 파일을 확인해 줘. ${ATTACH_LIMIT_TEXT}`);
    }
    const session = this.sessions.get(sessionId);
    if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
    const folder = this.checkedProject(session.projectPath);
    if (!paths.every(path => within(folder, path))) throw new WireError(wire('wireRequests.service.attachInsideFolderOnly'), '이 대화의 작업 폴더 안 파일만 파일함에서 첨부할 수 있어.');
    return this.importFiles(sessionId, paths);
  }

  /**
   * For appAction attachments return only newly attached items without building a full Snapshot.
   * run is importFiles, importImage, importText, or attachWorkspaceFiles.
   */
  async attachedForAppAction(sessionId: unknown, run: () => Promise<Snapshot>): Promise<{ ok: true; sessionId: string; attachments: Array<{ id: string; name: string; size: number; mode: Attachment['mode'] }> }> {
    const id = typeof sessionId === 'string' ? sessionId : '';
    const before = new Set((this.sessions.get(id)?.pendingAttachments ?? []).map(item => item.id));
    await aiCallScope.run(true, () => leanScope.run(run));
    const attachments = (this.sessions.get(id)?.pendingAttachments ?? []).filter(item => !before.has(item.id))
      .map(item => ({ id: item.id, name: item.name, size: item.size, mode: item.mode }));
    return { ok: true, sessionId: id, attachments };
  }

  // ---- Import production Lair history ----

  /** List production Lair session files by name in the selected directory. Read originals only and exclude dotfiles, links, and oversized files. */
  private async lairFiles(folder: unknown): Promise<{ root: string; files: Array<{ file: string; size: number }>; skipped: Array<{ file: string; reason: string; reasonI18n?: WireText }> }> {
    if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0') || folder.length > PATH_MAX) throw new WireError(wire('wireExtra.import.pickFolder'), '가져올 폴더를 다시 골라 줘.');
    const root = await realpath(folder);
    const files: Array<{ file: string; size: number }> = [];
    const skipped: Array<{ file: string; reason: string; reasonI18n?: WireText }> = [];
    for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      if (!entry.isFile()) { skipped.push({ file: entry.name, reason: '일반 파일이 아님', reasonI18n: wire('wireExtra.import.notFile') }); continue; }
      const info = await lstat(join(root, entry.name));
      if (info.size > 300 * 1024 * 1024) { skipped.push({ file: entry.name, reason: '300MB를 넘음', reasonI18n: wire('wireExtra.import.tooBig') }); continue; }
      files.push({ file: entry.name, size: info.size });
    }
    if (!files.length && !skipped.length) throw new WireError(wire('wireExtra.import.noJson'), '고른 폴더에 운영 Lair 대화 파일(.json)이 없어.');
    return { root, files, skipped };
  }

  private importedLairIds(): Set<string> {
    return new Set([...this.sessions.values()].map(session => session.importedFrom?.source === 'lair' ? session.importedFrom.id : '').filter(Boolean));
  }

  /**
   * Read session-folders.json and session-favorites.json beside the session directory.
   * Number folders in production order and normalize names to current rules. Return an empty list if missing or unreadable.
   */
  private async lairOrganization(root: string): Promise<LairOrganization> {
    const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const read = async (name: string): Promise<Record<string, unknown>> => {
      try {
        const file = join(dirname(root), name);
        if ((await stat(file)).size > 20 * 1024 * 1024) return {};
        return record(JSON.parse(await readFile(file, 'utf8')));
      } catch { return {}; }
    };
    const [saved, favorites] = await Promise.all([read('session-folders.json'), read('session-favorites.json')]);
    const order = (folder: Record<string, unknown>) => typeof folder.order === 'number' && Number.isFinite(folder.order) ? folder.order : Number.MAX_SAFE_INTEGER;
    const folders = new Map<string, { name: string; rank: number }>();
    Object.values(record(saved.folders)).map(record).filter(folder => typeof folder.id === 'string' && typeof folder.name === 'string')
      .sort((a, b) => order(a) - order(b)).forEach((folder, rank) => {
        const name = importedFolderName(folder.name as string);
        if (name) folders.set(folder.id as string, { name, rank });
      });
    const membership = new Map<string, string>();
    for (const [sessionId, folderId] of Object.entries(record(saved.membership))) {
      if (typeof folderId === 'string' && folders.has(folderId)) membership.set(sessionId, folderId);
    }
    return { folders, membership, favorites: new Set(Object.entries(favorites).filter(([, at]) => Boolean(at)).map(([id]) => id)) };
  }

  /** Match existing folders case-insensitively because the new app forbids duplicate folder names. */
  private folderNamed(name: string): SessionFolder | undefined {
    return [...this.folders.values()].find(folder => folder.name.toLowerCase() === name.toLowerCase());
  }

  /** Find attachment files in data/uploads or uploads under the selection, otherwise use the selection itself. No directory without a selection. */
  private async lairUploads(value: unknown): Promise<string | null> {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0') || value.length > PATH_MAX) throw new WireError(wire('wireExtra.import.pickUploads'), '첨부를 찾을 폴더를 다시 골라 줘.');
    const root = await realpath(value);
    for (const candidate of [join(root, 'data', 'uploads'), join(root, 'uploads'), root]) {
      try { if ((await lstat(candidate)).isDirectory()) return await realpath(candidate); } catch { /* Try the next candidate. */ }
    }
    throw new WireError(wire('wireExtra.import.uploadsUnreadable'), '고른 첨부 폴더를 열 수 없어.');
  }

  /** Preview import and skip counts. Convert new sessions to count folders, favorites, and attachments. */
  async inspectLairImport(folder: unknown, uploadsValue?: unknown): Promise<LairImportPreview> {
    // Inform users before confirmation that imported sessions use the workspace.
    if (!this.workspace.path) throw new WireError(wire('wireExtra.import.needWorkspace'), '가져온 대화를 둘 작업 폴더를 먼저 정해 줘(첫 화면의 작업 폴더).');
    const { root, files, skipped } = await this.lairFiles(folder);
    const uploads = await this.lairUploads(uploadsValue);
    const organization = await this.lairOrganization(root);
    const imported = this.importedLairIds();
    const unreadable = [...skipped];
    const now = new Date().toISOString();
    const used = new Set<string>();
    let conversations = 0;
    let messages = 0;
    let fresh = 0;
    let removed = 0;
    let filed = 0;
    let favorites = 0;
    let total = 0;
    let found = 0;
    for (const { file } of files) {
      try {
        const raw = JSON.parse(await readFile(join(root, file), 'utf8')) as { id?: unknown; messages?: unknown };
        if (typeof raw?.id !== 'string' || !Array.isArray(raw.messages)) throw new WireError(wire('wireExtra.import.badShape'), '대화 파일 모양이 아님');
        // Count deleted imports separately and exclude them from new imports.
        const isRemoved = !imported.has(raw.id) && this.removedImports.has(raw.id);
        const isFresh = !imported.has(raw.id) && !isRemoved;
        const attachments = isFresh ? convertLairSession(raw, { projectPath: this.workspace.path, now, language: this.newChatLanguage() }).attachments : [];
        conversations++;
        messages += raw.messages.length;
        if (isRemoved) removed++;
        if (!isFresh) continue;
        fresh++;
        const folderId = organization.membership.get(raw.id);
        if (folderId) { filed++; used.add(folderId); }
        if (organization.favorites.has(raw.id)) favorites++;
        total += attachments.length;
        if (uploads) found += (await lairAttachmentPlan(attachments, uploads, this.newChatLanguage())).filter(item => item.path).length;
      } catch (error) { unreadable.push({ file, reason: message(error).slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), reasonI18n: wireOf(error) }); }
    }
    const created: string[] = [];
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const { name } of [...used].map(id => organization.folders.get(id)!).sort((a, b) => a.rank - b.rank)) {
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      // Show the actual destination folder names for merges, matching the results dialog.
      const existing = this.folderNamed(name);
      if (existing) merged.push(existing.name);
      else created.push(name);
    }
    return { folder: root, files: files.length, conversations, messages, fresh, already: conversations - fresh - removed, removed, unreadable,
      folders: { created, merged, filed }, favorites, attachments: { total, found: uploads ? found : null, uploads } };
  }

  /**
   * Import production Lair sessions as new sessions. Read originals only and skip prior imports. Match existing folder names or use
   * the production import folder for unfiled sessions. Transfer favorites and copy attachment files if a directory was selected.
   * Collect and report failures per file while continuing remaining imports. Never silently drop failures.
   */
  async importLair(folder: unknown, uploadsValue?: unknown): Promise<LairImportResult> {
    if (this.closing || this.importing) throw new WireError(wire('wireExtra.import.busy'), '진행 중인 가져오기나 앱 종료가 끝난 뒤 다시 시도해 줘.');
    if (this.storage.error) throw new WireError(wire('wireExtra.import.storageError', { error: this.storage.error, ...{ errorEn: this.storage.errorEn } }), `저장이 완료되지 않아 가져오지 않았어. ${this.storage.error}`);
    if (!this.workspace.path) throw new WireError(wire('wireExtra.import.needWorkspace'), '가져온 대화를 둘 작업 폴더를 먼저 정해 줘(첫 화면의 작업 폴더).');
    this.importing = true;
    try {
      const projectPath = this.checkedProject(this.workspace.path);
      const { root, files, skipped } = await this.lairFiles(folder);
      const uploads = await this.lairUploads(uploadsValue);
      const organization = await this.lairOrganization(root);
      const folderName = /* i18n-keep: Fixed folder identifier across locales */ '운영 Lair에서 가져옴'; // Keep the name stable so locale changes cannot break folder lookup.
      const created: string[] = [];
      const merged: string[] = [];
      const base = Date.now();
      // Merge matching folders or stagger creation times to preserve production order. Place the fallback import folder last.
      // Import creates no physical directories and leaves linked paths unchanged on name matches.
      const folderFor = (origin: string): { folder: SessionFolder; filed: boolean } => {
        const operating = organization.folders.get(organization.membership.get(origin) ?? '');
        const name = operating?.name ?? folderName;
        const existing = this.folderNamed(name);
        if (existing) {
          if (operating && !created.includes(existing.name) && !merged.includes(existing.name)) merged.push(existing.name);
          return { folder: existing, filed: Boolean(operating) };
        }
        const made: SessionFolder = { id: randomUUID(), name, createdAt: new Date(base + (operating?.rank ?? organization.folders.size) + 1).toISOString() };
        this.store.saveFolder(made);
        this.folders.set(made.id, made);
        if (operating) created.push(name);
        return { folder: made, filed: Boolean(operating) };
      };
      const imported = this.importedLairIds();
      const result: LairImportResult = { imported: 0, turns: 0, skipped: 0, removed: 0, failed: [...skipped], folderName, folders: { created, merged, filed: 0 }, favorites: 0,
        attachmentCopies: 0, attachmentNotes: 0, toolEvents: 0, steers: 0, hiddenInputs: 0, notices: 0 };
      for await (const { file, item } of prepareLairImport(root, files, {
        projectPath, uploads, imported, removed: this.removedImports,
        language: () => this.newChatLanguage(), copy: this.files.importLairCopies.bind(this.files),
      })) {
        let discard: (() => Promise<void>) | undefined;
        try {
          if (item.status === 'rejected') throw item.reason;
          if (typeof item.value === 'string') { result[item.value]++; continue; }
          const { converted, plan, sources, copies } = item.value;
          discard = copies?.discard;
          const session = converted.session;
          const origin = session.importedFrom!.id;
          const outcomes: Array<Attachment | string | undefined> = plan.map(item => item.reason);
          sources.forEach((source, position) => { outcomes[source.index] = copies!.results[position]; });
          finishLairAttachments(converted.attachments, outcomes, Boolean(uploads), this.newChatLanguage());
          const target = folderFor(origin);
          session.folderId = target.folder.id;
          if (organization.favorites.has(origin)) session.pinned = true;
          this.store.save(session, 'import');
          discard = undefined;
          this.sessions.set(session.id, session);
          imported.add(origin);
          const copied = outcomes.filter(outcome => outcome && typeof outcome === 'object').length;
          result.imported++;
          result.turns += session.turns.length;
          if (target.filed) result.folders.filed++;
          if (session.pinned) result.favorites++;
          result.attachmentCopies += copied;
          result.attachmentNotes += converted.attachments.length - copied;
          result.toolEvents += converted.toolEvents;
          result.steers += converted.steers;
          result.hiddenInputs += converted.hiddenInputs;
          result.notices += converted.notices;
        } catch (error) {
          await discard?.();
          result.failed.push({ file, reason: message(error).slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), reasonI18n: wireOf(error) });
        }
      }
      // Show result folder names in production order as in the preview.
      const rank = (name: string) => Math.min(Number.MAX_SAFE_INTEGER,
        ...[...organization.folders.values()].filter(item => item.name.toLowerCase() === name.toLowerCase()).map(item => item.rank));
      created.sort((a, b) => rank(a) - rank(b));
      merged.sort((a, b) => rank(a) - rank(b));
      this.changed();
      return result;
    } finally { this.importing = false; }
  }

  private addResultFiles(turn: Turn, files: ResultFile[]): void {
    turn.resultFiles ??= [];
    mergeResultFiles(turn.resultFiles, files, PATH_MAX);
  }

  private collectMentionedFiles(turn: Turn, noFolder?: boolean): void {
    this.addResultFiles(turn, mentionedFiles(turn.reply, turn.execution?.projectPath, Date.parse(turn.createdAt), noFolder));
  }

  /**
   * Prepare handoff text for the receiving engine unless its conversation is current. If the delta start is unknown,
   * send the full history to avoid silent omissions. Block sending if protected content alone exceeds the cap.
   */
  private handoffFor(session: Session, prior: Turn[], engine: EngineId, recovered = false, account?: string): Handoff | undefined {
    const { handed, importedSkipped, mode, restart } = this.handedFor(session, prior, engine, recovered, account);
    const source = summarySourceOf(session.compactions, handed);
    // Imported production Lair requests lack execution metadata. Label them as production Lair rather than inferring Codex as for legacy app requests.
    const unknown = session.importedFrom?.source === 'lair' ? LAIR_ORIGIN : 'codex';
    // Include restart fields if this engine has no conversation yet after restart.
    const restarted = restart && mode === 'full' ? { compactionId: restart.record.id, engine: restart.record.engine, text: restart.record.summary ?? '',
      documents: restart.record.restart?.documents ?? [], collapsed: restart.index + 1, ...(restart.record.restart?.newWork ? { newWork: true } : { last: { sessionId: session.id, turn: prior[restart.index]! }, canRead: appActionToolsOn(this.appActionsOn(), session, engine) }) } : undefined;
    const fill = (turns: Turn[]) => this.store.fillDetails(session, turns);
    try { return withImportedSkipped(mode === 'delta' ? buildHandoff(handed, 'delta', this.languages.engineLanguageOf(session), false, source, unknown, undefined, fill) : buildHandoff(handed, 'full', this.languages.engineLanguageOf(session), recovered, source, unknown, restarted, fill, importedSourceOf(session.compactions, engine, account)), importedSkipped); }
    catch (error) {
      if (!(error instanceof HandoffTooLargeError)) throw error;
      throw new WireError(wire('wireRequests.service.handoffOverLimit', { engine: withJosa(ENGINE_LABELS[engine], '으로/로'), ...{ engineEn: ENGINE_LABELS[engine] } }), `보존할 결정·제약과 첨부 목록만으로 인계 한도(8만 자)를 넘어 ${withJosa(ENGINE_LABELS[engine], '으로/로')} 보내지 않았어. 원래 엔진으로 돌아가거나 새 대화에서 이어 가 줘.`);
    }
  }

  /**
   * Consider only requests after the restart point for handoff when applicable.
   * If this engine conversation received a request in that range, send only subsequent requests. Otherwise send the full range.
   */
  /** app-rules-delivery.ts uses adapter delivery mode to determine whether this request actually receives app instructions containing the progress marker contract. */
  private narrationDelivered(session: Session, engine: EngineId, account?: string): boolean {
    return narrationDelivered(this.engines[engine].appRules, session.engineThreads?.[threadSlot(engine, account)], session.turns);
  }

  /** Record the app instruction version actually sent. Engines lacking app tools receive the version without the app actions section. */
  private appRulesInfo(session: Session, engine: EngineId, run: { threadId: string | undefined }, memoryOff = false) {
    return appInstructionsInfo(this.languages.engineLanguageOf(session),this.appActionsOn() && !this.engines[engine].appRulesNoActions, { memory: !memoryOff && !session.temporary && !session.memoryOff, web: session.web?.off !== true, engine, guides: canReadMoreOn(this.appActionsOn(), session, engine, run) });
  }

  private handedFor(session: Session, prior: Turn[], engine: EngineId, recovered = false, account?: string) {
    const restart = restartPointOf(session.compactions, prior);
    const base = restart ? prior.slice(restart.index + 1) : prior;
    // Bind per engine and account. Hand off everything on first use of an account.
    const binding = recovered ? undefined : session.engineThreads?.[threadSlot(engine, account)];
    const index = binding?.threadId && binding.lastTurnId ? base.findIndex(turn => turn.id === binding.lastTurnId) : -1;
    return { ...dropImported(index >= 0 ? base.slice(index + 1) : base), mode: index >= 0 ? 'delta' as const : 'full' as const, restart, base };
  }

  /**
   * If the engine lost its conversation, clear that binding and rebuild handoff text from all preceding requests.
   * On save failure end as failed without resending.
   */
  private recoverThread(session: Session, turn: Turn): void {
    const engine = turn.execution!.engine;
    const handoff = this.handoffFor(session, session.turns.slice(0, session.turns.indexOf(turn)), engine, true, turn.execution!.account?.id);
    const next = this.store.copyForSave(session);
    const threads = { ...next.engineThreads };
    delete threads[this.turnSlot(turn)];
    if (Object.keys(threads).length) next.engineThreads = threads;
    else delete next.engineThreads;
    const nextTurn = next.turns.find(item => item.id === turn.id)!;
    if (handoff) nextTurn.handoff = handoff;
    else delete nextTurn.handoff;
    // After dropping the binding, resending to a fresh conversation delivers the contract to thread-start engines. Other engines already have true.
    if (this.engines[engine].appRules === 'thread-start' && nextTurn.rules?.app) nextTurn.rules.app.narration = true;
    this.store.save(next);
    // Mirror changes on the active object.
    if (next.engineThreads) session.engineThreads = next.engineThreads;
    else delete session.engineThreads;
    if (handoff) turn.handoff = handoff;
    else delete turn.handoff;
    if (this.engines[engine].appRules === 'thread-start' && turn.rules?.app) turn.rules.app.narration = true;
    setProgress(turn, `이어 쓰려던 ${ENGINE_LABELS[engine]} 대화를 찾지 못해 새 대화에 앞선 기록을 넘기고 있어.`, wire('wireWork.progress.resumeLost', { engine: ENGINE_LABELS[engine] }));
    this.changed();
  }

  /** Full handoff text prefixed to the request. */
  readHandoff(sessionId: unknown, turnId: unknown): { text: string } {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof turnId !== 'string' || !identifier.test(turnId)) {
      throw new WireError(wire('wireRequests.service.handoffLookupUnknown'), '인계 글을 찾을 대화와 요청을 확인할 수 없어.');
    }
    const text = this.sessions.get(sessionId)?.turns.find(turn => turn.id === turnId)?.handoff?.text;
    if (text === undefined) throw new WireError(wire('wireRequests.service.handoffTextMissing'), '이 요청에는 넘긴 인계 글이 없어.');
    return { text };
  }

  /**
   * Composer /compact takes the session run slot. Queue incoming input for the next run.
   * Reject unsupported compaction or missing engine conversations without sending /compact to the model.
   */
  private async compact(session: Session, request: CompactRequest): Promise<Snapshot> {
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    // Never repeat compaction for retries with the same ID after uncertain acceptance.
    if (session.compactions?.some(item => item.id === request.requestId)) return this.snapshot(session.id);
    const engineId = this.engineOf(session);
    if (!engineId) throw this.lockFault(session) ?? new Error();
    const checking = this.engineRequests.pendingCheck(engineId);
    if (checking) { await checking; return this.handle(request) as Promise<Snapshot>; }
    const accountCheck = session.account ? this.accountStatus.accountCheck(session.account) : undefined;
    if (accountCheck) { await accountCheck.done; return this.handle(request) as Promise<Snapshot>; }
    const locked = this.lockFault(session);
    if (locked) throw locked;
    const target = this.targetOf(session)!;
    // Compact the conversation for the next request's engine and account.
    const slot = threadSlot(engineId, target.account?.id);
    const engine = this.engines[engineId];
    if (!engine.capabilities.compaction || !engine.compact) {
      throw new WireError(wire('wireRequests.service.compactUnsupported', { engine: withJosa(ENGINE_LABELS[engineId], '은/는'), ...{ engineEn: ENGINE_LABELS[engineId] } }), `${withJosa(ENGINE_LABELS[engineId], '은/는')} 아직 이 앱에서 문맥 압축을 지원하지 않아. /compact 글은 보내지 않았어.`);
    }
    if (this.active.has(session.id) || this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.compactAfterActive'), '지금 답이 끝난 뒤 다시 해 줘. /compact 글은 보내지 않았어.');
    const threadId = assertNotForkPending(session.engineThreads?.[slot]);
    const last = session.turns.at(-1);
    if (!last || !threadId) throw new WireError(wire('wireRequests.service.compactNothingToShrink', { engine: ENGINE_LABELS[engineId] }), `이 대화에는 아직 줄일 ${ENGINE_LABELS[engineId]} 대화가 없어.`);
    // Skip compaction if nothing was sent to this engine since last time. Summarizing the summary again can increase size.
    // Exclude handoff summaries because they do not compact engine conversations.
    const previous = session.compactions?.filter(item => item.kind !== 'summary' && item.threadId === threadId && item.status === 'completed').at(-1);
    const since = previous?.afterTurnId ? session.turns.findIndex(turn => turn.id === previous.afterTurnId) : -1;
    if (since >= 0 && !session.turns.slice(since + 1).some(turn => turn.execution && this.turnSlot(turn) === slot && turn.dispatch === 'sent')) {
      throw new WireError(wire('wireRequests.service.compactNothingNew', { engine: ENGINE_LABELS[engineId] }), `지난번에 줄인 뒤로 ${ENGINE_LABELS[engineId]}에 보낸 요청이 없어 더 줄일 게 없어. /compact 글은 보내지 않았어.`);
    }
    // Include a UI-readable code and wire text during installation or update.
    if (!this.targetReady(target)) throw this.targetBlockedError(target);
    const compactModelProblem = this.providerModelProblem(target, session.model);
    if (compactModelProblem) throw new WireError(PROVIDER_MISSING_MODEL_PICK_WIRE, compactModelProblem);
    this.checkedProject(session.projectPath);
    // Clear the draft in the same save only if still exactly /compact, matching send behavior.
    const draft = this.store.readDraft(session.id);
    const next = this.startCompaction(session, engineId, threadId, request.requestId,
      draft.text.trim() === '/compact' && request.draftRevision !== undefined ? { revision: request.draftRevision, text: draft.text } : undefined,
      undefined, target.account?.id);
    return this.snapshot(next.id);
  }

  /**
   * Save the compaction record and take the run slot for manual or automatic compaction. Callers check prerequisites first.
   * Clear any supplied draft in the same save.
   */
  private startCompaction(session: Session, engineId: EngineId, threadId: string, id: string, draft?: { revision: number; text: string },
    auto?: { tokens: number; max: number; percent: number; limit: number }, account?: string, model = session.model): Session {
    const now = new Date().toISOString();
    const next = this.store.copyForSave(session);
    next.compactions = [...(next.compactions ?? []), { id, engine: engineId, ...(account ? { account } : {}), threadId, model,
      afterTurnId: session.turns.at(-1)!.id, status: 'running' as const, createdAt: now,
      ...(auto ? { trigger: 'auto' as const, threshold: auto } : {}) }].slice(-50);
    next.updatedAt = now;
    this.store.accept(next, draft?.revision, draft?.text);
    this.sessions.set(next.id, next);
    const record = next.compactions.at(-1)!;
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.runCompaction(next, record, controller));
    this.active.set(next.id, { controller, done, turnId: '', attemptId: '', compactionId: record.id });
    this.budget.compactionStarted(next, record.id); // Count compaction time against the request budget, including manual compaction.
    this.changed();
    return next;
  }

  /**
   * After successful completion compact automatically if context exceeds the configured threshold. Return true on launch.
   * Skip if unmeasurable, unsupported, or previous automatic compaction failed.
   */
  private maybeAutoCompact(session: Session, turn: Turn): boolean {
    if (this.maintenance) return false;
    const limit = this.autoCompactRequests.resolve(session);
    const engineId = turn.execution?.engine;
    const context = turn.context;
    if (!limit || !engineId || !context || turn.status !== 'completed' || this.closing || this.storage.error || this.restarting.has(session.id) || this.budget.sessionHalted(session)) return false;
    if (context.tokens < limit) return false;
    // Compact only when the next request will use the same engine and account conversation.
    // For per-request targets evaluate that request's slot and model independently of session defaults.
    const scoped = turn.execution?.requestScoped ? turn.execution : undefined;
    const target = scoped ? this.recoveryTargetOf(scoped.engine, scoped.account?.id) : this.targetOf(session);
    const model = scoped?.model ?? session.model;
    const slot = this.turnSlot(turn);
    if (!target || threadSlot(target.engine, target.account?.id) !== slot || this.active.has(session.id) || this.preparing.has(session.id)
      || this.lockReasonOf(session)?.text) return false;
    const engine = this.engines[engineId];
    if (!engine.capabilities.compaction || !engine.compact || !this.targetReady(target)
      || this.providerModelProblem(target, model)) return false;
    const threadId = session.engineThreads?.[slot]?.threadId;
    if (!threadId || session.engineThreads?.[slot]?.rewind) return false; // Skip compaction until canceled text rewind has applied.
    if (compactedAlready(session, turn, threadId)) return false;
    try {
      this.startCompaction(session, engineId, threadId, randomUUID(), undefined, { tokens: context.tokens, max: context.max, percent: Math.round(context.tokens * 100 / context.max), limit }, target.account?.id, model);
      return true;
    } catch (error) {
      // On save failure skip compaction and process the queue normally.
      this.reportError(`문맥 자동 줄이기를 시작하지 못했어. ${message(error)}`, wire('wireWork.notice.compactNotStarted', { reason: message(error) }));
      return false;
    }
  }

  /**
   * Record the compaction outcome and release the slot. Original session text remains intact, so continue the queue on success or failure.
   * Hold the queue on stop as for request stops. Preserve engine bindings and handoff text.
   */
  private async runCompaction(session: Session, record: Compaction, controller: AbortController): Promise<void> {
    let releaseKept: (() => void) | undefined;
    try {
      // Pass identical web policy arguments to preserve cache parameters during compaction.
      const compactInput: Parameters<NonNullable<CodingEngine['compact']>>[0] = { projectPath: session.projectPath, model: record.model,
        threadId: record.threadId!, signal: controller.signal, userMcp: this.settings.claudeUserMcp === true, account: this.refOf(record.account),
        answerLanguageName: this.answerLanguageNameFor(session), instructionLanguage: this.languages.engineLanguageOf(session), appActions: this.appActionsOn(), commonMemory: !session.temporary && !session.memoryOff, ...(session.web ? { web: structuredClone(session.web) } : {}) };
      // Close retained session connections first and block retention through compaction to prevent replies using pre-compaction memory.
      releaseKept = await this.keepalive.hold(scope => scope.sessionId === session.id);
      const result = await this.engines[record.engine].compact!(compactInput);
      record.status = 'completed';
      if (result.preTokens !== undefined) record.preTokens = result.preTokens;
      if (result.postTokens !== undefined) record.postTokens = result.postTokens;
      if (result.durationMs !== undefined) record.durationMs = result.durationMs;
      if (result.summary) Object.assign(record, { summary: redactProviderKeys(result.summary), ...(result.summaryTail ? { summaryTail: result.summaryTail } : {}) });
      // Advance only the cumulative baseline to exclude compaction costs from the next request.
      const slot = threadSlot(record.engine, record.account);
      const binding = session.engineThreads?.[slot];
      if (binding?.threadId && binding.threadId === record.threadId) {
        session.engineThreads = { ...session.engineThreads, [slot]: result.costTotalUsd !== undefined ? { ...withoutUsageTotal(binding), costTotalUsd: result.costTotalUsd } : withoutSentContext(binding) };
      }
    } catch (error) {
      record.status = error instanceof Error && error.name === 'AbortError' ? 'interrupted' : 'failed';
      if (record.status === 'failed') Object.assign(record, failedFields(message(error), error));
    } finally { releaseKept?.(); }
    this.budget.compactionEnded(session, record.id); // Close before saving on completion, failure, or interruption to include elapsed time in the result save.
    record.completedAt = new Date().toISOString();
    session.updatedAt = record.completedAt;
    try { this.store.save(session); }
    catch (error) {
      this.storage.set(error);
      this.reportError(`문맥 압축 결과를 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.compactNotSaved', { reason: message(error) }));
    } finally {
      this.active.delete(session.id);
      this.changed();
    }
    if (this.closing) return;
    // Compaction released the slot. Run pending applies first. drain skips applying sessions and settleMainApplies drains after completion.
    this.settleAllMainApplies();
    if (record.status === 'interrupted') { const stopped = stoppedHold(); this.holdQueue(session, stopped.text, false, undefined, stopped.i18n); }
    else if (!restartAfterCompaction(this.sessions.get(session.id) ?? session, record, this.capRestartDeps)) this.drain(session, session.turns.some(t => t.id === record.afterTurnId && this.budget.segmentEnded(t))); // Restart before queue processing if context remains at the cap after auto-compaction.
    this.budget.afterCompaction(this.autoContinueDeps, this.sessions.get(session.id) ?? session, record.afterTurnId); // Evaluate interrupted turn continuation and close the budget held by compaction if no work remains.
    checkReport(session.id, this.subSessionDeps);
  }

  /** Whether this app can currently generate a handoff summary with that engine. */
  private canSummarize(engine: EngineId, account?: string): boolean {
    const target = this.engines[engine];
    const chosen = this.accountById(account);
    if (account && chosen?.engine !== engine) return false;
    if (account && this.accountAuth.blocked(account)) return false;
    const info = this.targetInfo(engine, chosen);
    // Skip quota-limited engines and accounts until their reset time passes.
    return Boolean(target.capabilities.summary && target.summarize && info.available && !decisionLimit(engine, chosen?.id, info, 'limitedNow'));
  }

  /** Narrow dependencies for summary-plan.ts. */
  private summaryPlanDeps(): SummaryPlanDeps {
    return {
      handoffFor: (session, prior, engine, recovered, account) => this.handoffFor(session, prior, engine, recovered, account),
      handedFor: (session, prior, engine, recovered, account) => this.handedFor(session, prior, engine, recovered, account),
      canSummarize: (engine, account) => this.canSummarize(engine, account)
    };
  }

  /** UI handoff summary plan. Omit during runs, attachment checks, or session locks. Recount only on session or engine state changes. */
  private handoffPlan(session: Session): HandoffPlan | undefined {
    const to = this.engineOf(session);
    if (!to || !session.turns.length || this.active.has(session.id) || this.preparing.has(session.id) || this.lockReasonOf(session)?.text) return undefined;
    const key = JSON.stringify([session.updatedAt, session.turns.length, session.turns.at(-1)?.id, to, session.account ?? null, session.engineThreads ?? null,
      session.compactions?.map(item => `${item.id}:${item.status}:${item.importedSummary ? JSON.stringify(item.importedSummary) : ''}`) ?? [], ENGINE_IDS.map(engine => `${this.engineInfo[engine].available}:${this.engineInfo[engine].state}:${this.engineInfo[engine].limitResetsAt ?? ''}`),
      this.accounts().map(item => `${item.id}:${this.accountStatus.state(item.id).available}:${this.accountStatus.state(item.id).state}`)]);
    const cached = this.planCache.get(session.id);
    if (cached?.key === key) return cached.plan;
    let plan: HandoffPlan | undefined;
    try {
      const found = summaryPlanOf(this.summaryPlanDeps(), session, to, this.targetOf(session)?.account?.id).plan;
      if (found) plan = { to: found.to, omitted: found.omitted, covered: found.covered, by: found.by, source: found.source };
    } catch { plan = undefined; }
    this.planCache.set(session.id, { key, plan });
    return plan;
  }

  /**
   * Creating a handoff summary from the composer takes the session run slot like compaction.
   * Queue incoming input for the next run. Reject without calling a model if no summary is needed or no engine is available.
   */
  private async summarizeHandoff(session: Session, request: SummarizeRequest): Promise<Snapshot> {
    const gate = await this.summaryGuard(session, request);
    if ('done' in gate) return gate.done;
    const { to, toAccount } = gate;
    const { plan, reason, reasonI18n } = summaryPlanOf(this.summaryPlanDeps(), session, to, toAccount);
    if (!plan) throw new WireError(reasonI18n ?? wire('wireRequests.summary.none'), reason ?? '넘길 요약을 만들 수 없어.');
    if (plan.account && this.accountAuth.blocked(plan.account)) throw this.accountAuth.blockedError(plan.account);
    if (engineInstallJob(to) || engineInstallJob(plan.by)) throw installingError(engineInstallJob(to) ? to : plan.by);
    this.checkedProject(session.projectPath);
    const unknown = session.importedFrom?.source === 'lair' ? LAIR_ORIGIN : 'codex';
    // Prior requests and input for app history summaries. Coverage ends at the last request read.
    const recordJob = (engine: EngineId, model: string, account?: string): SummaryJob => {
      const fill = (turns: Turn[]) => this.store.fillDetails(session, turns);
      const scope = Math.max(1, summaryScope(plan.handed, plan.mode, this.languages.engineLanguageOf(session), unknown, fill));
      const input = summaryInput(plan.handed.slice(0, scope), this.languages.engineLanguageOf(session), unknown, turns => this.store.filledCopies(session, turns));
      return { engine, ...(account ? { account } : {}), model, prompt: summaryPrompt(this.languages.engineLanguageOf(session), input, 'handoff', this.answerLanguageNameFor(session)), coversTurnId: plan.handed[scope - 1]!.id,
        inputTurns: input.turns, skippedTurns: input.skipped };
    };
    const last = session.turns.at(-1)!;
    const first: SummaryJob = plan.source === 'thread'
      ? { engine: plan.by, ...(plan.account ? { account: plan.account } : {}), model: plan.model, prompt: summaryPrompt(this.languages.engineLanguageOf(session), undefined, 'handoff', this.answerLanguageNameFor(session)), threadId: plan.threadId!, coversTurnId: last.id }
      : recordJob(plan.by, plan.model, plan.account);
    // If the original engine conversation cannot be forked because it is missing, let the receiving engine summarize app history once.
    const fallback = plan.source === 'thread' && this.canSummarize(to, toAccount) ? () => recordJob(to, session.model, toAccount) : undefined;
    return this.beginSummary(session, request.requestId, first, fallback);
  }

  /** Shared guard for handoff and import summaries. Return state if already accepted or reprocessed after engine checks, otherwise return the target. */
  private async summaryGuard(session: Session, request: SummarizeRequest | Extract<AppRequest, { kind: 'import-summary-start' }>): Promise<{ done: Snapshot } | { to: EngineId; toAccount?: string }> {
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    // Avoid duplicate creation for same-ID retries after uncertain acceptance.
    if (session.compactions?.some(item => item.id === request.requestId)) return { done: this.snapshot(session.id) };
    const to = this.engineOf(session);
    if (!to) throw this.lockFault(session) ?? new Error();
    for (const engine of ENGINE_IDS) {
      const checking = this.engineRequests.pendingCheck(engine);
      if (checking) { await checking; return { done: await (this.handle(request) as Promise<Snapshot>) }; }
    }
    const firstCheck = this.accountStatus.firstAccountCheck();
    if (firstCheck) { await firstCheck.done; return { done: await (this.handle(request) as Promise<Snapshot>) }; }
    const locked = this.lockFault(session);
    if (locked) throw locked;
    if (this.active.has(session.id) || this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.retryAfterActive'), '지금 답이 끝난 뒤 다시 해 줘.');
    const target = this.targetOf(session)!;
    if (target.problem) throw target.problemI18n ? new WireError(target.problemI18n, target.problem) : new Error(target.problem);
    const toAccount = target.account?.id;
    if (toAccount && this.accountAuth.blocked(toAccount)) throw this.accountAuth.blockedError(toAccount);
    return { to, ...(toAccount ? { toAccount } : {}) };
  }

  /** Narrow dependencies for imported history summaries (requests/import-summary.ts). */
  private importSummaryDeps(): ImportSummaryDeps {
    return {
      session: id => this.sessions.get(id),
      target: session => { const found = this.targetOf(session); return found && { engine: found.engine, ...(found.account ? { account: found.account.id } : {}) }; },
      accountName: account => this.accountById(account)?.name,
      canSummarize: (engine, account) => this.canSummarize(engine, account),
      modelFor: (engine, account, wanted) => wanted && this.modelEntry(engine, wanted, account) ? wanted : this.engines[engine].defaultModel,
      engineLanguageOf: this.languages.engineLanguageOf,
      answerLanguageName: session => this.answerLanguageNameFor(session),
      filledCopies: (session, turns) => this.store.filledCopies(session, turns),
      // Build and start the job with the guarded target. Omit fallback engines to avoid silently sending text to another provider.
      begin: async (session, request, makeJob) => {
        const gate = await this.summaryGuard(session, request);
        if ('done' in gate) return gate.done;
        this.checkedProject(session.projectPath);
        const job = makeJob({ engine: gate.to, ...(gate.toAccount ? { account: gate.toAccount } : {}) });
        if (engineInstallJob(gate.to) || engineInstallJob(job.engine)) throw installingError(engineInstallJob(gate.to) ? gate.to : job.engine);
        return this.beginSummary(session, request.requestId, job);
      },
      saveHead: next => this.saveHead(next),
      changed: id => this.changed(id),
      snapshot: id => this.snapshot(id),
      glance: path => this.gitChanges.glance(path),
    };
  }

  /** Use normal send checks for provider account readiness and model listing. */
  private checkSummaryTarget(job: SummaryJob): void {
    const account = this.accountById(job.account);
    if (!account) return;
    const target: Target = { engine: job.engine, account };
    // Include a UI-readable code and wire text during installation or update.
    if (!this.targetReady(target)) throw this.targetBlockedError(target);
    const problem = this.providerModelProblem(target, job.model);
    if (problem) throw new WireError(PROVIDER_MISSING_MODEL_PICK_WIRE, problem);
  }

  /**
   * Record the summary and occupy the session run slot as for compaction. If restart is supplied,
   * restart here on completion.
   */
  private beginSummary(session: Session, id: string, first: SummaryJob, fallback?: () => SummaryJob, restart?: NonNullable<Compaction['restart']>): Snapshot {
    // Both entry points arrive after awaiting engine checks. Block maintenance that began during the wait too.
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    if (first.account && this.accountAuth.blocked(first.account)) {
      throw this.accountAuth.blockedError(first.account);
    }
    this.checkSummaryTarget(first);
    const now = new Date().toISOString();
    const last = session.turns.at(-1)!;
    const next = this.store.copyForSave(session);
    const record: Compaction = { id, kind: 'summary', engine: first.engine, ...(first.account ? { account: first.account } : {}), model: first.model, afterTurnId: last.id,
      source: first.threadId ? 'thread' : 'record', status: 'running', createdAt: now, coversTurnId: first.coversTurnId,
      ...(first.threadId ? { threadId: first.threadId } : { inputTurns: first.inputTurns ?? 0, skippedTurns: first.skippedTurns ?? 0 }),
      ...(restart ? { restart } : {}),
      ...(first.importedSummary ? { importedSummary: { confirmed: [] } } : {}) };
    next.compactions = [...(next.compactions ?? []), record].slice(-50);
    // For suggested restarts mark the suggestion started in the same save that begins summarization.
    const ask = restart?.askId ? last.restartAsk?.id === restart.askId ? next.turns.at(-1)?.restartAsk : undefined : undefined;
    if (ask) { ask.state = 'started'; delete ask.stateReason; }
    next.updatedAt = now;
    this.store.save(next);
    this.sessions.set(next.id, next);
    const saved = next.compactions.at(-1)!;
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.runSummary(next, saved, controller, first.prompt, fallback));
    this.active.set(next.id, { controller, done, turnId: '', attemptId: '', compactionId: saved.id });
    this.budget.compactionStarted(next, saved.id);
    this.changed();
    return this.snapshot(next.id);
  }

  /** Attachments and results eligible as restart documents, deduplicated by path with first occurrence winning. */
  private knownDocuments(session: Session): Map<string, RestartDocument> {
    const known = new Map<string, RestartDocument>();
    for (const turn of session.turns) {
      for (const file of turn.attachments ?? []) if (!known.has(file.path)) known.set(file.path, { name: file.name, path: file.path, source: 'attachment', mode: file.mode });
      for (const file of turn.resultFiles ?? []) if (!known.has(file.path)) known.set(file.path, { name: basename(file.path), path: file.path, source: 'result' });
    }
    return known;
  }

  /**
   * Accept only this session's attachments and results plus documents from any restart suggestion, including project sources.
   * Accept at most 120. Reject excess without silent truncation.
   */
  private restartDocuments(session: Session, paths: string[], asked: RestartDocument[] = []): RestartDocument[] {
    const known = this.knownDocuments(session);
    for (const doc of asked) if (!known.has(doc.path)) known.set(doc.path, doc);
    const chosen: RestartDocument[] = [];
    for (const path of new Set(paths)) {
      const doc = known.get(path);
      if (!doc) throw new WireError(wire('wireRequests.service.restartDocMissing'), '고른 문서를 이 대화의 첨부·결과 파일에서 찾지 못했어. 목록을 다시 열어 골라 줘.');
      chosen.push(doc);
    }
    if (chosen.length > RESTART_DOCUMENT_LIMIT) throw new WireError(wire('wireWork.request.restartDocLimit', { limit: RESTART_DOCUMENT_LIMIT }), `새로 시작에 넘길 문서는 ${RESTART_DOCUMENT_LIMIT}개까지야. 줄여서 다시 골라 줘.`);
    return chosen;
  }

  /** Restart clears all engine conversation bindings so the next request starts a fresh conversation. */
  private applyRestart(session: Session): void {
    delete session.engineThreads;
  }

  /**
   * Restart from the answer action bar immediately without calling a model if a summary covers the last request.
   * Otherwise generate a summary and restart only on completion. Never restart on failure or stop.
   */
  private async restartSession(session: Session, request: RestartRequest): Promise<Snapshot> {
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    if (session.compactions?.some(item => item.id === request.requestId)) return this.snapshot(session.id);
    const to = this.engineOf(session);
    if (!to) throw this.lockFault(session) ?? new Error();
    for (const engine of ENGINE_IDS) {
      const checking = this.engineRequests.pendingCheck(engine);
      if (checking) { await checking; return this.handle(request) as Promise<Snapshot>; }
    }
    const firstCheck = this.accountStatus.firstAccountCheck();
    if (firstCheck) { await firstCheck.done; return this.handle(request) as Promise<Snapshot>; }
    const last = session.turns.at(-1);
    // Start only if the latest request and suggestion still match those at dialog opening.
    if (last && ((request.afterTurnId !== undefined && request.afterTurnId !== last.id) || (request.askId !== undefined && request.askId !== last.restartAsk?.id))) {
      throw new WireError(wire('wireRequests.service.sessionChangedReopen'), '대화가 바뀌었어. 다시 열어 줘.');
    }
    const ask = request.askId !== undefined ? last?.restartAsk : undefined;
    if (request.sendNext === true && !ask) throw new WireError(wire('wireRequests.service.sessionChangedReopen'), '대화가 바뀌었어. 다시 열어 줘.');
    return this.beginRestart(session, { requestId: request.requestId, paths: request.documents,
      ...(ask ? { ask } : {}), ...(request.sendNext === true && ask ? { sendNext: true } : {}) });
  }

  private restartRoutes(session: Session, execution: Turn['execution'], target: Target) {
    return restartSummaryRoutes(session, execution, target,
      (engine, account) => this.canSummarize(engine, account), engine => this.engines[engine]?.capabilities.summary);
  }

  private restartTarget(session: Session, exec: Turn['execution']): Target | undefined {
    return exec?.requestScoped ? this.recoveryTargetOf(exec.engine, exec.account?.id) : this.targetOf(session);
  }

  /**
   * Shared restart logic for manual confirmation and automatic request-end restart.
   * Synchronous execution while finalization holds restarting prevents interleaving. Throw if unable to start.
   * For auto, record suggested documents, ID, reason, and next instructions. Throw if engine checks would require waiting.
   */
  private beginRestart(session: Session, spec: { requestId: string; paths?: string[]; documents?: RestartDocument[]; ask?: RestartAsk; auto?: boolean; sendNext?: boolean }): Snapshot {
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    // For automatic restart after per-request execution, check and summarize with that request's engine, account, and model regardless of session defaults.
    const exec = spec.auto && session.turns.at(-1)?.execution?.requestScoped ? session.turns.at(-1)!.execution : undefined;
    const to = exec?.engine ?? this.engineOf(session);
    if (!to) throw this.lockFault(session) ?? new Error();
    if (spec.auto && (this.engineRequests.checkCount() || this.accountStatus.accountCheckCount())) throw new WireError(wire('wireRequests.service.engineCheckingNotStart'), '엔진 상태를 확인하는 중이라 지금은 시작하지 못했습니다.');
    const locked = this.lockFault(session);
    if (locked) throw locked;
    if (this.active.has(session.id) || this.preparing.has(session.id) || (!spec.auto && this.restarting.has(session.id))) throw new WireError(wire('wireRequests.service.retryAfterActive'), '지금 답이 끝난 뒤 다시 해 줘.');
    const target = this.restartTarget(session, exec)!;
    if (target.problem) throw target.problemI18n ? new WireError(target.problemI18n, target.problem) : new Error(target.problem);
    const toAccount = target.account?.id;
    const toModel = exec?.model ?? session.model;
    const last = session.turns.at(-1);
    if (!last) throw new WireError(wire('wireRequests.service.restartNoPrevious'), '새로 시작할 앞선 요청이 없어.');
    // Restart after failed or interrupted requests is not yet supported.
    if (last.status !== 'completed') throw new WireError(wire('wireRequests.service.restartNeedCompleted'), '마지막 요청이 완료된 답일 때만 새로 시작할 수 있어.');
    // Never restart after copied requests. Allow starting with the first real request after the copies.
    if (copiedTurn(last)) throw new WireError(wire('wireRequests.service.restartAfterCopied'), '갈래가 복사해 온 요청 뒤에서는 새로 시작할 수 없어. 이 대화에서 첫 요청을 보낸 뒤 해 줘.');
    const { base, restart: previous } = this.handedFor(session, session.turns, to, false, toAccount);
    if (previous?.record.afterTurnId === last.id) throw new WireError(wire('wireRequests.service.restartAlreadyHere'), '이미 여기서 새로 시작했어.');
    const documents = spec.documents ?? this.restartDocuments(session, spec.paths ?? [], spec.ask?.documents);
    // Reject selected documents exceeding the handoff character cap now without silently dropping them.
    if (!restartDocumentsFit(documents, this.languages.engineLanguageOf(session),spec.ask?.kind === 'new_work')) throw new WireError(wire('wireRequests.service.restartDocsTooMany'), '고른 문서가 많아 새 대화에 다 넘길 수 없습니다. 줄이세요.');
    this.checkedProject(session.projectPath);
    // For suggested restarts include ID and reason. Include next instructions for automatic restarts or when send is selected.
    const restart: NonNullable<Compaction['restart']> = { documents,
      ...(spec.ask ? { askId: spec.ask.id, ...(spec.ask.reason ? { reason: spec.ask.reason } : {}) } : {}),
      ...(spec.auto ? { auto: true as const } : {}), ...(spec.ask?.next && (spec.auto || spec.sendNext) ? { next: spec.ask.next } : {}) };
    // For new work use a single app-defined line without calling a model. Otherwise reuse a handoff summary covering the last request if available.
    const now = new Date().toISOString();
    const record = immediateRestartRecord(session.compactions ?? [], last.id, spec.requestId, now, restart,
      spec.ask?.kind === 'new_work' ? { engine: to, model: toModel, summary: engineText(SERVICE_ENGINE_TEXT.newWorkRestartSummary, this.languages.textLanguageOf(session)) } : undefined);
    if (record) {
      const next = this.store.copyForSave(session);
      next.compactions = [...(next.compactions ?? []), record].slice(-50);
      // Clear engine bindings, complete the record and suggestion, and queue next instructions in one save.
      this.completeRestart(next, record);
      next.updatedAt = now;
      this.store.save(next);
      this.sessions.set(next.id, next);
      this.changed();
      // Send queued next instructions now. For automatic starts the caller does this after releasing the slot.
      if (!spec.auto) this.drain(next);
      return this.snapshot(next.id);
    }
    // Summarize via a fork of the original engine or use current engine and full app history if unavailable. Prefix the previous restart summary if any.
    const unknown = session.importedFrom?.source === 'lair' ? LAIR_ORIGIN : 'codex';
    const recordJob = (engine: EngineId, model: string, account?: string): SummaryJob => {
      const input = summaryInput(dropImported(base).handed, this.languages.engineLanguageOf(session), unknown, turns => this.store.filledCopies(session, turns));
      const earlier = previous?.record.summary ? `${engineText(SERVICE_ENGINE_TEXT.earlierRestartSummaryHead, this.languages.engineLanguageOf(session))}\n${previous.record.summary.trim()}\n\n` : '';
      return { engine, ...(account ? { account } : {}), model, prompt: summaryPrompt(this.languages.engineLanguageOf(session), { text: `${earlier}${input.text}` }, 'restart', this.answerLanguageNameFor(session)), coversTurnId: last.id,
        inputTurns: input.turns, skippedTurns: input.skipped };
    };
    const sent = [...base].reverse().find(turn => turn.execution && turn.dispatch !== 'pending' && turn.interruption !== 'app-exit');
    const from = sent?.execution?.engine;
    const fromAccount = sent?.execution?.account?.id;
    const routes = this.restartRoutes(session, sent?.execution, target);
    if (routes.error) throw routes.error;
    const first: SummaryJob = routes.thread && from && sent?.execution
      ? { engine: from, ...(fromAccount ? { account: fromAccount } : {}), model: sent.execution.model,
          prompt: summaryPrompt(this.languages.engineLanguageOf(session), undefined, 'restart', this.answerLanguageNameFor(session)),
          threadId: routes.thread, coversTurnId: last.id }
      : recordJob(to, toModel, toAccount);
    const fallback = first.threadId && routes.record ? () => recordJob(to, toModel, toAccount) : undefined;
    const started = this.beginSummary(session, spec.requestId, first, fallback, restart);
    return started;
  }

  /**
   * Shared restart commit for immediate summary reuse and new summary creation (runSummary).
   * Clear bindings, complete the suggestion, and queue next instructions together. The caller already marked the summary complete and saves all changes once.
   * Append next instructions after any queued user text.
   */
  private completeRestart(session: Session, record: Compaction): void {
    this.applyRestart(session);
    const restart = record.restart;
    if (!restart) return;
    const owner = restart.askId ? session.turns.find(turn => turn.restartAsk?.id === restart.askId) : undefined;
    if (owner?.restartAsk) { owner.restartAsk.state = 'done'; delete owner.restartAsk.stateReason; }
    if (!restart.next) return;
    // Confirm notices in the save queuing the new conversation's first request. Record the notified request ID and remove notices from pending delivery.
    const noticed = restart.askId ? this.restartNoticeIds.get(restart.askId) : undefined;
    if (noticed?.length && owner) settleRestartNotices(session, noticed, owner.id);
    if (restart.askId) this.restartNoticeIds.delete(restart.askId);
    session.queue = queueRestartNext(session.queue ?? [], owner, restart.askId ?? randomUUID(), restart.next, record.id);
  }

  /** Update and save suggestion state. Keep changes in memory even on failure to prevent restarting twice from one suggestion. */
  private setAskState(session: Session, turnId: string, state: RestartAsk['state'], reason?: string): void {
    const apply = (target: Session): boolean => {
      const ask = target.turns.find(item => item.id === turnId)?.restartAsk;
      if (!ask) return false;
      ask.state = state;
      if (reason) ask.stateReason = reason; else delete ask.stateReason;
      return true;
    };
    const next = this.store.copyForSave(session);
    if (!apply(next)) return;
    try { this.store.save(next); }
    catch (error) { this.storage.set(error); this.reportError(`새로 시작 예약의 상태를 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.restartStateNotSaved', { reason: message(error) })); }
    apply(session);
    this.changed();
  }

  /**
   * Evaluate automatic restart first during request finalization. If the latest completed request has an eligible scheduled suggestion,
   * claim the slot and restart synchronously. On ineligibility or launch failure mark skipped, resume normal processing, and never retry automatically.
   * Return true once started, whether summarizing or already complete.
   */
  private maybeAutoRestart(live: Session, turn: Turn): boolean {
    if (this.maintenance) return false;
    const session = this.sessions.get(live.id) ?? live;
    const current = session.turns.find(item => item.id === turn.id);
    const ask = current?.restartAsk;
    if (!current || !ask || ask.state !== 'pending' || this.closing || this.restarting.has(session.id)) return false;
    const skip = (reason: string): false => { this.setAskState(session, current.id, 'skipped', reason); return false; };
    if (this.budget.sessionHalted(session)) return skip(wireKo(wire('budget.attention.halted')));
    if (current.status !== 'completed') return skip('요청이 끝까지 완료되지 않아 새로 시작하지 않았어.');
    if (session.turns.at(-1)?.id !== current.id) return skip('그사이 새 요청이 와서 새로 시작하지 않았어.');
    // If the request changed files after scheduling new work, skip restart to avoid repeating work already done. Use the file change event flag independently of progress log position.
    if (ask.kind === 'new_work' && ask.afterWork) return skip('새 일을 넘긴다고 예약한 뒤 이 요청에서 그 일을 해서 새로 시작하지 않았어.');
    if (current.steers?.some(steer => restartUserInput(steer, ask.askedAt))
      || session.queue?.some(item => restartUserInput(item))) return skip('부른 뒤 사용자 글이 와서 새로 시작하지 않았어.');
    const blockers = restartBlockersOf(session);
    if (blockers.running.length || blockers.waiting.length) {
      return skip('위임 결과를 아직 다 받지 않아 새로 시작하지 않았어.');
    }
    if (this.restartChain(session) >= RESTART_CHAIN_LIMIT) return skip(`사용자 글 없이 새로 시작을 ${RESTART_CHAIN_LIMIT}번 이어 해서 멈췄어.`);
    // Allow restart if only resultless shutdown interruption notices remain. Prefix one line per notice, record the notified request ID, and remove from delivery.
    // Confirm notices only when completeRestart sends the first request. Preserve them on skip.
    const known = new Set(this.restartNoticeIds.get(ask.id) ?? []);
    const noted = ask.next ? askWithFreshNotices(ask, blockers, known, this.languages.textLanguageOf(session)) : undefined; // Closing a batch without next creates no first request, so omit notices.
    const startAsk = noted ?? ask;
    if (noted) {
      const failed = saveRestartAsk(copy => this.store.save(copy), session, current.id, noted);
      if (failed) {
        this.storage.set(failed.error);
        return skip(`중단된 위임 알림을 저장하지 못했어. ${message(failed.error)}`);
      }
      current.restartAsk = structuredClone(noted);
    }
    if (ask.next && blockers.notices.length) this.restartNoticeIds.set(ask.id, [...new Set([...known, ...blockers.notices.map(item => item.id)])]);
    // Hold the slot synchronously from evaluation through launch. drain, compaction, and manual restart return when they see this flag.
    // Send next instructions immediately after summary reuse. For active summaries runSummary processes the queue on completion.
    return startGuardedRestart(this.capRestartDeps, session, () => void this.beginRestart(session, { requestId: randomUUID(), ask: startAsk, auto: true, documents: startAsk.documents }), error => {
      this.setAskState(session, current.id, 'skipped', message(error));
      this.recordFailedRestart(session, current, ask, message(error));
    });
  }

  /** Record automatic restart failure for display in the session. No summary was created. */
  private recordFailedRestart(session: Session, turn: Turn, ask: RestartAsk, reason: string): void {
    const engine = this.engineOf(session) ?? turn.execution?.engine;
    if (!engine) return;
    const now = new Date().toISOString();
    const next = this.store.copyForSave(session);
    const failedId = randomUUID();
    next.compactions = [...(next.compactions ?? []), { id: failedId, kind: 'summary' as const, engine, model: session.model, afterTurnId: turn.id,
      source: 'record' as const, status: 'failed' as const, createdAt: now, completedAt: now, error: reason.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, ''),
      restart: { documents: ask.documents, askId: ask.id, auto: true as const, ...(ask.reason ? { reason: ask.reason } : {}), ...(ask.next ? { next: ask.next } : {}) } }].slice(-50);
    // Queue failure notice and AI-provided next in the current session in one save, preserving bindings. Batch closure without next has nothing to queue.
    if (ask.next) next.queue = queueRestartNext(next.queue ?? [], turn, ask.id, `${engineText(ENGINE_TEXT.restartResults, this.languages.textLanguageOf(session)).failedContinue(reason)}\n\n${ask.next}`, failedId);
    next.updatedAt = now;
    try { this.store.save(next); }
    catch (error) { this.storage.set(error); this.reportError(`새로 시작하지 못한 기록을 저장하지 못했어. ${message(error)}`); return; }
    session.compactions = structuredClone(next.compactions);
    session.queue = structuredClone(next.queue);
    session.updatedAt = now;
    this.changed();
  }

  /**
   * Check for outstanding delegations, including running workers, results still awaiting engine delivery (including queued items),
   * pending acknowledgment after sending, or unknown outcomes from shutdown during the request. Return true for any of these.
   */
  private delegationsLeft(session: Session, _turnId: string): boolean {
    const blockers = restartBlockersOf(session);
    return blockers.running.length > 0 || blockers.waiting.length > 0;
  }

  /**
   * Count completed and failed automatic restarts since the last user text.
   * User text includes requests other than AI instructions and delegation-only results, plus human follow-ups within requests.
   */
  private restartChain(session: Session): number {
    const lastUser = session.turns.map(turn => this.isUserTurn(turn)).lastIndexOf(true);
    return (session.compactions ?? []).filter(item => item.kind === 'summary' && (item.status === 'completed' || item.status === 'failed') && item.restart?.auto
      && session.turns.findIndex(turn => turn.id === item.afterTurnId) >= Math.max(lastUser, 0)).length;
  }

  /** User text includes requests other than AI instructions, recovery, or delegation-only results, and any request containing human follow-ups. */
  private isUserTurn(turn: Turn): boolean {
    return (!turn.continuation && !turn.recovery && !(turn.delivery && !turn.prompt.trim() && !turn.attachments?.length))
      || (turn.steers ?? []).some(steer => !steer.delivery);
  }

  /**
   * Measure session length for new_work since the last completed restart or slot compaction. Prefer the slot's latest measured request context tokens,
   * then boundary compaction postTokens, then the slot's user request count. Evaluate once on demand without reading bodies.
   */
  /** Flag every file change event during pending new_work regardless of progress log limits or replacement. */
  private markRestartWork(turn: Turn): void {
    const ask = turn.restartAsk;
    if (ask?.kind === 'new_work' && ask.state === 'pending') ask.afterWork = true;
  }

  /** Whether the session exceeds the new work handoff threshold. */
  private restartLong(session: Session, turn: Turn, length = this.restartLength(session, turn)): boolean {
    return length.tokens !== undefined ? length.tokens >= RESTART_NEW_WORK_TOKENS : length.requests >= RESTART_NEW_WORK_REQUESTS;
  }

  private restartLength(session: Session, turn: Turn): { tokens?: number; requests: number } {
    return restartLengthOf(session, turn, item => this.turnSlot(item), item => this.isUserTurn(item));
  }

  /**
   * On main model restart-and-continue calls, check arguments, documents, outstanding delegations, and consecutive restart limits before recording a suggestion.
   * Return rejection reasons to the model and continue the request. maybeAutoRestart performs the actual restart at request end.
   */
  private async startRestartAsk(sessionId: string, turnId: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean }> {
    // Record call time before asynchronous document checks so intervening user text can cancel the schedule.
    const askedAt = new Date().toISOString();
    const refuse = (text: string) => ({ text, isError: true });
    const R = engineText(ENGINE_TEXT.restartResults, this.languages.engineLanguageOf(this.sessions.get(sessionId)));
    if (this.store.isTemporary(sessionId)) return refuse(engineText(SERVICE_ENGINE_TEXT.toolTemporary, this.languages.engineLanguageOf(this.sessions.get(sessionId))));
    const alive = (): { session: Session; turn: Turn } | undefined => {
      const session = this.sessions.get(sessionId);
      const turn = session?.turns.find(item => item.id === turnId);
      return session && turn && !this.closing && !signal.aborted && RUNNING.has(turn.status) ? { session, turn } : undefined;
    };
    if (!alive()) return refuse(R.ended);
    const kind = args.kind === undefined ? 'batch' : args.kind;
    if (kind !== 'batch' && kind !== 'new_work' && kind !== 'user_asked') return refuse(R.kindInvalid);
    const next = typeof args.next === 'string' ? args.next.trim() : '';
    if (!restartNextOk(kind, next)) return refuse(engineText(RESTART_NEXT_INVALID, this.languages.engineLanguageOf(this.sessions.get(sessionId))));
    if (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.trim().length > 200)) return refuse(R.reasonInvalid);
    const reason = typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim() : '';
    const paths = args.documents === undefined ? [] : args.documents;
    if (!Array.isArray(paths) || paths.length > RESTART_ASK_DOCUMENT_LIMIT) return refuse(R.documentsLimit(RESTART_ASK_DOCUMENT_LIMIT));
    const first = alive()!;
    const known = this.knownDocuments(first.session);
    const projectPath = first.session.projectPath;
    const documents: RestartDocument[] = [];
    const seen = new Set<string>();
    for (const path of paths) {
      if (typeof path !== 'string' || !path || path.length > 4096 || !isAbsolute(path)) return refuse(R.documentPath(String(path).slice(0, 200)));
      let real: string;
      try {
        real = await realpath(path);
        if (!(await stat(real)).isFile()) return refuse(R.notFile(path));
      } catch { return refuse(R.notFound(path)); }
      if (seen.has(real)) continue;
      seen.add(real);
      // Use existing session attachment or result records when available. Otherwise require repository documents inside the workspace and reject links leading outside.
      const recorded = known.get(path) ?? [...known.values()].find(doc => samePath(doc.path, real));
      if (recorded) { documents.push(recorded); continue; }
      let root: string;
      try { root = await realpath(projectPath); } catch { return refuse(R.folderUnknown); }
      if (!withinPath(root, real)) return refuse(R.outside(path));
      documents.push({ name: basename(real), path: real, source: 'project' });
    }
    // Recheck current state because the request may have ended or delegations changed during validation.
    const now = alive();
    if (!now) return refuse(R.ended);
    const { session, turn } = now;
    const blockers = restartBlockersOf(session);
    if (blockers.running.length || blockers.waiting.length) {
      const left = restartBlockerDetails(blockers, this.languages.engineLanguageOf(session));
      return refuse(kind === 'new_work' ? R.delegationsLeftNewWork(left) : R.delegationsLeft(left));
    }
    if (session.queue?.some(item => restartUserInput(item))
      || turn.steers?.some(steer => restartUserInput(steer, askedAt))) return refuse(R.userFirst);
    // Reject new work and batches without recording suggestions in short sessions. Restarting every short batch increases main model cost.
    if (kind !== 'user_asked') {
      const length = this.restartLength(session, turn);
      if (!this.restartLong(session, turn, length)) return refuse(kind === 'new_work' ? R.shortConversation(length.tokens, length.requests) : R.shortConversationBatch);
    }
    // Without next there is no fallback instruction for this session if summary fails. Check beginRestart's fork and history summary paths first.
    if (!next) {
      const target = this.restartTarget(session, turn.execution);
      if (!target || target.problem || this.restartRoutes(session, turn.execution, target).error) {
        return refuse(R.summaryUnavailable);
      }
    }
    const chain = this.restartChain(session) >= RESTART_CHAIN_LIMIT;
    // Resultless interruptions and delegations awaiting only parked delivery do not block restart. Prefix notices without marking delivery. Omit notices at the limit.
    const notices = chain || !next ? [] : blockers.notices;
    // Preserve file changes since the prior schedule even when rescheduling in the same request.
    const afterWork = kind === 'new_work' && turn.restartAsk?.kind === 'new_work' && turn.restartAsk.afterWork === true;
    const ask: RestartAsk = { id: randomUUID(), next: next ? `${restartNoticeLines(notices, chain ? [] : blockers.parked, this.languages.textLanguageOf(session), 'reserve')}${next}` : '', ...(reason ? { reason } : {}), kind, ...(afterWork ? { afterWork: true as const } : {}), documents, askedAt,
      state: chain ? 'skipped' : 'pending',
      ...(chain ? { stateReason: `사용자 글 없이 새로 시작을 ${RESTART_CHAIN_LIMIT}번 이어 했어` } : {}) };
    // Repeated calls in one request replace the ID. Retain suggestions even at the limit to prefill confirmation.
    const copy = this.store.copyForSave(session);
    copy.turns.find(item => item.id === turn.id)!.restartAsk = ask;
    try { this.store.save(copy); }
    catch (error) {
      this.storage.set(error);
      return refuse(R.saveFailed(message(error)));
    }
    // Confirm notices when completeRestart sends the first request. On repeat calls drop the prior list and rebuild from outstanding notices.
    if (turn.restartAsk) this.restartNoticeIds.delete(turn.restartAsk.id);
    if (notices.length) this.restartNoticeIds.set(ask.id, notices.map(item => item.id));
    turn.restartAsk = structuredClone(ask);
    this.changed();
    if (chain) return refuse(R.chain(RESTART_CHAIN_LIMIT));
    return { text: kind === 'new_work' ? R.acceptedAutoNewWork : next ? R.acceptedAuto : R.acceptedWait };
  }

  /**
   * Record the handoff summary and free the run slot. Preserve original session text and engine bindings. Continue the queue on success or failure,
   * but hold on stop as with request stops. Subtract inherited engine conversation totals to record only incremental fork cost.
   */
  private async runSummary(session: Session, record: Compaction, controller: AbortController, prompt: string,
    fallback?: () => SummaryJob): Promise<void> {
    const started = Date.now();
    const userMcp = this.settings.claudeUserMcp === true;
    const webOf = session.web ? { web: structuredClone(session.web) } : {};
    try {
      let result: SummarizeResult;
      try {
        result = await this.engines[record.engine].summarize!({ projectPath: session.projectPath, model: record.model,
          ...(record.threadId ? { threadId: record.threadId } : {}), prompt, signal: controller.signal, userMcp, account: this.refOf(record.account), answerLanguageName: this.answerLanguageNameFor(session), ...this.languages.ofRun(session), appActions: this.appActionsOn(), commonMemory: !session.temporary && !session.memoryOff, ...webOf });
      } catch (error) {
        // Record original engine and account limits before fallback.
        this.markWorkerLimited(record.engine, record.account, error);
        // If the original conversation is missing or its engine or account fails quota or authentication checks, let the receiving engine summarize app history once.
        // Also check quota and login text because some engines report summary errors only as text (Claude).
        const unusable = (error instanceof EngineFailure && (error.failure === 'usage-limit' || error.failure === 'auth'))
          || /usage limit|hit your (?:\w+ )?limit|limit reached|rate limit|out of (?:extra usage|credits)|not logged in|please run \/login|authentication/i.test(message(error));
        if (!(error instanceof ThreadLostError || unusable) || !fallback || controller.signal.aborted) throw error;
        const job = fallback();
        this.checkSummaryTarget(job);
        record.engine = job.engine;
        if (job.account) record.account = job.account; else delete record.account;
        record.model = job.model;
        record.source = 'record';
        record.fellBack = true;
        record.coversTurnId = job.coversTurnId;
        record.inputTurns = job.inputTurns ?? 0;
        record.skippedTurns = job.skippedTurns ?? 0;
        delete record.threadId;
        this.changed();
        result = await this.engines[record.engine].summarize!({ projectPath: session.projectPath, model: record.model, prompt: job.prompt,
          signal: controller.signal, userMcp, account: this.refOf(record.account), answerLanguageName: this.answerLanguageNameFor(session), ...this.languages.ofRun(session), appActions: this.appActionsOn(), commonMemory: !session.temporary && !session.memoryOff, ...webOf })
          .catch(failure => { this.markWorkerLimited(record.engine, record.account, failure); throw failure; });
      }
      const cleaned = cleanSummary(result.text);
      // Pass engine usage and costs to catch for failures and stops after receiving results.
      const known = { partial: { usage: result.usage, costUsd: result.costTotalUsd } };
      if (!cleaned.summary) throw emptySummaryError(record.engine, known);
      // Honor prior stop signals even if the summary returns successfully.
      if (controller.signal.aborted) throw stoppedSummaryError(known);
      record.status = 'completed';
      record.summary = cleaned.summary;
      if (cleaned.summaryTail) record.summaryTail = cleaned.summaryTail;
      record.durationMs = result.durationMs ?? Date.now() - started;
      if (result.usage) record.usage = result.usage;
      const binding = session.engineThreads?.[threadSlot(record.engine, record.account)];
      if (result.costTotalUsd !== undefined) {
        if (record.source === 'record') record.costUsd = result.costTotalUsd;
        else if (binding && binding.threadId === record.threadId && binding.costTotalUsd !== undefined && result.costTotalUsd >= binding.costTotalUsd) {
          record.costUsd = Math.round((result.costTotalUsd - binding.costTotalUsd) * 1e6) / 1e6;
        }
      }
      // Restart here for restart summaries. Measure fork costs using bindings before clearing them.
      // Commit cleared bindings, completed record and suggestion, and queued next instructions in one save below.
      if (record.restart) this.completeRestart(session, record);
    } catch (error) {
      record.status = (error instanceof Error && error.name === 'AbortError') || controller.signal.aborted ? 'interrupted' : 'failed';
      if (record.status === 'failed') Object.assign(record, failedFields(message(error), error));
      // Worker summaries (Grok) include reported usage and costs as partial even on stop or failure. Preserve known values.
      const partial = (error as { partial?: { usage?: Usage | null; costUsd?: number } } | undefined)?.partial;
      if (partial?.usage) record.usage = partial.usage;
      if (record.source === 'record' && partial?.costUsd !== undefined) record.costUsd = partial.costUsd;
      // On suggested restart failure or stop, give the suggestion the same status.
      const ownerTurn = record.restart?.askId ? session.turns.find(turn => turn.restartAsk?.id === record.restart!.askId) : undefined;
      const owner = ownerTurn?.restartAsk;
      if (owner) { owner.state = record.status === 'interrupted' ? 'interrupted' : 'failed'; if (record.error) owner.stateReason = record.error.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''); else delete owner.stateReason; }
      // On automatic restart summary failure, queue the notice and next in the current session for the save below. Exclude stops and manual runs.
      if (record.status === 'failed' && record.restart?.auto && record.restart.next) {
        session.queue = queueRestartNext(session.queue ?? [], ownerTurn, record.restart.askId ?? randomUUID(), `${engineText(ENGINE_TEXT.restartResults, this.languages.textLanguageOf(session)).failedContinue(record.error ?? '')}\n\n${record.restart.next}`, record.id);
      }
    }
    this.budget.compactionEnded(session, record.id);
    record.completedAt = new Date().toISOString();
    session.updatedAt = record.completedAt;
    try { this.store.save(session); }
    catch (error) {
      this.storage.set(error);
      this.reportError(`넘길 요약 결과를 저장하지 못했어. ${message(error)}`);
    } finally {
      this.active.delete(session.id);
      this.changed();
    }
    if (this.closing) return;
    // Summary slot released. Run pending applies first. drain below skips applying sessions.
    this.settleAllMainApplies();
    if (record.status === 'interrupted') { const stopped = stoppedHold(); this.holdQueue(session, stopped.text, false, undefined, stopped.i18n); }
    else this.drain(session);
    checkReport(session.id, this.subSessionDeps);
    this.budget.maybeClose(session);
  }

  private async recordAppWrite(path: string, version: string | undefined): Promise<void> {
    if (!version || !/^[a-f\d]{64}$/.test(version)) return;
    const real = join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path));
    const list = (this.appWrites.get(real) ?? []).filter(item => item !== version);
    list.push(version);
    this.appWrites.delete(real);
    this.appWrites.set(real, list.slice(-20));
    while (this.appWrites.size > 2000) this.appWrites.delete(this.appWrites.keys().next().value as string);
  }

  private sessionIsTemporary(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.temporary) || this.store.isTemporary(sessionId);
  }

  /** Send policy rejections to devices with code 'policy' and the protocol code (src/remote/refusal.ts). */
  private policyRefusal(text: string, code: 'policy' | 'run-limit' = 'policy', i18n?: WireText): Error {
    return Object.assign(new Error(text), { code, ...(i18n ? { i18n } : {}) });
  }


  private versionDeps(): FileVersionDeps {
    return {
      store: this.store, vault: this.checkpoints,
      session: id => this.sessions.get(id),
      appWrites: path => this.appWrites.get(path) ?? [],
    };
  }

  /** Version bytes for desktop copy saving, up to 20 MiB. Unavailable to remote origins (runtime.ts). */
  async versionBytes(folder: unknown, path: unknown, id: unknown): Promise<{ name: string; bytes: Uint8Array }> {
    if (typeof folder !== 'string' || typeof path !== 'string' || typeof id !== 'string' || !path || !id || id.length > 128) throw new WireError(wire('wireRequests.service.boardSaveUnknown'), '저장할 버전을 확인할 수 없어.');
    let checked: string;
    try { checked = this.checkedProject(folder, '연 폴더'); }
    catch (error) { throw Object.assign(new WireError(wire('wireRequests.service.folderCheckFailed', wireReason(error)), `폴더를 확인할 수 없어. ${message(error)}`), { code: (error as { code?: unknown }).code }); }
    const found = await readVersionBytes(this.versionDeps(), checked, path, id);
    return { name: found.name, bytes: new Uint8Array(found.bytes) };
  }

  /** Attach selected version bytes to the session using the paste procedure. Always copy. */
  private async attachVersion(folder: string, path: string, id: string, sessionId: string): Promise<ChangesResult> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
    if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.attachPreparing'), '첨부를 준비하고 있어. 끝난 뒤 다시 눌러 줘.');
    this.requireFileMutation(session);
    return this.attachCopyOf(session, () => readVersionBytes(this.versionDeps(), folder, path, id));
  }

  /**
   * Attach copied bytes to the session. Mark preparation before the first asynchronous read to prevent overlapping attachments in this session.
   * Recheck attachment count immediately before confirmation and discard the copy if over limit.
   */
  private async attachCopyOf(session: Session, read: () => Promise<{ name: string; bytes: Uint8Array }>): Promise<ChangesResult> {
    if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.attachPreparing'), '첨부를 준비하고 있어. 끝난 뒤 다시 눌러 줘.');
    if ((session.pendingAttachments?.length ?? 0) >= ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
    this.preparing.add(session.id);
    try {
      const found = await read();
      const files = await this.writableFilesFor(session.id);
      const file = await files.importVersionCopy(attachmentRoot(this.fileTargetDeps, session.id), session.id, found.name, found.bytes);
      try {
        if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachStateChanged'), '가져오는 동안 앱 상태가 바뀌어 첨부를 확정하지 않았어.');
        this.checkedProject(session.projectPath);
        const next = this.commitPendingAttachments(session.id, appendPendingAttachments([file]));
        this.startReads(next, [file]);
        return { attached: { sessionId: next.id, attachmentId: file.id, name: file.name, size: file.size } };
      } catch (error) {
        await files.removeCopy(session.id, file.id, file.name, false).catch(() => undefined);
        throw error;
      }
    } finally { this.donePreparing(session.id); }
  }

  /** Verify session, request, and path before reading generated image bytes. Root access at the real generated_images directory under that Codex home. */
  private async generatedImageBytes(sessionId: string, turnId: string, path: string): Promise<{ session: Session; name: string; bytes: Buffer }> {
    const { sessionId: owner, file, root } = fileTarget(this.fileTargetDeps, { sessionId, turnId, generatedPath: path });
    const session = this.sessions.get(sessionId);
    if (!session || owner !== sessionId || !root) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
    const found = await this.filesFor(sessionId).readImageFile(root, (file as { path: string }).path);
    return { session, name: found.name, bytes: found.bytes };
  }

  /** Save generated images directly under the session workspace without overwriting. Reject temporary sessions. */
  private async saveGeneratedImage(sessionId: string, turnId: string, path: string): Promise<ChangesResult> {
    if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    if (this.store.isTemporary(sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    const found = await this.generatedImageBytes(sessionId, turnId, path);
    const folder = this.checkedProject(found.session.projectPath);
    const saved = await writeNewCopy(folder, found.name, found.bytes, await realpath(folder));
    await this.recordAppWrite(saved.path, createHash('sha256').update(found.bytes).digest('hex'));
    return { saved: { conflict: false, path: saved.path, name: saved.name } };
  }

  /** Save the browser action log as one HTML file directly under the session workspace without overwriting. Reject temporary sessions. */
  private async saveBrowserRecord(sessionId: string, turnId: string): Promise<ChangesResult> {
    if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    if (this.store.isTemporary(sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    const { session, turn } = browserRecordTurn(this.sessions.get(sessionId), turnId);
    const folder = this.checkedProject(session.projectPath);
    const { name, bytes } = await browserRecordFile({ directory: this.store.directory }, sessionId, turn);
    const saved = await writeNewCopy(folder, name, bytes, await realpath(folder));
    await this.recordAppWrite(saved.path, createHash('sha256').update(bytes).digest('hex'));
    return { saved: { conflict: false, path: saved.path, name: saved.name } };
  }

  /** Attach generated image bytes to the target session using the version copy procedure (20 MiB). */
  private async attachGeneratedImage(sessionId: string, turnId: string, path: string, targetSessionId: string): Promise<ChangesResult> {
    if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    const session = this.sessions.get(targetSessionId);
    if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
    if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.attachPreparing'), '첨부를 준비하고 있어. 끝난 뒤 다시 눌러 줘.');
    this.requireFileMutation(session);
    return this.attachCopyOf(session, () => this.generatedImageBytes(sessionId, turnId, path));
  }

  /**
   * Reattach session files from requests, follow-ups, queued requests, or pending attachments as new pending attachments in the target session.
   * Validate stored copies as for branch copies and assign new target store IDs (up to 20 MiB). Preserve reference paths after workspace attachment checks.
   */
  private async attachStoredAttachment(sessionId: string, attachmentId: string, targetSessionId: string): Promise<ChangesResult> {
    if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    const source = this.sessions.get(sessionId);
    if (!source) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
    const session = this.sessions.get(targetSessionId);
    if (!session) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
    const stored = [
      ...source.turns.flatMap(turn => [...(turn.attachments ?? []), ...(turn.steers ?? []).flatMap(steer => steer.attachments ?? [])]),
      ...(source.queue ?? []).flatMap(item => item.attachments ?? []),
      ...(source.pendingAttachments ?? []),
    ].find(file => file.id === attachmentId);
    if (!stored) throw new WireError(wire('wireRequests.service.reattachNotFound'), '다시 붙일 첨부를 찾을 수 없어.');
    if (this.preparing.has(session.id)) throw new WireError(wire('wireRequests.service.attachPreparing'), '첨부를 준비하고 있어. 끝난 뒤 다시 눌러 줘.');
    this.requireFileMutation(session);
    if ((session.pendingAttachments?.length ?? 0) >= ATTACHMENTS_PER_REQUEST) throw new WireError(ATTACH_LIMIT_WIRE, ATTACH_LIMIT_TEXT);
    if (stored.mode === 'reference') {
      const folder = this.checkedProject(session.projectPath);
      if (!within(folder, stored.path)) throw new WireError(wire('wireRequests.service.reattachInsideFolderOnly'), '이 대화의 작업 폴더 안 파일만 다시 첨부할 수 있어.');
      await this.importFiles(session.id, [stored.path]);
      const added = this.sessions.get(session.id)?.pendingAttachments?.slice(-1)[0];
      if (!added) throw new WireError(wire('wireRequests.service.attachSessionMissing'), '첨부할 대화를 찾을 수 없어.');
      return { attached: { sessionId: session.id, attachmentId: added.id, name: added.name, size: added.size } };
    }
    if (stored.size > 20 * 1024 * 1024) throw new WireError(wire('wireRequests.service.reattachCopyTooBig'), '보관 사본은 20 MiB까지 다시 첨부할 수 있어.');
    const files = await this.writableFilesFor(session.id);
    // Temporary and ordinary sessions use separate stores. Never copy between them.
    if (files !== this.filesFor(sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    this.preparing.add(session.id);
    try {
      const made = await files.duplicateCopies(attachmentRoot(this.fileTargetDeps, session.id), sessionId, session.id, [stored]);
      try {
        const copy = made.results[0];
        if (typeof copy === 'string') throw new WireError(wire('wireRequests.service.reattachCopyUnreadable'), '보관한 첨부 사본을 읽지 못했어.');
        const { scene: _scene, origin: _origin, ...plain } = copy; // Reselecting a single image drops its video group. The attaching side determines origin.
        const file: Attachment = { ...plain, createdAt: new Date().toISOString() };
        if (this.closing || this.storage.error) throw new WireError(wire('wireRequests.service.attachStateChanged'), '가져오는 동안 앱 상태가 바뀌어 첨부를 확정하지 않았어.');
        this.checkedProject(session.projectPath);
        const next = this.commitPendingAttachments(session.id, appendPendingAttachments([file]));
        this.startReads(next, [file]);
        return { attached: { sessionId: next.id, attachmentId: file.id, name: file.name, size: file.size } };
      } catch (error) {
        await made.discard();
        throw error;
      }
    } finally { this.donePreparing(session.id); }
  }

  /** Changes view requires a folder inside the app workspace. */
  async changes(value: unknown): Promise<ChangesResult> {
    const action = changesAction(value);
    if (action.kind === 'save-browser-record') return this.saveBrowserRecord(action.sessionId, action.turnId);
    if (action.kind === 'save-generated-image') return this.saveGeneratedImage(action.sessionId, action.turnId, action.path);
    if (action.kind === 'generated-attach') return this.attachGeneratedImage(action.sessionId, action.turnId, action.path, action.targetSessionId);
    if (action.kind === 'attachment-attach') return this.attachStoredAttachment(action.sessionId, action.attachmentId, action.targetSessionId);
    if (action.kind === 'read-git-settings' || action.kind === 'git-settings-author' || action.kind === 'git-settings-gh'
      || action.kind === 'git-settings-check' || action.kind === 'git-settings-install' || action.kind === 'git-settings-gh-link' || action.kind === 'git-settings-ssh-key') {
      return this.gitSettings(action);
    }
    let folder: string;
    try { folder = this.checkedProject(action.folder, '연 폴더', undefined, isChangesPanelRead(action.kind) ? {} : undefined); }
    catch (error) { throw Object.assign(new WireError(wire('wireRequests.service.folderCheckFailed', wireReason(error)), `폴더를 확인할 수 없어. ${message(error)}`), { code: (error as { code?: unknown }).code }); }
    if (isHistoryAction(action)) return handleHistory(action, folder);
    if (action.kind === 'list-file-versions') return { versions: await listFileVersions(this.versionDeps(), folder, action.path) };
    if (action.kind === 'read-file-version') return { version: await readFileVersion(this.versionDeps(), folder, action.path, action.id, action.base) };
    if (action.kind === 'read-file-version-image') return { versionImage: await readFileVersionImage(this.versionDeps(), folder, action.path, action.id, action.base) };
    if (action.kind === 'version-attach') {
      if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
      return this.attachVersion(folder, action.path, action.id, action.sessionId);
    }
    if (action.kind === 'read-github') {
      if (action.refresh === true && this.projectRelocateDeps.adminHeld(folder)) throw new WireError(wire('wireWork.relocate.githubHeld'), /* i18n-keep: Korean fallback for the wire key */ '이 폴더는 지금 관리 작업이 쓰고 있어 GitHub 상태를 새로 읽지 않았어. 끝난 뒤 다시 시도해줘.');
      // Opening the PR pane marks unseen check completion events for PRs at this folder's head as seen.
      if (action.seen === true) await markChecksSeen(this.store, folder);
      return { github: await readGithub(this.store, folder, action.refresh === true) };
    }
    if (action.kind === 'read-pr-draft') return { prDraft: await readPrDraft(this.store, folder, action.base, await this.prDraftDeps(folder, action.sessionId)) };
    if (action.kind === 'read-issues') return { issues: await readIssues(folder, action.search) };
    if (action.kind === 'read-issue') return { issue: await readIssue(folder, action.number) };
    if (action.kind === 'read-check-log') return { checkLog: await readCheckLog(this.store, folder, action.number, action.runId, action.jobId, action) };
    if (action.kind === 'read-pr-reviews') return { reviews: await readPrReviews(this.store, folder, action.number) };
    if ((action.kind === 'link-issue' || action.kind === 'pr-create') && action.sessionId !== undefined && this.store.isTemporary(action.sessionId)) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    if (action.kind === 'link-issue') {
      // Record only when the session exists and its real workspace path equals folder.
      if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
      const session = this.sessions.get(action.sessionId);
      if (!session) throw new WireError(wire('wireRequests.service.sessionMissing'), '대화를 찾을 수 없어.');
      const real = await realpath(folder).catch(() => folder);
      if (!samePath(await realpath(session.projectPath).catch(() => session.projectPath), real)) throw new WireError(wire('wireRequests.service.notSessionFolder'), '이 대화의 작업 폴더가 아니야.');
      return { issueLink: await linkIssue(this.store, folder, action.sessionId, action.number) };
    }
    if (action.kind === 'pr-create') {
      if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
      const deps = await this.prDraftDeps(folder);
      // Create under the same repository lock as branch creation, switching, and renaming to prevent pushing or setting tracking on the wrong branch.
      const top = await this.branchRoot(folder).catch(() => folder);
      return { prCreate: await this.withRepoLock(top, () => createPr(this.store, folder, action, deps)) };
    }
    if (!isChangesPanelRead(action.kind) && this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    // Worktrees share remote-tracking refs. Run remote operations under the same repository lock as merges and branch switches.
    const locked = action.kind === 'fetch' || action.kind === 'pull' || action.kind === 'push';
    const top = locked ? await this.branchRoot(folder).catch(() => folder) : folder;
    const result = locked ? await this.withRepoLock(top, () => this.gitChanges.handle(action, folder)) : await this.gitChanges.handle(action, folder);
    // After a successful app push, schedule a prompt check of the folder's open PRs. Push exceptions bypass this point.
    if (action.kind === 'push') void githubPushed(folder);
    return result;
  }

  /**
   * Git settings page. Validate any folder with checkedProject and derive hosts from all registered project remotes.
   * Read only on page open or explicit refresh.
   */
  private async gitSettings(action: Extract<GithubAction, { kind: 'read-git-settings' | 'git-settings-author' | 'git-settings-gh'
    | 'git-settings-check' | 'git-settings-install' | 'git-settings-gh-link' | 'git-settings-ssh-key' }>): Promise<ChangesResult> {
    if (action.kind !== 'read-git-settings' && this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    if (action.kind === 'git-settings-gh') return { gitSettingsGh: await ghAccountOp(action.op, action.host, action.user) };
    if (action.kind === 'git-settings-check') return { gitSettingsCheck: await checkGitHost([...this.projects.values()].map(project => project.path), action.host) };
    if (action.kind === 'git-settings-install') return { gitSettingsInstall: await gitInstall(action.tool) };
    if (action.kind === 'git-settings-gh-link') return { gitSettingsGhLink: await ghLink(action.host, action.undo === true, this.store.directory) };
    if (action.kind === 'git-settings-ssh-key') return { gitSettingsSshKey: await readSshKey() };
    let folder: string | undefined;
    if (action.folder !== undefined) {
      try { folder = this.checkedProject(action.folder, '연 폴더'); }
      catch (error) { throw Object.assign(new WireError(wire('wireRequests.service.folderCheckFailed', wireReason(error)), `폴더를 확인할 수 없어. ${message(error)}`), { code: (error as { code?: unknown }).code }); }
    }
    if (action.kind === 'git-settings-author') return { gitSettingsAuthor: await setGitAuthor(action, folder, () => this.changed()) };
    return { gitSettings: await readGitSettings([...this.projects.values()].map(project => project.path), folder, action.refresh === true, action.part, this.store.directory) };
  }

  /**
   * Service inputs for check notifications and monitoring. Prefer the PR creator session if present, then the most recent session linked to the app worktree,
   * then the latest session with the same real workspace path. If none exists, record without notifying.
   */
  private githubHooks(): GithubHooks {
    const latest = (ids: Iterable<string>): string | undefined => [...ids].map(id => this.sessions.get(id)).filter((item): item is Session => item !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.id;
    return {
      changed: () => this.changed(),
      changedSession: sessionId => this.changed(sessionId),
      recipient: async pr => {
        const created = (pr as { createdSession?: string }).createdSession;
        if (created && this.sessions.has(created)) return created;
        const folder = pr.folder;
        if (!folder) return undefined;
        const worktree = this.worktrees.views(() => undefined, null).find(record => record.kind === 'worktree' && record.stage !== 'removed' && samePath(record.dir, folder));
        const linked = worktree ? latest(worktree.sessionIds) : undefined;
        if (linked) return linked;
        const same: string[] = [];
        for (const session of this.sessions.values()) if (samePath(await realpath(session.projectPath).catch(() => session.projectPath), folder)) same.push(session.id);
        return latest(same);
      },
      announce: (sessionId, checks, body, bodyI18n) => {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        this.announce(session, { kind: 'checks', body, bodyI18n, checks });
        // Failures add attention items. Refresh the session and count immediately because only updates without IDs trigger recounts.
        this.changed(sessionId);
        this.changed();
      },
      remoteMerged: (folder, merge) => this.worktrees.addRemoteMerge(folder, merge),
    };
  }

  /** For the sidebar worktree chip set pr to the most recently updated PR matching the real folder path, preferring open PRs. */
  worktreeViews(): WorktreeView[] {
    const views = this.worktrees.views(id => this.sessions.get(id)?.title, this.workspace.path);
    const preferred = this.store.githubPrsForViews(views.flatMap(view => view.kind === 'worktree' && view.stage !== 'removed' ? [view.dir] : []));
    return views.map(view => {
      if (view.kind !== 'worktree' || view.stage === 'removed') return view;
      const pr = preferred.get(view.dir);
      if (!pr || typeof pr.number !== 'number' || typeof pr.url !== 'string') return view;
      return { ...view, pr: { number: pr.number, state: pr.state as GithubPrRecord['state'], isDraft: pr.isDraft === true, checksSummary: pr.checksSummary as GithubChecksSummary, url: pr.url } };
    });
  }

  /**
   * PR creation receives the app worktree's baseRef when applicable, session existence checks, and verification candidates.
   * Include the latest 20 requests completed after since in sessions sharing this real workspace with verified or unverified result report fields. Omit raw prompts.
   */
  private async prDraftDeps(folder: string, sessionId?: string): Promise<PrDraftDeps> {
    const real = await realpath(folder).catch(() => folder);
    const worktree = this.worktrees.views(() => undefined, null).find(record => record.kind === 'worktree' && record.stage !== 'removed' && record.dir === real);
    const sessions = [...this.sessions.values()];
    const folders = new Map<string, string>();
    for (const session of sessions) folders.set(session.id, await realpath(session.projectPath).catch(() => session.projectPath));
    return {
      ...(worktree?.baseRef ? { worktreeBaseRef: worktree.baseRef } : {}),
      sessionExists: id => this.sessions.has(id),
      // Look for issue links first in the requesting session if in this folder, then linked app worktree sessions newest first.
      issueSessions: () => {
        const ids: string[] = [];
        if (sessionId && folders.get(sessionId) === real) ids.push(sessionId);
        if (worktree) ids.push(...worktree.sessionIds.filter(id => this.sessions.has(id)).sort((a, b) => this.sessions.get(b)!.updatedAt.localeCompare(this.sessions.get(a)!.updatedAt)));
        return ids;
      },
      verify: since => {
        const after = Date.parse(since);
        const found: GithubVerifyItem[] = [];
        for (const session of sessions) {
          if (folders.get(session.id) !== real) continue;
          for (const turn of session.turns) {
            const finished = turn.completedAt ? Date.parse(turn.completedAt) : NaN;
            const verified = turn.report?.verified ?? [];
            const unverified = turn.report?.unverified ?? [];
            if (!Number.isFinite(finished) || !Number.isFinite(after) || finished <= after || (!verified.length && !unverified.length)) continue;
            found.push({ sessionId: session.id, turnId: turn.id, sessionTitle: session.title, finishedAt: turn.completedAt!, verified: [...verified], unverified: [...unverified] });
          }
        }
        return found.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt)).slice(0, 20);
      },
    };
  }

  /** Project files require a folder inside the app workspace. */
  async projectFiles(value: unknown): Promise<ProjectFilesResult> {
    const action = projectFilesAction(value);
    let folder: string;
    try { folder = this.checkedProject(action.folder, '연 폴더'); }
    catch (error) { throw Object.assign(new WireError(wire('wireRequests.service.folderCheckFailed', wireReason(error)), `폴더를 확인할 수 없어. ${message(error)}`), { code: (error as { code?: unknown }).code }); }
    if ((action.kind === 'write-text' || action.kind === 'create' || action.kind === 'rename' || action.kind === 'trash' || (action.kind === 'replace' && action.mode === 'apply')) && this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    // Immediately before approving rewind deletion, compare the current file against the content targeted for deletion.
    if (action.kind === 'trash' && action.restoreOp !== undefined) {
      const checked = await this.fileRestore.checkTrash(action.restoreOp, folder, action.path);
      if ('refused' in checked) return { trashed: false, reason: checked.refused };
      // Bind the verified content hash to approval for another check immediately before moving.
      const result = await this.projectFileAccess.handle(action, folder);
      return result.trash ? { ...result, trash: { ...result.trash, expect: checked.expect } } : result;
    }
    return this.projectFileAccess.handle(action, folder);
  }


  // ---- Engine terminal ----

  /**
   * Terminal launch specification requested by the main process. Clear event files and resume started sessions or open new ones with the same ID.
   * Pass environment differences as changed values (set) and missing names (unset) relative to the runtime. The main process overlays them on the terminal environment.
   */
  async terminalLaunch(sessionId: unknown): Promise<EngineLaunch> {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
    const session = this.sessions.get(sessionId);
    if (session?.temporary) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    if (!session?.terminal) throw new WireError(wire('wireRequests.service.terminalSessionMissing'), '엔진 터미널 대화를 찾을 수 없어.');
    const engine = session.engine ?? 'codex';
    if (!ENGINE_IDS.includes(engine)) throw new WireError(wire('wireRequests.service.terminalEngineUnknown'), '이 버전이 모르는 엔진이라 터미널을 열 수 없어.');
    if (isAcpEngine(engine)) throw new WireError(wire('wireRequests.service.terminalNotOpenable'), '이 엔진은 터미널로 열 수 없습니다.');
    // Count this run ID as a child from reservation. Reject during installation and remove only this ID on prelaunch failure.
    const { run } = holdEngineTerminal(session.id, engine);
    try {
    if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    if (this.workspace.restartRequired) throw new WireError(wire('wireRequests.service.workspaceRestartOpen'), '새 작업 폴더를 저장했어. 앱을 다시 시작한 뒤 열어 줘.');
    const linked = this.accountById(session.account);
    if (linked?.provider || linked?.providerInvalid) throw new WireError(PROVIDER_TERMINAL_WIRE, PROVIDER_TERMINAL_MESSAGE);
    // Block terminal sessions using removed engine logins.
    if (!session.account) this.assertEngineLogin(engine);
    const cwd = this.checkedProject(session.noFolder ? await prepareNoFolder(this.store.directory, session.id) : session.projectPath);
    // Reserve a write claim when opening an engine terminal and release only on confirmed exit (terminalExited). Block overlapping targets claimed by another session.
    // After awaiting real path resolution, check overlap and reserve synchronously.
    // Folderless sessions share an empty neutral directory and take no write claims.
    const terminalKey = session.noFolder ? '' : await writeTargetKey(cwd).catch(error => { throw new WireError(wire('wireRequests.service.terminalKeyUnknown', wireReason(error)), `작업 폴더의 실제 경로를 확인하지 못해 터미널을 열지 않았어. ${message(error)}`); });
    const terminalHolder = session.noFolder ? undefined : this.reserveWrite(terminalHoldId(session.id, run), 'terminal', session.id, terminalKey);
    if (terminalHolder) throw new WireError(wire('wireRequests.service.terminalHolderRunning', { holder: withBatchim(this.waitingForOf(terminalHolder).title, '이/가'), ...{ holderEn: (held => held.titleI18n ? wireLocal(held.titleI18n, held.title, 'en') : held.title)(this.waitingForOf(terminalHolder)) } }), `${withBatchim(this.waitingForOf(terminalHolder).title, '이/가')} 도는 중이라 터미널을 열지 않았어.`);
    const account = this.refOf(session.account);
    if (engine !== 'codex' && !session.terminal.cliSession) this.saveSession(session, next => { next.terminal!.cliSession = randomUUID(); });
    const terminal = session.terminal!;
    let resumed = Boolean(terminal.started && terminal.cliSession);
    const events = await this.terminalEvents.reset(session.id, run);
    let file: string;
    let args: string[];
    let env: NodeJS.ProcessEnv;
    if (engine === 'claude') {
      file = await findClaudeBinary();
      env = claudeEnvironment(account);
      // Resume if the CLI saved a conversation even without a first request hook on Windows.
      if (!resumed && await cliSessionSaved('claude', env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), terminal.cliSession!)) resumed = true;
      const hooks = claudeHookSettings();
      await this.skills.prepareRun('claude', cwd, account?.id);
      const overrides = claudeSkillOverrides(cwd, account?.home);
      const settings = Object.keys(overrides).length ? JSON.stringify({ ...(hooks ? JSON.parse(hooks) as Record<string, unknown> : {}), ...overrides }) : hooks;
      args = [resumed ? '--resume' : '--session-id', terminal.cliSession!, ...(settings ? ['--settings', settings] : [])];
    } else if (engine === 'grok') {
      file = await findGrokBinary();
      const prepared = await prepareGrokHome(this.store.directory, account);
      // Require the app's Grok directory and dedicated reader socket to prevent writes to the host Grok directory.
      if (!prepared.env.GROK_HOME?.startsWith(this.store.directory) || (process.platform !== 'win32' && !prepared.leader.length)) {
        throw new WireError(wire('wireRequests.service.grokFolderNotReady'), '앱 Grok 폴더를 준비하지 못해 Grok 터미널을 띄우지 않았어.');
      }
      if (!resumed && await cliSessionSaved('grok', prepared.home, terminal.cliSession!)) resumed = true;
      args = [...prepared.leader, resumed ? '--resume' : '--session-id', terminal.cliSession!];
      env = prepared.env;
    } else if (engine === 'agy') {
      const threadId = session.engineThreads?.[threadSlot(engine, account?.id)]?.threadId;
      const located = await locateAgy();
      if (!located.binary) throw located.detailI18n ? new WireError(located.detailI18n, located.detail) : new Error(located.detail);
      file = located.binary;
      const prepared = await prepareAgyTerminal(this.store.directory, account);
      args = threadId ? ['--conversation', threadId] : [];
      env = prepared.env;
    } else if (engine === 'codex') {
      // On Windows launch with real paths bypassing junctions and npm installation environment variables. Additional accounts share prepareCodexAccount environment and arguments with chats and delegations.
      const codex = await findCodex();
      file = codex.binary;
      const prepared = account ? await prepareCodexAccount(this.store.directory, account, codexEnvironment(codex)) : { env: codexEnvironment(codex), args: [] as string[] };
      args = [...prepared.args, ...codexSkillsOffArgs(cwd), ...(resumed ? ['resume', ...codexNotifyArgs(), terminal.cliSession!] : codexNotifyArgs())];
      env = prepared.env;
    } else {
      throw new WireError(wire('wireRequests.service.terminalNotOpenable'), '이 엔진은 터미널로 열 수 없습니다.');
    }
    env = { ...env, ...this.worktreeEnvFor(cwd), [EVENTS_ENV]: events };
    const set: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined && (value !== process.env[key] || (engine === 'agy' ? /^(PATH|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|HOME|USERPROFILE|GIT_CONFIG_GLOBAL)$/i : /^(PATH|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME)$/i).test(key))) set[key] = value;
    }
    const unset = [...new Set([...Object.keys(process.env), ...(engine === 'codex' && account ? CODEX_ACCOUNT_STRIPPED_ENV : [])])].filter(key => env[key] === undefined);
    const now = new Date().toISOString();
    const before = session.terminal?.state ?? null;
    // Codex lacks a start signal, so mark awaiting input on launch. Claude and Grok enter that state via startup hooks.
    this.saveSession(session, next => {
      if (engine === 'codex') next.terminal!.state = 'waiting'; else delete next.terminal!.state;
      if (resumed) next.terminal!.started = true;
      next.terminal!.stateAt = now;
      next.terminal!.launchedAt = now;
    });
    this.changedGlobal(session.id);
    this.terminalMoved(session, before);
    return { sessionId: session.id, engine, label: ENGINE_LABELS[engine], file, args, cwd, set, unset, resumed, run };
    } catch (error) {
      releaseEngineTerminal(session.id, run);
      this.releaseWrite(terminalHoldId(session.id, run));
      throw error;
    }
  }

  /** Reject terminal opening during installation before reclaiming a slot by idling another terminal. */
  terminalLaunchGuard(sessionId: unknown): null {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new WireError(wire('wireRequests.comments.badRequest'), '잘못된 요청이야.');
    const session = this.sessions.get(sessionId);
    if (session?.temporary) throw new WireError(wire('wireRequests.service.temporaryUnavailable'), TEMPORARY_UNAVAILABLE);
    if (!session?.terminal) throw new WireError(wire('wireRequests.service.terminalSessionMissing'), '엔진 터미널 대화를 찾을 수 없어.');
    const engine = session.engine ?? 'codex';
    if (!ENGINE_IDS.includes(engine)) throw new WireError(wire('wireRequests.service.terminalEngineUnknown'), '이 버전이 모르는 엔진이라 터미널을 열 수 없어.');
    if (isAcpEngine(engine)) throw new WireError(wire('wireRequests.service.terminalNotOpenable'), '이 엔진은 터미널로 열 수 없습니다.');
    if (this.closing) throw new WireError(wire('wireRequests.skills.appClosing'), '앱 종료 중이야.');
    if (this.maintenance) throw new WireError(wire('wireWork.schedule.maintenance'), MAINTENANCE_TEXT);
    assertEngineOpenable(engine);
    return null;
  }

  /**
   * Treat Codex terminal input signals as first requests and turn ends or approval requests as hook events. If the turn ends without a conversation ID,
   * find it in history files to support resumption.
   */
  private async terminalSignal(sessionId: string, signal: 'input' | 'done' | 'asking'): Promise<Snapshot> {
    const session = this.sessions.get(sessionId);
    if (!session?.terminal || (session.engine ?? 'codex') !== 'codex') throw new WireError(wire('wireRequests.service.notCodexTerminal'), 'Codex 터미널 대화가 아니야.');
    // Ignore input while already working. Filter here where terminal state is known.
    if (signal === 'input' && session.terminal.state === 'working') return this.snapshot(sessionId);
    const name = signal === 'input' ? 'userpromptsubmit' : signal === 'done' ? 'agentturncomplete' : 'permissionrequest';
    this.terminalApply(session, [{ name }]);
    if (signal === 'done' && !session.terminal?.cliSession && session.terminal?.launchedAt) {
      const home = session.account ? accountHome(this.store.directory, 'codex', session.account) : hostCodexHome();
      const found = await findCodexSession(home, session.projectPath, session.terminal.launchedAt).catch(() => undefined);
      if (found && this.sessions.get(sessionId)?.terminal && !session.terminal?.cliSession) {
        this.saveSession(session, next => { next.terminal!.cliSession = found; next.terminal!.started = true; });
        this.changedGlobal(session.id);
      }
    }
    return this.snapshot(sessionId);
  }

  /** Mark the terminal visually closed and discard hooks without decrementing the child count. */
  terminalClosed(sessionId: unknown): null {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) return null;
    const session = this.sessions.get(sessionId);
    if (!session?.terminal || session.terminal.state === 'ended') return null;
    const before = session.terminal.state ?? null;
    try { this.saveSession(session, next => { next.terminal!.state = 'ended'; next.terminal!.stateAt = new Date().toISOString(); }); }
    catch (error) { this.reportError(`엔진 터미널 상태를 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.engineTerminalNotSaved', { reason: message(error) })); return null; }
    this.changedGlobal(session.id);
    this.terminalMoved(session, before);
    return null;
  }

  /** On actual engine terminal exit remove only the matching run ID from the child count. */
  terminalExited(sessionId: unknown, run: unknown): null {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId)) return null;
    if (typeof run !== 'number' || !Number.isSafeInteger(run) || run < 1) return null;
    releaseEngineTerminal(sessionId, run);
    this.releaseWrite(terminalHoldId(sessionId, run));
    // After confirmed exit read remaining events one last time and delete the event file.
    void this.terminalEvents.finished(sessionId, run).catch(() => undefined);
    // Terminal login may have changed. Refresh login status for the engine or only the selected additional account.
    const session = this.sessions.get(sessionId);
    const engine = session?.terminal ? session.engine ?? 'codex' : undefined;
    if (this.closing || !(engine === 'claude' || engine === 'codex' || engine === 'agy' || engine === 'grok')) return null;
    this.accountStatus.recheckAfterTerminal(engine, session?.account);
    return null;
  }

  /** Forward terminal state transitions immediately to the main process so the remote gateway can decide phone notifications without rereading the list. */
  private terminalMoved(session: Session, before: string | null, after: string | undefined = session.terminal?.state, final = true): void {
    if (!syncTerminalMove(session, before, after, final, this.subSessionDeps)) return;
    try { this.attentionOut({ kind: 'terminal-state', sessionId: session.id, title: session.title.trim(), before, after }); }
    catch { /* Drop if no channel exists. Notify separately on the next change. */ }
  }

  /** Apply new event file lines to the terminal pane. */
  private terminalLines(sessionId: string, lines: string[]): void {
    const session = this.sessions.get(sessionId);
    if (!session?.terminal) return;
    this.terminalApply(session, lines.map(line => parseHookEvent(line)).filter((event): event is HookEvent => Boolean(event)));
  }

  /** Apply terminal events and save changes. Use the first request text as the title unless already renamed. */
  private terminalApply(session: Session, events: HookEvent[]): void {
    const next = this.store.copyForSave(session);
    // Collect all transitions within a batch. Comparing endpoints alone misses turn end notifications when input and completion arrive together.
    const moves: Array<[string | null, string]> = [];
    let dirty = false;
    for (const event of events) {
      // Discard events from the exiting CLI after the main process closes it. An extra Grok completion hook can otherwise revert closed to awaiting input
      // and produce a false turn end. Clear state at next launch to accept events again.
      if (next.terminal!.state === 'ended' && event.name !== 'sessionstart') continue;
      const now = new Date().toISOString();
      const was = next.terminal!.state ?? null;
      const result = applyHookEvent(next.terminal!, event, now);
      if (!result.changed) continue;
      dirty = true;
      const became = next.terminal!.state;
      if (became && became !== was) moves.push([was, became]);
      if (event.name === 'userpromptsubmit') next.updatedAt = now;
      const fallback = basename(next.projectPath) || next.projectPath;
      if (result.firstPrompt && !next.customTitle && next.title === fallback) {
        next.title = cutTitle(result.firstPrompt) || next.title;
      }
    }
    if (!dirty) return;
    try { this.saveSession(session, target => Object.assign(target, next)); }
    catch (error) { this.reportError(`엔진 터미널 상태를 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.engineTerminalNotSaved', { reason: message(error) })); return; }
    this.changedGlobal(session.id);
    for (const [i, [was, became]] of moves.entries()) this.terminalMoved(session, was, became, i === moves.length - 1);
  }

  /** Modify and save a copy before updating the live session. Leave it untouched on failure. */
  private saveSession(session: Session, mutate: (next: Session) => void): void {
    const next = this.store.copyForSave(session);
    mutate(next);
    this.store.save(next);
    Object.assign(session, next);
    if (!next.terminal) delete session.terminal;
  }

  /** Full summary used by the engine to continue after compaction. */
  readCompaction(sessionId: unknown, compactionId: unknown): { text: string } {
    if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof compactionId !== 'string' || !identifier.test(compactionId)) {
      throw new WireError(wire('wireRequests.service.summaryLookupUnknown'), '요약을 찾을 대화와 압축 기록을 확인할 수 없어.');
    }
    const text = this.sessions.get(sessionId)?.compactions?.find(item => item.id === compactionId)?.summary;
    if (text === undefined) throw new WireError(wire('wireRequests.service.summaryTextMissing'), '이 압축에는 받은 요약 글이 없어.');
    return { text };
  }

  private async run(session: Session, turn: Turn, controller: AbortController): Promise<void> {
    // If admission settings are absent after restart, freeze the current connection settings. Clear on completion.
    if (!this.frozenProviders.get(turn.id)) this.frozenProviders.freeze(turn.id, this.accountById(turn.execution?.account?.id));
    try {
      await this.skills.prepareRun(turn.execution?.engine ?? session.engine, session.projectPath, turn.execution?.account?.id);
      await this.runTurn(session, turn, controller);
    } finally { this.frozenProviders.release(turn.id); }
  }

  private async runTurn(session: Session, turn: Turn, controller: AbortController): Promise<void> {
    // Freeze session web policy at request start and collect engine web events in memory only. Write evidence once at finalization and release in finalizeEvidence.
    this.webCollectors.set(turn.id, { ...(session.web ? { policy: structuredClone(session.web) } : {}), events: new Map(), overflow: false });
    // At the same point select and record the shared memory version and hold outgoing text separately. Continue on failure.
    this.memoryContext.pinCommonMemory(session, turn);
    // Prepare engine connection retention. Release once in the result save finally below.
    let prepared: PreparedEngineRun | undefined;
    try {
      let result: EngineResult;
      // Base costs on pre-run bindings because a new ID may bind during execution.
      let before = session.temporary ? undefined : session.engineThreads?.[this.turnSlot(turn)];
      // Resolve connection reuse or disposal before the pre-request checkpoint. Even stopped runs finish at the engine call below as usual.
      prepared = await prepareEngineRun(this.engineRunDeps(), session, turn, controller);
      // Take the pre-request checkpoint immediately after claiming writes and before engine delivery. Continue on failure.
      await this.checkpointTurn(session, turn, 'before',
        () => markRunStep(turn, 'checkpoint', !controller.signal.aborted && this.isCurrent(session, turn), () => this.changed(session.id)),
      ).catch(error => { if (turn.checkpoint) turn.checkpoint.beforeMissing = message(error).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''); });
      // Prepare sources between checkpoint and engine call. Continue on errors. Honor stops before sending below.
      this.prepareChatRefs(session, turn);
      await fitTurnImages({
        shrinkImage: (path, signal) => this.documents.shrinkImage(path, signal),
        priorAttachments: () => priorAttachmentsFor(this.engineRunDeps(), session, turn),
        setFit: fit => { const run = this.active.get(session.id); if (run?.turnId === turn.id) run.imageFit = fit; },
      }, session, turn, controller.signal);
      await this.prepareSources(session, turn, controller);
      // Display engine startup and initialization stages.
      markRunStep(turn, 'start', !controller.signal.aborted && this.isCurrent(session, turn), () => this.changed(session.id));
      try { result = await runEngine(this.engineRunDeps(), session, turn, controller, prepared); }
      catch (error) {
        // If the engine reports a missing conversation before processing, retry once with full history in a new conversation.
        if (!(error instanceof ThreadLostError) || turn.handoff?.recovered || controller.signal.aborted || !this.isCurrent(session, turn)) throw error;
        // Never redirect continuation to a fresh conversation with abbreviated handoff because completed tool work might be lost.
        if (turn.recovery) { turn.recoveryEnd = 'thread-lost'; throw new WireError(wire('wireWork.recovery.threadLost'), '이어 갈 엔진 대화를 찾지 못해 멈췄어.'); }
        this.recoverThread(session, turn);
        before = undefined;
        result = await runEngine(this.engineRunDeps(), session, turn, controller);
      }
      // Extract trailing follow-up suggestions and task reports from the answer and store separately.
      const parsed = withNoteBlocks(splitReply(redactProviderKeys(result.reply)), turn.activity);
      turn.reply = parsed.body;
      this.memoryContext.setMemoryCandidates(session, turn, parsed.memory);
      if (turn.memoryCandidates?.length) this.unsavedCandidates.add(turn.id);
      if (parsed.suggestions.length) turn.suggestions = parsed.suggestions;
      if (parsed.report) turn.report = parsed.report;
      turn.usage = result.usage;
      if (result.models?.length) turn.engineModels = result.models.slice(0, 8);
      if (result.context) turn.context = result.context;
      if (result.threadId) bindEngineThread(session, turn, this.turnSlot(turn), result.threadId);
      if (result.threadId) this.sentContexts.recordCompleted(session, this.turnSlot(turn), turn.id, result.threadId); // Record block fingerprints on the binding for successful requests.
      if (result.threadId && result.costTotalUsd !== undefined) recordEngineCost(session, turn, this.turnSlot(turn), result.threadId, result.costTotalUsd, before, result.usageTotal);
      turn.status = 'completed';
      setProgress(turn, '끝남', wire('wireWork.progress.ended'));
    } catch (error) {
      settleTurnFailure(turn, error, this.frozenProviders.get(turn.id)?.config.kind === 'local');
      if (error instanceof EngineFailure && error.failure === 'auth') this.accountStatus.recheckAuthFailure(turn.execution);
    }
    this.stalledCommands.forget(turn.id);
    // Set completion time synchronously with terminal state so no await exposes a finished request without a timestamp.
    turn.completedAt = new Date().toISOString();
    const ranActive = this.active.get(session.id)?.turnId === turn.id ? this.active.get(session.id) : undefined;
    releaseSteers(this.releaseSteerDeps, session, turn, ranActive && this.steerChains.get(ranActive)); // Requeue follow-ups whose writes have yet to start. Do not mark them as unconfirmed holds.
    // Return included delegation results to the held queue if they could not reach the engine.
    if (turn.delivery && turn.dispatch !== 'sent') queueDelivery(session, turn.delivery.delegationIds, 'held', '위임 결과를 보내지 못해 멈춰 뒀어.', wire('wireWork.held.deliveryNotSent'));
    // Hold delegation follow-ups still unacknowledged at completion without automatically resending.
    holdUnconfirmedSteers(session, turn, ranActive && this.steerChains.get(ranActive)?.started, this.applyOnlyDelivery);
    // Take the post-request checkpoint before releasing claims. Mark it unconfirmed for unknown outcomes.
    // Wait for active main apply batches including candidate cleanup before checkpointing. Block new applies during the wait.
    this.turnEnding.add(session.id);
    this.attentionCounts.mark(session.id);
    try {
      await this.mainApplyRuns.get(session.id)?.catch(() => undefined);
      await this.checkpointTurn(session, turn, 'after').catch(error => { if (turn.checkpoint) { turn.checkpoint.afterMissing = message(error).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''); delete turn.checkpoint.afterMissingI18n; } });
    } finally { this.turnEnding.delete(session.id); }
    try { noteCrossEdits({ session: id => this.sessions.get(id), pendingResult: key => this.pendingResults.has(key), save: next => this.store.save(next), saveFailed: error => this.storage.set(error), changed: id => this.changed(id) }, session, turn); } catch { /* Optional notice failures leave request completion intact. */ }
    this.expireApprovals(turn);
    this.collectMentionedFiles(turn, session.noFolder);
    session.updatedAt = new Date().toISOString();
    // Finalize evidence after all outcomes converge and before cloning for storage. Never throw.
    await this.finalizeEvidence(session, turn);
    // Mark results with candidates for autosave in this save when enabled. Resume on startup if shutdown intervenes before autosave.
    if (this.settings.commonMemoryAutoSave && turn.status === 'completed' && turn.memoryCandidates?.length) turn.memoryAuto = true;
    try { this.archiveDelegationTexts(session, runningTurnIdSet(this.active.values(), turn.id)); } catch { /* Keep text in the header if archival fails. finish below writes the resulting header. */ }
    this.budget.turnRunEnded(turn); // End the run interval before persistence to include elapsed time. turnEnded evaluates closure below.
    const resultToSave = resultCopy(value => this.store.copyForSave(value), session, turn);
    const receipts = turn.status === 'completed' ? this.finishReceiptRefs(session.id, turn.id) : undefined;
    try {
      this.store.finish(resultToSave.session, resultToSave.turn, receipts?.length ? receipts : undefined);
      // Result persistence released the candidate block. Refresh candidate state in the UI.
      if (this.unsavedCandidates.delete(turn.id)) this.stamps.memoryChanged();
      // Autosave only after successful result persistence. Save decisions separately without changing the result copy.
      this.memoryContext.autoSaveCandidates(session.id, turn.id);
    } catch (error) {
      this.storage.set(error);
      this.pendingResults.set(`${session.id}:${turn.id}`, heldResult(resultToSave)); // Read deferred answers now for later retry. Keep the copy unchanged on read failure.
      turn.persistenceError = '받은 결과의 저장이 끝나지 않았어. 저장 공간을 확인한 뒤 저장을 다시 시도해 줘.';
      this.reportError(turn.persistenceError);
    } finally {
      // pendingResults keeps blocking on save failure.
      this.unsavedCandidates.delete(turn.id);
      settleEngineRun(this.engineRunDeps(), prepared, turn.status === 'completed' && !this.pendingResults.has(`${session.id}:${turn.id}`));
      this.active.delete(session.id);
      const proceed = turn.status !== 'interrupted' && !this.pendingResults.has(`${session.id}:${turn.id}`);
      applyScheduledRelocation(this.relocationDeps(), session, proceed);
      afterTurnProjectRelocation(this.projectRelocateDeps, session, turn.id, proceed);
      this.endBrowser(session.id, turn, 'ended');
      // Release the write claim and wake folder waiters on every outcome, including stops before sending.
      this.releaseWrite(turn.id);
      // Free the child concurrency slot and reevaluate sibling waiters.
      if (this.childIndex.release(session.id)) wakeFolderWaiters(this.folderWakeDeps);
      this.mixedRequests.delete(turn.id);
      this.concurrentHolds.delete(turn.id);
      this.concurrentOverflow.delete(turn.id);
      this.releaseSourceBundle(turn.id);
      this.pruneCheckpoints();
      this.changedGlobal(session.id);
    }
    // Finish pending send cancellation after saving results. Success removes the turn, so skip completion notices and afterRun. Continue normally on failure.
    const cancel = ranActive?.cancelSent;
    const canceled = cancel !== undefined && completeSendCancel(this.withdrawDeps, session, turn, cancel);
    // Suppress notices for user stops and during shutdown.
    if (!this.closing && !canceled) {
      const notice = turnEndNotice(turn, session.turns, id => this.scheduleRequests.isRunTurn(id));
      if (notice) this.announce(session, notice);
    }
    // Close review topics when their turn ends.
    if (turn.settingsTopic && !canceled) this.settingsHelper.topicTurnEnded(session.id);
    if (canceled) afterSendCancel(this.afterCancelDeps, session); else this.afterRun(session, turn);
    this.budget.turnEnded(turn); // End the interval on completion, failure, or stop and close the budget if its owner session is idle.
    // Attempt withdrawal once after shared finalization of claims, browser, sources, approvals, follow-ups, delegation holds, post-checkpoint, finish, and queue holds.
    if (ranActive?.stopReason === 'user' && ranActive.withdrawable) withdrawStopped(this.withdrawDeps, session, turn);
  }

  /**
   * Persist sent status immediately before engine dispatch. Never send if saving fails or this run already ended or stopped.
   */
  private markDispatched(session: Session, turn: Turn, controller: AbortController): void {
    if (!this.isCurrent(session, turn) || controller.signal.aborted) {
      const stopped = Object.assign(new Error('보내기 전에 중지했어. 엔진에 보내지 않았어.'), { i18n: wire('wireWork.stop.notSent') });
      stopped.name = 'AbortError';
      throw stopped;
    }
    const undo = stampDispatched(session, turn, this.turnSlot(turn), this.applyOnlyDelivery);
    try {
      if (this.trustedHost) {
        const ids = [turn.id, ...(turn.merged?.map(part => part.id) ?? [])]
          .map(id => this.receiptRefForRequest(session.id, id)?.requestId)
          .filter((id): id is string => typeof id === 'string');
        if (ids.length) this.store.markReceiptDispatched(this.trustedHost.hostId, ids, this.trustedHost.bootGeneration);
      }
      this.store.save(session);
    }
    catch (error) {
      undo();
      this.storage.set(error);
      throw new WireError(wire('wireRequests.service.deliveryNotSaved', wireReason(error)), `전달 기록을 저장하지 못해 엔진에 보내지 않았어. ${message(error)}`);
    }
  }

  private createBranch(request: Extract<AppRequest, { kind: 'branch-create' }>, sentFrom?: SentFrom): Promise<Snapshot> {
    return createBranchRequest(this.branchCreateDeps, request, sentFrom);
  }

  /**
   * Send the branch's first request. If blocked by engine readiness or similar issues, keep the branch, record the reason there,
   * and populate the composer with text and attachments for manual sending. Propagate errors after launch or folder wait admission.
   */
  private async sendFirst(session: Session, firstId: string, spec: { text: string; attachments: Attachment[]; sentFrom?: SentFrom }): Promise<void> {
    try { await this.startTurn(session, { id: firstId, ...spec }); }
    catch (error) {
      const live = this.sessions.get(session.id) ?? session;
      if (live.turns.some(turn => turn.id === firstId) || (live.queue ?? []).some(item => item.id === firstId)) throw error;
      const next = this.store.copyForSave(live);
      if (next.branch?.first) { next.branch.first.error = message(error).slice(0, 2000).replace(/[\uD800-\uDBFF]$/, ''); clearBranchSource(next.branch.first, true); }
      if (spec.attachments.length) next.pendingAttachments = [...(next.pendingAttachments ?? []), ...spec.attachments];
      this.store.save(next);
      if (spec.text.trim()) {
        try { this.store.saveDraft(session.id, spec.text.slice(0, 50_000).replace(/[\uD800-\uDBFF]$/, ''), 0); }
        catch (draftError) { this.reportError(`갈래의 입력칸에 요청 글을 채우지 못했어. ${message(draftError)}`, wire('wireWork.notice.branchDraftNotFilled', wireReason(draftError))); }
      }
      this.sessions.set(next.id, next);
      this.changed();
    }
  }

  /**
   * Collect branch point request T's input from current records.
   * Include only T.steers with text and engine acknowledgment (accepted or delivered). Report missing delivery text, delegation result follow-ups,
   * and unconfirmed follow-ups as missing without reconstructing unavailable input.
   */
  private reproduceInput(source: Session, at: number, kind: BranchKind, send: NonNullable<BranchInput['send']>): { text: string; keep: Attachment[];
    delivery?: BranchFirst['delivery']; missing: string[] } {
    const turn = source.turns[at];
    this.store.fillDetails(source, [turn]); // Populate details before reading delivery.text.
    const missing: string[] = [];
    // Include only acknowledged follow-ups with text. Treat delegation result follow-ups and uncertain receipts as unavailable input.
    const steers = turn.steers ?? [];
    const userSteers = steers.filter(item => !item.delivery && item.text.trim());
    const received = userSteers.filter(item => !item.cancelled && (item.status === 'accepted' || item.status === 'delivered'));
    if (userSteers.length > received.length) missing.push(wireLocal(wire('wireExtra.branch.steerUnconfirmed', { count: userSteers.length - received.length }), `엔진이 받았는지 확인하지 못한 추가 지시 ${userSteers.length - received.length}개`, this.languages.textLanguageOf(source)));
const viaDelegation = steers.filter(item => item.delivery).length;
    if (viaDelegation) missing.push(wireLocal(wire('wireExtra.branch.steerDelegation', { count: viaDelegation }), `도는 중 들어간 위임 결과 ${viaDelegation}건`, this.languages.textLanguageOf(source)));
    const extra = (send.extra ?? received.map(item => item.text.trim()).join('\n\n')).trim();
    const main = kind === 'edit' ? send.text ?? turn.prompt : turn.prompt;
    const text = extra ? `${main.trim() ? `${main.trimEnd()}\n\n` : ''}${branchExtraHead(this.languages.textLanguageOf(source))}\n${extra}` : main;
    // In edit mode keep only selected attachment IDs and reject missing ones.
    const attachments = turn.attachments ?? [];
    const wantedIds = kind === 'edit' ? send.attachmentIds : undefined;
    if (wantedIds?.some(id => !attachments.some(file => file.id === id))) throw new WireError(wire('wireRequests.service.attachIdNotInRequest'), '고치려는 요청에 없는 첨부 번호가 있어.');
    const keep = wantedIds ? attachments.filter(file => wantedIds.includes(file.id)) : attachments;
    // Use full delegation delivery text exactly as stored. Treat legacy records lacking full text as unavailable input.
    let delivery: BranchFirst['delivery'];
    if (turn.delivery) {
      if (typeof turn.delivery.text === 'string' && turn.delivery.text) delivery = { delegationIds: [...turn.delivery.delegationIds], chars: turn.delivery.chars, text: turn.delivery.text };
      else missing.push(wireLocal(wire('wireExtra.branch.deliveryText', { count: turn.delivery.delegationIds.length }), `위임 결과 전달 글 ${turn.delivery.delegationIds.length}건`));
    }
    return { text, keep, ...(delivery ? { delivery } : {}), missing };
  }

  /** Hide copied requests from global search and file listings while originals remain. Show copies after original session deletion. */
  private copyKept(turn: Turn): boolean {
    const from = turn.copiedFrom;
    return Boolean(from && this.sessions.get(from.sessionId)?.turns.some(item => item.id === from.turnId));
  }

  /** Branch snapshot references include the branch point's pre-checkpoint and the before, after, and target snapshots of the rewind establishing initial file state. */
  private branchProtectedCheckpoints(): string[] {
    const ids = new Set<string>();
    for (const session of this.sessions.values()) {
      const branch = session.branch;
      if (!branch) continue;
      const before = this.sessions.get(branch.fromSessionId)?.turns.find(turn => turn.id === branch.atTurnId)?.checkpoint?.before;
      if (before) ids.add(before);
      const op = branch.startOp ? this.store.readRestoreOp(branch.startOp) : undefined;
      for (const value of [op?.before, op?.after, op?.target]) if (value) ids.add(value);
      // Protect the comparison baseline, original request snapshots, and each branch request's before and after snapshots for alternate-model application.
      if (branch.compare?.origin) ids.add(branch.compare.origin);
      if (branch.compare?.baseline) {
        ids.add(branch.compare.baseline);
        const after = this.sessions.get(branch.fromSessionId)?.turns.find(turn => turn.id === branch.atTurnId)?.checkpoint?.after;
        if (after) ids.add(after);
        for (const turn of session.turns) {
          if (copiedTurn(turn)) continue;
          for (const value of [turn.checkpoint?.before, turn.checkpoint?.after]) if (value) ids.add(value);
        }
      }
    }
    return [...ids];
  }

  /** User acknowledged an unknown outcome. Unlock the session without changing status. */
  private resolveUnknown(session: Session, turnId: string): Snapshot {
    const turn = session.turns.find(item => item.id === turnId);
    if (!turn || turn.status !== 'unknown') throw new WireError(wire('wireRequests.service.unknownTurnMissing'), '확인할 결과 불명 요청을 찾을 수 없어.');
    if (copiedTurn(turn)) throw new WireError(wire('wireRequests.service.unknownCopiedReadOnly'), '갈래가 복사해 온 요청은 읽기 전용이야. 원래 대화에서 확인해 줘.');
    if (turn.unknownResolvedAt) return this.snapshot(session.id);
    const now = new Date().toISOString();
    const ended = turn.completedAt ?? turn.createdAt;
    const next = this.store.copyForSave(session);
    next.turns.find(item => item.id === turnId)!.unknownResolvedAt = now;
    // Remove the acknowledged request from attention by advancing read time through its completion.
    if (!next.seenAt || Date.parse(next.seenAt) < Date.parse(ended)) next.seenAt = ended;
    this.store.save(next);
    turn.unknownResolvedAt = now;
    session.seenAt = next.seenAt;
    this.changed();
    return this.snapshot(session.id);
  }

  private workspaceProblem(): string | undefined {
    if (!this.workspace.path) return undefined;
    const key = `workspace\u0000${this.workspace.path}`;
    const known = this.viewChecks?.get(key);
    if (known) return 'value' in known ? (known.value || undefined) : undefined;
    let problem: string | undefined;
    try { sessionPathWithin(this.workspace.path, this.workspace.path, undefined, undefined, this.viewChecks?.workspacePaths); }
    catch (error) { problem = message(error); }
    this.viewChecks?.set(key, { value: problem ?? '' });
    return problem;
  }

  /** Whether a workspace problem locks this session and permits relocation. */
  relocatable(session: Session): boolean {
    return sessionRelocatable(this.relocationDeps(), session);
  }

  /** Expose only a narrow history session-state summary, keeping session and run maps private. Return null for missing sessions. */
  sessionBrief(sessionId: string, recent: number): SessionBrief | null {
    return buildSessionBrief(this.sessions.get(sessionId), recent, { lockedReason: session => this.lockReasonOf(session)?.text, relocatable: session => this.relocatable(session), running: id => this.active.has(id),
      usage: directUsageOf, handoff: session => this.active.has(session.id) || this.preparing.has(session.id) || this.lockReasonOf(session)?.text ? 'not-now' : this.handoffPlan(session),
      context: session => contextReading(session, item => this.turnSlot(item), item => this.isUserTurn(item), this.autoCompactRequests.resolve(session)), accountName: account => this.accountById(account)?.name });
  }

  /** Narrow dependencies for session-relocation.ts. Read mutable values on each call. */
  private relocationDeps(): SessionRelocationDeps {
    return {
      workspacePath: () => this.workspace.path, restartRequired: () => this.workspace.restartRequired,
      active: this.active, preparing: this.preparing,
      checkedProject: path => this.checkedProject(path), projects: () => this.projects,
      noFolder: { path: sessionId => noFolderPath(this.store.directory, sessionId), is: path => isNoFolderPath(this.store.directory, path) },
      sessions: this.sessions, delegationRuns: this.delegationRuns, mainApplying: this.mainApplying, writeLocks: this.writeLocks, writeHolds: this.writeHolds,
      saveHead: next => this.saveHead(next), changed: () => this.changed(), snapshot: id => this.snapshot(id),
      notifyFailed: (text, i18n) => this.reportError(text, i18n)
    };
  }

  /** Engine updates, logout, and similar operations close retained connections and block retention. Undefined accountId covers all accounts and null selects default (no account recorded). */
  private holdKeptEngines(match: { engine: EngineId; accountId?: string | null }): Promise<() => void> {
    return this.keepalive.hold(scope => scope.engine === match.engine && (match.accountId === undefined || (match.accountId === null ? !scope.accountId : scope.accountId === match.accountId)));
  }

  /** Narrow dependencies for input assembly and engine calls (engine-run.ts). Read mutable values on each call. */
  private engineRunDeps(): EngineRunDeps {
    return {
      engineInput: this.engineInputDeps,
      activeRun: sessionId => this.active.get(sessionId),
      webCollectors: this.webCollectors,
      engineFor: id => this.engines[id], keepalive: this.keepalive,
      appActionsOn: () => this.appActionsOn(),
      claudeUserMcp: () => this.settings.claudeUserMcp === true,
      autoCompactTokens: session => this.autoCompactRequests.resolve(session) ?? undefined,
      codexUserMcp: () => this.settings.codexUserMcp !== false,
      appRulesInfo: (session, engine, run, memoryOff) => this.appRulesInfo(session, engine, run, memoryOff),
      appToolsFor: (session, turn) => this.appToolsFor(session, turn),
      ...this.languages,
      turnSlot: turn => this.turnSlot(turn),
      refOf: (id, turnId) => this.refOf(id, turnId),
      worktreeEnvFor: path => this.worktreeEnvFor(path),
      writableFilesFor: sessionId => this.writableFilesFor(sessionId),
      resolveAttachment: (sessionId, file) => this.filesFor(sessionId).resolve(attachmentRoot(this.fileTargetDeps, sessionId), sessionId, file),
      changed: sessionId => this.changed(sessionId),
      steerDeliveries: session => this.steerDeliveries(session),
      markDispatched: (session, turn, controller) => this.markDispatched(session, turn, controller),
      onEngineEvent: (session, turn, event) => this.onEngineEvent(session, turn, event),
      requestApproval: (session, turn, request) => this.approvalRoute.requestApproval(session, turn, request, true),
      requestQuestion: (session, turn, request) => this.requestQuestion(session, turn, request),
      requestElicitation: (session, turn, request) => this.requestElicitation(session, turn, request)
    };
  }

  private sessionFolderRemoveDeps(): SessionFolderRemoveDeps {
    return { folders: this.folders, sessions: this.sessions, removeFolder: (id, unfiled) => this.store.removeFolder(id, unfiled), changed: () => this.changed() };
  }

  /** Narrow dependencies for folder and project moves (session-moves.ts). */
  private sessionMoveDeps(): SessionMoveDeps {
    return { sessions: this.sessions, hasFolder: id => this.folders.has(id), hasProject: id => this.projects.has(id), saveHead: next => this.saveHead(next), changed: () => this.changed(), snapshot: id => this.snapshot(id) };
  }

  /** Narrow dependencies for project registration and removal (requests/projects.ts). Read mutable values on each call. */
  private projectDeps(): ProjectDeps {
    return {
      projects: this.projects, sessions: this.sessions, maxProjects: MAX_PROJECTS, projectName: path => projectName(path),
      projectFolder: (path, trust, broad) => projectFolderOf(path, trust, { ...this.placementDeps(), broad }),
      relinkedTo: (project, registered) => this.worktrees.relinkedTo(project, registered), commitWorktree: record => this.worktrees.commit(record),
      saveProject: (project, relinked) => this.store.saveProject(project, relinked), removeProject: (projectId, unlinked) => this.store.removeProject(projectId, unlinked),
      readProjectSources: projectId => this.store.readProjectSources(projectId),
      dropSourceFiles: (records, wholeProject) => this.dropSourceFiles(records, wholeProject),
      forgetBrowser: (sessionIds, folders, projectKeys) => this.forgetBrowser(sessionIds, folders, projectKeys),
      changed: () => this.changed(), snapshot: () => this.snapshot()
    };
  }

  /** Narrow migration dependencies (migrate/work-run.ts). openThread reuses the engine-import-open handler to share its opening set. */
  private workRunDeps(openImport: ReturnType<typeof engineImportHandlers>['engine-import-open']): WorkRunDeps {
    const { dataDir, env, accounts, sessionList, isTemporary } = this.engineImportDeps();
    return {
      dataDir, env, accounts, sessionList, isTemporary, session: id => this.sessions.get(id), ledger: () => this.store.migrateLedger,
      lineOf: (scanId, rowId) => this.workScans.lineOf(scanId, rowId),
      hasWorkspace: () => this.workspace.path !== null,
      trustFirstFolder: path => this.firstRunAction({ kind: 'first-run', action: 'trust', path }),
      ensureProject: (path, trust) => ensureProject(this.projectDeps(), path, trust),
      projectIdOfPath: path => [...this.projects.values()].find(project => within(project.path, path))?.id,
      projectExists: projectId => this.projects.has(projectId), engineInstalled,
      openThread: async (request, signal) => (await openImport({ kind: 'engine-import-open', ...request, mode: 'fork' }, false, false, undefined, signal)) as Awaited<ReturnType<WorkRunDeps['openThread']>>,
      // Wire only decision reads and deletion for migrate/work-undo.ts. Call changed once per batch.
      undo: {
        project: id => this.projects.get(id),
        projectList: () => this.projects.values(),
        folder: id => this.folders.get(id),
        projectName: path => projectName(path),
        relocate: this.projectRelocateDeps,
        store: this.store,
        mcp: this.mcpRequests,
        rules: this.rules.migration,
        settings: () => this.settings,
        appBusy: () => this.backingUp || this.importing,
        deleteBlocked: session => this.sessionDeleteBlocker(session) !== undefined,
        removeImportedSession: session => this.removeImportedSession(session),
        removeProject: id => removeProjectRecord({ ...this.projectDeps(), changed: () => undefined }, id),
        removeFolder: id => removeSessionFolder({ ...this.sessionFolderRemoveDeps(), changed: () => undefined }, id),
        changed: removed => { this.paneSetRequests.prune(removed); this.changed(); },
        memoryChanged: () => { this.stamps.memoryChanged(); this.changed(); },
        grokHomes: session => grokHomesFor(this.store.directory, session.account),
      }
    };
  }

  /** Narrow dependencies for imported legacy Lair folders (imported-folders.ts). Read mutable values on each call. */
  private importedFoldersDeps(): ImportedFoldersDeps {
    return {
      sessions: this.sessions, folders: this.folders, workspacePath: () => this.workspace.path,
      placeFolder: (place, name) => placeFolderOf(place, name, this.placementDeps()), commitFolder: (folder, placed) => this.commitFolder(folder, placed),
      active: this.active, preparing: this.preparing, delegationRuns: this.delegationRuns,
      saveHead: next => this.saveHead(next), changed: () => this.changed()
    };
  }

  /** Narrow dependencies for resuming external terminal sessions (requests/engine-import.ts). Read mutable values on each call. */
  private engineImportDeps(): EngineImportDeps {
    const named = (engine: EngineId) => this.accounts(engine).map(({ id, name }) => ({ id, name }));
    return {
      dataDir: this.store.directory, env: process.env, accounts: engine => named(engine), grokAccounts: () => named('grok'),
      sessionList: () => this.sessions.values(), isTemporary: id => this.store.isTemporary(id), checkFolder: path => this.checkedProject(path),
      modelFor: (engine, account, wanted) => wanted && this.modelEntry(engine, wanted, account) ? wanted : this.engines[engine].defaultModel,
      createImported: seed => {
        // Assign the session to any registered project containing that folder.
        const owner = [...this.projects.values()].find(project => within(project.path, seed.folder));
        return this.creator.createSessionFrom({ kind: 'create-session', projectPath: seed.folder, engine: seed.engine, model: seed.model, place: 'here',
          ...(seed.account ? { account: seed.account } : {}), ...(owner ? { projectId: owner.id } : {}) }, undefined, undefined, seed.fill).id;
      },
      tempRoot: () => this.tempArea.ensure(),
      grokHomeFor: async account => {
        const found = this.accountById(account);
        const prepared = await prepareGrokHome(this.store.directory, found ? this.accountRef(found) : undefined);
        return { home: prepared.home, binary: await findGrokBinary(), env: prepared.env };
      }
    };
  }

  /** list-chat-folder-projects returns dialog candidates computed by chat-folder-projects.ts when enabling. */
  private chatFolderProjects(): ChatFolderProjectsInspection {
    return chatFolderProjectCandidates(this.projects.values(), this.folders.values(), this.folderRootHistory());
  }

  /** Default new folder location is LairWork under the home directory unless configured. */
  folderRootPath(): string {
    return this.settings.folderRoot ?? join(homedir(), DEFAULT_ROOT_NAME);
  }

  /** set-folder-root validates and saves the selected location. Create missing folders on first use. */
  private setFolderRoot(path: string): Snapshot {
    const checked = checkFolderRoot(path, this.store.directory);
    const history = this.withFolderRoot(checked.path);
    if (this.settings.folderRoot !== checked.path || history !== this.settings.folderRootHistory) {
      const next: AppSettings = { ...this.settings, folderRoot: checked.path, ...(history ? { folderRootHistory: history } : {}) };
      this.store.saveSettings(next);
      this.settings = next;
    }
    this.changed();
    return this.snapshot();
  }

  /**
   * Return configured folder root history plus the current saved root. Treat these locations like app workspaces and registered projects
   * in outsideProject. Still enforce blocked folder checks and check link components at use time.
   */
  private folderRootHistory(): string[] {
    const saved = this.settings.folderRootHistory ?? [];
    const current = this.settings.folderRoot;
    return current && !saved.includes(current) ? [...saved, current] : saved;
  }

  /** Add this path to history or return the same array if present. History never evicts entries, so reject with a reason at capacity. */
  private withFolderRoot(path: string): string[] | undefined {
    const saved = this.settings.folderRootHistory;
    if (saved?.includes(path)) return saved;
    if ((saved?.length ?? 0) >= MAX_FOLDER_ROOT_HISTORY) {
      throw new WireError(wire('wireRequests.service.folderRootHistoryFull', { max: MAX_FOLDER_ROOT_HISTORY }), `새 폴더 위치로 정한 적 있는 자리가 ${MAX_FOLDER_ROOT_HISTORY}곳에 닿아 더 늘릴 수 없어. 이미 쓴 자리 중 하나를 골라 줘.`);
    }
    return [...(saved ?? []), path];
  }

  /** Save the canonical new folder root in history. Save failure does not block this operation. Retry adding it later. */
  private rememberFolderRoot(path: string): void {
    const history = this.withFolderRoot(path);
    if (history === this.settings.folderRootHistory) return;
    try {
      const next: AppSettings = { ...this.settings, ...(history ? { folderRootHistory: history } : {}) };
      this.store.saveSettings(next);
      this.settings = next;
    } catch { /* Continue folder creation and workspace confirmation. */ }
  }

  /** At startup record the canonical configured root including default LairWork. Skip roots failing validation. */
  private seedFolderRootHistory(): void {
    try { this.rememberFolderRoot(checkFolderRoot(this.folderRootPath(), this.store.directory).path); } catch { /* Exclude invalid roots from history. */ }
  }

  /** Create a physical folder by display name under the configured root and return its canonical path (workspace.ts). */
  private createRealFolder(display: string): string {
    return createRealFolderUnder(display, this.folderRootPath(), this.store.directory, path => this.rememberFolderRoot(path));
  }

  /** Return a new project only for paths outside the app workspace and existing projects. Check limits only on new registration. */
  private projectFor(target: string): Project | undefined {
    if (within(this.workspace.path!, target) || this.outsideProject(target)) return undefined;
    if (this.projects.size >= MAX_PROJECTS) throw new WireError(wire('wireRequests.service.projectLimit', { max: MAX_PROJECTS }), `프로젝트는 ${MAX_PROJECTS}개까지 등록할 수 있어. 안 쓰는 프로젝트를 해제해 줘.`);
    return newProject(target, projectName(target));
  }

  /** Validate the folder within the prospective new project or the currently trusted scope if no registration is needed. */
  private verifyPlaced(target: string, project?: Project): void {
    if (project) pathWithinProject(project.path, target, '프로젝트 폴더');
    else this.checkedProject(target);
  }

  /** Narrow dependencies for folder-placement.ts placement and registration checks. Read mutable values on each call. */
  private placementDeps(): PlaceDeps {
    return {
      workspaceRoot: this.workspace.path, dataDirectory: this.store.directory,
      projectFor: target => this.projectFor(target), verifyPlaced: (target, project) => this.verifyPlaced(target, project),
      outsideProject: path => this.outsideProject(path), createRealFolder: display => this.createRealFolder(display),
    };
  }

  /** Commit the folder record and new project together and update memory. Report the created path even if saving fails. */
  private commitFolder(folder: SessionFolder, placed: { path: string; created: boolean; project?: Project }): void {
    // Relink worktree source IDs when attaching a real path to an organizational folder registers a new project. Do not restore session membership.
    const relinked = placed.project ? this.worktrees.relinkedTo(placed.project, new Set(this.projects.keys())) : [];
    try { this.store.saveFolderWithProject(folder, placed.project, relinked); }
    catch (error) { throw placed.created ? new WireError(wire('wireRequests.service.folderSaveFailedKept', { path: placed.path, ...wireReason(error) }), `${message(error)} 만든 실제 폴더(${placed.path})는 그대로 남아 있어.`) : wireOf(error) ? new WireError(wireOf(error)!, message(error)) : new Error(message(error)); }
    for (const record of relinked) this.worktrees.commit(record);
    if (placed.project) { this.projects.set(placed.project.id, placed.project); }
    this.folders.set(folder.id, folder);
  }

  /** create-session-folder with place and set-session-folder-path link physical folders independently of names. Leave existing session workspaces in place. */
  private placeSessionFolder(existing: SessionFolder | undefined, name: string, place: FolderPlace): Snapshot {
    if (!existing && [...this.folders.values()].some(folder => !folder.auto && folder.name.toLowerCase() === name.toLowerCase())) {
      throw new WireError(wire('wireRequests.service.sessionFolderNameTaken'), '같은 이름의 대화 폴더가 있어. 다른 이름을 입력해 줘.');
    }
    const placed = placeFolderOf(place, name, this.placementDeps());
    const folder: SessionFolder = existing ? { ...existing, path: placed.path }
      : { id: randomUUID(), name, path: placed.path, createdAt: new Date().toISOString() };
    this.commitFolder(folder, placed);
    this.changed();
    return this.snapshot();
  }

  /**
   * Shared checks for file-writing rewind, undo, apply, and branch creation with file scope or an initial request.
   * As in startTurn, check save errors, pending workspace restart, and current scope (app workspace or trusted registered project). Throw the original blocker.
   * Also check the original session folder for apply and undo because files are written there.
   */
  private fileWorkGate(sessionId: string, kind: 'rewind' | 'apply' | 'undo' | 'branch', opId?: string): void {
    this.refuseUnsaved();
    this.refuseRestartWait();
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const owners = [session];
    const origin = kind === 'apply' ? session.branch?.fromSessionId : kind === 'undo' && opId ? this.store.readRestoreOp(opId)?.apply?.originSessionId : undefined;
    const originSession = origin ? this.sessions.get(origin) : undefined;
    if (originSession) owners.push(originSession);
    for (const owner of owners) this.checkedProject(owner.projectPath);
  }

  /** Canonical usable path inside the app workspace or a trusted registered external project. */
  private checkedProject(path: string, name?: string, paths?: NonNullable<SessionService['viewChecks']>, checks?: PathChecks): string {
    const memo = paths ?? this.viewChecks;
    if (!memo) return this.checkedProjectNow(path, name, checks);
    const key = `${path}\u0000${name ?? ''}`;
    const known = memo.get(key);
    if (known) {
      if ('error' in known) throw known.error;
      return known.value;
    }
    try {
      const value = this.checkedProjectNow(path, name, memo.workspacePaths);
      memo.set(key, { value });
      return value;
    } catch (error) {
      memo.set(key, { error });
      throw error;
    }
  }

  private checkedProjectNow(path: string, name?: string, checks?: PathChecks): string {
    // Accept app-created neutral folders (root and immediate session folders only) without a selected workspace. Broad scope disables listing, Git, and search.
    if (isNoFolderPath(this.store.directory, path)) return noFolderCanonical(this.store.directory, path);
    if (!this.workspace.path) throw noWorkspaceError();
    const project = this.outsideProject(path);
    return project ? pathWithinProject(project.path, path, name, checks) : sessionPathWithin(this.workspace.path, path, name, undefined, checks);
  }

  /**
   * folder-status uses checkedProject write boundaries. Return null without throwing for out-of-scope paths, external links, or failed checks.
   * Do not start new watchers.
   */
  private async folderStatusOf(path: string): Promise<FolderStatus | null> {
    try { return await this.folderStatus.peekSettled(this.checkedProject(path)); }
    catch { return null; }
  }


  /** Containing registered external project or historical folder root (outsideProjectOf in requests/projects.ts). */
  private outsideProject(path: string): { path: string; id?: string } | undefined {
    return outsideProjectOf(this.workspace.path, this.projects.values(), () => this.folderRootHistory(), path) ?? saveRootScope(this.settings, path);
  }

  /**
   * Trust the registered external project when opening results or workspace files inside it. Otherwise trust the app workspace.
   * External attachments are always copied, so reference attachments stay inside the app workspace.
   */
  /** Select FileAccess by session ID. Temporary sessions use temporary storage and others use the data directory. */
  private filesFor(sessionId: string | null | undefined): FileAccess {
    if (!sessionId || !this.store.isTemporary(sessionId)) return this.files;
    // Temporary sessions that have never written files have no copies to read.
    if (!this.tempFiles) throw new WireError(wire('wireRequests.service.tempNoFiles'), '이 임시 대화에는 보관한 파일이 없어.');
    return this.tempFiles;
  }

  /** Create temporary storage once before writing files. Return immediately for ordinary sessions. */
  private async writableFilesFor(sessionId: string): Promise<FileAccess> {
    if (!this.store.isTemporary(sessionId)) return this.files;
    this.tempAreaReady ??= this.tempArea.ensure().then(root => { this.tempFiles ??= new FileAccess(root, this.store.directory); }, error => { this.tempAreaReady = null; throw error; });
    await this.tempAreaReady;
    return this.tempFiles!;
  }

  private fileRoot(file: Attachment | { path: string }): string {
    return ('id' in file ? undefined : this.outsideProject(file.path)?.path) ?? this.workspace.path!;
  }

  /** Shared deletion from store.remove through terminal event cleanup. Return the number of retained files that could not be deleted. Callers manage undo slots. */
  private forgetRemovedSession(session: Session, kept: KeptFiles | null, origin: string | undefined): number {
    const left = this.store.remove(session.id, session.turns.map(turn => turn.id), kept, origin);
    this.sessions.delete(session.id);
    this.attentionCounts.forget(session.id);
    this.withdrawnRequests.delete(session.id);
    this.deliveryBatches.releaseSession(session.id);
    this.budget.forgetSession(session.id);
    this.clearRecoveryTimer(session.id);
    this.invalidatePlanning(session.id);
    if (session.terminal) void this.terminalEvents.remove(session.id);
    if (kept) this.kept.set(session.id, kept);
    if (origin) this.removedImports.add(origin);
    return left;
  }

  /** Active work blocking deletion. deleteSession and migration undo share these conditions. */
  private sessionDeleteBlocker(session: Session): ReturnType<typeof deleteBlocker> {
    return deleteBlocker(session, {
      backingUp: this.backingUp,
      importing: this.importing,
      preparing: this.preparing.has(session.id),
      active: this.active.has(session.id),
      delegationRunning: () => [...this.delegationRuns.values()].some(run => run.sessionId === session.id),
      pendingResult: () => [...this.pendingResults.keys()].some(key => key.startsWith(`${session.id}:`)),
    });
  }

  /** Migration undo cleans up immediately without undo slots or cleanup timers. The caller invokes changed once per batch. */
  private removeImportedSession(session: Session): void {
    this.forgetRemovedSession(session, null, undefined);
    this.removalCleanup.finish(session.id, []);
  }

  /**
   * To close a temporary session, block admission, confirm runs have stopped, cancel approvals and questions,
   * verify attachment preparation, delete the session's temporary folder, then drop memory. Keep no undo copies or attachments.
   * On deletion failure retain the session without marking it closed. Keep the closing flag to block new requests and allow another close attempt.
   */
  private async endTemporary(request: Extract<AppRequest, { kind: 'end-temporary' }>): Promise<Snapshot> {
    const first = this.sessions.get(request.sessionId);
    if (!first || !first.temporary) throw new WireError(wire('wireRequests.service.tempSessionMissing'), '임시 대화를 찾을 수 없어.');
    if (this.closing) throw new WireError(wire('wireRequests.service.appClosing'), '앱 종료를 준비하고 있어.');
    const id = first.id;
    if (this.active.has(id) && !request.stop) throw new WireError(wire('wireRequests.service.tempStopFirst'), '요청이 돌고 있어. 멈추고 끝내기를 골라 줘.');
    this.ending.add(id);
    if (this.active.has(id)) {
      this.stop(id);
      if (!await waitUntil(() => !this.active.has(id), 30_000)) throw new WireError(wire('wireRequests.service.tempRunNotEnded'), '실행이 아직 끝나지 않아 끝내지 못했어.');
    }
    // Wait for attachment preparation to finish. The closing flag already blocks new preparations.
    if (!await waitUntil(() => !this.preparing.has(id) && !this.preparingReceipts.has(id) && !this.active.has(id), 10_000)) {
      throw new WireError(wire('wireRequests.service.tempAttachPreparing'), '첨부를 준비하고 있어 끝내지 못했어. 끝난 뒤 다시 끝내 줘.');
    }
    const session = this.sessions.get(id) ?? first;
    for (const turn of session.turns) this.expireApprovals(turn);
    // Confirm all preparation and execution have ended before deleting storage. The closing flag blocks new work. Otherwise fail without deleting.
    if (this.active.has(id) || this.preparing.has(id) || this.preparingReceipts.has(id)) throw new WireError(wire('wireRequests.service.tempRequestAppeared'), '끝내는 사이 요청이 생겨 끝내지 못했어. 다시 끝내 줘.');
    // Before removing temporary storage, block new reads, cancel this session's reads, confirm termination, then delete source storage, indexes, and previews.
    try { await this.endTemporaryDocuments(id); }
    catch (error) { throw new WireError(wire('wireRequests.service.tempDocsClearFailed', wireReason(error)), `임시 대화의 자료 보관을 지우지 못해 끝내지 못했어. ${message(error)}`); }
    try { await this.tempArea.removeSession(id, session.noFolder ? () => removeNoFolder(this.store.directory, id) : undefined); }
    catch (error) { throw new WireError(wire('wireRequests.service.tempAreaClearFailed', wireReason(error)), `임시 보관소를 지우지 못해 끝내지 못했어. ${message(error)}`); }
    this.forgetTemporaryState(session);
    this.changed();
    return this.snapshot();
  }

  /** Purge closed temporary sessions from all in-memory state keyed by session or request ID. */
  private forgetTemporaryState(session: Session): void {
    const id = session.id;
    const turnIds = new Set(session.turns.map(turn => turn.id));
    const attemptIds = new Set(session.turns.flatMap(turn => turn.attemptId ? [turn.attemptId] : []));
    for (const wait of [...this.browserWaits.values()]) if (wait.sessionId === id) wait.finish('ended');
    for (const key of [...this.docReads.keys()]) if (key.startsWith(`a:${id}:`)) this.docReads.delete(key);
    for (const key of [...this.docStarts.keys()]) if (key.startsWith(`a:${id}:`)) this.docStarts.delete(key);
    for (const turnId of turnIds) {
      this.releaseSourceBundle(turnId);
      this.browserShotsPending.delete(turnId);
      this.browserStepPending.delete(turnId);
      this.mixedRequests.delete(turnId);
      this.concurrentHolds.delete(turnId);
      this.concurrentOverflow.delete(turnId);
      this.browserStopped.delete(`${id}:${turnId}`);
      this.pendingResults.delete(`${id}:${turnId}`);
    }
    for (const attemptId of attemptIds) this.browserAttemptOrigins.delete(attemptId);
    for (const [holdId, hold] of [...this.writeHolds]) if (hold.sessionId === id || turnIds.has(holdId)) this.writeHolds.delete(holdId);
    this.active.delete(id);
    this.preparing.delete(id);
    this.preparingReceipts.delete(id);
    this.withdrawnRequests.delete(id);
    this.wakeSkipped.delete(id);
    this.pendingNotices.delete(id);
    this.restarting.delete(id);
    this.planCache.delete(id);
    this.forgetBrowser([id], [], []);
    this.deliveryBatches.releaseSession(id);
    this.budget.forgetSession(id);
    this.sessions.delete(id);
    this.attentionCounts.forget(id);
    this.store.forgetTemporary(id);
    this.ending.delete(id);
    this.documents.unblockOwner(id);
    // Wake other sessions waiting for folders held by this session.
    wakeFolderWaiters(this.folderWakeDeps);
  }

  /**
   * Restore only the last deleted session within the undo window.
   * Block restoration during bulk history reads or writes (backup or import), save errors, or shutdown.
   */
  private undoDelete(sessionId: string): Snapshot {
    const slot = this.undoable;
    if (!slot || slot.session.id !== sessionId || Date.now() > slot.until) {
      throw new WireError(this.undoLost === sessionId ? wire('wireWork.undo.cleaned') : wire('wireWork.undo.expired'));
    }
    if (this.closing) throw new WireError(wire('wireWork.share.closing'));
    if (this.cleaning) throw new WireError(wire('wireWork.save.cleaningLocked'));
    if (this.storage.error) throw new WireError(wire('wireWork.undo.storageFailed', { detail: this.storage.error, ...{ detailEn: this.storage.errorEn } }));
    if (this.backingUp) throw new WireError(wire('wireWork.undo.backingUp'));
    if (this.importing) throw new WireError(wire('wireWork.undo.importing'));
    // If the folder was deleted afterward, clear only categorization as on folder deletion. References to missing folders block startup in store.load.
    if (slot.session.folderId !== undefined && !this.folders.has(slot.session.folderId)) delete slot.session.folderId;
    // If the project was unregistered afterward, restore without membership. Never infer it again from the path.
    if (slot.session.projectId !== undefined && !this.projects.has(slot.session.projectId)) delete slot.session.projectId;
    const accountId = slot.session.account;
    if (accountId) {
      const blocked = this.accountAuth.blocked(accountId);
      if (blocked) throw this.accountAuth.removing(accountId) ? new WireError(wire('wireWork.undo.accountRemoving')) : this.accountAuth.blockedError(accountId);
      if (!this.accountById(accountId)) throw new WireError(wire('wireWork.undo.accountMissing'));
    }
    this.store.restore(slot.session, slot.draft, slot.keptInserted, slot.origin);
    this.undoable = null;
    this.removalCleanup.cancel(sessionId);
    this.sessions.set(sessionId, slot.session);
    for (const child of childrenOf(sessionId, this.subSessionDeps)) checkReport(child.id, this.subSessionDeps);
    if (slot.session.recovery) this.armRecovery(slot.session);
    if (slot.keptInserted) this.kept.delete(sessionId);
    if (slot.origin) this.removedImports.delete(slot.origin);
    this.changed();
    return this.snapshot();
  }

  private lockFault(session: Session): Error | undefined {
    const found = this.lockReasonOf(session);
    return !found ? undefined : found.i18n ? new WireError(found.i18n, found.text) : new Error(found.text);
  }

  /** Session summary lock fields include text, key, and arguments. Show text alone for reasons without keys (folder problems). */
  private lockedFields(session: Session): { lockedReason: string | undefined; lockedReasonI18n?: WireText } {
    const found = this.lockReasonOf(session);
    return { lockedReason: found?.text, ...(found?.i18n ? { lockedReasonI18n: found.i18n } : {}) };
  }

  lockReasonOf(session: Session, paths?: NonNullable<SessionService['viewChecks']>): SessionRunBlock | undefined {
    if (this.workspace.restartRequired) return { code: 'restart-required', text: '작업 폴더 변경을 적용하려면 앱을 다시 시작해 줘.', i18n: wire('wireWork.lock.restartRequired') };
    try { if (!session.noFolder) this.checkedProject(session.projectPath, undefined, paths); }
    catch (error) {
      return { code: 'folder', ...folderLock(error) };
    }
    if (isRetiredEngine(session.engine)) return { code: 'engine-retired', text: 'Gemini CLI 는 Google 이 개인 요금제 지원을 끝내 더는 실행하지 않습니다. 기록은 그대로 남아 있습니다.', i18n: wire('wireWork.lock.engineRetired') };
    if (!this.engineOf(session)) return { code: 'engine-unknown', text: '이 앱 버전이 모르는 엔진의 대화라 보낼 수 없어. 앱을 업데이트해 줘.', i18n: wire('wireWork.lock.engineUnknown') };
    if (session.turns.some(turn => turn.status === 'unknown' && !turn.unknownResolvedAt)) {
      return { code: 'result-unknown', text: '이전 실행 여부가 불명확해 이 대화의 추가 실행을 보류했어. 기록과 실제 변경을 확인한 뒤 결과 카드의 "확인했어"를 누르면 이어서 보낼 수 있어.', i18n: wire('wireWork.lock.resultUnknown') };
    }
    return undefined;
  }

  /** Workspace status for settings. Add insideApp for paths inside the installation. */
  private workspaceState(): WorkspaceState {
    const shown = this.workspace.pendingPath ?? this.workspace.path;
    const insideApp = Boolean(this.installDirectory && shown && within(this.installDirectory, shown));
    return { ...this.workspace, problem: this.workspaceProblem(), ...(insideApp ? { insideApp: true } : {}) };
  }

  /**
   * When confirming the unchanged first-run suggestion, create only the missing LairWork folder under home without recursion. Validate normally afterward.
   * Never create explicit arguments, saved paths, or user-selected paths.
   */
  private ensureSuggestedWorkspace(path: string): void {
    if (!this.suggestedByDefault || this.workspace.path || path !== this.workspace.suggestedPath) return;
    try { lstatSync(path); return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; }
    try { mkdirSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new WireError(wire('wireRequests.service.proposedFolderCreateFailed', { path, ...wireReason(error) }), `제안한 작업 폴더를 만들지 못했어(${path}). ${message(error)}`);
    }
  }

  private setWorkspace(path: string, caller?: { sessionId: string; turnId: string }): Snapshot {
    if ([...this.active].some(([id, run]) => id !== caller?.sessionId || run.turnId !== caller.turnId) || this.preparing.size || this.exporting) throw new WireError(wire('wireRequests.service.workspaceChangeBusy'), '진행 중이거나 파일 준비·사본 저장 중인 작업을 마친 뒤 작업 폴더를 바꿔 줘.');
    this.ensureSuggestedWorkspace(path);
    const canonical = validateWorkspace(path);
    // Also record the unchanged trusted first-run LairWork suggestion in folder root history.
    if (this.suggestedByDefault && !this.workspace.path && path === this.workspace.suggestedPath) this.rememberFolderRoot(canonical);
    this.store.saveWorkspace({ path: canonical, trustedAt: new Date().toISOString(),
      overrideReleasedFor: process.env.LAIR_NEXT_LAUNCH_ID });
    if (canonical === this.workspace.path && !this.workspace.restartRequired) return this.snapshot();
    if (!this.workspace.path) {
      this.workspace.path = canonical;
      this.workspace.suggestedPath = canonical;
    } else {
      this.workspace.pendingPath = canonical;
      this.workspace.restartRequired = true;
    }
    this.changed();
    return this.snapshot();
  }

  /**
   * turn.persistenceError is accurate only for pendingResults. Another save after failure may have persisted it,
   * so clear it for requests without pending results to prevent stale messages after restart or retry.
   */
  private clearStalePersistenceErrors(): void {
    for (const session of this.sessions.values()) {
      for (const turn of session.turns) if (turn.persistenceError && !this.pendingResults.has(`${session.id}:${turn.id}`)) delete turn.persistenceError;
    }
  }

  private retrySave(): Snapshot {
    refuseBusyRetrySave(this.pendingResults.values(), id => this.active.has(id) || this.turnEnding.has(id) || this.preparing.has(id), id => this.sessions.get(id)?.title);
    try {
      for (const [id, saved] of this.pendingResults) {
        // Commit stored request, answer, and usage unchanged for storage identity checks. Merge intervening in-memory notices separately into history after confirmation.
        const live = this.sessions.get(saved.session.id);
        const liveLines = liveCrossEdits(live?.turns.find(entry => entry.id === saved.turn.id));
        const receipts = saved.turn.status === 'completed' ? this.finishReceiptRefs(saved.session.id, saved.turn.id) : undefined;
        // Before confirmation clone with current delegations, queue, child results, and rewind entries merged in. Commit that copy.
        const restored = this.store.copyForSave(saved.session);
        if (live) carryLiveRecords(restored, live);
        this.store.finish(restored, saved.turn, receipts?.length ? receipts : undefined);
        this.sessions.set(saved.session.id, restored);
        this.pendingResults.delete(id);
        if (liveLines) mergeCrossEdits(restored.turns.find(entry => entry.id === saved.turn.id), liveLines);
        if (saved.turn.memoryCandidates?.length) this.stamps.memoryChanged();
        this.memoryContext.autoSaveCandidates(saved.session.id, saved.turn.id);
      }
      this.clearStalePersistenceErrors();
      // Retry failed approval and interruption saves by persisting the confirmed state again without calling the model.
      // finishCommand and finishDelegation already finalized results in memory even on save failure. This loop persists them without rerunning commands or engines.
      for (const session of this.sessions.values()) if (!session.temporary) this.store.save(session);
      this.storage.set('');
      for (const id of [...this.sessions.keys()]) checkReport(id, this.subSessionDeps);
    } catch (error) {
      this.storage.set(error);
      this.changed();
      throw new WireError(wire('wireRequests.service.saveNotCompleted', wireReason(error)), `저장을 아직 완료하지 못했어. ${this.storage.error}`);
    }
    this.changed();
    return this.snapshot();
  }

  private onEngineEvent(session: Session, turn: Turn, rawEvent: EngineEvent): void {
    if (!this.isCurrent(session, turn)) return;
    this.stalledCommands.note(session.id, turn.id, rawEvent);
    // Redact provider account keys from recorded engine errors, progress text, and activity logs.
    const event = redactProviderKeysDeep(rawEvent);
    if (event.kind === 'thread') {
      if (bindEngineThread(session, turn, this.turnSlot(turn), event.threadId)) this.saveRunTurn(session, turn, true);
    } else if (event.kind === 'browser-tools') {
      const slot = this.turnSlot(turn);
      const binding = session.engineThreads?.[slot];
      if (binding?.threadId && !binding.browserTools) {
        session.engineThreads = { ...session.engineThreads, [slot]: { ...binding, browserTools: true, browserToolsVersion: 2 } };
        this.saveRunTurn(session, turn, true);
      }
    } else if (event.kind === 'turn') {
      turn.engineTurnId = event.turnId; this.saveRunTurn(session, turn);
    } else if (event.kind === 'engine-mark') {
      // Record Claude's last main chain message ID only in the live turn without immediate save or notification. Persist on next save.
      turn.engineEndId = event.id;
    } else if (event.kind === 'rewound') {
      // After engine rewind clear and save the pending binding flag. Shutdown before clearing causes reapplication on the next run.
      const slot = this.turnSlot(turn);
      const binding = session.engineThreads?.[slot];
      if (binding?.rewind) {
        const { rewind: _applied, ...kept } = binding;
        session.engineThreads = { ...session.engineThreads, [slot]: kept };
        this.saveRunTurn(session, turn, true);
      }
    } else if (event.kind === 'compacted') {
      if (noteCompacted(this.sentContexts, session, this.turnSlot(turn), turn, event.done)) this.saveRunTurn(session, turn); // Engine compaction clears delivery fingerprints so the next request resends app blocks.
    } else if (event.kind === 'reply') {
      turn.reply = event.text;
    } else if (event.kind === 'async-question') {
      // Questions requiring no wait. Keep unique IDs up to 20 per request.
      const list = turn.asyncQuestions ??= [];
      if (list.length < 20 && !list.some(item => item.id === event.id)) {
        list.push({ id: event.id, at: new Date().toISOString(), ...(event.text ? { text: event.text } : {}), questions: event.questions });
        this.saveRunTurn(session, turn); this.changedGlobal(session.id);
      }
    } else if (event.kind === 'steered') {
      // The engine confirmed insertion of a follow-up into the conversation.
      const steer = turn.steers?.find(item => item.id === event.id);
      if (steer && steer.status !== 'delivered') {
        steer.status = 'delivered';
        markSteerCut(steer, turn, event.messageId, turn.execution && this.engines[turn.execution.engine]?.capabilities.rewind);
        if (!steer.delivery && clearsOnSteer(session, steer.sentFrom)) delete turn.noParentReport;
        cancelAskForSteer(turn, steer);
        // On delegation batch insertion record the attempt, mark delivery to this request, remove matching held queue items, and schedule corrections (delivery-batch.ts acceptSteeredDelivery).
        const corrected = steer.delivery ? acceptSteeredDelivery(this.steeredDeps, session, turn, { id: steer.id, delivery: steer.delivery }) : false;
        this.saveRunTurn(session, turn, Boolean(steer.delivery));
        if (steer.delivery) this.changed();
        if (corrected) this.steerDeliveries(session);
      }
    } else if (event.kind === 'steer-cancelled') {
      if (markSteerCancelled(turn, event.id)) this.saveRunTurn(session, turn);
    } else if (event.kind === 'files') {
      this.markRestartWork(turn);
      this.addResultFiles(turn, event.paths.map(path => resolve(session.projectPath, path))
        .map(path => ({ path, source: 'changed' as const })));
      this.bumpFileEvent(session.id); this.saveRunTurn(session, turn);
    } else if (event.kind === 'generated-image') {
      // Validate and record Codex images synchronously before cloning results for storage.
      if (this.addGeneratedImage(turn, event)) { this.bumpFileEvent(session.id); this.saveRunTurn(session, turn); }
    } else if (event.kind === 'activity') {
      // Show progress immediately from memory and persist with the next session save.
      // In-memory entries exceeding storage constraints cause result comparison mismatches and save failures.
      this.budget.noteTool(turn, event.activity); // Count tool runs against the budget before enforcing the 200-entry display limit.
      const activity = storableActivity(event.activity);
      if (event.activity.kind === 'file-change' && event.activity.status === 'completed') this.markRestartWork(turn);
      upsertTurnActivity(turn, activity);
    } else if (event.kind === 'activity-dropped') {
      turn.activityDropped = (turn.activityDropped ?? 0) + 1;
    } else if (event.kind === 'native-agent') {
      // Replace entire Codex built-in subagent records by ID. Keep them separate from the parent answer.
      const list = turn.nativeAgents ??= [];
      const index = list.findIndex(entry => entry.id === event.agent.id);
      if (index >= 0) list[index] = event.agent;
      else if (list.length < 10) list.push(event.agent);
      this.saveRunTurn(session, turn);
    } else if (event.kind === 'rules') {
      // Rule files the engine reported reading for this request. Persist with the next request save.
      turn.rules = { app: turn.rules?.app ?? this.appRulesInfo(session, turn.execution?.engine ?? 'codex', { threadId: undefined }), files: event.files,...(turn.rules?.memoryDir ? { memoryDir: turn.rules.memoryDir } : {}) };
    } else if (event.kind === 'memory-dir') {
      // Claude's automatic memory directory reported at request start. Rule file lists arrive separately.
      turn.rules = { app: turn.rules?.app ?? this.appRulesInfo(session, turn.execution?.engine ?? 'codex', { threadId: undefined }), ...(turn.rules?.files ?{ files: turn.rules.files } : {}), memoryDir: event.path };
    } else if (event.kind === 'limit') {
      // For live engine quota reports preserve readiness descriptions and update only quota state and reset time.
      // Update only reported windows.
      const id = turn.execution?.engine ?? 'codex';
      // Attribute limits to the additional account if used for this request.
      const accountId = turn.execution?.account?.id;
      const info = accountId ? this.accountStatus.info(accountId) : this.engineInfo[id];
      const next = info ? limitEventState(info, event) : info;
      if (!next || next === info) return;
      if (accountId) this.accountStatus.setInfo(accountId, next);
      else this.setEngineInfo(id, next);
    } else if (event.kind === 'changes') {
      // Resolve engine turn-wide change paths against the workspace and include them in result files as confirmed changes.
      // In-memory entries exceeding storage constraints cause result comparison mismatches and save failures.
      const fitted = storableChanges(event.changes.filter(change => change.path && change.path.length <= PATH_MAX)
        .map(change => ({ ...change, path: resolve(session.projectPath, change.path) })));
      const changes = fitted.changes;
      if (changes.length) turn.changes = changes; else delete turn.changes;
      const dropped = (event.dropped || 0) + fitted.dropped;
      if (dropped) turn.changesDropped = dropped; else delete turn.changesDropped;
      this.addResultFiles(turn, changes.filter(change => change.kind !== 'deleted').map(change => ({ path: change.path, source: 'changed' as const })));
      this.bumpFileEvent(session.id);
    } else if (turn.status === 'running') { setProgress(turn, event.text, event.i18n); }
    // Broadcast quota changes globally because all panes and settings use engine status. Other engine events affect only this session.
    this.changed(event.kind === 'limit' ? undefined : session.id, TURN_ONLY_ENGINE_EVENTS.has(event.kind) ? turn.id : undefined, undefined, event.kind === 'async-question');
  }

  /** Codex home for this run. Additional accounts use their account directories. Default uses CODEX_HOME or ~/.codex. */
  private codexHomeOf(turn: Turn): string {
    const account = turn.execution?.account;
    return account ? accountHome(this.store.directory, 'codex', account.id) : hostCodexHome();
  }

  /** Increment the session file event sequence. */
  private bumpFileEvent(sessionId: string): void {
    this.fileEventSeq.set(sessionId, (this.fileEventSeq.get(sessionId) ?? 0) + 1);
  }

  /** Validate and add one image to generated, up to 20 unique paths. On failure drop only that image. */
  private addGeneratedImage(turn: Turn, event: { path: string; prompt?: string; home?: string }): boolean {
    const list = turn.generated ?? [];
    if (list.length >= 20) return false;
    const real = checkGeneratedImage(event.home ?? this.codexHomeOf(turn), event.path);
    if (!real || list.some(item => item.path === real)) return false;
    turn.generated = [...list, { path: real, engine: 'codex', at: new Date().toISOString(),
      ...(typeof event.prompt === 'string' && event.prompt ? { prompt: event.prompt.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') } : {}) }];
    return true;
  }

  private isCurrent(session: Pick<Session, 'id'>, turn: Pick<Turn, 'id' | 'attemptId'>): boolean {
    const active = this.active.get(session.id);
    return active?.turnId === turn.id && active.attemptId === turn.attemptId;
  }

  private releaseApproval(id: string, decision: ApprovalDecision): void {
    const waiting = this.waiting.get(id);
    if (!waiting) return;
    this.waiting.delete(id);
    waiting.cleanup();
    waiting.resolve(decision);
  }

  private expireApprovals(turn: Turn): void {
    expirePendingApprovals(turn, id => this.releaseApproval(id, 'cancel'));
  }

  /** byUser is true only for explicit user stops. Internal stops such as shutdown or deletion never withdraw requests. */
  private stop(sessionId: string, byUser: boolean | 'budget' = false): void {
    if (byUser === true) this.budget.userStopped(sessionId, this.sessions.get(sessionId)?.turns.at(-1)?.budget); // Clear interrupted batch continuation too. A stop during finalization preserves completed, so mark the auto-continuation chain stopped.
    const active = this.active.get(sessionId);
    // Before launch with no turn, set only the cancellation flag. startTurn rejects definitively after the next await.
    if (!active) {
      if (cancelPreparingSend(this.sendPreparing, sessionId)) this.changed();
      return;
    }
    // Compaction has no request record. The compaction function terminates the process and records the outcome.
    if (active?.compactionId) {
      if (!active.controller.signal.aborted) { active.controller.abort(); this.changed(); }
      return;
    }
    const session = this.sessions.get(sessionId);
    const turn = session?.turns.find(turn => turn.id === active?.turnId);
    if (!session || !active || !turn || active.controller.signal.aborted || (turn.status !== 'running' && turn.status !== 'waiting-approval')) return; // Preserve terminal status while completed engine requests await finalization.
    if (byUser) active.stopReason = byUser === 'budget' ? 'budget' : 'user';
    turn.status = 'stopping';
    setProgress(turn, '중단을 요청했고 실제 종료를 기다리고 있어.', wire('wireWork.progress.stopRequested'));
    this.expireApprovals(turn);
    try { this.store.save(session); }
    catch (error) { this.storage.set(error); this.reportError('중단 요청 기록을 저장하지 못했어. 실행 중단은 계속 진행해.'); }
    finally {
      // Stop desktop browser commands immediately without waiting for engine exit or the post-checkpoint. endBrowser clears attempt origins and related state at request end.
      if (turn.attemptId) {
        for (const wait of [...this.browserWaits.values()]) if (wait.attemptId === turn.attemptId) wait.finish('ended');
        if (this.browserBridge) { try { this.browserBridge({ kind: 'browser-cancel', sessionId: session.id, turnId: turn.id, attemptId: turn.attemptId, reason: 'stopped' }); } catch { /* The desktop generation check blocks stale commands. */ } }
      }
      active.controller.abort(); this.changed();
    }
  }

  /** Return cancellation without opening approvals or questions for finished or stopped runs. */
  private approvalClosed(session: Pick<Session, 'id'>, turn: Pick<Turn, 'id' | 'attemptId'>, signal: AbortSignal): boolean {
    return !this.isCurrent(session, turn) || signal.aborted || this.active.get(session.id)!.controller.signal.aborted || Boolean(this.storage.error);
  }

  /**
   * Automatically allow according to approval mode without pending approvals, waits, notifications, or attention items. Record both allowance and automatic status.
   */
  private autoApprove(session: Session, turn: Turn, fields: Pick<Approval, 'kind' | 'itemId' | 'command' | 'cwd' | 'reason' | 'details' | 'mcp' | 'repeat'>, allowedBy?: 'session'): ApprovalDecision {
    // Record count never blocks automatic approval. The 100-entry limit counts only user responses.
    const now = new Date().toISOString();
    const approval: Approval = { id: randomUUID(), attemptId: turn.attemptId!, ...redactProviderKeysDeep(fields), status: 'accepted', auto: true, ...(allowedBy ? { allowedBy } : {}), createdAt: now, resolvedAt: now };
    turn.approvals ??= [];
    turn.approvals.push(approval);
    try { this.saveRunTurn(session, turn); }
    catch (error) {
      approval.status = 'expired';
      this.storage.set(error);
      this.active.get(session.id)?.controller.abort();
      throw new WireError(wire('wireRequests.service.approvalRecordSaveFailed'), '승인 기록을 저장하지 못해 실행을 멈췄어.');
    }
    this.changed();
    return 'accept';
  }

  /**
   * Record engine questions as question-type approvals with the same waiting and expiry handling.
   * Return the saved answer when provided.
   */
  private requestQuestion(session: Session, turn: Turn, request: EngineQuestion): Promise<QuestionDecision> {
    if (this.approvalClosed(session, turn, request.signal)) return Promise.resolve('cancel');
    if (!validQuestions(request.questions)) throw new WireError(wire('wireRequests.service.questionNotDisplayable'), '질문을 안전하게 표시할 수 없어 실행을 멈췄어.');
    const itemId = typeof request.itemId === 'string' && request.itemId.length <= 200 ? request.itemId : undefined;
    // Redact keys in stored and displayed questions. Restore full original questions in answers returned to the engine. Number identical redacted questions to distinguish them.
    const shown = structuredClone(request.questions).map(item => ({ ...item, question: redactProviderKeys(item.question) }));
    const seen = new Set<string>();
    shown.forEach((item, index) => { if (seen.has(item.question)) item.question = `${item.question} (${index + 1})`; seen.add(item.question); });
    const { approval, decision } = this.openApproval(session, turn, request.signal, { ...(itemId ? { itemId } : {}), kind: 'question',
      cwd: session.projectPath, questions: shown }, `질문이 왔어 · ${firstLine(request.questions[0].question, 80)}`, wire('wireWork.attention.questionNotice', { question: firstLine(request.questions[0].question, 80) }));
    return decision.then(result => result === 'accept'
      ? { answers: Object.fromEntries(request.questions.map((item, index) => [item.question, approval.answers?.[shown[index].question] ?? ''])) } : result);
  }

  /**
   * Record MCP tool prompts as elicitation approvals using the same waiting and expiry handling.
   * Record rejection and cancellation separately and pass each unchanged to the engine.
   */
  private requestElicitation(session: Session, turn: Turn, request: EngineElicitation): Promise<ElicitationDecision> {
    if (this.approvalClosed(session, turn, request.signal)) return Promise.resolve({ action: 'cancel' });
    if (!validElicitation(request.request)) throw new Error('도구가 묻는 것을 안전하게 표시할 수 없어.');
    const auto = autoApproves(turn.execution?.approval, Boolean(this.settings.approvalConsent)) ? this.autoElicitation(request.request) : undefined;
    if (auto) {
      this.noteToolAuto(session, turn, request.request);
      return Promise.resolve({ action: 'accept', content: auto });
    }
    const { approval, decision } = this.openApproval(session, turn, request.signal, { kind: 'elicitation', cwd: session.projectPath,
      elicitation: structuredClone(request.request) }, `도구가 묻고 있어 · ${firstLine(request.request.message, 80) || request.request.serverName}`, wire('wireWork.attention.elicitationNotice', { message: firstLine(request.request.message, 80) || request.request.serverName }));
    return decision.then((result): ElicitationDecision => result === 'accept' ? { action: 'accept', content: approval.content ?? null } : { action: result });
  }

  /**
   * Build automatic responses only for forms where defaults fill all required fields.
   * Otherwise return undefined to open the card. Leave fields without defaults empty so required ones fail validation and trigger the card.
   */
  private autoElicitation(info: ElicitationRequest): Record<string, ElicitationValue> | undefined {
    if (info.mode !== 'form' || !info.fields) return undefined;
    const defaults: Record<string, ElicitationValue> = {};
    for (const field of info.fields) if (field.default !== undefined) defaults[field.name] = field.default;
    const checked = checkElicitationContent(info.fields, defaults, true);
    return checked.ok ? { ...checked.content } : undefined;
  }

  /** Log automatic prompt approvals as one progress entry. Increment the count for consecutive approvals of the same server and prompt. */
  private noteToolAuto(session: Session, turn: Turn, info: ElicitationRequest): void {
    const at = new Date().toISOString();
    const list = turn.activity ??= [];
    // Group by original server name and full prompt before truncation.
    const key = JSON.stringify([info.serverName, info.message]);
    const base = redactProviderKeys(`자동 허용 · 도구 ${firstLine(info.serverName, 80) || 'MCP 도구'}: ${firstLine(info.message, 120) || '확인'}`);
    const last = list[list.length - 1];
    const count = last && this.toolAutoLines.get(last);
    if (last && count && count.key === key) {
      count.n += 1;
      last.title = `${base} (${count.n}번)`;
      last.completedAt = at;
    } else if (list.length < ACTIVITY_LIMIT) {
      const line: Activity = { id: `tool-auto:${list.length}:${randomUUID().slice(0, 8)}`, kind: 'notice', status: 'completed', title: base, startedAt: at, completedAt: at };
      list.push(line);
      this.toolAutoLines.set(line, { key, base, n: 1 });
    } else turn.activityDropped = (turn.activityDropped ?? 0) + 1;
    // Persist via the turn's existing save path before returning acceptance. Report failures without blocking acceptance.
    try { this.saveRunTurn(session, turn); }
    catch (error) { this.reportError(`자동 허용 기록을 저장하지 못했어. ${message(error)}`, wire('wireWork.notice.autoAllowNotSaved', { reason: message(error) })); }
    this.changedGlobal(session.id);
  }

  /** Record and save approvals or questions on the request, notify, then wait for user choice or expiry. */
  private openApproval(session: Session, turn: Turn, signal: AbortSignal,
    fields: Pick<Approval, 'kind' | 'itemId' | 'command' | 'cwd' | 'reason' | 'details' | 'reasonI18n' | 'detailsI18n' | 'repeat' | 'questions' | 'elicitation' | 'origin' | 'url' | 'tabId' | 'mcp' | 'appAction' | 'browserAction'>, body: string, bodyI18n?: WireText): { approval: Approval; decision: Promise<ApprovalDecision> } {
    // Exclude automatic approval records from the count.
    if ((turn.approvals ?? []).filter(item => !item.auto).length >= 100) throw new WireError(wire('wireRequests.service.approvalLimit'), '한 요청의 승인 기록 한도를 넘었어.');
    const asking = fields.kind === 'question' || fields.kind === 'elicitation';
    const tool = fields.kind === 'elicitation';
    // Redact only copies for storage, UI, and notifications. Use the original request for engine responses and execution decisions.
    const approval: Approval = { id: randomUUID(), attemptId: turn.attemptId!, ...redactProviderKeysDeep(fields), status: 'pending', createdAt: new Date().toISOString() };
    turn.approvals ??= [];
    turn.approvals.push(approval);
    turn.status = 'waiting-approval';
    this.budget.syncWaiting(turn);
    setProgress(turn, tool ? '도구가 묻는 것에 답해 줘.' : asking ? '질문에 답해 줘.' : fields.kind === 'browser-handoff' ? '브라우저에서 사용자가 할 일을 기다리고 있어.' : '실행에 필요한 추가 권한을 확인해 줘.',
      wire(tool ? 'wireWork.progress.toolAsk' : asking ? 'wireWork.progress.questionAsk' : fields.kind === 'browser-handoff' ? 'wireWork.progress.browserHandoffWait' : 'wireWork.progress.permissionAsk'));
    try { this.saveRunTurn(session, turn); }
    catch (error) {
      approval.status = 'expired';
      this.storage.set(error);
      this.active.get(session.id)?.controller.abort();
      throw new WireError(wire(tool ? 'wireRequests.service.toolQuestionSaveFailed' : asking ? 'wireRequests.service.questionSaveFailed' : 'wireRequests.service.approvalRequestSaveFailed'), tool ? '도구의 물음을 저장하지 못해 실행을 멈췄어.' : asking ? '질문을 저장하지 못해 실행을 멈췄어.' : '승인 요청을 저장하지 못해 실행을 멈췄어.');
    }
    this.announce(session, { kind: asking ? 'question' : 'approval', turnId: turn.id, approvalId: approval.id, body: redactProviderKeys(body), ...(bodyI18n && !session.temporary && redactProviderKeys(JSON.stringify(bodyI18n)) === JSON.stringify(bodyI18n) ? { bodyI18n } : {}) });
    const decision = new Promise<ApprovalDecision>(resolve => {
      const expire = () => {
        if (approval.status !== 'pending') return;
        approval.status = 'expired';
        approval.resolvedAt = new Date().toISOString();
        if (turn.status === 'waiting-approval' && !turn.approvals!.some(item => item.status === 'pending')) {
          turn.status = 'running';
          setProgress(turn, tool ? '도구의 물음이 끝났고 실행 상태를 확인하고 있어.' : asking ? '질문이 끝났고 실행 상태를 확인하고 있어.' : '승인 요청이 끝났고 실행 상태를 확인하고 있어.',
            wire(tool ? 'wireWork.progress.toolAskClosed' : asking ? 'wireWork.progress.questionClosed' : 'wireWork.progress.approvalClosed'));
        }
        try { this.saveRunTurn(session, turn); }
        catch (error) { this.storage.set(error); this.active.get(session.id)?.controller.abort(); }
        this.releaseApproval(approval.id, 'cancel');
        this.changedGlobal(session.id);
      };
      // Request state already reflects approval resolution by answer or expiry. Align the budget's user wait interval.
      this.waiting.set(approval.id, { resolve, cleanup: () => { signal.removeEventListener('abort', expire); this.budget.syncWaiting(turn); } });
      signal.addEventListener('abort', expire, { once: true });
      if (signal.aborted) expire();
      this.changedGlobal(session.id);
    });
    return { approval, decision };
  }

  private approvalRespondDeps(): ApprovalRespondDeps {
    return {
      session: id => this.sessions.get(id),
      fillTurn: (session, turn) => this.store.fillDetails(session, [turn]),
      isCurrent: (session, turn) => this.isCurrent(session, turn),
      activeAborted: sessionId => this.active.get(sessionId)!.controller.signal.aborted,
      activeClaim: sessionId => {
        const run = this.active.get(sessionId);
        return run ? this.steerChains.get(run)?.claim : undefined;
      },
      waiting: approvalId => this.waiting.has(approvalId),
      checkedProject: path => this.checkedProject(path),
      approvalConsent: () => Boolean(this.settings.approvalConsent),
      save: session => this.store.saveHead(session, true, this.queueTurn(session)),
      storageFault: text => this.storage.set(text),
      stop: sessionId => this.stop(sessionId),
      requestPlanStop: approvalId => this.appActions.requestPlanStop(approvalId),
      actionScope: (approval, requested) => this.browserCowork.actionScope(approval, requested),
      releaseApproval: (id, decision) => this.releaseApproval(id, decision),
      humanSent: this.browserCowork.waits.humanSent,
      changed: id => this.changedGlobal(id),
      snapshot: sessionId => this.snapshot(sessionId),
      respondElicitation: (session, turn, approval, request) => this.respondElicitation(session, turn, approval, request),
    };
  }

  /**
   * Return true only after saving and sending the first valid tool response to the engine. Return false for identical repeats
   * and reject different responses. Revalidate forms here too.
   */
  private respondElicitation(session: Session, turn: Turn, approval: Approval, request: Extract<AppRequest, { kind: 'respond-approval' }>): boolean {
    const action = request.decision;
    const info = approval.elicitation!;
    if (request.answers !== undefined) throw new WireError(wire('wireRequests.approval.notQuestion'), '답을 받는 질문이 아니야.');
    // Connections flagged by the remote gateway as lacking tool prompt support cannot answer this approval.
    if (request.noElicitation === true) throw new WireError(wire('wireRequests.service.elicitationUnsupported'), '이 앱 버전은 도구가 묻는 것에 답할 수 없어. 앱을 새 버전으로 바꿔 줘.');
    const checked = checkElicitationResponse(info, action, request.content);
    if (!checked.ok) throw new WireError(checked.error);
    const content = checked.content;
    if (approval.status !== 'pending') {
      if (approval.action === action && sameElicitationContent(approval.content, content)) return false;
      if (approval.action) throw new WireError(wire('wireRequests.service.alreadyAnswered'), '이미 답했어.');
      throw new WireError(wire('wireRequests.service.requestAlreadyHandled'), '이미 처리됐거나 끝난 실행의 요청이야. 현재 상태를 다시 확인해 줘.');
    }
    if (!this.isCurrent(session, turn) || this.active.get(session.id)!.controller.signal.aborted || !this.waiting.has(approval.id)) {
      throw new WireError(wire('wireRequests.service.requestAlreadyHandled'), '이미 처리됐거나 끝난 실행의 요청이야. 현재 상태를 다시 확인해 줘.');
    }
    const { updated, updatedTurn, updatedApproval } = copyApprovalTurn(session, turn, approval);
    updatedApproval.status = action === 'accept' ? 'accepted' : 'declined';
    updatedApproval.action = action;
    if (content) updatedApproval.content = content;
    updatedApproval.resolvedAt = new Date().toISOString();
    stampAnswered(updatedApproval, request);
    updatedTurn.status = updatedTurn.approvals!.some(item => item.status === 'pending') ? 'waiting-approval' : 'running';
    setProgress(updatedTurn, `${action === 'accept' ? '도구가 묻는 것에 답했고' : action === 'decline' ? '도구가 묻는 것을 거절했고' : '도구가 묻는 것을 취소했고'} 다음 응답을 기다리고 있어.`,
      wire(action === 'accept' ? 'wireWork.progress.toolAnswered' : action === 'decline' ? 'wireWork.progress.toolDeclined' : 'wireWork.progress.toolCanceled'));
    try { this.store.saveHead(updated, true, this.queueTurn(updated)); }
    catch (error) {
      this.storage.set(error);
      this.stop(session.id);
      throw new WireError(wire('wireRequests.service.toolAnswerSaveFailed'), '도구 요청의 답을 저장하지 못해 실행을 중단했어.');
    }
    Object.assign(approval, updatedApproval);
    turn.status = updatedTurn.status;
    turn.progress = updatedTurn.progress;
    if (updatedTurn.progressI18n) turn.progressI18n = updatedTurn.progressI18n; else delete turn.progressI18n;
    this.releaseApproval(approval.id, action);
    return true;
  }

  /** Session attention items computed by attention.ts using only required service values and callbacks. */
  private attentionOf(session: Session): AttentionItem[] {
    return attentionOf(session, {
      githubCheckEvents: sessionId => this.store.listGithubCheckEvents({ unseenFailFor: sessionId }),
      delegationPending: id => this.delegationApprovals.get(id)?.pending,
      latestEnded,
      delegationApprovalText: DELEGATION_APPROVAL_TEXT,
    });
  }

  attention(items = [...this.sessions.values()].flatMap(session => this.attentionOf(session))): AttentionItem[] {
    return sortAttention(quietAutoResults(items, this.sessions), [...this.scheduleRequests.attention()]);
  }

  /** Notify the main process of new attention items. It decides OS notifications based on window state. */
  private announce(session: Session, event: Omit<AttentionEvent, 'sessionId' | 'title'>): void {
    const sent = attentionEvent(session, event);
    try { this.attentionOut({ kind: 'attention', event: sent, os: this.settings.osNotifications }); }
    catch (error) { this.reportError(`확인할 일 알림을 보내지 못했어. ${message(error)}`, wire('wireWork.notice.attentionNotSent', { reason: message(error) })); }
  }

  /** Advance read time through the latest completion displayed, capped at now. Preserve session modification time to maintain list order. */
  private markSeen(session: Session, through: string): Snapshot {
    const seen = new Date(Math.min(Date.parse(through), Date.now())).toISOString();
    if (session.seenAt && Date.parse(session.seenAt) >= Date.parse(seen)) return this.snapshot(session.id);
    return this.setSeen(session, seen);
  }

  /** Persist read time in the header and update the live object for markSeen. */
  private setSeen(session: Session, seen: string): Snapshot {
    this.saveHead({ ...session, seenAt: seen });
    session.seenAt = seen;
    this.changedGlobal(session.id);
    return this.snapshot(session.id);
  }

  /** Mark only read-dismissible failures, unknown outcomes, and new results as read. Keep approvals and stopped queues. */
  private markAllSeen(): Snapshot {
    const now = new Date().toISOString();
    for (const session of this.sessions.values()) {
      if (!this.attentionOf(session).some(item => item.kind === 'result' || item.kind === 'failed' || item.kind === 'unknown')) continue;
      this.saveHead({ ...session, seenAt: now });
      session.seenAt = now;
    }
    this.changed();
    return this.snapshot();
  }

  /** Locale for matching response language to UI language. Initially from the environment, then updated by the main process. */
  private uiLocale: string | undefined = process.env.LAIR_NEXT_LOCALE;
  /** Main process UI language ('ko'|'en') for new session instructions. Fall back to uiLocale (server uses LAIR_NEXT_LOCALE or en). */
  private uiLanguage: 'ko' | 'en' | undefined = ((value: string | undefined) => value === 'ko' || value === 'en' ? value : undefined)(process.env.LAIR_NEXT_UI_LANGUAGE);

  /** Instruction language for new sessions. */
  private newChatLanguage(): InstructionLanguage { return instructionLanguageOf(this.uiLanguage ?? screenLanguage(this.uiLocale)); }

  /** Republish state on UI locale changes from the main process. Ignore malformed or unchanged values. */
  acceptUiLocale(raw: unknown, uiLanguage?: unknown): void {
    const language = uiLanguage === 'ko' || uiLanguage === 'en' ? uiLanguage : undefined;
    const localeSame = typeof raw !== 'string' || raw.length === 0 || raw.length > 40 || raw === this.uiLocale;
    const languageSame = language === undefined || language === this.uiLanguage;
    if (localeSame && languageSame) return;
    if (!localeSame) this.uiLocale = raw as string;
    if (!languageSame) this.uiLanguage = language;
    this.changed();
  }

  private answerLanguageSetting(): AnswerLanguageSetting { return this.settings.answerLanguage ?? 'screen'; }

  /** Settings display saved preference, UI language, and effective language. Matching user text uses the latest request's effective language or the UI language. */
  private answerLanguageView(): Snapshot['answerLanguage'] {
    const setting = this.answerLanguageSetting();
    const screen = screenLanguage(this.uiLocale);
    let recent: EngineLanguage | undefined;
    if (setting === 'written') {
      let at = '';
      for (const session of this.sessions.values()) {
        const code = previousAnswerLanguage(session);
        if (code && session.updatedAt >= at) { at = session.updatedAt; recent = code; }
      }
    }
    const current = setting === 'screen' ? screen : setting === 'written' ? recent ?? screen : setting;
    return { setting, screen: { code: screen, name: ANSWER_LANGUAGE_NAMES[screen] }, current: { code: current, name: ANSWER_LANGUAGE_NAMES[current] } };
  }

  /**
   * Resolve effective request language. When matching user language, ignore text generated by the app,
   * including delegation-only results, automatic continuations, and branch first-request replays.
   */
  private answerLanguageFor(session: Session, text: string, appMade: boolean, reproduced?: EngineLanguage): AppliedAnswerLanguage {
    return resolveAnswerLanguage({ setting: this.answerLanguageSetting(), locale: this.uiLocale, text, appMade, previous: previousAnswerLanguage(session),
      ...(reproduced ? { reproduced } : {}) });
  }

  /** Response language name for app operations such as handoff summaries. Prefer the latest effective language, falling back to settings and UI language. */
  private answerLanguageNameFor(session: Session): string {
    const code = this.answerLanguageSetting() === 'written' ? previousAnswerLanguage(session) ?? screenLanguage(this.uiLocale)
      : this.answerLanguageFor(session, '', true).code;
    return ANSWER_LANGUAGE_NAMES[code];
  }

  /** Runtime forwards main process MCP secret bundles to src/backend/requests/mcp.ts. */
  acceptMcpSecrets(raw: unknown): boolean { return this.mcpRequests.acceptSecrets(raw); }

  /** Forward main process secret storage results ('mcp-secret-stored') to the handler. */
  acceptMcpSecretStored(message: Partial<McpSecretStoredMessage> | null): void { this.mcpRequests.acceptSecretStored(message); }

  /** On shutdown cancel tests and all attempts, then wait up to five seconds for connection cleanup (child process groups receive TERM then KILL). */
  private async closeMcp(): Promise<void> {
    this.mcpRequests.abortForClose();
    this.accountRequests.abortKeyWaitsForClose();
    const skillRuns = this.skills.abortForClose();
    this.mcpRequests.endAttemptsForClose();
    await this.mcpRequests.settleForClose(skillRuns);
  }

  /** AI app tools default to enabled. Persist only false. */
  private appActionsOn(): boolean { return this.settings.appActionsEnabled !== false; }

  status(): BackendStatus {
    return backendStatus(this.active, this.preparing.size, this.exporting, this.storage.error, this.delegationRuns.size, this.sessions);
  }

  /** Start server update maintenance. Reject if already active. With stopRunning interrupt active requests and delegations through the user stop path. */
  startMaintenance(reason: string, stopRunning: boolean, restore = false): { id: string } {
    if (this.closing) throw new WireError(wire('wireRequests.service.maintenanceAppClosing'), '앱 종료를 준비하고 있어. 유지보수를 시작하지 않았어.');
    if (this.maintenance) throw new WireError(wire('wireRequests.service.maintenanceAlready', { reason: this.maintenance.reason }), `이미 유지보수 중이야(${this.maintenance.reason}).`);
    const id = randomUUID();
    const timer = setInterval(() => {
      const current = this.maintenance;
      if (!current || current.id !== id || Date.now() - current.polledAt <= MAINTENANCE_LEASE_MS) return;
      console.error(`[lair-host] 유지보수 ${id} 의 상태 조회가 ${MAINTENANCE_LEASE_MS / 1000}초 넘게 없어 스스로 풀었어(${current.reason}).`);
      this.cancelMaintenance(id);
    }, 5_000);
    timer.unref();
    this.maintenance = { id, reason: reason.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), since: new Date().toISOString(), stopRunning, polledAt: Date.now(), timer };
    console.error(`[lair-host] 유지보수를 시작했어(${id}, ${this.maintenance.reason}${stopRunning ? ', 실행 중인 요청도 멈춤' : ''}).`);
    if (stopRunning) this.stopAllRunning();
    this.changed();
    return { id };
  }

  /** Return status and extend the lease. With stopRunning also stop runs that finished admission checks and started meanwhile. */
  maintenanceStatus(id: string): { state: 'draining' | 'idle'; since: string; reason: string; stopRunning: boolean; counts: MaintenanceCounts } {
    const current = this.maintenance;
    if (!current || current.id !== id) throw new WireError(wire('wireRequests.service.maintenanceNotFound'), '그 유지보수를 찾지 못했어(이미 풀렸을 수 있어).');
    current.polledAt = Date.now();
    if (current.stopRunning) this.stopAllRunning();
    const counts = this.maintenanceCounts();
    const busy = counts.running + counts.preparing + counts.exporting + counts.delegations + counts.terminals + counts.installs + counts.setups;
    return { state: busy ? 'draining' : 'idle', since: current.since, reason: current.reason, stopRunning: current.stopRunning, counts };
  }

  /** End maintenance and wake paused queues. Ignore unknown IDs. */
  cancelMaintenance(id: string): { cancelled: boolean } {
    const current = this.maintenance;
    if (!current || current.id !== id) return { cancelled: false };
    clearInterval(current.timer);
    this.maintenance = null;
    console.error(`[lair-host] 유지보수를 풀었어(${id}).`);
    if (!this.closing) {
      for (const session of [...this.sessions.values()]) if ((session.queue ?? []).some(item => item.state === 'pending')) this.drain(session);
      wakeFolderWaiters(this.folderWakeDeps);
      this.changed();
    }
    return { cancelled: true };
  }

  /** Read-only maintenance status. */
  maintenanceView(): { id: string; reason: string; since: string; stopRunning: boolean } | null {
    return this.maintenance ? { id: this.maintenance.id, reason: this.maintenance.reason, since: this.maintenance.since, stopRunning: this.maintenance.stopRunning } : null;
  }

  /** Server status and check summary for the host management socket only. Reuse engineInfo and count approvals and questions among attention items. */
  opsSummary(): { engines: Record<string, { state: EngineInfo['state']; available: boolean; detail: string; version?: string }>; pendingApprovals: number } {
    const engines = Object.fromEntries(ENGINE_IDS.map(id => {
      const info = this.engineInfo[id];
      return [id, { state: info.state, available: info.available, detail: info.detail, ...(info.version ? { version: info.version } : {}) }];
    }));
    const pendingApprovals = [...this.sessions.values()].filter(session => !session.temporary && waitingKind(session)).length;
    return { engines, pendingApprovals };
  }

  /** Count active operations handled separately by close. Report login and check counts but exclude them from idle decisions. */
  private maintenanceCounts(): MaintenanceCounts {
    return {
      running: this.active.size, preparing: this.preparing.size, exporting: this.exporting ? 1 : 0,
      delegations: this.delegationRuns.size, terminals: [...this.sessions.values()].filter(session => session.terminal?.state === 'working').length, installs: this.engineRequests.installCount(), setups: this.setupRuns.size,
      logins: this.accountAuth.loginCount(),
      checks: this.engineRequests.checkCount() + this.accountStatus.checkCount(),
      queued: [...this.sessions.values()].reduce((sum, session) => sum + (session.queue ?? []).filter(item => item.state === 'pending').length, 0),
    };
  }

  /** Stateless delegation settings and role policy persistence (src/backend/requests/delegation-policy.ts). Created once in the constructor with arrows reading service values. */
  private readonly delegationPolicy: DelegationPolicy;
  /** Stateless settings helper (apply, undo, reject, finalize on startup, open session) and quick settings (src/backend/requests/settings-helper.ts). Created once in the constructor with arrows reading service values. */
  private readonly settingsHelper: SettingsHelper;


  /** Defer incoming versions while local requests, queue runs, delegations, or attachment checks are active in the session. */
  private syncBusy(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    return this.active.has(sessionId) || this.preparing.has(sessionId) || this.restarting.has(sessionId) || this.ending.has(sessionId)
      || session.turns.some(turn => RUNNING.has(turn.status)) || (session.compactions ?? []).some(item => item.status === 'running')
      || (session.delegations ?? []).some(item => item.status === 'running') || [...this.delegationRuns.values()].some(run => run.sessionId === sessionId)
      || (session.queue ?? []).some(item => item.state === 'pending');
  }


  /** Follow the user stop path. Call stop for requests and abort delegation controllers as in stopDelegationRun. */
  private stopAllRunning(): void {
    for (const sessionId of [...this.active.keys()]) this.stop(sessionId);
    cancelDelegationApprovals(this.delegationApprovals);
    for (const run of this.delegationRuns.values()) if (!run.controller.signal.aborted) run.controller.abort();
  }

  async close(): Promise<{ backupUnconfirmed?: { folder: string; detail: string } }> {
    if (this.preparing.size || this.exporting) throw new WireError(wire('wireRequests.service.exitWaitFiles'), '파일 준비와 사본 저장이 끝난 뒤 종료해 줘.');
    if (this.storage.error) throw new WireError(wire('wireRequests.service.exitStorageError'), '저장하지 못한 결과가 있어 종료를 보류했어.');
    this.closing = true;
    const unblockKept = this.keepalive.block(() => true); // Block connection retention during shutdown.
    if (this.maintenance) { clearInterval(this.maintenance.timer); this.maintenance = null; }
    await this.retention.stop();
    this.boards.dispose();
    if (this.unknownRecheck) { clearTimeout(this.unknownRecheck); this.unknownRecheck = undefined; }
    this.scheduleRequests.clearTimerForClose();
    for (const id of [...this.recoveryTimers.keys()]) this.clearRecoveryTimer(id);
    this.deliveryBatches.dispose();
    this.budget.dispose();
    this.stalledCommands.dispose();
    this.workScans.dispose();
    this.workRuns.dispose();
    // Cancel active scheduled preflight checks in separate process groups and await close before closing storage. Allow one second beyond the runner's termination limit.
    this.scheduleRequests.abortPrechecksForClose();
    await Promise.race([Promise.all(this.scheduleRequests.pendingPrechecks().map(done => done.catch(() => undefined))), new Promise<void>(resolve => setTimeout(resolve, TERMINATE_CAP_MS + 1000).unref())]);
    this.scheduleRequests.abortGithubForClose();
    // Wait up to three seconds for the active monitoring pass including gh children before closing storage.
    await Promise.race([stopGithubWatch(), new Promise<void>(resolve => setTimeout(resolve, 3000).unref())]).catch(() => undefined);
    const backupUnconfirmed = await settleBackup({ backupRun: this.backupRun });
    beginCodexAccountProcessesStopping();
    this.folderStatus.close();
    this.terminalEvents.close();
    this.localProviderRequests.abortForClose();
    this.engineRequests.abortChecksForClose();
    this.accountStatus.abortEngineLimitsForClose();
    cancelDelegationApprovals(this.delegationApprovals);
    for (const run of this.delegationRuns.values()) run.controller.abort();
    for (const entry of this.setupRuns.values()) { entry.reason = 'closing'; entry.run.stop(); }
    this.accountAuth.abortEngineLoginsForClose();
    this.accountAuth.abortAccountLoginsForClose();
    this.accountStatus.abortAccountChecksForClose();
    for (const [sessionId, active] of this.active) {
      const turn = this.sessions.get(sessionId)?.turns.find(item => item.id === active.turnId);
      if (turn) this.endBrowser(sessionId, turn, 'stopped');
    }
    for (const sessionId of this.active.keys()) this.stop(sessionId);
    const mcpClosing = this.closeMcp();
    await Promise.all([
      mcpClosing,
      this.accountAuth.settleForClose(),
      runInstallShutdown(() => this.engineRequests.shutdownInstalls()),
    ]);
    await Promise.all([...this.active.values()].map(active => active.done).concat(this.engineRequests.pendingChecks(),
      this.accountStatus.pendingEngineLimits(), [...this.delegationRuns.values()].map(run => run.done),
      this.accountStatus.pendingAccountChecks()));
    await this.keepalive.drain(() => true); // Drain retained connections after runs finish, including connections already closing.
    await this.closeMcp();
    if (this.storage.error) {
      this.closing = false;
      this.retention.start(); // Resume suspended cleanup after canceled shutdown.
      unblockKept();
      releaseCodexAccountProcesses();
      throw new WireError(wire('wireRequests.service.exitSaveFailed'), '종료 중 결과 저장에 실패했어.');
    }
    // A save error canceling shutdown throws above and preserves the subscription.
    this.providerKeysOff?.();
    this.providerKeysOff = undefined;
    this.stamps.dispose(); // Dispose the expiry timer. A save error deferring shutdown throws above and preserves it.
    // Stop document readers first because they may still use temporary source folders.
    await this.documents.close().catch(() => this.reportError('문서 읽기를 닫지 못했어.'));
    // Delete temporary storage without blocking shutdown. On failure log only the path and retry cleanup at next startup.
    await this.tempArea.removeAll().catch(() => this.reportError(`임시 보관소를 지우지 못했어: ${this.tempArea.root}`));
    this.store.close();
    return backupUnconfirmed ? { backupUnconfirmed } : {};
  }
}
