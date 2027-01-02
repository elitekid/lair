// AI history.<kind> app actions.
// runtime.ts routes AI history and UI effect history requests here for paged or summarized results.
// Use narrow bound service methods and paging helpers from ai-result.ts.
import { createHash } from 'node:crypto';
import type { AttentionItem, Delegation, DelegationActivity, DelegationApplyOp, Draft, EngineId, HandoffPlan, Session, SessionFileCount, SessionFileItem, SessionFileList, SessionFolder, SessionUsage, UnusedCleanup, WorktreeView } from '../../shared/contracts';
import { sortedFolders } from '../session-folder-order';
import type { ConversationTag } from '../../shared/conversation-color';
import type { ProjectFilter, ProjectGroup } from '../../shared/requests/project-groups';
import { t as sidebarText } from '../../shared/i18n/sidebar';
import type { QueuedRequest } from '../../shared/queued-request';
import type { ScheduleRun, ScheduleView } from '../../shared/schedules';
import { WireError, wire, type WireText } from '../../shared/i18n/wire';
import type { ContextReading } from '../context-cap';
import { recordPath } from '../path-compare';
import { attemptAccount, writeApplyWaiting, writeWaitingPick } from '../delegation-write';
import { delegationRowUsage } from '../delegation/usage';
import { describeReceived } from '../inputs/common';
import { redactProviderKeys } from '../provider-accounts';
import type { SubSessionDetail } from '../sub-sessions';
import type { FindDetailResult } from '../../shared/session-search';
import { AI_RESULT_BYTES, alignOffset, bytesOf, clipChars, DELEGATION_PAGE_BYTES, fillLists, fitSlice, largestFit, offsetOf, pageOf } from './ai-result';
import type { ListEffectsResult } from '../../shared/requests/history-actions';
import { identifier } from './common';
import { delegationsOf, queueOf } from '../live-copies';
import type { DomainRequest } from './types';
import type { EffectFilter, EffectRow } from '../store-automation';

/** Recent request IDs and direct delegation count for session-state. */
export const SESSION_BRIEF_RECENT = 5;

/** Compact sessionBrief without request bodies or UI state. */
export interface SessionBrief {
  startChoice?: Session['startChoice'];
  title: string;
  engine: string;
  model: string;
  /** Effort and speed tier for the next request, defaulting to engine settings. */
  effort?: string;
  speed?: string;
  /** Additional account ID for the next request, otherwise the engine default. */
  account?: string;
  /** Account name, omitted after deletion. */
  accountName?: string;
  projectPath: string;
  /** Optional project ID. */
  projectId?: string;
  /** Optional organization folder ID. Absent means uncategorized. */
  folderId?: string;
  /** Parent ID for child conversations only. */
  parentSessionId?: string;
  /** Optional tag ID, possibly referring to a deleted tag. */
  tagId?: string;
  /** Raw session.queue entries read only for listings. */
  queue: QueuedRequest[];
  worktreeId?: string;
  running: boolean;
  lockedReason?: string;
  relocatable: boolean;
  turnCount: number;
  recentTurnIds: string[];
  directTotal: number;
  recentDirect: Array<{ id: string; status: string }>;
  /** Main engine usage excluding delegations and summaries. */
  usage: { requests: number; known: number; missing: number; inputTokens: number; cachedInputTokens: number; outputTokens: number; costUsd?: number; costKnown?: number };
  /** Include auto-compaction only when observed. total counts all events, recent lists recent affected requests and preTokens has one value per event or null when unavailable. */
  autoCompactions?: { total: number; recent: Array<{ turnId: string; preTokens: Array<number | null> }> };
  /** Handoff plan. none means no current plan. not-now defers calculation during execution, attachment checks or locking. */
  handoff: { state: 'none' } | { state: 'not-now' } | { state: 'planned'; to: EngineId; omitted: number; covered: number; by: EngineId; source: 'thread' | 'record' };
  /** Last measured tokens, window, compaction threshold, cap and stage, or null. context-cap.ts defines the criteria. */
  context: ContextReading | null;
}

/** Seven narrow lookups bound to service methods for building summaries. */
export interface SessionBriefProbes {
  lockedReason(session: Session): string | undefined;
  relocatable(session: Session): boolean;
  running(sessionId: string): boolean;
  usage(session: Session): Pick<SessionUsage, 'engines'>;
  handoff(session: Session): HandoffPlan | 'not-now' | undefined;
  context(session: Session): ContextReading | null;
  accountName(account: string): string | undefined;
}

/** Aggregate engine usage, including costs only where reported. */
function usageTotal(usage: Pick<SessionUsage, 'engines'>): SessionBrief['usage'] {
  const total = { requests: 0, known: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let costUsd = 0;
  let costKnown = 0;
  let priced = false;
  for (const item of usage.engines) {
    total.requests += item.requests;
    total.known += item.known;
    total.inputTokens += item.inputTokens;
    total.cachedInputTokens += item.cachedInputTokens;
    total.outputTokens += item.outputTokens;
    if (item.costUsd !== undefined) {
      priced = true;
      costUsd += item.costUsd;
      costKnown += item.costKnown ?? 0;
    }
  }
  return { requests: total.requests, known: total.known, missing: total.requests - total.known, inputTokens: total.inputTokens, cachedInputTokens: total.cachedInputTokens, outputTokens: total.outputTokens,
    ...(priced ? { costUsd: Math.round(costUsd * 1e6) / 1e6, costKnown } : {}) };
}

function accountNameOf(probes: SessionBriefProbes, account: string): { accountName?: string } {
  const name = probes.accountName(account);
  return name ? { accountName: name } : {};
}

/** Extract only summary fields and the last recent request and delegation IDs without reading bodies. Return null for missing conversations. */
export function buildSessionBrief(session: Session | undefined, recent: number, probes: SessionBriefProbes): SessionBrief | null {
  if (!session) return null;
  const direct = (delegationsOf(session) ?? []).filter(item => item.origin === 'direct');
  const plan = probes.handoff(session);
  let compactionTotal = 0;
  const compacted = session.turns.filter(turn => { const count = Array.isArray(turn.autoCompactions) ? turn.autoCompactions.length : 0; compactionTotal += count; return count > 0; });
  const autoCompactions = compacted.length ? { autoCompactions: { total: compactionTotal, recent: compacted.slice(-recent).map(turn => ({ turnId: turn.id, preTokens: turn.autoCompactions!.map(item => item.preTokens ?? null) })) } } : {};
  const handoff: SessionBrief['handoff'] = plan === 'not-now' ? { state: 'not-now' } : plan ? { state: 'planned', to: plan.to, omitted: plan.omitted, covered: plan.covered, by: plan.by, source: plan.source } : { state: 'none' };
  return { title: session.title, engine: session.engine ?? 'codex', model: session.model, ...(session.effort ? { effort: session.effort } : {}), ...(session.speed ? { speed: session.speed } : {}), ...(session.account ? { account: session.account, ...accountNameOf(probes, session.account) } : {}), projectPath: session.projectPath, ...(session.projectId ? { projectId: session.projectId } : {}), ...(session.folderId ? { folderId: session.folderId } : {}), ...(session.parent?.sessionId ? { parentSessionId: session.parent.sessionId } : {}), ...(session.tagId ? { tagId: session.tagId } : {}), queue: queueOf(session) ?? [], ...(session.worktreeId ? { worktreeId: session.worktreeId } : {}), running: probes.running(session.id),
    ...(session.startChoice ? { startChoice: session.startChoice } : {}),
    lockedReason: probes.lockedReason(session), relocatable: probes.relocatable(session), turnCount: session.turns.length,
    recentTurnIds: session.turns.slice(-recent).map(turn => turn.id), directTotal: direct.length,
    recentDirect: direct.slice(-recent).map(item => ({ id: item.id, status: item.status })), usage: usageTotal(probes.usage(session)), ...autoCompactions, handoff, context: probes.context(session) };
}

export interface HistoryRequestDeps {
  readHandoff(sessionId: unknown, turnId: unknown): { text: string };
  readCompaction(sessionId: unknown, compactionId: unknown): { text: string };
  readDelegation(sessionId: unknown, delegationId: unknown): { task: string; result: string; partialResult?: string; activity?: DelegationActivity[]; missing?: true };
  readDelivery(sessionId: unknown, turnId: unknown): { text: string };
  /** Original prompt or answer from a previous request. */
  readTurn(sessionId: unknown, turnId: unknown, part: 'prompt' | 'answer'): { text: string; status: string };
  findInSession(sessionId: unknown, query: unknown): FindDetailResult;
  /** Look up the service conversation Map and call buildSessionBrief, or return null if missing. */
  sessionBrief(sessionId: string, recent: number): SessionBrief | null;
  readDraft(sessionId: string): Draft;
  copyHome(sessionId: string): string | undefined;
  /** Where an archived chat's copy lies in its pack. Undefined when it is in the usual place. */
  copyPath(sessionId: string, attachmentId: string, name: string): string | undefined;
  listSessionFiles(sessionId: unknown, filter: unknown, from?: number): Promise<SessionFileList>;
  listFileSessions(): SessionFileCount[];
  removeUnusedFiles(targets: unknown): Promise<UnusedCleanup>;
  /** IDs, names and paths for registered projects from projectsForView. */
  listProjects(): Array<{ id: string; name: string; path: string }>;
  /** Read-only app-wide tags from settings. */
  listTags(): readonly ConversationTag[];
  /** Read-only project groups and saved filters plus project IDs, names and groupId. */
  listProjectGroups(): { groups: readonly ProjectGroup[]; filters: readonly ProjectFilter[]; projects: ReadonlyArray<{ id: string; name: string; groupId?: string }> };
  /** Conversation tag ID, undefined for missing conversations or {} for untagged ones. */
  sessionTagId(sessionId: string): { tagId?: string } | undefined;
  /** Pending attention across all conversations. */
  listAttention(): AttentionItem[];
  /** All scheduleRequests.views with five recent runs. */
  listSchedules(): ScheduleView[];
  /** Read limit effect rows from offset, newest first, via store.automation.effects. */
  listEffects(offset: number, limit: number, filter: EffectFilter): EffectRow[];
  /** All worktree and isolated copy views from worktreeViews. */
  listWorktrees(): WorktreeView[];
  /** All conversation folders in snapshot order. */
  listChatFolders(): SessionFolder[];
  /** Default conversation folder root from settings. */
  folderRoot(): string;
  /** Delegations for one or all conversations. Missing sessionId targets return []. With sessionId and withRemoved, group surviving records of deleted direct children under removed. */
  sessionDelegations(sessionId?: string, withRemoved?: boolean): Array<{ sessionId: string; sessionTitle: string; delegations: Delegation[]; removed?: true }>;
  /** In-memory pending approval command for one delegation, absent from persisted history. */
  delegationWait(id: string): { approval?: { command: string; cwd: string; reason?: string } };
  /** Direct child details including hold reasons and raw last errors. */
  listChildren(parentId: string): SubSessionDetail[];
  /** Connected provider model IDs from one GET with stored credentials. Do not persist. */
  providerModels(accountId: string): Promise<{ models: string[] }>;
  /** Identify temporary conversations for exclusion from remote scans across conversations. */
  isTemporary(sessionId: string): boolean;
}

/** Kinds received with forAi. The main process shortens save-draft after notifications, so it never reaches this backend with forAi. */
export type HistoryAiKind = 'read-handoff' | 'read-compaction' | 'read-delegation' | 'read-delivery' | 'read-turn' | 'find-in-session' | 'session-state' | 'list-projects' | 'list-tags' | 'list-project-groups'
  | 'list-attention' | 'list-schedules' | 'read-schedule' | 'list-worktrees' | 'list-chat-folders' | 'list-delegations' | 'list-children' | 'list-account-models'
  | 'list-effects' | 'list-session-files' | 'list-file-sessions' | 'remove-unused-files';

/** Rows per list-effects storage read. Each exceeds 150 B, bounding the count within a 3 KB page. */
const EFFECT_WINDOW = 21;
/** Project cap per group row in list-project-groups. Continue overflow on another row to fit a page with 80-character names. */
const GROUP_CHUNK = 5;
/** One list-project-groups paging row contains a group or part of it, or one saved filter. */
type ProjectGroupRow =
  | { group: { id: string; name: string; order: number; projects: Array<{ projectId: string; name: string }>; continued?: true } }
  | { filter: { id: string; name: string; rule: ProjectFilter['rule'] } };

/** One queue response entry. Derive kind from existing waitingFor flags. */
interface QueueItem {
  id: string;
  state: QueuedRequest['state'];
  text: string;
  textTruncated?: true;
  /** Body revision uses the first 12 SHA-256 characters of unmasked text. */
  textVersion: string;
  attachments?: number;
  delivery?: true;
  heldReason?: string;
  /** Include only the hold reason code because arguments are unbounded. Read heldReason for details. */
  heldReasonI18n?: { key: WireText['key'] };
  waitingFor?: { kind: 'prep' | 'children' | 'engine-update' | 'admin' | 'session'; sessionId: string; title: string; stuck?: string };
}

/** list-attention row. Include approvalId and attemptId for respond-approval when pending. Omit the internal key. */
interface AttentionRow {
  kind: AttentionItem['kind'];
  sessionId: string;
  sessionTitle: string;
  turnId?: string;
  approvalId?: string;
  attemptId?: string;
  queueItemId?: string;
  delegationId?: string;
  scheduleId?: string;
  request?: string;
  detail: string;
  detailKey?: WireText['key'];
  at: string;
  count?: number;
}

/** One list-schedules row. */
interface ScheduleRow {
  scheduleId: string;
  name: string;
  repeatKind: ScheduleView['repeat']['kind'];
  engine: ScheduleView['engine'];
  model: string;
  projectPath: string;
  paused?: true;
  done?: true;
  doneReason?: ScheduleView['doneReason'];
  nextAt?: string;
  running: boolean;
  lastRun?: { at: string; phase: ScheduleRun['phase']; error?: string };
  unseenFailures?: number;
  promptChars: number;
  prompt: string;
}

/** One list-worktrees row without setup.tail output. */
interface WorktreeRow {
  worktreeId: string;
  kind: WorktreeView['kind'];
  stage: WorktreeView['stage'];
  branch?: string;
  folder: string;
  sourceRoot?: string;
  sessionCount: number;
  sessions: Array<{ id: string; title: string }>;
  outOfRoot?: true;
  setup?: { command: string; startedAt: string; finishedAt?: string; exitCode?: number; skipped?: true };
  error?: string;
  errorKey?: WireText['key'];
  pr?: { number: number; state: NonNullable<WorktreeView['pr']>['state'] };
}

/** One list-delegations row without approval IDs. */
interface DelegationRow {
  sessionId: string;
  id: string;
  origin?: NonNullable<Delegation['origin']>;
  mode: Delegation['mode'];
  status: Delegation['status'];
  engine?: Delegation['engine'];
  model?: string;
  /** Execution account name or 'default' for the engine default. */
  account?: string;
  /** Requested speed tier ID for an active non-writing delegation. Omission means standard speed. */
  speed?: string;
  at: string;
  task: string;
  /** Read-only delegation from a deleted child conversation identified by sessionId. */
  removed?: true;
  /** Total tokens or null when unknown, including command delegations. */
  usage: ReturnType<typeof delegationRowUsage>;
  /** Elapsed time from assignment to completion including approval and queue waits, or null while active or completion time is unknown. */
  durationMs: number | null;
  /** Masked failure reason capped at 200 characters and message key for completed delegations, even with empty results. */
  error?: string;
  errorKey?: string;
  /** Command exit code, or null on signal termination. */
  exitCode?: number | null;
  waiting?: 'approval' | 'apply' | 'pick' | 'apply-scheduled';
  approval?: { command: string; cwd: string; reason?: string };
  candidates?: { requested: number; withFiles: number };
  /** Candidate attemptId for delegation-change. files counts changes. accountName identifies the actual account ('default' without accountId for engine defaults). Missing speed means standard. */
  attempts?: Array<{ attemptId: string; index: number; status: string; files: number; accountId?: string; accountName: string; speed?: string }>;
  apply?: { state: NonNullable<Delegation['mainApply']>['state']; attempt: number; detail?: string };
  /** Write outcome from write.outcome. Absence means neither applied nor discarded. */
  writeOutcome?: NonNullable<Delegation['write']>['outcome'];
  /** Last apply or undo summary from write.ops. written, deleted, skipped and failed count files. */
  lastOp?: { opId: string; kind: DelegationApplyOp['kind']; stage: DelegationApplyOp['stage']; attemptId: string; written: number; deleted: number; skipped: number; failed: number; startedAt: string; completedAt?: string; error?: string };
}

const DELEGATION_PARTS = ['task', 'result', 'partial', 'activity'] as const;
type DelegationPart = typeof DELEGATION_PARTS[number];

/** Report only the invalid field, value type and length. Omit raw values. */
const chatNotFound = (value: unknown, field = 'sessionId'): WireError => new WireError(wire('wireWork.aiResult.chatNotFoundDetail', { field, received: describeReceived(value) }));
/** Detect unsupported fields for selecting another computer or multiple requests. */
const wrongReadArgs = (request: DomainRequest): boolean => (request.computer !== undefined && request.computer !== 'local') || request.turnIds !== undefined;
const schedulePartInvalid = (): WireError => new WireError(wire('wireWork.aiResult.schedulePartInvalid'), 'part 는 prompt·runs·trigger 중 하나여야 합니다.');

export function createHistoryRequests(deps: HistoryRequestDeps) {
  /** Page text from character offset within budget, placing head fields first and adding nextOffset if more remains. */
  function textPage(text: string, offset: unknown, head: Record<string, unknown> = {}, whole?: { total: number; from: number }, bytes?: number): Record<string, unknown> {
    // With whole, text starts at from within the full body. Report positions and total against that body.
    const from = whole?.from ?? 0;
    const total = whole?.total ?? text.length;
    // Clamp offsets to end even if text shrank between reads.
    const start = alignOffset(text, Math.min(offsetOf(offset), total) - from) + from;
    const build = (body: string, end: number) => ({ ...head, offset: start, end, total, ...(end < total ? { nextOffset: end } : {}), text: body });
    const { body, end } = fitSlice(text, start - from, (part, last) => build(part, last + from), bytes);
    return build(body, end + from);
  }

  function readDelegation(sessionId: unknown, delegationId: unknown, part: unknown, offset: unknown): Record<string, unknown> {
    if (part !== undefined && !DELEGATION_PARTS.includes(part as DelegationPart)) throw new WireError(wire('wireWork.aiResult.delegationPartInvalid'), 'part 는 task·result·partial·activity 중 하나여야 합니다.');
    const chosen: DelegationPart = (part as DelegationPart | undefined) ?? 'result';
    const found = deps.readDelegation(sessionId, delegationId);
    const bytes = offsetOf(offset) > 0 ? DELEGATION_PAGE_BYTES.next : DELEGATION_PAGE_BYTES.first;
    // Build only the requested part. Generate activity text only within the requested window and include just activityCount elsewhere.
    const base = { part: chosen, taskLength: found.task.length, resultLength: found.result.length, partialLength: found.partialResult?.length ?? 0 };
    if (chosen === 'activity') {
      const window = activityWindow(found.activity, offsetOf(offset), bytes);
      return textPage(window.text, offset, { ...base, activityLength: window.total, ...(found.missing ? { missing: true } : {}) }, window, bytes);
    }
    const text = chosen === 'task' ? found.task : chosen === 'partial' ? found.partialResult ?? '' : found.result;
    return textPage(text, offset, { ...base, activityCount: found.activity?.length ?? 0, ...(found.missing ? { missing: true } : {}) }, undefined, bytes);
  }

  /** Format status, kind, target and exit code with an optional indented output tail on the next line. Preserve status and kind codes. */
  function activityEntryText(entry: DelegationActivity): string {
    const head = `${entry.state} ${entry.kind} ${entry.target ?? entry.tool}${entry.exitCode !== undefined ? ` (exit ${entry.exitCode})` : ''}`;
    const tail = entry.outputTail ? `\n${entry.outputTail.trimEnd().split('\n').map(line => `  ${line}`).join('\n')}${entry.outputTruncated ? '\n  …(truncated)' : ''}` : '';
    return head + tail;
  }

  /**
   * Build one page of newline-separated activity from offset. Count every entry for total but retain only overlapping text.
   * Start at offset minus one for surrogate alignment and allow the page character bound (at most the byte budget) plus two. Return empty text without activity.
   */
  function activityWindow(list: DelegationActivity[] | undefined, offset: number, bytes: number): { text: string; from: number; total: number } {
    const wantFrom = Math.max(0, offset - 1);
    const wantTo = offset + bytes + 2;
    const pieces: string[] = [];
    let pos = 0;
    let pieceStart = 0;
    (list ?? []).forEach((entry, index) => {
      const piece = (index > 0 ? '\n' : '') + activityEntryText(entry);
      const at = pos;
      pos += piece.length;
      if (pos > wantFrom && at < wantTo) {
        if (!pieces.length) pieceStart = at;
        pieces.push(piece);
      }
    });
    const from = Math.min(wantFrom, pos);
    return { text: pieces.join('').slice(from - pieceStart, wantTo - pieceStart), from, total: pos };
  }

  const textVersionOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

  /** Use a fixed-width revision placeholder during paging to preserve size. Compute actual revisions only for included entries. */
  const TEXT_VERSION_SLOT = '0'.repeat(12);

  /** Mask queue text before truncation to protect secrets crossing the boundary. Preserve IDs and derive kind solely from existing flags. */
  function queueItemOf(item: QueuedRequest): QueueItem {
    const text = redactProviderKeys(item.text);
    const waiting = item.waitingFor;
    const kind = !waiting ? undefined : waiting.prep ? 'prep' : waiting.children ? 'children' : waiting.engineUpdate ? 'engine-update' : waiting.admin ? 'admin' : 'session';
    return { id: item.id, state: item.state, textVersion: TEXT_VERSION_SLOT, text: clipChars(text, 200), ...(text.length > 200 ? { textTruncated: true } : {}),
      ...(item.attachments?.length ? { attachments: item.attachments.length } : {}), ...(item.delivery ? { delivery: true } : {}),
      ...(item.heldReason ? { heldReason: clipChars(redactProviderKeys(item.heldReason), 200) } : {}),
      ...(item.heldReasonI18n ? { heldReasonI18n: { key: item.heldReasonI18n.key } } : {}),
      ...(waiting && kind ? { waitingFor: { kind, sessionId: waiting.sessionId, title: clipChars(redactProviderKeys(waiting.title), 120), ...(waiting.stuck ? { stuck: clipChars(redactProviderKeys(waiting.stuck), 200) } : {}) } } : {}) };
  }

  /** Shorten only text fields to chars when the first item alone exceeds budget. */
  function trimQueueItem(item: QueueItem, chars: number): QueueItem {
    const text = clipChars(item.text, chars);
    return { ...item, text, ...(text !== item.text ? { textTruncated: true } : {}),
      ...(item.heldReason !== undefined ? { heldReason: clipChars(item.heldReason, chars) } : {}),
      ...(item.waitingFor ? { waitingFor: { ...item.waitingFor, title: clipChars(item.waitingFor.title, chars), ...(item.waitingFor.stuck !== undefined ? { stuck: clipChars(item.waitingFor.stuck, chars) } : {}) } } : {}) };
  }

  function sessionState(sessionId: unknown, part: unknown, offset: unknown, itemId: unknown, textOffset: unknown, textVersion: unknown): Record<string, unknown> {
    if (part !== undefined && part !== 'queue') throw new WireError(wire('wireWork.aiResult.queuePartInvalid'), 'part 는 queue 이거나 생략해야 합니다.');
    const brief = typeof sessionId === 'string' ? deps.sessionBrief(sessionId, SESSION_BRIEF_RECENT) : null;
    if (typeof sessionId !== 'string' || !brief) throw chatNotFound(sessionId);
    const queue = { pending: brief.queue.filter(item => item.state === 'pending').length, held: brief.queue.filter(item => item.state === 'held').length, waiting: brief.queue.filter(item => item.state === 'waiting').length };
    if (part === 'queue' && itemId !== undefined) {
      // Search only this conversation's queue. Return fully masked text using character position textOffset.
      const item = brief.queue.find(entry => entry.id === itemId);
      if (!item) throw new WireError(wire('wireRequests.service.queueItemMissing'));
      // On revision mismatch during continuation, restart with changed and the current revision.
      const current = textVersionOf(item.text);
      const changed = textVersion !== undefined && textVersion !== current;
      return textPage(redactProviderKeys(item.text), changed ? 0 : textOffset, { sessionId, itemId: item.id, state: item.state, textVersion: current, ...(changed ? { changed: true } : {}) });
    }
    if (part === 'queue') {
      const page = pageOf(brief.queue.map(queueItemOf), offsetOf(offset), trimQueueItem);
      const byId = new Map(brief.queue.slice(page.offset, page.offset + page.items.length).map(item => [item.id, item.text]));
      return { sessionId, part, queue, ...page, items: page.items.map(entry => ({ ...entry, textVersion: textVersionOf(byId.get(entry.id) ?? '') })) };
    }
    const draft = deps.readDraft(sessionId);
    const head = { sessionId, ...(brief.projectId ? { projectId: brief.projectId } : {}), ...(brief.folderId ? { folderId: brief.folderId } : {}), ...(brief.parentSessionId ? { parentSessionId: brief.parentSessionId } : {}), ...(brief.tagId ? { tagId: brief.tagId } : {}), queue, title: clipChars(brief.title, 120), engine: brief.engine, model: brief.model, ...(brief.effort ? { effort: brief.effort } : {}), ...(brief.speed ? { speed: brief.speed } : {}), ...(brief.account ? { accountId: brief.account, ...(brief.accountName ? { accountName: shown(brief.accountName, 60) } : {}) } : { accountDefault: true }), workFolder: clipChars(brief.projectPath, 240), ...(brief.worktreeId ? { worktreeId: brief.worktreeId } : {}), running: brief.running,
      ...(brief.startChoice ? { startChoice: brief.startChoice } : {}),
      ...(brief.lockedReason ? { lockedReason: clipChars(brief.lockedReason, 200) } : {}), relocatable: brief.relocatable, turnCount: brief.turnCount, recentTurnIds: brief.recentTurnIds,
      directDelegationTotal: brief.directTotal, recentDirectDelegations: brief.recentDirect, usage: brief.usage, ...(brief.autoCompactions ? { autoCompactions: brief.autoCompactions } : {}), handoff: brief.handoff, context: brief.context, draftRevision: draft.revision };
    return textPage(draft.text, offset, head);
  }

  /** Page registered projects by case-insensitive name or path substring. Preserve full projectId. */
  function listProjects(query: unknown, offset: unknown): Record<string, unknown> {
    const needle = typeof query === 'string' ? query.toLowerCase() : '';
    const found = deps.listProjects().filter(project => !needle || project.name.toLowerCase().includes(needle) || project.path.toLowerCase().includes(needle))
      .map(project => ({ projectId: project.id, name: redactProviderKeys(project.name), path: redactProviderKeys(project.path) }));
    const page = pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, name: clipChars(item.name, chars), path: clipChars(item.path, chars) }));
    return { ...page, matched: found.length };
  }

  /** Return all 64 or fewer tags without paging. Default unnamed tags to English color names and include the conversation's tagId when sessionId is supplied. */
  function listTags(sessionId: unknown): Record<string, unknown> {
    const tags = deps.listTags().map(tag => ({ id: tag.id, color: tag.color, ...(tag.name ? { name: shown(tag.name, 24) } : {}),
      displayName: shown(tag.name?.trim() || (tag.color.startsWith('#') ? tag.color : sidebarText.in('en', `sidebar.convColor.${tag.color}` as 'sidebar.convColor.red')), 24) }));
    if (sessionId === undefined) return { tags };
    const found = typeof sessionId === 'string' ? deps.sessionTagId(sessionId) : undefined;
    if (!found) throw chatNotFound(sessionId);
    return { tags, sessionId, ...(found.tagId ? { tagId: found.tagId } : {}) };
  }

  /**
   * Page group and filter rows from offset. Include one-based group order and member IDs and names. Count ungrouped projects only.
   * Split at GROUP_CHUNK projects per row. Mark subsequent rows continued and list group rows before filters.
   * groups and filters cover only this page. Continue with nextOffset as offset. Count references to deleted groups as ungrouped.
   */
  function listProjectGroups(offset: unknown): Record<string, unknown> {
    const { groups, filters, projects } = deps.listProjectGroups();
    const known = new Set(groups.map(group => group.id));
    const rows: ProjectGroupRow[] = [];
    groups.forEach((group, index) => {
      const members = projects.filter(project => project.groupId === group.id).map(project => ({ projectId: project.id, name: shown(project.name, 80) }));
      // Emit one row even for empty groups.
      for (let at = 0; at === 0 || at < members.length; at += GROUP_CHUNK) {
        rows.push({ group: { id: group.id, name: shown(group.name, 40), order: index + 1, projects: members.slice(at, at + GROUP_CHUNK), ...(at ? { continued: true as const } : {}) } });
      }
    });
    for (const filter of filters) rows.push({ filter: { id: filter.id, name: shown(filter.name, 40), rule: filter.rule } });
    const page = pageOf(rows, offsetOf(offset), (row, chars) => 'group' in row
      ? { group: { ...row.group, name: clipChars(row.group.name, chars), projects: row.group.projects.map(project => ({ ...project, name: clipChars(project.name, chars) })) } }
      : { filter: { ...row.filter, name: clipChars(row.filter.name, chars) } });
    return {
      groups: page.items.flatMap(row => 'group' in row ? [row.group] : []),
      filters: page.items.flatMap(row => 'filter' in row ? [row.filter] : []),
      ungroupedProjects: projects.filter(project => !project.groupId || !known.has(project.groupId)).length,
      total: page.total, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
    };
  }

  /** Mask free text before truncation to protect secret prefixes. */
  function shown(text: string, chars: number): string {
    return clipChars(redactProviderKeys(text), chars);
  }

  /** Page attention items by kind and conversation. Include approvalId and attemptId for pending approvals. */
  function listAttention(attentionKind: unknown, sessionId: unknown, offset: unknown, hide: boolean): Record<string, unknown> {
    const found: AttentionRow[] = deps.listAttention().filter(item => (attentionKind === undefined || item.kind === attentionKind) && (sessionId === undefined || item.sessionId === sessionId)
      && !(hide && item.sessionId && deps.isTemporary(item.sessionId)))
      .map(item => ({ kind: item.kind, sessionId: item.sessionId, sessionTitle: shown(item.sessionTitle, 120), ...(item.turnId ? { turnId: item.turnId } : {}),
        ...(item.approval ? { approvalId: item.approval.id, attemptId: item.approval.attemptId } : {}),
        ...(item.queueItemId ? { queueItemId: item.queueItemId } : {}), ...(item.delegationId ? { delegationId: item.delegationId } : {}), ...(item.scheduleId ? { scheduleId: item.scheduleId } : {}),
        ...(item.request ? { request: shown(item.request, 120) } : {}), detail: shown(item.detail, 200), ...(item.detailI18n ? { detailKey: item.detailI18n.key } : {}),
        at: item.at, ...(item.count !== undefined ? { count: item.count } : {}) }));
    const page = pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, sessionTitle: clipChars(item.sessionTitle, chars), ...(item.request !== undefined ? { request: clipChars(item.request, chars) } : {}), detail: clipChars(item.detail, chars) }));
    return { ...page, matched: found.length };
  }

  /** Filter schedules by case-insensitive name or prompt substring and summarize only the latest run, runs[0]. */
  function listSchedules(query: unknown, offset: unknown): Record<string, unknown> {
    const needle = typeof query === 'string' ? query.toLowerCase() : '';
    const found: ScheduleRow[] = deps.listSchedules().filter(item => !needle || item.name.toLowerCase().includes(needle) || item.prompt.toLowerCase().includes(needle)).map(item => {
      const last = item.runs[0];
      const unseen = (item.failSeq ?? 0) - (item.seenFailSeq ?? 0);
      return { scheduleId: item.id, name: shown(item.name, 120), repeatKind: item.repeat.kind, engine: item.engine, model: item.model, projectPath: shown(item.projectPath, 240),
        ...(item.paused ? { paused: true as const } : {}), ...(item.done ? { done: true as const } : {}), ...(item.doneReason ? { doneReason: item.doneReason } : {}), ...(item.nextAt ? { nextAt: item.nextAt } : {}),
        running: item.running, ...(last ? { lastRun: { at: last.at, phase: last.phase, ...(last.error ? { error: shown(last.error, 120) } : {}) } } : {}),
        ...(unseen > 0 ? { unseenFailures: unseen } : {}), promptChars: item.prompt.length, prompt: shown(item.prompt, 120) };
    });
    const page = pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, name: clipChars(item.name, chars), projectPath: clipChars(item.projectPath, chars), prompt: clipChars(item.prompt, chars),
      ...(item.lastRun?.error !== undefined ? { lastRun: { ...item.lastRun, error: clipChars(item.lastRun.error, chars) } } : {}) }));
    return { scheduleZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...page, matched: found.length };
  }

  /** Read at most 20 effect rows because no more fit the 3 KB page budget. */
  function listEffects(request: DomainRequest): ListEffectsResult {
    const { scheduleId } = request;
    if (scheduleId !== undefined && (typeof scheduleId !== 'string' || !identifier.test(scheduleId))) throw new WireError(wire('wireWork.request.invalid'));
    const actorKind = request.actorKind;
    if (actorKind !== undefined && actorKind !== 'person' && actorKind !== 'ai' && actorKind !== 'task') throw new WireError(wire('wireWork.request.invalid'));
    const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value.slice(0, 200) : undefined;
    const offset = offsetOf(request.offset);
    const window = deps.listEffects(offset, EFFECT_WINDOW + 1, { actorKind, scheduleId, action: text(request.action), from: text(request.from), to: text(request.to) });
    const page = pageOf(window.slice(0, EFFECT_WINDOW), 0, (item, chars) => ({ ...item, target: clipChars(item.target, chars) }));
    const more = page.items.length < window.length;
    return { items: page.items, offset, ...(more ? { nextOffset: offset + page.items.length } : {}) };
  }

  /** Include a compact schedule header and the requested prompt, trigger or runs page. */
  function readSchedule(scheduleId: unknown, part: unknown, offset: unknown): Record<string, unknown> {
    if (part !== undefined && part !== 'prompt' && part !== 'runs' && part !== 'trigger') throw schedulePartInvalid();
    const chosen = (part as 'prompt' | 'runs' | 'trigger' | undefined) ?? 'prompt';
    const item = typeof scheduleId === 'string' ? deps.listSchedules().find(schedule => schedule.id === scheduleId) : undefined;
    if (!item) throw new WireError(wire('wireWork.aiResult.scheduleNotFound'), '예약을 찾을 수 없습니다.');
    if (chosen === 'runs') {
      // Limit runs headers to IDs and counts to stay under 4 KB after pageOf. Include names and paths in the default prompt header.
      const runs = item.runs.map(run => ({ id: run.id, due: run.due, at: run.at, trigger: run.trigger, phase: run.phase, ...(run.sessionId ? { sessionId: run.sessionId } : {}), ...(run.turnId ? { turnId: run.turnId } : {}),
        ...(run.error ? { error: shown(run.error, 120) } : {}) }));
      return { scheduleId: item.id, part: chosen, runCount: item.runs.length, ...pageOf(runs, offsetOf(offset), (run, chars) => ({ ...run, ...(run.error !== undefined ? { error: clipChars(run.error, chars) } : {}) })) };
    }
    const head = { scheduleId: item.id, part: chosen, name: shown(item.name, 120), engine: item.engine, model: item.model, ...(item.effort ? { effort: item.effort } : {}), ...(item.account ? { account: item.account } : {}),
      projectPath: shown(item.projectPath, 240), ...(item.projectId ? { projectId: item.projectId } : {}), ...(item.paused ? { paused: true } : {}), ...(item.done ? { done: true } : {}),
      ...(item.doneReason ? { doneReason: item.doneReason } : {}), ...(item.nextAt ? { nextAt: item.nextAt } : {}), running: item.running, createdAt: item.createdAt, updatedAt: item.updatedAt,
      ...(item.lastSessionId ? { lastSessionId: item.lastSessionId } : {}), runCount: item.runs.length };
    if (chosen === 'prompt') return textPage(redactProviderKeys(item.prompt), offset, head);
    if (chosen === 'trigger') {
      const trigger = { repeat: item.repeat, ...(item.github ? { github: item.github } : {}), ...(item.chat ? { chat: item.chat } : {}), ...(item.notifyParent !== undefined ? { notifyParent: item.notifyParent } : {}),
        ...(item.stop ? { stop: item.stop } : {}), ...(item.isolation ? { isolation: item.isolation } : {}), ...(item.budget ? { budget: item.budget } : {}), ...(item.precheck ? { precheck: item.precheck } : {}) };
      return textPage(redactProviderKeys(JSON.stringify(trigger, null, 1)), offset, head);
    }
    throw schedulePartInvalid();
  }

  /** Filter worktrees and isolated copies by exact ID or directory and branch substrings. Shorten all text fields in trim. */
  function listWorktrees(worktreeId: unknown, query: unknown, offset: unknown, hide: boolean): Record<string, unknown> {
    const needle = typeof query === 'string' ? query.toLowerCase() : '';
    const found: WorktreeRow[] = deps.listWorktrees().filter(item => (worktreeId === undefined || item.id === worktreeId) && (!needle || item.dir.toLowerCase().includes(needle) || item.branch.toLowerCase().includes(needle))).map(item => {
      const sessions = hide ? item.sessions.filter(session => !deps.isTemporary(session.id)) : item.sessions;
      return { ...item, sessions };
    }).map(item => ({
      worktreeId: item.id, kind: item.kind, stage: item.stage, ...(item.branch ? { branch: shown(item.branch, 120) } : {}), folder: shown(item.dir, 240), ...(item.sourceRoot ? { sourceRoot: shown(item.sourceRoot, 240) } : {}),
      sessionCount: item.sessions.length, sessions: item.sessions.slice(0, 3).map(session => ({ id: session.id, title: shown(session.title, 80) })), ...(item.outOfRoot ? { outOfRoot: true as const } : {}),
      ...(item.setup ? { setup: { command: shown(item.setup.command, 200), startedAt: item.setup.startedAt, ...(item.setup.finishedAt ? { finishedAt: item.setup.finishedAt } : {}),
        ...(item.setup.exitCode !== undefined ? { exitCode: item.setup.exitCode } : {}), ...(item.setup.skipped ? { skipped: true as const } : {}) } } : {}),
      ...(item.error ? { error: shown(item.error, 200) } : {}), ...(item.errorI18n ? { errorKey: item.errorI18n.key } : {}), ...(item.pr ? { pr: { number: item.pr.number, state: item.pr.state } } : {}) }));
    const page = pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, ...(item.branch !== undefined ? { branch: clipChars(item.branch, chars) } : {}), folder: clipChars(item.folder, chars),
      ...(item.sourceRoot !== undefined ? { sourceRoot: clipChars(item.sourceRoot, chars) } : {}), sessions: item.sessions.map(session => ({ ...session, title: clipChars(session.title, chars) })),
      ...(item.setup ? { setup: { ...item.setup, command: clipChars(item.setup.command, chars) } } : {}), ...(item.error !== undefined ? { error: clipChars(item.error, chars) } : {}) }));
    return { ...page, matched: found.length };
  }

  /** Page conversation folders by name or path substring. Keep folderId intact and include the default location in the header. */
  function listChatFolders(query: unknown, offset: unknown): Record<string, unknown> {
    const needle = typeof query === 'string' ? query.toLowerCase() : '';
    // Match sidebar order with manually ordered entries first.
    const found = sortedFolders(deps.listChatFolders()).filter(folder => !needle || folder.name.toLowerCase().includes(needle) || (folder.path ?? '').toLowerCase().includes(needle)).map(folder => ({
      folderId: folder.id, name: shown(folder.name, 120), ...(folder.path ? { path: shown(folder.path, 240) } : {}), ...(folder.auto ? { auto: true as const } : {}) }));
    const page = pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, name: clipChars(item.name, chars), ...(item.path !== undefined ? { path: clipChars(item.path, chars) } : {}) }));
    return { folderRoot: shown(deps.folderRoot(), 240), ...page, matched: found.length };
  }

  function lastOpOf(op: DelegationApplyOp): NonNullable<DelegationRow['lastOp']> {
    const count = { written: 0, deleted: 0, skipped: 0, failed: 0 };
    for (const { result } of op.files) if (result && Object.hasOwn(count, result)) count[result as keyof typeof count] += 1;
    return { opId: op.id, kind: op.kind, stage: op.stage, attemptId: op.attemptId, ...count,
      startedAt: op.startedAt, ...(op.completedAt ? { completedAt: op.completedAt } : {}), ...(op.error ? { error: shown(op.error, 200) } : {}) };
  }

  /** List newest delegations first. Filter by delegationId when supplied. Require waiting when both IDs are absent or waiting is true. Check approval, idle selection and scheduled application in order. */
  function listDelegations(sessionId: unknown, delegationId: unknown, waiting: unknown, offset: unknown, hide: boolean): Record<string, unknown> {
    if (sessionId !== undefined && typeof sessionId !== 'string') throw chatNotFound(sessionId);
    const groups = deps.sessionDelegations(sessionId, waiting !== true).filter(group => !hide || !deps.isTemporary(group.sessionId));
    if (sessionId !== undefined && !groups.length) throw chatNotFound(sessionId);
    const onlyWaiting = waiting === true || (sessionId === undefined && delegationId === undefined);
    const rows: DelegationRow[] = [];
    for (const group of groups) {
      for (const item of group.delegations) {
        if (delegationId !== undefined && item.id !== delegationId) continue;
        const lastOp = item.write?.ops?.at(-1);
        const wait = group.removed ? {} : deps.delegationWait(item.id);
        // Use apply for one eligible candidate (schedule-apply directly), pick for multiple candidates or changed files without eligible candidates.
        const applicable = writeApplyWaiting(item);
        const state = group.removed ? undefined : wait.approval ? 'approval' : item.status !== 'running' && applicable === 1 ? 'apply' : item.status !== 'running' && writeWaitingPick(item) ? 'pick' : item.mainApply?.state === 'scheduled' ? 'apply-scheduled' : undefined;
        if (onlyWaiting && !state) continue;
        // For active non-writing delegations use the latest run's target as in runningDelegations. Write attempts specify individual targets.
        const live = item.status === 'running' && item.mode !== 'write';
        const target = (live ? item.runs?.at(-1) : undefined) ?? item;
        const row: DelegationRow = { sessionId: group.sessionId, id: item.id, ...(item.origin ? { origin: item.origin } : {}), mode: item.mode, status: item.status, ...(target.engine ? { engine: target.engine } : {}), ...(target.model ? { model: target.model } : {}),
          ...(target.engine && item.mode !== 'command' ? { account: target.account?.name ?? 'default' } : {}), ...(live && target.speed ? { speed: target.speed } : {}),
          at: item.createdAt, task: shown(item.task, 120), ...(group.removed ? { removed: true as const } : {}), usage: delegationRowUsage(item),
          // Exclude interrupted, uncertain and restart-recovered completions from duration because completedAt records detection time.
          durationMs: item.completedAt && item.status !== 'running' && item.status !== 'interrupted' && item.status !== 'unknown' && !item.interruption && !item.write?.attempts.some(attempt => attempt.status === 'interrupted') ? Date.parse(item.completedAt) - Date.parse(item.createdAt) : null,
          ...(item.status !== 'running' && item.error ? { error: shown(item.error, 200) } : {}), ...(item.status !== 'running' && item.errorI18n ? { errorKey: item.errorI18n.key } : {}),
          ...(item.mode === 'command' && item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
          ...(state ? { waiting: state } : {}),
          ...(wait.approval ? { approval: { command: shown(wait.approval.command, 200), cwd: shown(wait.approval.cwd, 200), ...(wait.approval.reason ? { reason: shown(wait.approval.reason, 200) } : {}) } } : {}),
          ...(item.write ? { candidates: { requested: item.write.attemptsRequested, withFiles: item.write.attempts.filter(attempt => attempt.files?.length).length } } : {}),
          ...(item.write ? { attempts: item.write.attempts.map(attempt => {
            const account = attemptAccount(item, attempt);
            return { attemptId: attempt.id, index: attempt.index, status: attempt.status, files: attempt.files?.length ?? 0,
              ...(account ? { accountId: account.id } : {}), accountName: account ? shown(account.name, 80) : 'default', ...(attempt.speed ? { speed: attempt.speed } : {}) };
          }) } : {}),
          ...(item.mainApply ? { apply: { state: item.mainApply.state, attempt: item.mainApply.attempt, ...(item.mainApply.detail ? { detail: shown(item.mainApply.detail, 200) } : {}) } } : {}),
          ...(item.write?.outcome ? { writeOutcome: item.write.outcome } : {}) };
        // Count files once only for rows pageOf reads during serialization.
        if (lastOp) {
          let summary: DelegationRow['lastOp'];
          Object.defineProperty(row, 'lastOp', { enumerable: true, get: () => (summary ??= lastOpOf(lastOp)) });
        }
        rows.push(row);
      }
    }
    // Reverse before stable descending time sort so later records win ties.
    const found = rows.reverse().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const page = pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, task: clipChars(item.task, chars), ...(item.error !== undefined ? { error: clipChars(item.error, chars) } : {}),
      ...(item.approval ? { approval: { ...item.approval, command: clipChars(item.approval.command, chars), cwd: clipChars(item.approval.cwd, chars), ...(item.approval.reason !== undefined ? { reason: clipChars(item.approval.reason, chars) } : {}) } } : {}),
      ...(item.apply?.detail !== undefined ? { apply: { ...item.apply, detail: clipChars(item.apply.detail, chars) } } : {}),
      ...(item.attempts ? { attempts: item.attempts.map(attempt => ({ ...attempt, accountName: clipChars(attempt.accountName, chars) })) } : {}),
      ...(item.lastOp?.error !== undefined ? { lastOp: { ...item.lastOp, error: clipChars(item.lastOp.error, chars) } } : {}) }));
    return { ...page, matched: found.length };
  }

  /** Direct children of the parent conversation. Mask hold reasons and last errors before limiting to 200 characters. */
  function listChildren(sessionId: unknown, offset: unknown): Record<string, unknown> {
    if (typeof sessionId !== 'string' || !deps.sessionTagId(sessionId)) throw chatNotFound(sessionId);
    const found = deps.listChildren(sessionId).map(child => ({ sessionId: child.sessionId, title: shown(child.title, 120), state: child.state, ...(child.lastReportedAt ? { lastReportedAt: child.lastReportedAt } : {}),
      ...(child.worktreeId ? { worktreeId: child.worktreeId } : {}), ...(child.heldCount !== undefined ? { heldCount: child.heldCount } : {}),
      ...(child.heldReason ? { heldReason: shown(child.heldReason, 200) } : {}), ...(child.lastError ? { lastError: shown(child.lastError, 200) } : {}) }));
    return { ...pageOf(found, offsetOf(offset), (item, chars) => ({ ...item, title: clipChars(item.title, chars), ...(item.heldReason !== undefined ? { heldReason: clipChars(item.heldReason, chars) } : {}),
      ...(item.lastError !== undefined ? { lastError: clipChars(item.lastError, chars) } : {}) })) };
  }

  /** Page connected account model IDs by case-insensitive substring without truncating IDs. */
  function listAccountModels(accountId: unknown, query: unknown, offset: unknown): Promise<Record<string, unknown>> {
    if (typeof accountId !== 'string') return Promise.reject(new WireError(wire('wireWork.aiResult.accountIdInvalid'), 'accountId 는 계정 번호 글이어야 합니다.'));
    const needle = typeof query === 'string' ? query.toLowerCase() : '';
    return deps.providerModels(accountId).then(({ models }) => {
      const found = models.filter(model => !needle || model.toLowerCase().includes(needle));
      return { ...pageOf(found, offsetOf(offset)), matched: found.length };
    });
  }


  /** Page from the start of the service window of up to 1,000 items at from. Report offset, nextOffset, total and matched against all filtered items. */
  async function listSessionFiles(sessionId: unknown, filter: unknown, offset: unknown): Promise<Record<string, unknown>> {
    const fileAt = (item: SessionFileItem) => (item.mode === 'copy' && item.attachmentId ? deps.copyPath(item.sessionId, item.attachmentId, item.name) : undefined)
      ?? recordPath(item, deps.copyHome(item.sessionId));
    const from = offsetOf(offset);
    const list = await deps.listSessionFiles(sessionId, filter, from);
    const items: Array<Record<string, unknown> & { name: string; note?: string }> = list.items.map(item => ({ sessionId: item.sessionId, turnId: item.turnId, kind: item.kind, attachmentId: item.attachmentId, resultSource: item.resultSource,
      name: item.name, path: fileAt(item), size: item.size, createdAt: item.createdAt, available: item.available, ...(item.note ? { note: item.note } : {}) }));
    // For oversized single items shorten only display fields name and note. Preserve operational path, attachmentId, sessionId and turnId.
    const page = pageOf(items, 0, (item, chars) => {
      const name = clipChars(item.name, chars);
      const note = item.note === undefined ? undefined : clipChars(item.note, chars);
      return { ...item, name, ...(name !== item.name ? { nameTruncated: true } : {}), ...(note !== undefined ? { note } : {}), ...(note !== item.note ? { noteTruncated: true } : {}) };
    });
    const next = from + page.items.length;
    return { items: page.items, total: list.total, offset: from, ...(page.items.length && next < list.total ? { nextOffset: next } : {}),
      matched: list.total, broken: list.broken, ...(list.deleted ? { deleted: true } : {}) };
  }

  /**
   * Report deletion counts (failedCount for outcome checks and identical failedTotal), top three reason counts and fitting failure rows with shortened names and reasons.
   * The action already ran. Omit nextOffset and use a fresh listing for remaining files.
   */
  async function removeUnusedFiles(targets: unknown): Promise<Record<string, unknown>> {
    const result = await deps.removeUnusedFiles(targets);
    // Mask before grouping or truncating to avoid exposing secret fragments.
    const failed = result.failed.map(item => ({ name: redactProviderKeys(item.name), reason: redactProviderKeys(item.reason) }));
    const counts = new Map<string, number>();
    for (const item of failed) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    const failedReasons = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, count]) => ({ reason: clipChars(reason, 120), count }));
    const head = { removed: result.removed, failedCount: result.failed.length, failedTotal: result.failed.length, failedReasons };
    const { kept } = fillLists({ ...head, failed: [] }, [failed.map(item => ({ name: clipChars(item.name, 80), reason: clipChars(item.reason, 120) }))]);
    return { ...head, failed: kept[0] };
  }

  /** Handlers by kind. Field names match argument types in src/shared/requests/history-actions.ts. */
  const handlers: Record<HistoryAiKind, (request: DomainRequest) => unknown> = {
    'read-handoff': request => textPage(deps.readHandoff(request.sessionId, request.turnId).text, request.offset),
    'read-compaction': request => textPage(deps.readCompaction(request.sessionId, request.compactionId).text, request.offset),
    'read-delegation': request => readDelegation(request.sessionId, request.delegationId, request.part, request.offset),
    'read-delivery': request => {
      if (wrongReadArgs(request)) throw new WireError(wire('wireWork.aiResult.deliveryReadWrongCall', { find: 'history.find-in-session', read: 'history.read-delivery {sessionId, turnId}' }));
      return textPage(deps.readDelivery(request.sessionId, request.turnId).text, request.offset);
    },
    'read-turn': request => {
      if (wrongReadArgs(request)) {
        throw new WireError(wire('wireWork.aiResult.turnReadWrongCall', { list: 'history.list-computers', search: 'bridge.searchSessions {computer, query}', turns: 'bridge.sessionTurns {computer, sessionId, turnIds, part: "prompt"|"answer"}' }));
      }
      const part = request.part ?? 'answer';
      if (part !== 'prompt' && part !== 'answer') throw new WireError(wire('wireWork.aiResult.turnPartInvalid'), 'part 는 prompt·answer 중 하나여야 합니다.');
      if (typeof request.sessionId === 'string' && deps.isTemporary(request.sessionId)) throw chatNotFound(request.sessionId);
      const found = deps.readTurn(request.sessionId, request.turnId, part);
      return textPage(redactProviderKeys(found.text), request.offset, { turnId: request.turnId, part, status: found.status });
    },
    'find-in-session': request => {
      const found = deps.findInSession(request.sessionId, request.query ?? '');
      const page = pageOf(found.items, offsetOf(request.offset));
      return { items: page.items, total: page.total, offset: page.offset, ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}), ...(found.truncated ? { truncated: true } : {}) };
    },
    'session-state': request => sessionState(request.sessionId, request.part, request.offset, request.itemId, request.textOffset, request.textVersion),
    'list-projects': request => listProjects(request.query, request.offset),
    'list-tags': request => listTags(request.sessionId),
    'list-project-groups': request => listProjectGroups(request.offset),
    'list-attention': request => listAttention(request.attentionKind, request.sessionId, request.offset, request.hideTemporary === true),
    'list-schedules': request => listSchedules(request.query, request.offset),
    'read-schedule': request => readSchedule(request.scheduleId, request.part, request.offset),
    'list-effects': request => listEffects(request),
    'list-worktrees': request => listWorktrees(request.worktreeId, request.query, request.offset, request.hideTemporary === true),
    'list-chat-folders': request => listChatFolders(request.query, request.offset),
    'list-delegations': request => listDelegations(request.sessionId, request.delegationId, request.waiting, request.offset, request.hideTemporary === true),
    'list-children': request => listChildren(request.sessionId, request.offset),
    'list-account-models': request => listAccountModels(request.accountId, request.query, request.offset),
    'list-session-files': request => listSessionFiles(request.sessionId, request.filter, request.offset),
    'list-file-sessions': request => pageOf(deps.listFileSessions(), offsetOf(request.offset), (item, chars) => ({ ...item, title: clipChars(item.title, chars) })),
    'remove-unused-files': request => removeUnusedFiles(request.targets),
  };

  return { handlers, isAiKind: (kind: unknown): kind is HistoryAiKind => typeof kind === 'string' && Object.hasOwn(handlers, kind) };
}

export type HistoryRequests = ReturnType<typeof createHistoryRequests>;
