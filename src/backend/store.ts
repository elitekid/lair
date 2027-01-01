import { storeRuleValues } from './store-rules';
import { recoverySettingsOrder, staleRecoveryKinds } from './recovery-turn';
import { createTransferTables, type TransferTables } from './store-transfer';
import type { LocalProviderSetting } from '../shared/contracts';
import { type Board, type BoardCard, type BoardCardKind, type BoardMoveResult, type BoardPlacement, type BoardSummary, type Note, type NoteSearchHit, type NoteSummary } from '../shared/contracts';
import { type BrowserActionRisk } from '../shared/browser-origins';
import { ACTIVITY_DETAIL_LIMITS, ACTIVITY_READ_PATHS_MAX } from '../shared/session-run';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { type Schedule, type Activity, type FileChangeSummary, type Draft, type Project, type Session, type SessionFolder, type Turn, type CheckpointRecord, type RestoreOp, type WorktreeRecord, type WorktreeSettings, WEB_EVIDENCE_LIMITS, type WebCite, type WebEvidence, type WebSearchRecord, type WebSourceRecord, type McpCallRecord, type RecoverySettings, type Delegation } from '../shared/contracts';
import { type RolePolicy } from '../shared/role-policy';
import { fitWebEvidence, normalizeSites, webHost, webKey } from '../shared/web-sources';
import { createMigrateLedger, type MigrateLedger } from './store-migrate';
import { swNative } from './store-delegations';
import { createPathMap } from './project-relocate/map';
import { type RelocateRowsInput } from './store-relocate';
import { CommonMemoryTables } from './common-memory-store';
import { createReplySummaryTables, type ReplySummaryTables } from './store-reply-summaries';
import { createPaneSetTables, type PaneSetTables } from './store-pane-sets';
import { createAutomationTables, type AutomationTables } from './store-automation';
import { createActionStore } from './automation/action-store';
import type { ActionStore } from './automation/action-types';
import { logLine } from './app-log';
import { isWireText, wire, WireError, type WireText, type WireTexts } from '../shared/i18n/wire';
import { type SessionDb, type StoreResult, storeNative, sqliteError } from './store-native';
import { TemporaryWriteError } from './store-native-settings-calls';
export { TemporaryWriteError };
export { noteTitle, shownNoteTitle } from './store-native-notes';
import { readRolePolicyWithState, readRecoverySetting } from './store-native-settings';
export { readRolePolicy, readRolePolicyWithState, readRecoverySetting, readRequestBudget, approvalConsentOf, readSkillTranslations,
  SKILL_TRANSLATION_LIMIT, SKILL_TRANSLATION_TEXT_MAX, MAX_FOLDER_ROOT_HISTORY, type RolePolicyReadState, type RolePolicyRead } from './store-native-settings';
export type * from './store-types';
import * as backupStore from './store-native-backup';
import { contentRows, type ContentRows } from './store-native-index';
import { inspectSource } from './record-digest';
import { forgetLive, openLive, recordConflicts, removeDelegation, putDelegationPaths, settleDelegations, temporaryLive } from './store-live';
import * as loading from './store-native-load';
import * as saving from './store-native-save';
import * as cancelling from './store-cancel';
import { changeDelivery, type ChangeDelivery } from './store-settlement';
import { holdUnconfirmed } from './store-dispatch';
import { saveRecovery, type RecoveryHold } from './store-queue-rules';
import { budgetCommands } from './store-budget-live';
import { commitBudget } from './store-budget';
import { createOutcomeCleanup, type OutcomeCleanup } from './outcome-cleanup';
import { createPackReader, PackUnreadable, type PackReader } from './pack-reader';
import { createTrashStore, type TrashStore } from './store-trash';
import * as checkpoints from './store-native-checkpoints';
import * as settings from './store-native-settings';
import * as notes from './store-native-notes';
import * as places from './store-native-places';
import type { StoredReceipt, ReceiptAccept, WorkspaceSetting, AppSettings, FirstRunRecord, KeptFiles, ProjectSourceRecord, DelegationTextRecord } from './store-types';

/** Shared startup failure message for unreadable conversation history formats. */
const FORMAT_STOP = '대화 기록 형식을 확인할 수 없어. 원본을 보존한 채 시작을 멈췄어.';
const STORED_PATH_MAX = 8192;
// Local constants passed to the rules table when opening storage.
const MAX_RESTART_DOCUMENTS = 120;
const STEER_STATUS = new Set(['sending', 'accepted', 'delivered', 'unknown']);
const COMPACTION_STATUS = new Set(['running', 'completed', 'failed', 'interrupted', 'unknown']);
const NATIVE_STATES = new Set(['starting', 'running', 'completed', 'failed', 'interrupted', 'closed', 'unconfirmed']);
const CHAT_REF_MISSING = new Set(['not-found', 'temporary', 'self', 'over-limit', 'no-room']);
const FAILURE_KINDS = new Set(['usage-limit', 'context-window', 'retry-later', 'auth', 'policy', 'sandbox', 'other']);
const RECOVERY_ENDS = new Set(['resume-cap', 'wait-used', 'reset-unknown', 'reset-far', 'order-empty', 'order-end', 'not-ready', 'thread-lost', 'delivery', 'no-thread', 'cancelled']);
const RECOVERY_KINDS = new Set(['resume', 'limit-wait', 'fallback', 'overload', 'account']);
const RULE_KINDS = new Set(['user', 'project', 'local', 'managed', 'memory', 'other']);
const ASK_STATES = new Set(['pending', 'started', 'done', 'skipped', 'failed', 'interrupted', 'cancelled']);
const BUDGET_ORIGINS = new Set(['user', 'schedule', 'direct', 'release']);
const DOC_KINDS = new Set(['pdf', 'docx', 'xlsx', 'csv', 'text', 'image', 'unknown', 'unsupported']);
const ATTEMPT_STATUS = new Set(['preparing', 'running', 'completed', 'failed', 'timeout', 'stopped', 'interrupted']);
const DELEGATION_STATUS = new Set(['running', 'completed', 'failed', 'timeout', 'stopped', 'interrupted', 'unknown']);
const FILE_CHANGE_KINDS = new Set(['added', 'modified', 'deleted', 'unknown']);
const OP_STAGES = new Set(['preparing', 'writing', 'done', 'partial', 'failed', 'interrupted']);
const OP_RESULTS = new Set(['pending', 'written', 'deleted', 'skipped', 'failed']);
const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'unknown']);

/**
 * SQLite creates -wal and -shm with the database's mode. A start against a read-only database leaves them read-only,
 * which would keep blocking writes after the database is writable again, so give them back the owner's write permission.
 */
function unlockSidecars(database: string): void {
  const mode = (path: string) => statSync(path, { throwIfNoEntry: false })?.mode;
  try {
    if (!((mode(database) ?? 0) & 0o200)) return;
    for (const path of [`${database}-wal`, `${database}-shm`]) {
      const sidecar = mode(path);
      if (sidecar !== undefined && !(sidecar & 0o200)) chmodSync(path, sidecar | 0o200);
    }
  } catch { /* Opening the database reports what still blocks it. */ }
}

/** Read project and conversation policies. Preserve stored originals regardless of status, include only non-ok statuses and omit normalized policies for invalid data. */
function readScopedRolePolicyFields(value: Record<string, unknown>): { rolePolicy?: RolePolicy; rolePolicyState?: 'retired' | 'unknown' | 'invalid'; rolePolicyRaw?: unknown } {
  if (value.rolePolicy === undefined) return {};
  const read = readRolePolicyWithState(value.rolePolicy);
  if (read.state === 'invalid') logLine('backend', `저장된 위임 정책의 뿌리가 잘못되어 정책 없음으로 읽고 원문은 보존해: ${String(value.id)}`);
  // Always retain originals because normalization can drop maxConcurrent and masked first/second fields even for ok status.
  const state = read.state === 'ok' ? {} : { rolePolicyState: read.state };
  return { ...(read.policy ? { rolePolicy: read.policy } : {}), ...state, rolePolicyRaw: value.rolePolicy };
}

const ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function identifier(value: unknown): value is string { return typeof value === 'string' && ID.test(value); }

function timestamp(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }

function count(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }

const ACTIVITY_KINDS = new Set(['note', 'reasoning', 'plan', 'command', 'file-change', 'tool', 'web-search', 'image', 'agent', 'notice']);
const ACTIVITY_STATUS = new Set(['running', 'completed', 'failed', 'declined']);
function validActivity(entry: unknown): boolean {
  return record(entry) && typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 200
    && typeof entry.kind === 'string' && ACTIVITY_KINDS.has(entry.kind)
    && typeof entry.status === 'string' && ACTIVITY_STATUS.has(entry.status)
    && (entry.action === undefined || entry.action === 'read' || entry.action === 'search' || entry.action === 'list')
    && typeof entry.title === 'string' && entry.title.length <= 1000
    && (entry.detail === undefined || (typeof entry.detail === 'string' && entry.detail.length <= 10_000))
    && (entry.truncated === undefined || typeof entry.truncated === 'boolean')
    && (entry.sessionId === undefined || identifier(entry.sessionId))
    && (entry.exitCode === undefined || Number.isSafeInteger(entry.exitCode))
    && (entry.durationMs === undefined || count(entry.durationMs))
    && (entry.diffStat === undefined || (record(entry.diffStat) && count(entry.diffStat.added) && count(entry.diffStat.removed)))
    && timestamp(entry.startedAt) && (entry.completedAt === undefined || timestamp(entry.completedAt));
}
/** Activity detail items allow at most 30 entries, raw up to 500 characters, a text key and string label. Drop only the invalid field. */
function validDetailItems(value: unknown): boolean {
  return Array.isArray(value) && value.length <= ACTIVITY_DETAIL_LIMITS.items && value.every(item => record(item) && typeof item.raw === 'string' && item.raw.length <= ACTIVITY_DETAIL_LIMITS.itemRaw
    && (item.text === undefined || sizedWireText(item.text)) && (item.label === undefined || (typeof item.label === 'string' && item.label.length <= 500)));
}
/** Progress image paths require 1–4,096 characters without NUL. Drop only the invalid field. */
function validImagePath(value: unknown): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= 4096 && !value.includes('\0');
}
/** Allow up to 20 read file paths of 1–4,096 characters each. Drop only the invalid field. */
function validReadPaths(value: unknown): boolean {
  return Array.isArray(value) && value.length <= ACTIVITY_READ_PATHS_MAX && value.every(validImagePath);
}
/**
 * Normalize one engine progress entry for storage. Trim oversized titles and details and set truncated.
 * Return undefined if storage validation still fails. Match tActivityRows reads so final result comparisons work.
 */
export function storableActivity(entry: Activity): Activity | undefined {
  const next: Activity = { ...entry };
  let cut = false;
  if (typeof next.title === 'string' && next.title.length > 1000) { next.title = next.title.slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ''); cut = true; }
  if (typeof next.detail === 'string' && next.detail.length > 10_000) { next.detail = next.detail.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, ''); cut = true; }
  if (cut) next.truncated = true;
  if (!validActivity(next)) return undefined;
  if (next.titleI18n !== undefined && !isWireText(next.titleI18n)) delete next.titleI18n;
  if (next.detailI18n !== undefined && !isWireText(next.detailI18n)) delete next.detailI18n;
  if (next.detailItemsI18n !== undefined && !validDetailItems(next.detailItemsI18n)) delete next.detailItemsI18n;
  if (next.imagePath !== undefined && !validImagePath(next.imagePath)) delete next.imagePath;
  if (next.readPaths !== undefined && !validReadPaths(next.readPaths)) delete next.readPaths;
  return next;
}


/** Expand stored data into view state with defaults. */
export function recoverySettingsOf(value: AppSettings['recovery']): RecoverySettings {
  return { autoResume: value?.autoResume !== false, onLimit: value?.onLimit ?? 'stop', overloadFallback: value?.overloadFallback === true, order: value?.order ? value.order.map(step => ({ ...step })) : [], ...(value?.startFallback ? { startFallback: true } : {}), chatAccountSwitch: value?.chatAccountSwitch === true };
}
/** Reduce view state to stored fields differing from defaults. */
export function recoverySettingOf(value: RecoverySettings): AppSettings['recovery'] {
  return readRecoverySetting({ autoResume: value.autoResume, onLimit: value.onLimit, overloadFallback: value.overloadFallback, order: value.order, startFallback: value.startFallback, chatAccountSwitch: value.chatAccountSwitch }).recovery;
}

/** Also determine which existing continuation reservations in user settings to cancel. */
export function prepareRecoverySetting(value: RecoverySettings, current: AppSettings['recovery']) {
  const order = recoverySettingsOrder(value);
  const before = recoverySettingsOf(current);
  const after: RecoverySettings = { autoResume: value.autoResume, onLimit: value.onLimit, overloadFallback: value.overloadFallback,
    order, startFallback: value.startFallback ?? before.startFallback, chatAccountSwitch: value.chatAccountSwitch ?? before.chatAccountSwitch };
  const stored = recoverySettingOf(after);
  const stale = staleRecoveryKinds(before, after);
  return { stored, stale };
}

const CHANGE_KINDS = new Set(['added', 'deleted', 'renamed', 'modified']);
const CHANGES_LIMIT = 100;
function validChange(change: unknown): boolean {
  return record(change) && typeof change.path === 'string'
    && isAbsolute(change.path) && change.path.length <= STORED_PATH_MAX && CHANGE_KINDS.has(change.kind as string)
    && count(change.added) && count(change.removed);
}
/** Match storage reads by retaining the first 100 valid engine changes and returning the count omitted beyond 100. */
export function storableChanges(list: FileChangeSummary[]): { changes: FileChangeSummary[]; dropped: number } {
  const valid = list.filter(validChange);
  return { changes: valid.slice(0, CHANGES_LIMIT), dropped: Math.max(0, valid.length - CHANGES_LIMIT) };
}


/** Per-delivery read limits of 50 IDs and 90,000 body characters, defined here for recovery-account.ts too. */
export const DELIVERY_IDS_MAX = 50;
export const DELIVERY_TEXT_MAX = 90_000;

/** Validate one display key and its arguments, limiting string arguments to 500 characters. */
export function sizedWireText(value: unknown): value is WireText {
  return isWireText(value) && (!value.args || Object.values(value.args).every(item => typeof item !== 'string' || item.length <= 500));
}

/** Return paired display keys only when array lengths match the originals. Otherwise drop just this field with undefined. Replace individual malformed entries with null. */
export function wirePairsOf(value: unknown, length: number): WireTexts | undefined {
  return Array.isArray(value) && value.length === length ? value.map(item => (sizedWireText(item) ? item : null)) : undefined;
}

/**
 * Shared Turn.evidence.web normalization and read validation for backend normalizeEvidence and storage reads.
 * Enforce array and text limits, HTTP(S) URLs up to 2,048 characters, ID ranges, search references and prior turns within priorTurnIds when supplied. Drop only invalid fields.
 * Keep normalization idempotent without undefined fields. Reject everything for invalid policy. Trim only excess entries here and handle storage reduction in fitWebEvidence.
 */
export function normalizeWebEvidence(input: unknown, priorTurnIds?: ReadonlySet<string>): WebEvidence | undefined {
  if (!record(input) || !record(input.policy)) return undefined;
  const L = WEB_EVIDENCE_LIMITS;
  const control = input.policy.control;
  if (control !== 'enforced' && control !== 'search-only' && control !== 'none') return undefined;
  const sites = normalizeSites(input.policy.sites);
  const policy: WebEvidence['policy'] = { ...(input.policy.off === true ? { off: true as const } : {}), ...(sites ? { sites } : {}), control };
  const int = (value: unknown, min = 1): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
  const text = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value ? value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '') : undefined);
  const url = (value: unknown): string | undefined => (typeof value === 'string' && value.length <= L.url && webKey(value) !== undefined ? value : undefined);
  const STATUS = ['ok', 'empty', 'failed', 'unknown'];
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  let droppedSearches = count(record(input.dropped) ? input.dropped.searches : undefined) ? (input.dropped as Record<string, number>).searches : 0;
  let droppedSources = count(record(input.dropped) ? input.dropped.sources : undefined) ? (input.dropped as Record<string, number>).sources : 0;
  let droppedCited = count(record(input.dropped) ? input.dropped.cited : undefined) ? (input.dropped as Record<string, number>).cited : 0;

  const searches: WebSearchRecord[] = [];
  const searchIds = new Set<number>();
  for (const item of list(input.searches)) {
    if (!record(item) || !int(item.i) || searchIds.has(item.i) || typeof item.q !== 'string' || !STATUS.includes(item.status as string)) continue;
    if (searches.length >= L.searches) { droppedSearches += 1; continue; }
    searchIds.add(item.i);
    const error = text(item.error, L.error);
    searches.push({ i: item.i, q: item.q.slice(0, L.query).replace(/[\uD800-\uDBFF]$/, ''), status: item.status as WebSearchRecord['status'], ...(error ? { error } : {}) });
  }
  const sources: WebSourceRecord[] = [];
  const numbers = new Set<number>();
  for (const item of list(input.sources)) {
    if (!record(item) || !int(item.n) || numbers.has(item.n)) continue;
    const href = url(item.url);
    if (!href) continue;
    if (sources.length >= L.sources) { droppedSources += 1; continue; }
    numbers.add(item.n);
    const host = (typeof item.host === 'string' && item.host.length > 0 && item.host.length <= 253 ? item.host : webHost(href)) ?? '';
    const title = text(item.title, L.title); const snippet = text(item.snippet, L.snippet); const error = text(item.error, L.error);
    const from: number[] = [];
    for (const i of list(item.from)) if (int(i) && searchIds.has(i) && !from.includes(i)) from.push(i);
    const alias = list(item.alias).map(url).filter((value): value is string => value !== undefined).slice(0, 2);
    sources.push({ n: item.n, url: href, host, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}), from,
      ...(item.open === 'ok' || item.open === 'failed' || item.open === 'unknown' ? { open: item.open } : {}),
      ...(int(item.code, 100) && item.code <= 599 ? { code: item.code } : {}), ...(error ? { error } : {}),
      ...(alias.length ? { alias } : {}), ...(item.outOfScope === true ? { outOfScope: true as const } : {}) });
  }
  const cited: WebCite[] = [];
  const STATES = ['opened', 'listed', 'open-failed', 'open-unknown', 'same-host', 'trimmed', 'unknown'];
  for (const item of list(input.cited)) {
    if (!record(item) || !STATES.includes(item.state as string)) continue;
    const href = url(item.url);
    if (!href) continue;
    if (cited.length >= L.cited) { droppedCited += 1; continue; }
    const state = item.state as WebCite['state'];
    let ref: WebCite['ref'];
    if (record(item.ref) && int(item.ref.n)) {
      if (item.ref.turnId === undefined) { if (numbers.has(item.ref.n)) ref = { n: item.ref.n }; }
      else if (identifier(item.ref.turnId) && (!priorTurnIds || priorTurnIds.has(item.ref.turnId))) ref = { turnId: item.ref.turnId, n: item.ref.n };
    }
    // Broken references obscure which source was checked. Mark unverified, preserving unreferenced trimmed and unknown states.
    const refless = state === 'trimmed' || state === 'unknown';
    const scope = item.outOfScope === true ? { outOfScope: true as const } : {};
    if ((item.ref !== undefined && !ref) || (!ref && !refless)) cited.push({ url: href, state: 'unknown', ...scope });
    else cited.push({ url: href, state, ...(ref ? { ref } : {}), ...scope });
  }
  const dropped: NonNullable<WebEvidence['dropped']> = {};
  if (droppedSearches) dropped.searches = droppedSearches;
  if (droppedSources) dropped.sources = droppedSources;
  if (droppedCited) dropped.cited = droppedCited;
  // Reapply the 32 KiB limit during storage normalization. fitWebEvidence leaves compliant values unchanged.
  return fitWebEvidence({ policy, searches, sources, cited, ...(Object.keys(dropped).length ? { dropped } : {}) });
}

/** Command output files dropped when retaining the latest 50 records during reads. Retrieve once via SessionStore.takeStaleOutputFiles. */
const staleOutputFiles: string[] = [];
/** Retrieve malformed write delegation IDs dropped on read once via SessionStore.takeDroppedWriteIds to protect their copies from cleanup. */
const droppedWriteIds: string[] = [];

/** GitHub PR record key. */
export function githubPrId(host: string, baseRepo: string, number: number): string {
  return `${host.toLowerCase()}/${baseRepo.toLowerCase()}#${number}`;
}
/** PR creation record key. */
export function githubPrCreateId(host: string, baseRepo: string, headRepo: string, headBranch: string): string {
  return `${host.toLowerCase()}/${baseRepo.toLowerCase()}/${headRepo.toLowerCase()}:${headBranch}`;
}


function storeValue(result: StoreResult): number {
  const { code, value } = result;
  if (!code) return value;
  if (code === 1) throw new WireError(wire('wireRecords.store.newerFormat', { version: value, current: STORE_VERSION }), undefined, NEWER_FORMAT_CODE);
  if (code === 4) {
    if (value === 2) throw new WireError(wire('wireRecords.store.projectFormat'), '저장된 프로젝트의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    if (value === 3) throw new WireError(wire('wireRecords.store.worktreeRecordFormat'), '저장된 작업트리 기록의 형식을 확인할 수 없어. 원본을 보존하고 시작을 멈췄어.');
    throw new WireError(wire('wireRecords.store.sessionFormat'), FORMAT_STOP);
  }
  throw sqliteError(result);
}

export class SessionStore {
  /** Temporary session IDs. Their drafts and receipts live in a second store in memory. */
  private readonly temporaryIds = new Set<string>();
  /** Ended temporary IDs remain in memory until restart. Reject late writes and receipts to keep them out of normal SQLite storage. */
  private readonly endedTemporaryIds = new Set<string>();
  private temporaryDb: SessionDb | undefined;
  private readonly db: SessionDb;
  private readonly closeLive: () => void;
  private migrateLedgerCache: MigrateLedger | undefined;
  /** Create the import ledger (format 54) once because this object uses a single database handle throughout its lifetime. */
  get migrateLedger(): MigrateLedger { return this.migrateLedgerCache ??= createMigrateLedger(this.db); }
  /** Lair common memory table. */
  readonly commonMemory: CommonMemoryTables;
  /** Quick reply summary storage and per-engine summary model settings (format 58). */
  readonly replySummaries: ReplySummaryTables;
  /** Split pane set list table (format 59). */
  readonly paneSets: PaneSetTables;
  /** Local task run, gap and effect records (format 63). */
  readonly automation: AutomationTables;
  /** Monitoring task action settings, purchase conditions, events and payment ledger (format 65). */
  readonly actions: ActionStore;
  readonly transfer: TransferTables;
  /** Conversations in the trash and in the archive, and their packs. */
  readonly trash: TrashStore;
  private readonly packs: PackReader;

  readonly favorites: ReturnType<typeof places.createFavorites>;
  renameFavorites(from: string, to: string): number {
    return places.relocateFavorites(this.db, createPathMap(from, to));
  }

  private readonly outcomeDirectory: string;
  /** Remember conversation IDs deleted during this run to prevent late saves from reviving them. */
  private readonly removed = new Set<string>();
  /** Invalidate both turn and native list fingerprints after potentially reversible writes. */
  private forget(id: string): void {
    swNative().swForget(this.db, id);
  }

  /**
   * Open history without upgrading its format when upgrade is false.
   * The backend creates a pre-update backup before calling upgrade().
   */
  constructor(readonly directory: string, options: { upgrade?: boolean } = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.outcomeDirectory = join(directory, 'outcomes');
    mkdirSync(this.outcomeDirectory, { recursive: true, mode: 0o700 });
    const native = storeNative();
    const rules = storeRuleValues({
      STORED_PATH_MAX, CHANGES_LIMIT, MAX_RESTART_DOCUMENTS, DELIVERY_IDS_MAX, DELIVERY_TEXT_MAX,
      ACTIVITY_KINDS, ACTIVITY_STATUS, CHANGE_KINDS, STEER_STATUS, COMPACTION_STATUS, NATIVE_STATES, CHAT_REF_MISSING, FAILURE_KINDS, RECOVERY_ENDS, RECOVERY_KINDS,
      RULE_KINDS, ASK_STATES, BUDGET_ORIGINS, DOC_KINDS, ATTEMPT_STATUS, DELEGATION_STATUS, FILE_CHANGE_KINDS, OP_STAGES, OP_RESULTS, TERMINAL,
    });
    const database = join(directory, 'lair.sqlite');
    this.openTemporaryDb = () => this.temporaryDb ??= native.storeOpen(':memory:', true, new Date().toISOString(), rules);
    unlockSidecars(database);
    this.db = native.storeOpen(database, options.upgrade !== false, new Date().toISOString(), rules);
    this.packs = createPackReader(directory, rules);
    try { storeValue(native.storeOpenResult(this.db)); }
    catch (error) { native.storeClose(this.db); throw error; }
    this.closeLive = openLive(this.db);
    this.favorites = places.createFavorites(this.db);
    this.commonMemory = new CommonMemoryTables(this.db);
    this.replySummaries = createReplySummaryTables(this.db);
    this.paneSets = createPaneSetTables(this.db);
    this.automation = createAutomationTables(this.db);
    this.actions = createActionStore(this.db);
    this.transfer = createTransferTables(this.db);
    this.outcomeCleanup = createOutcomeCleanup({
      directory: this.outcomeDirectory, walPath: join(directory, 'lair.sqlite-wal'),
      finishedTurn: (sessionId, turnId) => {
        const source = loading.turnSource(this.db, this.packs, sessionId, turnId);
        return source && loading.finishedTurn(source, sessionId, turnId);
      },
      matches: (raw, sessionId, turn) => saving.outcomeMatches(this.db, raw, sessionId, turn),
    });
    this.state = {
      temporaryIds: this.temporaryIds, endedTemporaryIds: this.endedTemporaryIds,
      temporaryDb: this.openTemporaryDb, openedTemporaryDb: () => this.temporaryDb,
      removed: this.removed, trash: new Map(), packs: this.packs, leaveUnread: session => loading.leaveUnread(this.db, this.state, session),
      recoveredOutcomes: this.recoveredOutcomes,
      firstPositions: new WeakMap(), viewDetails: new Map(), viewChars: 0,
      outcomeDirectory: this.outcomeDirectory, TemporaryWriteError, readScopedRolePolicyFields,
      readWrite: item => loading.checkpointWrite(this.db, item), staleOutputFiles, droppedWriteIds,
      isTemporary: id => this.isTemporary(id), refuseEndedTemporary: id => this.refuseEndedTemporary(id),
      fillDetails: (session, turns) => this.fillDetails(session, turns),
      filledText: (session, position) => loading.filledText(this.db, this.state, session, position),
      forget: id => this.forget(id), syncOutcomeDirectory: () => this.syncOutcomeDirectory(),
      outcomeSettled: path => this.outcomeCleanup.settled(path),
      readFolders: () => this.readFolders(), save: session => this.save(session),
      saveTurn: (session, id, recovery) => this.saveTurn(session, id, recovery),
      saveHead: (session, fresh) => this.saveHead(session, fresh),
    };
    this.trash = createTrashStore(this.db, this.state, directory, {
      load: id => loading.load(this.db, false, this.state, id).get(id),
      loadsWithoutTurns: id => loading.loadsWithoutTurns(this.db, id),
      release: session => this.releaseTurns(session),
    });
  }

  private readonly state: places.PlacesState & loading.LoadState & loading.DetailState & checkpoints.CheckpointState & settings.TemporaryState;
  private readonly openTemporaryDb: () => SessionDb;
  markTemporary(sessionId: string): void {
    temporaryLive(this.db, sessionId);
    this.temporaryIds.add(sessionId);
  }
  forgetTemporary(sessionId: string): void {
    forgetLive(this.db, sessionId);
    this.temporaryIds.delete(sessionId); this.endedTemporaryIds.add(sessionId);
    if (this.temporaryDb) swNative().swTemporaryForget(this.temporaryDb, [sessionId]);
  }
  isTemporary(sessionId: string): boolean { return this.temporaryIds.has(sessionId) || this.endedTemporaryIds.has(sessionId); }
  /** Reject in-memory ledger writes for ended temporary sessions. */
  private refuseEndedTemporary(sessionId: string): void { if (this.endedTemporaryIds.has(sessionId)) throw new TemporaryWriteError(); }

  /** Return and clear requests finalized by this startup's load() from stored results. Autosave handles their memory candidates. */
  private readonly recoveredOutcomes: Array<{ sessionId: string; turnId: string }> = [];
  takeRecoveredOutcomes(): Array<{ sessionId: string; turnId: string }> { return this.recoveredOutcomes.splice(0); }

  /** Return command output paths pruned during reads once. The caller deletes them. */
  takeStaleOutputFiles(): string[] { return staleOutputFiles.splice(0); }
  takeDroppedWriteIds(): string[] { return droppedWriteIds.splice(0); }
  private readonly outcomeCleanup: OutcomeCleanup;
  sweepOutcomes(closing: () => boolean): Promise<void> { return this.outcomeCleanup.sweep(closing); }
  storedTurn(sessionId: string, turnId: string): Turn | undefined {
    const source = loading.turnSource(this.db, this.packs, sessionId, turnId);
    return source && loading.storedTurn(source, sessionId, turnId);
  }
  holdOutcomes(): () => void { return this.outcomeCleanup.hold(); }
  private syncOutcomeDirectory(): void {
    // Windows lacks directory handle fsync. Retain file fsync and SQLite FULL.
    if (process.platform === 'win32') return;
    const fd = openSync(this.outcomeDirectory, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  formatVersion(): number { return storeValue(storeNative().storeFormatVersion(this.db)); }
  needsTurnStartIndex(): boolean { return !!storeValue(storeNative().storeNeedsTurnStartIndex(this.db)); }
  upgrade(): void { storeValue(storeNative().storeUpgrade(this.db, new Date().toISOString())); }
  compactAfterBulkMigration(versionBefore: number, onStart: () => void = () => {}): boolean {
    return backupStore.compactAfterBulkMigration(this.db, this.directory, BULK_MIGRATION_FORMAT, versionBefore, onStart);
  }
  private stopTurnIndex(): void { loading.stopTurnIndex(this.db, this.state); }
  close(): void {
    this.outcomeCleanup.stop(); this.stopTurnIndex(); this.packs.close();
    if (this.temporaryDb) storeNative().storeClose(this.temporaryDb);
    this.temporaryDb = undefined;
    this.closeLive();
    backupStore.close(this.db);
  }
  snapshotTo(path: string, signal?: AbortSignal): Promise<boolean> { return backupStore.snapshotTo(this.directory, path, signal); }
  /**
   * Copy the database and check the original at the same time. Before an update nothing else runs on this connection, so an unchanged data version
   * means the check saw what was copied. Otherwise source is absent and the copy has to be checked itself.
   */
  async snapshotChecked(path: string): Promise<{ matchesSource: boolean; source?: Awaited<ReturnType<typeof inspectSource>> }> {
    const version = loading.turnDataVersion(this.db);
    const [copied, checked] = await Promise.allSettled([this.snapshotTo(path), inspectSource(join(this.directory, 'lair.sqlite'))]);
    if (copied.status === 'rejected') throw copied.reason;
    const same = copied.value && checked.status === 'fulfilled' && loading.turnDataVersion(this.db) === version;
    return { matchesSource: copied.value, ...(same ? { source: checked.value } : {}) };
  }
  health() { return backupStore.health(this.db, this.directory); }
  relocateProjectRows(input: RelocateRowsInput): void { places.relocateRows(this.db, this.state, input); }

  load(resumeAfterCrash = false): Map<string, Session> {
    return loading.load(this.db, resumeAfterCrash, this.state);
  }

  copyForSave(session: Session): Session {
    return saving.copyForSave(this.db, this.state, session);
  }

  save(session: Session, inside?: (() => void) | 'import'): void {
    return saving.save(this.db, this.state, session, inside);
  }

  saveRecovery(session: Session, pending: import('../shared/contracts').PendingRecovery | undefined, hold?: RecoveryHold): void {
    saveRecovery(this.db, session, pending, hold, () => this.save(session));
  }

  /** A native write that only changes the live tables; the next save carries it. */
  writeMemory<T>(session: Session, run: (db: SessionDb, save: false, ...rows: ReturnType<ReturnType<typeof saving.memoryRows>['sessionValues']>) => T): T {
    return run(this.db, false, ...saving.memoryRows(session).sessionValues());
  }

  removeDelegation(session: string, id: string): void { removeDelegation(this.db, session, id); }

  readonly recordConflicts = (session: string, id: string, expected: string, count: number): void =>
    recordConflicts(this.db, session, id, expected, count);

  readonly rebaseDirectories = (session: string, paths: { name: string; value: string }[]): void => {
    putDelegationPaths(this.db, session, paths, true);
    settleDelegations(this.db, session, true);
  };

  writeSessionWith(session: Session, run: Parameters<typeof saving.writeSessionWith>[3], keepOnError = false): void {
    saving.writeSessionWith(this.db, this.state, session, run, keepOnError);
  }

  fillDetails(session: Session, turns: readonly Turn[] = session.turns): void {
    return loading.fillDetails(this.db, this.state, session, turns);
  }

  filledCopies(session: Session, turns: readonly Turn[]): Turn[] {
    return loading.filledCopies(this.db, this.state, session, turns);
  }

  viewTurns(session: Session, turns: Turn[]): Turn[] {
    return loading.viewTurns(this.db, this.state, session, turns);
  }

  deliveryTexts(turns: readonly Turn[]): Map<string, string> {
    return loading.deliveryTexts(this.db, this.state, turns);
  }

  withDetails(session: Session): Session {
    return loading.withDetails(this.db, this.state, session);
  }

  saveTurn(session: Session, turnId: string, withHead = false): void {
    return saving.saveTurn(this.db, this.state, session, turnId, withHead);
  }

  saveHeads(sessions: Session[], inside?: () => void): void {
    return saving.saveHeads(this.db, this.state, sessions, inside);
  }

  /** Drop the turns from memory if they equal the stored rows. The next read of `session.turns` loads them again, from the pack when the conversation is archived. */
  releaseTurns(session: Session): boolean { return saving.releaseTurns(this.db, this.state, session); }

  /** Bytes of every stored conversation, for the archive settings. */
  sessionSizes(): Map<string, number> { return loading.sessionSizes(this.db); }

  /** Reads that fill the search index. */
  contentRows(): ContentRows { return contentRows(this.db, this.packs); }

  /** Where the delegation texts or instructions of a conversation are now. Undefined when its pack cannot be read. */
  private coldDb(sessionId: string, table: 'delegation_texts' | 'delegation_tasks'): SessionDb | undefined {
    if (!this.packs.has(sessionId)) return this.db;
    try { return this.packs.table(sessionId, table); }
    catch (error) {
      if (error instanceof PackUnreadable) return undefined;
      throw error;
    }
  }

  saveHead(session: Session, withTurns: boolean, currentTurnId?: string): void {
    return saving.saveHead(this.db, this.state, session, withTurns, currentTurnId);
  }

  readonly changeDelivery: ChangeDelivery = (session, input) => changeDelivery(this.db, session, input);

  readonly holdUnconfirmed = (session: Session, input: import('./store-settlement').SettlementInput,
    turn: string, at: string, status: string, applyOnly?: ReadonlySet<string>) =>
    holdUnconfirmed(this.db, session, input, turn, at, status, applyOnly);

  settleDelegation(session: Session, input: import('./store-settlement').SettlementInput) {
    return saving.settleDelegation(this.db, this.state, session, input);
  }

  queueAct(session: Session, facts: saving.QueueFacts) {
    return saving.queueAct(this.db, this.state, session, facts);
  }

  admit(session: Session, command: import('./store-admission').Admission, report?: (error: unknown) => void) {
    return saving.admit(this.db, this.state, session, command, report);
  }

  steerFlow(session: Session, input: import('./store-steer').SteerInput, mode: import('./store-steer').SteerSave,
    publish?: (changes: import('./store-steer').SteerChanges) => void) {
    return saving.steerFlow(this.db, this.state, session, input, mode, publish);
  }

  queueFlow(session: Session, command: import('./store-queue-flow').QueueFlow, report: (error: unknown) => void) {
    return saving.queueFlow(this.db, this.state, session, command, report);
  }

  budgetCommands(report: (error: unknown) => void) {
    return budgetCommands(this.db, report);
  }

  commitBudget(session: Session, input: import('./store-budget').BudgetInput, publish: import('./store-budget').BudgetPublish, memoryOnly = false): void {
    return commitBudget(this.db, this.state, session, input, publish, memoryOnly);
  }

  childReport(command: import('./store-child').ChildReport, report: (error: unknown) => void) {
    return saving.childReport(this.db, this.state, command, report);
  }

  childRequeue(session: Session, holds: Parameters<typeof saving.childRequeue>[3], report: (error: unknown) => void) {
    saving.childRequeue(this.db, this.state, session, holds, report);
  }

  chainHold(session: Session, hold: import('./store-queue-rules').ChainHold, withTurns: boolean) {
    saving.chainHold(this.db, this.state, session, hold, withTurns);
  }

  markStuck(session: Session, holder: string, stuck: string) {
    return saving.markStuck(this.db, this.state, session, holder, stuck);
  }

  putDelegationTexts(sessionId: string, items: Array<{ delegationId: string; record?: DelegationTextRecord; task?: string }>): void {
    return saving.putDelegationTexts(this.db, this.state, sessionId, items);
  }

  moveDelegationTexts(sessionId: string, delegationIds: string[], input: Parameters<typeof saving.moveDelegationTexts>[4]) {
    return saving.moveDelegationTexts(this.db, this.state, sessionId, delegationIds, input);
  }

  readDelegationText(sessionId: string, delegationId: string): DelegationTextRecord | undefined {
    const source = this.coldDb(sessionId, 'delegation_texts');
    return source && loading.readDelegationText(source, sessionId, delegationId);
  }

  readDelegationTask(sessionId: string, delegationId: string): string | undefined {
    const source = this.coldDb(sessionId, 'delegation_tasks');
    return source && loading.readDelegationTask(source, sessionId, delegationId);
  }

  readDelegationTasks(sessionId: string): Map<string, string> {
    const source = this.coldDb(sessionId, 'delegation_tasks');
    return source ? loading.readDelegationTasks(source, sessionId) : new Map();
  }

  removeDelegationTexts(sessionId: string): void {
    return saving.removeDelegationTexts(this.db, sessionId);
  }

  removedChildDelegations(parentId: string): Array<{ sessionId: string; sessionTitle: string; delegations: Delegation[] }> {
    return saving.removedChildDelegations(this.db, parentId);
  }

  removedDelegationBody(sessionId: unknown, delegationId: unknown): { task: string; result: string; partialResult?: string } | undefined {
    return saving.removedDelegationBody(this.db, sessionId, delegationId);
  }

  pruneDelegationRecords(keep: Map<string, Set<string>>): void {
    return saving.pruneDelegationRecords(this.db, keep);
  }

  readFolders(): Map<string, SessionFolder> {
    return places.readFolders(this.db, this.state);
  }

  saveFolder(value: SessionFolder): void {
    return places.saveFolder(this.db, this.state, value);
  }

  saveFolderWithProject(value: SessionFolder, projectValue?: Project, relinked: WorktreeRecord[] = []): void {
    return places.saveFolderWithProject(this.db, this.state, value, projectValue, relinked);
  }

  removeFolder(folderId: string, unfiledSessions: Session[]): void {
    return places.removeFolder(this.db, this.state, folderId, unfiledSessions);
  }

  readProjects(): Map<string, Project> {
    return places.readProjects(this.db, this.state);
  }

  saveProject(value: Project, relinked: WorktreeRecord[] = []): void {
    return places.saveProject(this.db, this.state, value, relinked);
  }

  readProjectPath(projectId: string): string | undefined {
    return places.readProjectPath(this.db, projectId);
  }

  readProjectSources(projectId?: string): ProjectSourceRecord[] {
    return places.readProjectSources(this.db, this.state, projectId);
  }

  saveProjectSource(value: ProjectSourceRecord, options: { limit?: number } = {}): void {
    return places.saveProjectSource(this.db, this.state, value, options);
  }

  removeProjectSource(projectId: string, id: string): boolean {
    return places.removeProjectSource(this.db, projectId, id);
  }

  saveSessionWithDefaultFolder(session: Session, folderValue: SessionFolder, projectValue: Project): void {
    return saving.saveSessionWithDefaultFolder(this.db, this.state, session, folderValue, projectValue);
  }

  readWorktrees(): Map<string, WorktreeRecord> {
    return places.readWorktrees(this.db, this.state);
  }

  saveCheckpoint(value: CheckpointRecord, repo?: string, addedBytes?: number): void {
    return checkpoints.saveCheckpoint(this.db, this.state, value, repo, addedBytes);
  }

  hasCheckpointKey(key: string): boolean {
    return checkpoints.hasCheckpointKey(this.db, key);
  }

  checkpointRepos(): Array<{ key: string; repo: string }> {
    return checkpoints.checkpointRepos(this.db);
  }

  readCheckpoint(id: string): CheckpointRecord | undefined {
    return checkpoints.readCheckpoint(this.db, id);
  }

  lastCheckpoint(key: string): CheckpointRecord | undefined {
    return checkpoints.lastCheckpoint(this.db, key);
  }

  touchCheckpoints(used: ReadonlyMap<string, number>): void {
    return checkpoints.touchCheckpoints(this.db, used);
  }

  listCheckpointIndex(key?: string) {
    return checkpoints.listCheckpointIndex(this.db, key);
  }

  recentCheckpointRequests(sessionId: string): string[] {
    return checkpoints.recentCheckpointRequests(this.db, sessionId);
  }

  readCheckpointDelegation(sessionId: string, delegationId: string): Pick<Delegation, 'id' | 'status' | 'write'> | undefined {
    return checkpoints.readCheckpointDelegation(this.db, this.state, sessionId, delegationId);
  }

  checkpointKeys(): string[] {
    return checkpoints.checkpointKeys(this.db);
  }

  checkpointGapKeys(): string[] {
    return checkpoints.checkpointGapKeys(this.db);
  }

  browserProjectKeys(): string[] {
    return checkpoints.browserProjectKeys(this.db);
  }

  ruleTargetKeys(): string[] {
    return checkpoints.ruleTargetKeys(this.db);
  }

  githubPrFolders(): string[] {
    return checkpoints.githubPrFolders(this.db);
  }

  recentCheckpoints(key: string, limit: number): CheckpointRecord[] {
    return checkpoints.recentCheckpoints(this.db, key, limit);
  }

  deleteCheckpoints(ids: string[]): void {
    return checkpoints.deleteCheckpoints(this.db, ids);
  }

  markCheckpointGap(key: string): void {
    return checkpoints.markCheckpointGap(this.db, key);
  }

  takeCheckpointGap(key: string): boolean {
    return checkpoints.takeCheckpointGap(this.db, key);
  }

  hasCheckpointGap(key: string): boolean {
    return checkpoints.hasCheckpointGap(this.db, key);
  }

  checkpointsSince(id: string): CheckpointRecord[] {
    return checkpoints.checkpointsSince(this.db, id);
  }

  checkpointsOfOtherKeysSince(key: string, at: string): CheckpointRecord[] {
    return checkpoints.checkpointsOfOtherKeysSince(this.db, key, at);
  }

  saveRestoreOp(value: RestoreOp): void {
    return checkpoints.saveRestoreOp(this.db, this.state, value);
  }

  readRestoreOp(id: string): RestoreOp | undefined {
    return checkpoints.readRestoreOp(this.db, id);
  }

  restoreOpByRequest(requestId: string): RestoreOp | undefined {
    return checkpoints.restoreOpByRequest(this.db, requestId);
  }

  listRestoreOps(stages: string[]): RestoreOp[] {
    return checkpoints.listRestoreOps(this.db, stages);
  }

  restoreProtectedCheckpoints(): readonly string[] {
    return checkpoints.restoreProtectedCheckpoints(this.db);
  }

  readWorktreeSettings(): Map<string, WorktreeSettings> {
    return places.readWorktreeSettings(this.db, this.state);
  }

  worktreeSettingsKeys(): string[] {
    return places.worktreeSettingsKeys(this.db);
  }

  saveWorktreeSettings(value: WorktreeSettings): void {
    return places.saveWorktreeSettings(this.db, this.state, value);
  }

  readEngineModels(): Map<string, unknown> {
    return places.readEngineModels(this.db);
  }

  saveEngineModels(key: string, value: unknown): void {
    return places.saveEngineModels(this.db, key, value);
  }

  removeEngineModels(key: string): void {
    return places.removeEngineModels(this.db, key);
  }

  saveGithubPr(value: Record<string, unknown> & { host: string; baseRepo: string; number: number }): void {
    return places.saveGithubPr(this.db, value);
  }

  saveGithubPrCreate(id: string, value: Record<string, unknown>): void {
    return places.saveGithubPrCreate(this.db, id, value);
  }

  readGithubPrCreate(id: string): Record<string, unknown> | undefined {
    return places.readGithubPrCreate(this.db, id);
  }

  findGithubPrs(host: string, headRepo: string, headBranch: string): Array<Record<string, unknown>> {
    return places.findGithubPrs(this.db, host, headRepo, headBranch);
  }

  readGithubPr(host: string, baseRepo: string, number: number): Record<string, unknown> | undefined {
    return places.readGithubPr(this.db, host, baseRepo, number);
  }

  listOpenGithubPrs(): Array<Record<string, unknown>> {
    return places.listOpenGithubPrs(this.db);
  }

  findGithubPrsByFolder(folder: string): Array<Record<string, unknown>> {
    return places.findGithubPrsByFolder(this.db, folder);
  }

  githubPrsForViews(folders: string[]): Map<string, Record<string, unknown>> {
    return places.githubPrsForViews(this.db, folders);
  }

  insertGithubCheckEvent(id: string, value: Record<string, unknown>): boolean {
    return places.insertGithubCheckEvent(this.db, this.state, id, value);
  }

  updateGithubCheckEvent(id: string, value: Record<string, unknown>): void {
    return places.updateGithubCheckEvent(this.db, this.state, id, value);
  }

  listGithubCheckEvents(filter: { prId: string } | { unseenFailFor: string }): Array<{ id: string; record: Record<string, unknown> }> {
    return places.listGithubCheckEvents(this.db, this.state, filter);
  }

  saveGithubIssueLink(sessionId: string, value: Record<string, unknown>): void {
    return places.saveGithubIssueLink(this.db, this.state, sessionId, value);
  }

  readGithubIssueLink(sessionId: string): Record<string, unknown> | undefined {
    return places.readGithubIssueLink(this.db, sessionId);
  }

  deleteWorktrees(ids: readonly string[]): void {
    return places.deleteWorktrees(this.db, ids);
  }

  saveWorktree(value: WorktreeRecord): void {
    return places.saveWorktree(this.db, this.state, value);
  }

  saveSessionWithWorktree(session: Session, value: WorktreeRecord, inside?: () => void): void {
    return saving.saveSessionWithWorktree(this.db, this.state, session, value, inside);
  }

  removeProject(projectId: string, unlinked: Session[] = []): void {
    return places.removeProject(this.db, this.state, projectId, unlinked);
  }

  readDraft(sessionId: string): Draft {
    return saving.readDraft(this.db, this.state, sessionId);
  }

  saveDraft(sessionId: string, text: string, expectedRevision: number): Draft {
    return saving.saveDraft(this.db, this.state, sessionId, text, expectedRevision);
  }

  sendCancel(session: Session, command: cancelling.SendCancelCommand): cancelling.SendCancelOutcome {
    return cancelling.sendCancel(this.db, this.state, session, command);
  }

  listNotes(): NoteSummary[] {
    return notes.listNotes(this.db);
  }

  readNote(id: string): Note | null {
    return notes.readNote(this.db, id);
  }

  noteTitleById(id: string): string | undefined {
    return notes.noteTitleById(this.db, id);
  }

  saveNote(id: string | null, body: string, expectedRevision: number): Note {
    return notes.saveNote(this.db, id, body, expectedRevision);
  }

  deleteNote(id: string): void {
    return notes.deleteNote(this.db, id);
  }

  boardList(): BoardSummary[] {
    return notes.boardList(this.db);
  }

  boardGet(id: string): BoardSummary | null {
    return notes.boardGet(this.db, id);
  }

  boardNames(ids: string[]): Map<string, string> {
    return notes.boardNames(this.db, ids);
  }

  boardIdsOfCards(ids: string[]): string[] {
    return notes.boardIdsOfCards(this.db, ids);
  }

  boardRead(id: string): Board | null {
    return notes.boardRead(this.db, id);
  }

  boardPage(id: string, offset: number, limit: number, textChars: number): { board: BoardSummary; cards: Array<BoardCard & { textComplete: boolean }> } | null {
    return notes.boardPage(this.db, id, offset, limit, textChars);
  }

  boardCardText(boardId: string, cardId: string): { id: string; kind: BoardCardKind; rev: number; updatedAt: number; text: string } | null {
    return notes.boardCardText(this.db, boardId, cardId);
  }

  boardCreate(id: string, name: string, now: number): BoardSummary {
    return notes.boardCreate(this.db, id, name, now);
  }

  boardCreateWithCards(id: string, name: string, cards: BoardCard[], now: number): BoardSummary {
    return notes.boardCreateWithCards(this.db, id, name, cards, now);
  }

  boardRename(id: string, name: string, now: number): number | null {
    return notes.boardRename(this.db, id, name, now);
  }

  boardDelete(id: string, now: number): boolean {
    return notes.boardDelete(this.db, id, now);
  }

  boardInsertCard(card: BoardCard, now: number): { card: BoardCard; revision: number } | null {
    return notes.boardInsertCard(this.db, card, now);
  }

  boardMoveCards(boardId: string, placements: BoardPlacement[], now: number): BoardMoveResult | null {
    return notes.boardMoveCards(this.db, boardId, placements, now);
  }

  boardSaveText(cardId: string, text: string, now: number): { card: BoardCard; revision: number; changed: boolean } | null {
    return notes.boardSaveText(this.db, cardId, text, now);
  }

  boardSetThumb(cardId: string, version: number, now: number): { card: BoardCard; changed: boolean } | null {
    return notes.boardSetThumb(this.db, cardId, version, now);
  }

  boardDeleteCards(boardId: string, ids: string[], now: number): number | null {
    return notes.boardDeleteCards(this.db, boardId, ids, now);
  }

  boardRestoreCards(boardId: string, ids: string[], now: number, since: number): { cards: BoardCard[]; revision: number } | null {
    return notes.boardRestoreCards(this.db, boardId, ids, now, since);
  }

  boardTransferCards(fromId: string, toId: string, ids: string[], now: number): { revision: number; fromRevision: number; moved: string[] } | null {
    return notes.boardTransferCards(this.db, fromId, toId, ids, now);
  }

  boardCardsByIds(ids: string[]): BoardCard[] {
    return notes.boardCardsByIds(this.db, ids);
  }

  boardDueCards(before: number): string[] {
    return notes.boardDueCards(this.db, before);
  }

  boardPurgeCard(id: string, before: number): void {
    return notes.boardPurgeCard(this.db, id, before);
  }

  boardEarliestDeleted(): number | null {
    return notes.boardEarliestDeleted(this.db);
  }

  searchNotes(query: string, offset = 0, limit = 50, redact?: (text: string) => string): NoteSearchHit[] {
    return notes.searchNotes(this.db, query, offset, limit, redact);
  }

  acceptTurn(session: Session, command: import('./store-turn-start').TurnAdmission, blocked = false) {
    return saving.acceptTurn(this.db, this.state, session, command, blocked);
  }

  accept(session: Session, draftRevision?: number, sentText?: string, receipt?: ReceiptAccept | ReceiptAccept[], currentTurnId?: string): Draft {
    return saving.accept(this.db, this.state, session, draftRevision, sentText, receipt, currentTurnId);
  }

  prepareReceipt(receipt: StoredReceipt): 'created' | 'same' {
    return saving.prepareReceipt(this.db, this.state, receipt);
  }

  readReceipt(hostId: string, requestId: string): StoredReceipt | null {
    return saving.readReceipt(this.db, this.state, hostId, requestId);
  }

  listPreparedReceipts(hostId: string, sessionId: string): StoredReceipt[] {
    return saving.listPreparedReceipts(this.db, this.state, hostId, sessionId);
  }

  listAllPreparedReceipts(hostId: string, keep: (receipt: StoredReceipt) => boolean): StoredReceipt[] {
    return saving.listAllPreparedReceipts(this.db, this.state, hostId, keep);
  }

  discardReceipts(hostId: string, sessionId: string, requestIds: string[]): string[] {
    return saving.discardReceipts(this.db, this.state, hostId, sessionId, requestIds);
  }

  dismissReceipts(hostId: string, sessionId: string, requestIds: string[]): string[] {
    return saving.dismissReceipts(this.db, this.state, hostId, sessionId, requestIds);
  }

  recoverReceiptsOnBoot(hostId: string, bootGeneration: number): void {
    return saving.recoverReceiptsOnBoot(this.db, this.state, hostId, bootGeneration);
  }

  markReceiptDispatched(hostId: string, requestIds: string | string[], bootGeneration: number): void {
    return saving.markReceiptDispatched(this.db, this.state, hostId, requestIds, bootGeneration);
  }

  wasRemoved(sessionId: string): boolean {
    return saving.wasRemoved(this.db, this.state, sessionId);
  }

  readKept(): Map<string, KeptFiles> {
    return settings.readKept(this.db);
  }

  updateKept(changes: Array<{ sessionId: string; kept: KeptFiles | null }>): void {
    return settings.updateKept(this.db, changes, this.state);
  }

  readBrowserOrigins(projectKey: string): string[] {
    return settings.readBrowserOrigins(this.db, projectKey);
  }

  addBrowserOrigin(projectKey: string, origin: string): void {
    return settings.addBrowserOrigin(this.db, projectKey, origin);
  }

  removeBrowserOrigin(projectKey: string, origin: string): void {
    return settings.removeBrowserOrigin(this.db, projectKey, origin);
  }

  readBrowserActionGrants(projectKey: string): Array<{ origin: string; risk: BrowserActionRisk }> {
    return settings.readBrowserActionGrants(this.db, projectKey);
  }

  addBrowserActionGrant(projectKey: string, origin: string, risk: BrowserActionRisk): void {
    return settings.addBrowserActionGrant(this.db, projectKey, origin, risk);
  }

  removeBrowserActionGrant(projectKey: string, origin: string, risk: BrowserActionRisk): void {
    return settings.removeBrowserActionGrant(this.db, projectKey, origin, risk);
  }

  readRemovedImports(): Set<string> {
    return settings.readRemovedImports(this.db);
  }

  addMcpCall(call: Omit<McpCallRecord, 'seq' | 'at' | 'sessionTitle'> & { at?: string }): void {
    return settings.addMcpCall(this.db, call, this.state);
  }

  mcpCalls(serverId: string, limit: number): McpCallRecord[] {
    return settings.mcpCalls(this.db, serverId, limit);
  }

  mcpCallExists(serverId: string): boolean {
    return settings.mcpCallExists(this.db, serverId);
  }

  removeMcpCalls(serverId: string): void {
    return settings.removeMcpCalls(this.db, serverId);
  }

  remove(sessionId: string, turnIds: string[], kept: KeptFiles | null, importedOrigin?: string): void {
    saving.remove(this.db, this.state, sessionId, turnIds, kept, importedOrigin);
    loading.dropViewDetails(this.state, sessionId);
  }

  removeOutcomes(sessionId: string): void { this.outcomeCleanup.unheld(() => saving.removeOutcomes(this.state, sessionId)); }

  readWorkspace(): WorkspaceSetting | null {
    return settings.readWorkspace(this.db);
  }

  readSchedules(): Schedule[] {
    return settings.readSchedules(this.db);
  }

  saveSchedule(schedule: Schedule): void {
    return settings.saveSchedule(this.db, schedule);
  }

  removeSchedule(id: string): void {
    return settings.removeSchedule(this.db, id);
  }

  readScheduleClock(): string | undefined {
    return settings.readScheduleClock(this.db);
  }

  saveScheduleClock(lastTickAt: string): void {
    return settings.saveScheduleClock(this.db, lastTickAt);
  }

  readFirstRun(): FirstRunRecord | null {
    return settings.readFirstRun(this.db);
  }

  saveFirstRun(value: FirstRunRecord): void {
    return settings.saveFirstRun(this.db, value, this.state);
  }

  readSettings(): AppSettings {
    return settings.readSettings(this.db);
  }

  saveLocalProviders(value: LocalProviderSetting[] | null): AppSettings {
    return settings.saveLocalProviders(this.db, value);
  }

  saveSettings(value: AppSettings): void {
    return settings.saveSettings(this.db, value);
  }

  saveWorkspace(value: WorkspaceSetting): void {
    return settings.saveWorkspace(this.db, value);
  }

  finish(session: Session, turn: Turn, receipt?: { hostId: string; requestId: string } | Array<{ hostId: string; requestId: string }>): void {
    return saving.finish(this.db, this.state, session, turn, receipt);
  }
}

export const STORE_VERSION = 70;
/** Error kind for history newer than this release can open. The main process recovery dialog checks this backend fatal code. */
export const NEWER_FORMAT_CODE = 'store-newer-format';
/**
 * Last bulk rewrite migration (49 moved three turn fields to side tables and switched to 64 KB pages; 69 switched to incremental auto-vacuum so deleted space can return to the disk). Run VACUUM once on migrated databases to fix scattered pages.
 * Advance only this value for future migrations of that kind.
 */
export const BULK_MIGRATION_FORMAT = 69;
