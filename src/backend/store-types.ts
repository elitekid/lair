import type { SubSessionRunning } from '../shared/sub-session-types';
import type { ScheduleDefault } from '../shared/new-chat-default';
import type { ComputerUseChoices } from '../shared/computer-use';
import type { DelegationActivity, EngineLoginSetting, LocalProviderSetting } from '../shared/contracts';
import type { ProjectFilter, ProjectGroup } from '../shared/requests/project-groups';
import type { ConversationTag } from '../shared/conversation-color';
import type { BudgetLimits } from '../shared/request-budget';
import type { CommonRuleBlock } from '../shared/rules-types';
import type { Attachment, AutoCompactTokens, EngineAccount, EngineId, RuleScope, DocKindView, DocStateName, McpServerConfig, LairCustomSkillRecord, SkillOff, SkillTranslations, RecoveryStep } from '../shared/contracts';
import type { RolePolicy } from '../shared/role-policy';
import type { QuickSetupId } from '../shared/settings-catalog';
import type { FavoriteScope } from '../shared/requests/file-favorites';
import type { WireText, WireTexts } from '../shared/i18n/wire';
import type { AnswerLanguageSetting } from '../shared/engine-text';
import type { AutoBackupSettings } from '../shared/requests/auto-backup';
import type { ArchiveSettings } from '../shared/requests/archive';
import type { EmptyPaneOpen, MentionKind } from '../shared/requests/view-options';

/** One persistent receipt ledger entry. */
export interface StoredReceipt {
  hostId: string;
  requestId: string;
  sessionId: string;
  kind: 'send';
  contentHash: string;
  canonicalPayload: string;
  draftRevision?: number;
  executionId?: string;
  bootGeneration: number;
  state: 'prepared' | 'accepted' | 'queued' | 'dispatching' | 'running' | 'completed' | 'held' | 'unknown' | 'discarded';
  preparedAt: string;
  acceptedAt?: string;
  dispatchedAt?: string;
  completedAt?: string;
  /** Time discarded without sending (state discarded). Never execute a discarded ID again. */
  discardedAt?: string;
  /** Time removed from the list, independent of execution state. */
  dismissedAt?: string;
}

export interface ReceiptAccept {
  hostId: string; requestId: string; state: 'accepted' | 'queued'; executionId?: string;
  /** Receipt starting as a queue entry. Rebind to this run if already accepted under another run. */
  rebind?: true;
}

export interface WorkspaceSetting { path: string; trustedAt: string; overrideReleasedFor?: string }
/** App settings. OS notifications are true only when explicitly enabled. */
/** newChat specifies the default engine and per-engine default models for new conversations. */
export interface AppSettings {
  scheduleDefault?: ScheduleDefault;
  osNotifications: boolean;
  /** Conversation tags in menu order. Omit when empty. */
  tags?: ConversationTag[];
  /** Project groups in sidebar order. Omit when empty. */
  projectGroups?: ProjectGroup[];
  /** Saved project filters in view menu order. Omit when empty. */
  projectFilters?: ProjectFilter[];
  /** null means no saved list. Use the three default providers. */
  localProviders: LocalProviderSetting[] | null;
  /** accounts selects an additional default account per engine for new conversations. Absence uses the engine login and null means no default. */
  newChat?: { /** Engines for which the user explicitly selected engine login as default (NewChatDefaultSnapshot.loginPicked). */ loginPicked?: EngineId[]; /** Present only after saving an engine choice. Saving only account defaults initially leaves this absent. */ engine?: EngineId; models: Partial<Record<EngineId, string>>; accounts?: Partial<Record<EngineId, string | null>>;
    /** Default reasoning effort per engine for new conversations. */
    efforts?: Partial<Record<EngineId, string>>;
    /** Default speed tier ID per engine for new conversations. */
    speeds?: Partial<Record<EngineId, string>>;
    /** Host approval mode. Defaults to full. */
    approval?: 'ask' | 'workspace' | 'full' };
  /** Initial full access consent. Absence means consent has not been given. */
  approvalConsent?: { at: string; by: string };
  /** Absolute location for new folders. Defaults to LairWork under the user home. */
  folderRoot?: string;
  /** Canonical locations ever selected for new folders, oldest first. At MAX_FOLDER_ROOT_HISTORY reject additions without eviction. No deletion operation. Format 13. */
  folderRootHistory?: string[];
  /** Additional accounts without secrets. */
  accounts?: EngineAccount[];
  /** Engine login (primary account) display name and removal marker in Lair. Exclude credentials. */
  engineLogins?: Partial<Record<EngineId, EngineLoginSetting>>;
  /** Auto-compaction token threshold. Zero or absence uses the engine default. Read legacy autoCompactPercent values 50 and 70 as 150,000. */
  autoCompactTokens?: AutoCompactTokens | 0;
  /** Disable the dedicated output folder for source conversations. Enabled by default. Store only true. */
  outputFolderOff?: true;
  /** Output location. Defaults to Lair Outputs under the app workspace root. Store only canonical paths of existing folders. */
  outputRoot?: string;
  /** New worktree location. Defaults to .lair-worktrees under the app workspace root. Existing worktrees retain recorded paths. */
  worktreeRoot?: string;
  /**
   * Recovery after interruption. Store only non-default fields (autoResume false, onLimit 'wait' or 'fallback',
   * overloadFallback, startFallback or chatAccountSwitch true, and 1–3 order entries). Unsynced. Format 23.
   */
  recovery?: { autoResume?: false; onLimit?: 'wait' | 'fallback'; overloadFallback?: true; order?: RecoveryStep[]; startFallback?: true; chatAccountSwitch?: true };
  /** Reply language defaults to the UI language. Store only overrides. */
  answerLanguage?: AnswerLanguageSetting;
  /** Document change indicators default to enabled. Store only false. */
  changeMarks?: false;
  /** Token usage under finished answers is shown by default. Store only false. */
  tokenUsage?: false;
  /** Behavior when no empty slot is available for opening. Defaults to grow. Store only sidebar or new-set. */
  emptyPaneOpen?: EmptyPaneOpen;
  /** Reserved categories retained from older @ visibility settings. */
  mentionHidden?: MentionKind[];
  /** Delegation state, target and consent time on activation. Defaults to disabled. */
  delegation?: { enabled: boolean; engine: EngineId; model: string; consentedAt?: string; /** Explicitly accepted command delegation consent version. Format 14. */ commandConsentVersion?: number; policy?: RolePolicy; policyInvalid?: true;
    /** User-registered delegation script names for the shell. None if absent. */
    shellScripts?: string[];
    /** Memory only. Keep raw policy regardless of status and any non-ok read status. Save the original under policy and omit these fields. Expose only status to UI and remote clients. */
    policyRaw?: unknown; policyState?: 'retired' | 'unknown' };
  /** Include progress guidance by default. Store only false. */
  /** Include user Claude Code MCP servers. Defaults to disabled. */
  claudeUserMcp?: boolean;
  /** Up to 32 MCP connections. Secret fields contain only secret:true without a value. Optional field requires no storage format bump. */
  mcpServers?: McpServerConfig[];
  /** Fixed OAuth redirect port, integer 1024–65535. Format 17. */
  mcpOAuthPort?: number;
  /** Concurrent child conversations per parent. Optional field requires no storage format bump. Older versions reset it to default on save. */
  subSessionRunning?: SubSessionRunning;
  /** Days a deleted conversation stays in the trash. Null keeps it, absent means 30. Optional field requires no storage format bump. */
  trashKeepDays?: number | null;
  /** Automatic backups. Unset uses the defaults. */
  autoBackup?: AutoBackupSettings;
  /** Archiving of old conversations. Unset uses the defaults. */
  archive?: ArchiveSettings;
  /** Per-item limits for one request budget batch. Defaults to DEFAULT_BUDGET. Validate ranges on read and discard invalid values. Format 44. */
  requestBudget?: BudgetLimits;
  /** Per-version release notes. seen records the last version shown. Empty string means a new data directory and absence means an upgrade from before this feature. showAfterUpdate defaults to enabled. Store only false. Local to the data directory, unsynced and optional with no format bump. */
  releaseNotes?: { seen?: string; showAfterUpdate?: boolean };
  /** Include user-configured Codex MCP servers in Codex conversations by default. Store only false. */
  codexUserMcp?: boolean;
  /** Allow AI to use app features as tools by default. Store only false. */
  appActionsEnabled?: boolean;
  /** Computer use choice per engine. Store every choice made so that a new default does not change it (COMPUTER_USE_DEFAULTS). */
  computerUse?: ComputerUseChoices;
  /** Up to 200 skills disabled in Lair conversations. Optional field requires no storage format bump. */
  skillsOff?: SkillOff[];
  /** Custom skills registered with Lair. destPath exists only in settings. */
  lairCustomSkills?: LairCustomSkillRecord[];
  /** Skill description translations stay on this machine without syncing. Optional field requires no storage format bump. */
  skillTranslations?: SkillTranslations;
  /**
   * First-run questionnaire items answered and time skipped. Optional fields require no format bump.
   * If an older build drops them, only the questionnaire reappears. Settings retain their meaning.
   */
  quickSetup?: { answered?: QuickSetupId[]; skippedAt?: string };
  /** Keep only engines explicitly toggled by the user. Defaults to DEFAULT_OFF_ENGINE_IDS. Optional field requires no format bump. */
  engineEnabled?: Partial<Record<EngineId, boolean>>;
  /** Engine auto-updates default to off globally and on per engine. Optional field requires no format bump. */
  engineAutoUpdate?: { on: boolean; engines: Partial<Record<EngineId, boolean>> };
  /** Common rules by scope. Read legacy single bodies as the first block. */
  commonRules?: Partial<Record<RuleScope, CommonRulesSetting>>;
  /** Initial write consent, last written block hash and timestamp per resolved common rules target path. */
  ruleTargets?: Record<string, RuleTargetRecord>;
}
export interface CommonRulesSetting { links?: Partial<Record<EngineId, string>>; blocks: CommonRuleBlock[]; updatedAt: string; revision: number }
export interface RuleTargetRecord { consentedAt: string; blockHash?: string; writtenAt?: string }
/** Stored onboarding record. Exclude engine status, login and verification times. */
export interface FirstRunRecord {
  step: 1 | 2 | 3;
  /**
   * Initial screen choice. null means the user went back and has yet to choose. For legacy records missing the field,
   * infer from step, trust and first request. Keep the storage format version unchanged.
   */
  route?: 'local' | 'remote' | null;
  trustedRoot?: string;
  firstRequest?: { sessionId: string; turnId: string };
  /** Terms agreement given on the first-run screen: the terms' effective date and when. Absent on installs that finished setup before it was asked. */
  terms?: { version: string; at: string };
  finishedAt?: string;
  finishedWith?: 'completed' | 'skipped' | 'existing';
  /** Onboarding deferred via the reminder option. Use only to block sending before setup completes. Older versions discard this flag and treat it as skipped. */
  later?: true;
}
/** Copied attachments retained from deleted conversations. Omit request text. */
export interface KeptFiles { deletedAt: string; files: Attachment[] }
/** Stored project source. Read status summarizes the last read. Current state lives in runner memory. */
export interface ProjectSourceRecord {
  id: string;
  projectId: string;
  name: string;
  /** reference points to the project original and copy to the copy in the app data directory. */
  path: string;
  mode: 'reference' | 'copy';
  /** For copies, display the filename selected when adding the source. */
  from?: string;
  kind: DocKindView;
  addedAt: string;
  /** Size and modification time at last read, used only to identify possible changes. */
  size?: number;
  mtimeMs?: number;
  sourceVersion?: string;
  version?: string;
  /** Extractor version at read time. Reread if the current version differs. */
  extractor?: string;
  /** Size and modification time of the source that failed to load. Skip automatic retries for the same file but allow manual rereads. */
  failedSize?: number;
  failedMtimeMs?: number;
  readAt?: string;
  state?: DocStateName;
  reason?: string;
  /** Display key for reason. Absent in legacy records. */
  reasonI18n?: WireText;
  missing?: string[];
  /** Display keys aligned with missing. Same length, with null for unkeyed entries. */
  missingI18n?: WireTexts;
  notes?: string[];
  /** Display keys for notes following the same rules as missingI18n. */
  notesI18n?: WireTexts;
  chunkCount?: number;
  charCount?: number;
}

/** What store_archive.pruv judges: serialized records and facts. 'running', 'turns' and 'at' are JSON.stringify output. */
export interface ArchiveInput { items: string[]; running: string[]; turns: string[]; at: string; preview: number }
export interface DelegationTextRecord { result?: string; partialResult?: string; activity?: DelegationActivity[]; attempts?: Record<string, { reply?: string; partialReply?: string }> }
export interface FavoriteRow {
  id: string;
  scope: FavoriteScope;
  owner_id: string;
  path: string;
  path_key: string;
  added_at: number;
  seen_mtime: number | null;
  seen_at: number | null;
  seen_text: string | null;
}

export type ListedFavorite = Omit<FavoriteRow, 'seen_text'> & { has_text: number };
