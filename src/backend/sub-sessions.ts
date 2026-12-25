// Record and report subsession results, track their origins and recover them at startup.
// Receive only the required functions through deps without the service object.
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ApprovalMode, Project, WorktreeRecord, ChildResult, ChildResultKind, QueuedRequest, SentFrom, Session, SessionParent, SubSessionChild, Turn } from '../shared/contracts';
import { engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { WireError, wire, wireLocal, type WireText } from '../shared/i18n/wire';
import { SUB_SESSION_LIMITS, type CreateSessionParent } from '../shared/sub-session-types';
import { autoApproves } from './session-approval';
import { narrowerApproval } from './app-actions';
import { hasOpenWait } from './browser-wait';
import { childPending, childResultOf, deliveryIndex, queueDelivery, undelivered } from './delivery-queue';
import { pruneChildResults } from './run-record';
import { CROSS_EDIT_LIMIT } from './checkpoint-size-policy';
import { parentUnavailable } from './inputs/common';
import { samePath } from './path-compare';
import { resolved } from './broad-scope';
import { policyProject } from './role-policy-resolve';
import { copySession, sessionHead, unreadFacts } from './turn-facts';
import { within } from './workspace';
import type { AppSettings } from './store';

/** Result body character limit. Truncate the end and append a line on overflow. */
const RESULT_LIMIT = 24_000;
/** Number of changed file paths included in worktree session results. */
const CHANGES_SHOWN = 50;
const KIND_OF: Partial<Record<Turn['status'], ChildResultKind>> = { completed: 'done', failed: 'failed', interrupted: 'stopped', unknown: 'unknown' };

/** Minimal service interface. */
export interface SubSessionDeps {
  /** Current in-memory session, or undefined if missing or being deleted. */
  session: (id: string) => Session | undefined;
  /** All current sessions. */
  sessions: () => Session[];
  containingWorktree: (path: string) => WorktreeRecord | undefined;
  /** Is a turn running, including compaction or summarization? */
  isRunning: (id: string) => boolean;
  /** Does this session have any copies awaiting persistence in pendingResults? */
  hasPendingResult: (sessionId: string) => boolean;
  storageError: () => string;
  /** Is the session shutting down? */
  deleting: (id: string) => boolean;
  /** Is continuation scheduled? */
  recoveryReserved: (session: Session) => boolean;
  /** Is application to the main session scheduled? */
  mainApplyReserved: (session: Session) => boolean;
  textLanguageOf: (session: Session) => InstructionLanguage;
  /** Language for model-facing text (report action result in requests/session-parent.ts). */
  engineLanguageOf: (session: Session) => InstructionLanguage;
  /** Save only session header rows in one transaction (store.saveHeads). A throw means nothing was written. */
  saveHeads: (sessions: Session[], inside?: () => void) => void;
  childPane: import('./requests/pane-sets').PaneSetRequests['childPane'];
  reportError: (text: string, i18n: WireText) => void;
  drain: (session: Session) => void;
  /** AI instruction chain limit including user increases per chain ID. */
  consented: () => boolean;
  chainLimitOf: (chainId: string) => number;
  /** Effective approval mode when this session runs instructions from that origin. */
  approvalFor: (session: Session, origin: SentFrom | undefined) => ApprovalMode;
  /** Current concurrency limit from runningLimitOf. */
  runningLimit: () => number;
}

/** Only fields needed for attachment, detachment, listing and idle checks. */
export type IdleDeps = Pick<SubSessionDeps, 'isRunning' | 'recoveryReserved' | 'mainApplyReserved'>;
export type RelationDeps = Pick<SubSessionDeps, 'session' | 'sessions' | 'isRunning' | 'recoveryReserved' | 'mainApplyReserved' | 'hasPendingResult' | 'deleting' | 'saveHeads' | 'childPane'>;

/** Use the configured concurrency limit or its default. Snapshots and claim use the same calculation. */
export function runningLimitOf(settings: Readonly<Pick<AppSettings, 'subSessionRunning'>>): number {
  return settings.subSessionRunning ?? SUB_SESSION_LIMITS.running;
}

/**
 * Does the last turn contain an asynchronous Codex question? Conservatively defer reporting for human input since the backend cannot tell whether each question was answered.
 * A human reply creates a new last turn. Report when that turn finishes.
 */
export function hasOpenQuestion(turn: Turn | undefined): boolean {
  return (turn?.asyncQuestions?.length ?? 0) > 0;
}

/** A subsession is idle if nothing needs sending or waiting. Held items await human action and count as idle. A browser tab awaiting return from a human prevents idleness. */
export function isIdle(session: Session, deps: IdleDeps): boolean {
  if (deps.isRunning(session.id)) return false;
  const facts = unreadFacts(session);
  if (facts ? facts.asks || facts.waits || facts.open : hasOpenQuestion(session.turns.at(-1)) || hasOpenWait(session.turns.at(-1))) return false;
  if (session.queue?.some(item => item.state === 'pending' || item.state === 'waiting')) return false;
  // Exclude direct delegations because they are human work running independently of turns.
  if (session.delegations?.some(item => item.status === 'running' && item.origin !== 'direct')) return false;
  if (!facts && session.turns.some(turn => turn.status === 'waiting-approval')) return false;
  return !deps.recoveryReserved(session) && !deps.mainApplyReserved(session);
}

/** Clone only header fields and retain turn references since saveHeads writes only header rows. */
function headCopy(session: Session): Session {
  return Object.assign(copySession(session), structuredClone(sessionHead(session)));
}

/** Replace results and queue with new arrays. Separately clone only delegations whose timestamps queueDelivery writes directly. */
function deliveryCopy(session: Session): Session {
  const next = copySession(session);
  if (session.delegations?.length) next.delegations = structuredClone(session.delegations);
  return next;
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/**
 * Earlier turns completed since the last report but undelivered to the parent, newest first. Exclude the last turn.
 * Use reportedAt instead of turn ID because cancellation or rewind may remove the reported turn.
 * Omit previously delivered replies and include new replies written since then.
 * Attaching to a parent also sets reportedAt to the attachment time to avoid sending past replies.
 * Both timestamps are toISOString strings and compare lexicographically.
 * Select only completed turns with parent delivery enabled. Omit partial text from failed or stopped turns.
 */
function earlierText(link: SessionParent, turns: Turn[], heading: string, answerOf: (item: Turn) => string): string {
  let tail = '';
  for (let i = turns.length - 2; i >= 0; i--) {
    const item = turns[i];
    if (item.status !== 'completed' || item.noParentReport || item.id === link.reportedTurnId) continue;
    if (link.reportedAt && (item.completedAt ?? '') <= link.reportedAt) continue;
    const answer = answerOf(item);
    if (!answer) continue;
    tail = (tail || heading) + '\n\n' + answer;
    if (tail.length >= RESULT_LIMIT) break;
  }
  return tail;
}

/** Build the last turn's result body to pin in the parent. */
function resultText(child: Session, link: SessionParent, turn: Turn, kind: ChildResultKind, language: InstructionLanguage, asked: 'user' | { title: string; id: string } | { device: string } | undefined,
  deps: Pick<SubSessionDeps, 'containingWorktree' | 'session'>): string {
  const T = engineText(SERVICE_ENGINE_TEXT.childResult, language);
  // Each turn's answer includes the reply and task result reports.
  const answerOf = (item: Turn): string => {
    let answer = item.reply.trim();
    if (!item.report) return answer;
    let first = true;
    const add = (label: string, items?: string[]) => {
      if (!items?.length) return;
      if (first) answer += (answer ? '\n\n' : '') + T.reportHead;
      first = false;
      answer += `\n${label}:\n- ${items.join('\n- ')}`;
    };
    add(T.verified, item.report.verified);
    add(T.unverified, item.report.unverified);
    add(T.remaining, item.report.remaining);
    return answer;
  };
  // Prefix replies to direct user turns in the child (reporting enabled) or AI turns from other sessions with their origin so the parent can distinguish them from its own assignments.
  const sections: string[] = asked === 'user' ? [T.userAsked] : !asked ? [] : 'device' in asked ? [T.remoteAsked(asked.device)] : [T.otherAsked(asked.title, asked.id)];
  // Prepend a section explaining held child queue items so it survives truncation. Use the first localized reason or the default hold message if absent.
  const held = (child.queue ?? []).filter(item => item.state === 'held');
  if (held.length) sections.push(T.heldQueue(held.length, wireLocal(held[0]!.heldReasonI18n ?? (held[0]!.heldReason ? undefined : wire('wireWork.held.default')), held[0]!.heldReason ?? '', language)));
  if (kind === 'done') sections.push(answerOf(turn));
  else if (kind === 'failed') sections.push(T.failedBody([turn.error?.trim(), turn.failure ? `(${turn.failure})` : ''].filter(Boolean).join(' ')));
  else sections.push(kind === 'stopped' ? T.stoppedBody : T.unknownBody);
  if (child.worktreeId) {
    // Send replies only since the last report but count files across all turns completed in this worktree under this parent.
    const changed = new Set<string>();
    let partial = false;
    for (let index = child.turns.length - 1; index >= 0; index--) {
      const item = child.turns[index]!;
      if (item.createdAt < link.createdAt || item.status !== 'completed' || item.noParentReport) continue;
      const checkpoint = item.checkpoint;
      const dir = checkpoint?.dir ?? item.execution?.projectPath;
      if (checkpoint?.worktreeId) {
        if (checkpoint.worktreeId !== child.worktreeId) continue;
      } else if (dir && deps.containingWorktree(dir)?.id !== child.worktreeId) continue;
      if (item.changesDropped || checkpoint?.filesDropped || checkpoint?.filesPartial
        || (checkpoint && !checkpoint.files && checkpoint.changed !== 'no')) partial = true;

      const overlap = new Set<string>();
      let enginePaths: Set<string> | undefined;
      // A side at capacity may be unable to record overlap later identified by its peer.
      let incompleteOverlap = Boolean(checkpoint?.concurrentOverflow) || (checkpoint?.crossEdits?.length ?? 0) >= CROSS_EDIT_LIMIT;
      for (const edit of checkpoint?.crossEdits ?? []) {
        if (edit.kind !== 'both') continue;
        const common = new Set(edit.paths);
        if (edit.more) {
          // Reuse paths recorded by the peer turn if the display list was truncated.
          const peerChanges = deps.session(edit.sessionId)?.turns.find(peer => peer.id === edit.turnId)?.changes;
          enginePaths ??= new Set(item.changes?.map(file => file.path));
          for (const file of peerChanges ?? []) if (enginePaths.has(file.path)) common.add(file.path);
          if (common.size < (edit.paths?.length ?? 0) + edit.more) incompleteOverlap = true;
        }
        for (const path of common) overlap.add(path);
      }
      if (incompleteOverlap) partial = true;
      for (const file of checkpoint?.files ?? item.changes ?? []) {
        if (changed.has(file.path) || overlap.has(file.path) || ('uncertain' in file && file.uncertain)) continue;
        if (incompleteOverlap && (!('source' in file) || file.source !== 'observed')) continue;
        if (isAbsolute(file.path) && deps.containingWorktree(file.path)?.id === child.worktreeId) changed.add(file.path);
      }
    }
    if (changed.size || partial) {
      const more = changed.size - CHANGES_SHOWN;
      const heading = partial ? T.changesPartialHead(changed.size) : T.changesHead(changed.size);
      sections.push([heading, ...[...changed].slice(0, CHANGES_SHOWN).map(path => `- ${path}`), ...(more > 0 ? [T.changesMore(more)] : [])].join('\n'));
    }
  }
  // Build and truncate the last turn and earlier reply group separately.
  const head = sections.filter(Boolean).join('\n\n');
  const tail = earlierText(link, child.turns, T.earlierHead, answerOf);
  const clip = (part: string, room: number): string => part.length > room ? `${part.slice(0, room - T.cut.length - 1).replace(/[\uD800-\uDBFF]$/, '')}\n${T.cut}` : part;
  if (!tail) return clip(head, RESULT_LIMIT);
  // Reserve half for each so long final replies cannot displace earlier reports. Give unused space to the longer group.
  const room = RESULT_LIMIT - 2; // Blank line between groups.
  const headRoom = Math.min(head.length, Math.max(Math.ceil(room / 2), room - tail.length));
  return [clip(head, headRoom), clip(tail, room - headRoom)].filter(Boolean).join('\n\n');
}

// Trace follow-ups receiving grandchild results back to the instructing turn using the sending grandchild and its turn ID.
// The initial chain ID cannot distinguish follow-up instructions. Use this only for UI attribution and preserve approval origin.
export function progressParentTurn(session: Session): string | undefined {
  const parentId = session.parent?.sessionId;
  if (!parentId) return;
  const facts = unreadFacts(session);
  if (facts) {
    if (facts.from?.via !== 'ai') return;
    if (facts.from.sessionId === parentId) return facts.from.turnId;
    if (!facts.children?.length) return;
  }
  let index = session.turns.length - 1;
  while (index >= 0) {
    const turn = session.turns[index];
    const sent = turn.sentFrom;
    if (sent?.via !== 'ai') return;
    if (sent.sessionId === parentId) return sent.turnId;
    const ids = turn.delivery?.childIds;
    if (!ids?.length) return;
    const origin = session.childResults?.find(result => result.childSessionId === sent.sessionId
      && result.childTurnId === sent.turnId && ids.includes(result.id))?.parentTurnId;
    if (!origin) return;
    --index;
    while (index >= 0 && session.turns[index].id !== origin) --index;
  }
}

/** Append a new result to the parent's retained list. */
function withResult(existing: ChildResult[] | undefined, added: ChildResult): ChildResult[] {
  return pruneChildResults(existing ? existing.concat(added) : [added]);
}

/** On the pre-save clone, timestamp cancellation of undelivered child results carried by user-removed queue items. Leave unchanged if none qualify. */
export function dropResults(next: Session, removed: QueuedRequest[], at: string): void {
  const ids = new Set(removed.flatMap(item => item.delivery ?? []));
  const open = (item: ChildResult): boolean => ids.has(item.id) && !item.deliveredTurnId && !item.droppedAt;
  if (next.childResults?.some(open)) next.childResults = pruneChildResults(next.childResults.map(item => open(item) ? { ...item, droppedAt: at } : item));
}

// Terminals may send several states together. Notify for each and reconcile layout once using the final state.
export function syncTerminalMove(child: Session, before: string | null, after: string | undefined, final: boolean, deps: Pick<SubSessionDeps, 'childPane'>): after is string {
  if (!after || after === before) return false;
  if (final) syncChildPane(child, deps);
  return true;
}

/** Update work priority in the parent set at run start and end regardless of reporting. */
export function syncChildPane(child: Session, deps: Pick<SubSessionDeps, 'childPane'>): void {
  if (!child.parent || child.temporary) return;
  try { deps.childPane(child.parent.sessionId, child.id, 'sync'); }
  catch { /* Set save failure must not cancel an accepted run or report. */ }
}

/**
 * Check reporting when a child becomes idle. Repeated calls are safe because each turn ID produces at most one result.
 * Return immediately without a parent. Hold newly queued items during boot.
 */
export function checkReport(childId: string, deps: SubSessionDeps, boot = false): void {
  const live = deps.session(childId);
  const link = live?.parent;
  if (!live || !link) return;
  const parentLive = deps.session(link.sessionId);
  const stored = unreadFacts(live);
  if (stored && (!stored.last || !KIND_OF[stored.last.status] || stored.last.id === link.reportedTurnId)) return;
  const last = live.turns.at(-1);
  const kind = last && KIND_OF[last.status];
  if (!parentLive || !last || !kind || last.id === link.reportedTurnId) return;
  if (!boot && !deps.isRunning(live.id)) syncChildPane(live, deps);
  // Skip results for scheduled turns with parent delivery disabled. Leave reportedTurnId unsaved since repeated calls reach the same decision.
  if (last.noParentReport) return;
  // Skip turns stopped before sending to the engine so retracted turns never reach the parent as stopped.
  if (last.status === 'interrupted' && last.dispatch !== 'sent') return;
  if (live.temporary || parentLive.temporary || deps.deleting(live.id) || deps.deleting(parentLive.id) || deps.storageError()) return;
  if (deps.hasPendingResult(live.id) || deps.hasPendingResult(parentLive.id) || !isIdle(live, deps)) return;
  const at = new Date().toISOString();
  const child = { ...live, parent: { ...link, reportedTurnId: last.id, reportedAt: at } };
  const known = parentLive.childResults?.some(item => item.childTurnId === last.id) === true;
  const parent = known ? parentLive : deliveryCopy(parentLive);
  if (!known) {
    const sent = last.sentFrom;
    const parentTurnId = progressParentTurn(live);
    // Unless started by an AI message or solely to receive delegation results, the turn was user-initiated in the child (direct message or scheduled run with parent delivery).
    // A chain starting with a human turn in this child is user-originated. An AI chain first entering from outside the parent or this session, including from its children, comes from another session.
    const starter = sent?.via === 'ai' ? live.turns.find(item => item.sentFrom?.via === 'ai' && item.sentFrom.chainId === sent.chainId)?.sentFrom : undefined;
    const home = sent?.via === 'ai' ? live.turns.find(item => item.id === sent.chainId) : undefined;
    const other = !home && starter?.via === 'ai' && starter.sessionId !== link.sessionId && starter.sessionId !== live.id ? starter : undefined;
    const remote = sent?.via === 'remote' && sent.ai ? sent : home?.sentFrom?.via === 'remote' && home.sentFrom.ai ? home.sentFrom : undefined;
    const asked = remote ? { device: (remote.deviceName?.trim() || remote.deviceId).replace(/[[\]\n]/g, ' ').slice(0, 120) }
      : (sent?.via !== 'ai' && Boolean(last.prompt.trim())) || (home && home.sentFrom?.via !== 'ai') ? 'user' as const
      : other ? { title: (deps.session(other.sessionId)?.title.trim() || other.sessionTitle || other.sessionId).replace(/[[\]\n]/g, ' ').slice(0, 120), id: other.sessionId } : undefined;
    const result: ChildResult = { id: randomUUID(), childSessionId: live.id, childTurnId: last.id, childTitle: live.title.trim().slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), kind,
      ...(parentTurnId ? { parentTurnId } : {}),
      text: resultText(live, link, last, kind, deps.textLanguageOf(parentLive), asked, deps), createdAt: at, approval: last.execution?.approval ?? 'ask',
      chain: sent?.via === 'ai' ? { chainId: sent.chainId, chainCount: sent.chainCount + 1, root: sent.root } : { chainId: last.id, chainCount: 1, root: sent ?? { via: 'local' } } };
    parent.childResults = withResult(parent.childResults, result);
    // Hold results at startup because delivery is uncertain. Never send them automatically.
    if (boot) queueDelivery(parent, [result.id], 'held', '앱을 다시 시작해 멈춰 뒀어.', wire('wireWork.held.appRestarted'));
    else queueDelivery(parent, [result.id], 'pending');
  }
  try {
    deps.saveHeads(known ? [child] : [child, parent]);
  }
  catch (error) { deps.reportError(`하위 대화 결과를 부모 대화에 기록하지 못했어. ${errorText(error)}`, wire('wireWork.notice.childReportNotSaved', { reason: errorText(error) })); return; }
  // Only after saving succeeds, update just the changed fields on current in-memory objects in the same synchronous block.
  live.parent = child.parent;
  if (known) return;
  parentLive.childResults = parent.childResults;
  if (parent.queue) parentLive.queue = parent.queue;
  deps.drain(parentLive);
}

/**
 * Startup recovery has two steps. Check each child for reports while holding queued items. For uncanceled, undelivered child results missing from the queue,
 * requeue held items with the same result IDs. Delivered results have deliveredTurnId, so skip scanning turns.
 * In the same pass prune delivered or canceled results to the limit (pruneChildResults in run-record.ts) and save only changed sessions.
 */
export function recoverAtBoot(deps: SubSessionDeps): void {
  for (const session of deps.sessions()) if (session.parent) checkReport(session.id, deps, true);
  for (const session of deps.sessions()) {
    if (!session.childResults?.length || deps.hasPendingResult(session.id)) continue;
    const results = pruneChildResults(session.childResults);
    const candidates: string[] = [];
    for (const item of results) if (childPending(item)) candidates.push(item.id);
    if (!candidates.length && results.length === session.childResults.length) continue;
    const next = deliveryCopy(session);
    next.childResults = results;
    // queueDelivery filters queued and in-flight IDs and adds items only for missing IDs.
    // Results being handed to a request when the app exited may already have been read.
    const handing = new Set(session.turns.at(-1)?.steers?.flatMap(steer => steer.status === 'delivered' ? [] : steer.delivery ?? []));
    const unsure = candidates.filter(id => handing.has(id));
    if (unsure.length) queueDelivery(next, unsure, 'held', '엔진이 받았는지 확인하지 못했어. 다시 보내면 두 번 받을 수 있어.', wire('wireWork.held.deliveryUnconfirmed'));
    if (candidates.length > unsure.length) queueDelivery(next, candidates.filter(id => !handing.has(id)), 'held', '앱을 다시 시작해 멈춰 뒀어.', wire('wireWork.held.appRestarted'));
    if (next.queue?.length === session.queue?.length && results.length === session.childResults.length) continue;
    try { deps.saveHeads([next]); }
    catch (error) { deps.reportError(`하위 대화 결과를 부모 대화에 기록하지 못했어. ${errorText(error)}`, wire('wireWork.notice.childReportNotSaved', { reason: errorText(error) })); continue; }
    session.childResults = next.childResults;
    if (next.queue) session.queue = next.queue;
  }
}

/**
 * For batches containing child results, take sender from the longest chain and use the most restrictive approval across results.
 * Results from turns sent directly to a child by a human turn here (neither AI nor scheduled) retain this session's approval without narrowing.
 * Continue narrowing for turns sent by AI (including result deliveries), chains started elsewhere and missing child turns.
 */
function deliveryOrigin(session: Session, batchIds: string[], sessionOf: SubSessionDeps['session']): { sentFrom: Extract<SentFrom, { via: 'ai' }>; approval: ApprovalMode } | undefined {
  if (!session.childResults?.length) return undefined;
  const index = batchIds.length > 1 ? deliveryIndex(session) : undefined;
  const results: ChildResult[] = [];
  for (const id of batchIds) {
    const item = index ? index.children.get(id) : childResultOf(session, id);
    if (!item) continue;
    if (undelivered(session, id, index)) results.push(item);
    // Remove consumed IDs from the batch-local index to avoid counting results twice.
    index?.children.delete(id);
  }
  if (!results.length) return undefined;
  const top = results.reduce((best, item) => item.chain.chainCount > best.chain.chainCount ? item : best);
  const askedByHuman = (item: ChildResult): boolean => {
    const sent = sessionOf(item.childSessionId)?.turns.find(turn => turn.id === item.childTurnId)?.sentFrom;
    const owner = sent?.via === 'ai' && sent.sessionId === session.id && sent.turnId === item.chain.chainId ? session.turns.find(turn => turn.id === sent.turnId) : undefined;
    return Boolean(owner && owner.sentFrom?.via !== 'ai' && !(owner.sentFrom?.via === 'local' && owner.sentFrom.scheduled));
  };
  return {
    sentFrom: { via: 'ai', sessionId: top.childSessionId, turnId: top.childTurnId, sessionTitle: top.childTitle, chainId: top.chain.chainId, chainCount: top.chain.chainCount, root: top.chain.root },
    approval: results.reduce<ApprovalMode>((narrow, item) => askedByHuman(item) ? narrow : narrowerApproval(narrow, item.approval), 'full'),
  };
}

/**
 * Identify callers for the delegation IDs. For tool delegations find the entire initiating turn to read sender and effective approval.
 * Direct delegation turnId does not reference a turn, so use the initiator's recorded sender and approval in direct as known provenance.
 * Ignore IDs outside the delegation list, including child result IDs. If any tool delegation lacks its initiating turn or sender,
 * or a direct delegation lacks a recorded sender, set unknown so the caller clears provenance and no unknown result inherits another result's origin.
 */
function delegationOwners(session: Session, ids: string[]): { owners: Turn[]; directs: { sentFrom: SentFrom; approval: ApprovalMode }[]; unknown: boolean } {
  if (!ids.length) return { owners: [], directs: [], unknown: false };
  const wanted = new Set(ids);
  const turnIds = new Set<string>();
  const directs: { sentFrom: SentFrom; approval: ApprovalMode }[] = [];
  let unknown = false;
  for (const item of session.delegations ?? []) {
    if (!wanted.has(item.id)) continue;
    if (item.origin !== 'direct') turnIds.add(item.turnId);
    else if (item.direct?.sentFrom) directs.push({ sentFrom: item.direct.sentFrom, approval: item.direct.approval });
    else unknown = true;
  }
  const owners = session.turns.filter(turn => turnIds.has(turn.id));
  const owned = new Set(owners.flatMap(turn => turn.sentFrom ? [turn.id] : []));
  unknown = unknown || [...turnIds].some(id => !owned.has(id));
  return { owners, directs, unknown };
}

/** Before starting a turn, return a held queue at the chain limit or the sender and effective approval to record on the turn. */
export type DeliveryStart = { hold: QueuedRequest[] } | { hold?: undefined; origin: SentFrom | undefined; approval: ApprovalMode };

/**
 * Resolve origin and approval for queued batches. For child results check the chain limit regardless of sender availability.
 * On exceeding the limit, hold the queue until a human resumes it. Never block a previously chainHeld item again on human resume.
 * Origin priority: given, human text item's sentFrom, child result from the longest chain, then inherited delegation caller origin.
 * Delegation-only results inherit the initiating turn's sender (recorded initiator for direct delegations). Human text or given prevents inheritance and resets the chain.
 * During inheritance, if any delegation result lacks its initiating turn or the turn's sender,
 * clear the origin entirely, ignoring other results and child origins. This most restrictive choice blocks app actions for unknown provenance.
 * Use the strictest approval among the receiving session (narrowed for AI sources in given or human text items), resuming AI, initiating turn's recorded execution.approval (recompute from origin only for legacy omissions, direct.approval for direct delegations),
 * and child results. Rely on recorded limits for inherited delegation and child origins without looking them up again, avoiding fallback to ask after sender deletion.
 * For restart instructions (via ai, continuation without delivery, given absent or identical to item.sentFrom), match item ID to restartAsk.id. Use the stricter of session and matched execution.approval only for matching origins. Fall back to existing logic if unmatched or origin changed on resume or edit.
 * recorded supplies approval for inherited AI origin (given) on app continuations of stopped turns, including automatic and batch continuation. Use the stricter of session and recorded approval without sender lookup to avoid falling back to ask after deletion.
 */
export function deliveryStart(session: Session, queued: QueuedRequest[], given: SentFrom | undefined, deps: SubSessionDeps, recorded?: ApprovalMode): DeliveryStart {
  const ids = queued.flatMap(item => item.delivery ?? []);
  const results = deliveryOrigin(session, ids, deps.session);
  // Skip inheritance for batches containing human text or given.
  const { owners, directs, unknown } = given || queued.some(item => !item.delivery) ? { owners: [], directs: [], unknown: false } : delegationOwners(session, ids);
  // An AI resuming a held result leaves its origin on the item. Display the result origin and apply approval restrictions separately.
  const resumers = queued.flatMap(item => item.delivery && item.sentFrom?.via === 'ai' ? [item.sentFrom] : []);
  const sources: SentFrom[] = [...owners.flatMap(turn => turn.sentFrom ? [turn.sentFrom] : []), ...directs.map(item => item.sentFrom), ...resumers];
  const fallback = sources.reduce<SentFrom | undefined>((best, item) => {
    if (!best) return item;
    return item.via === 'ai' && (best.via !== 'ai' || item.chainCount > best.chainCount) ? item : best;
  }, undefined);
  const inherited = given ?? queued.find(item => !item.delivery)?.sentFrom ?? results?.sentFrom ?? fallback;
  const origin = unknown ? undefined : inherited;
  // For initiating turns and direct delegations use only approvals narrowed and recorded at startup. Avoid sender lookup and fallback to ask after sender deletion.
  const narrowed = [
    ...owners.flatMap(turn => turn.execution?.approval ? [turn.execution.approval] : turn.sentFrom ? [deps.approvalFor(session, turn.sentFrom)] : []),
    ...directs.map(item => item.approval),
    ...resumers.map(item => deps.approvalFor(session, item)),
  ];
  const first = queued.find(item => !item.delivery);
  const restartOwner = first?.continuation && first.sentFrom?.via === 'ai' && (!given || given === first.sentFrom) ? session.turns.find(turn => turn.restartAsk?.id === first.id) : undefined;
  const base = recorded && given?.via === 'ai' ? narrowerApproval(deps.approvalFor(session, undefined), recorded)
    : restartOwner?.execution?.approval && restartOwner.sentFrom?.via === 'ai' && first?.sentFrom?.via === 'ai' && restartOwner.sentFrom.sessionId === first.sentFrom.sessionId && restartOwner.sentFrom.turnId === first.sentFrom.turnId ? narrowerApproval(deps.approvalFor(session, undefined), restartOwner.execution.approval) : deps.approvalFor(session, given ?? first?.sentFrom);
  const inheritedApproval = narrowed.reduce<ApprovalMode>(narrowerApproval, base);
  if (!results) return { origin, approval: inheritedApproval };
  const approval = narrowerApproval(inheritedApproval, results.approval);
  if (!queued.some(item => item.chainHeld) && results.sentFrom.chainCount > deps.chainLimitOf(results.sentFrom.chainId)
    && !autoApproves(approval, deps.consented())) {
    return { hold: holdForChainLimit(session.queue, queued, 'AI 간 지시 사슬 상한에 닿아 멈췄어. 이어서 실행하면 보내.', wire('wireWork.held.chainLimit')) };
  }
  return { origin, approval };
}

/** Index direct child IDs only to avoid scanning all sessions per field replacement. Always read report state and similar fields from the current session. */
export class IndexedSessions extends Map<string, Session> {
  private readonly byParent = new Map<string, Set<string>>();

  constructor(loaded: ReadonlyMap<string, Session>) {
    super();
    for (const [id, session] of loaded) this.set(id, session);
  }

  *childLinks(parent: string): Iterable<Session> {
    for (const id of this.byParent.get(parent) ?? []) {
      const child = this.get(id);
      if (child?.parent?.sessionId === parent) yield child;
    }
  }

  private reindex(id: string, parent?: string): void {
    const previous = this.get(id)?.parent?.sessionId;
    if (previous === parent) return;
    if (previous) {
      const children = this.byParent.get(previous);
      children?.delete(id);
      if (!children?.size) this.byParent.delete(previous);
    }
    if (parent) {
      const children = this.byParent.get(parent) ?? new Set<string>();
      children.add(id);
      this.byParent.set(parent, children);
    }
  }

  override set(id: string, session: Session): this {
    this.reindex(id, session.parent?.sessionId);
    return super.set(id, session);
  }

  override delete(id: string): boolean {
    this.reindex(id);
    return super.delete(id);
  }

  override clear(): void {
    this.byParent.clear();
    super.clear();
  }

  // Attach and detach mutate originals without set. Apply only differences after successful persistence if the original still has the previous parent.
  saveHeads(next: readonly Session[], save: () => void): void {
    save();
    for (const session of next) this.reindex(session.id, session.parent?.sessionId);
  }
}

/** Active child slots by parent. */
export class ChildIndex {
  private readonly running = new Map<string, Set<string>>();

  /**
   * Claim a slot for a child starting a turn. Return 'none' without a current parent, 'full' if active siblings meet or exceed
   * deps.runningLimit, or 'held' on success. Lowering the limit delays only new starts and leaves active children running.
   */
  claim(child: Session, deps: SubSessionDeps): 'none' | 'held' | 'full' {
    const parentId = child.parent?.sessionId;
    if (!parentId || !deps.session(parentId)) return 'none';
    const set = this.running.get(parentId) ?? new Set<string>();
    if (!set.has(child.id) && set.size >= deps.runningLimit()) return 'full';
    set.add(child.id);
    this.running.set(parentId, set);
    return 'held';
  }

  /** Release the slot. Return true on release to wake items waiting for that parent. */
  release(childId: string): boolean {
    for (const [parentId, set] of this.running) {
      if (!set.delete(childId)) continue;
      if (!set.size) this.running.delete(parentId);
      return true;
    }
    return false;
  }
}

/** Direct children excluding temporary sessions. Scans all sessions, so use only on infrequent paths. */
export function childrenOf(parentId: string, deps: Pick<SubSessionDeps, 'sessions'>): Session[] {
  return deps.sessions().filter(session => session.parent?.sessionId === parentId && !session.temporary);
}

/** Delegated screen work of this conversation, with the screen work below it. It goes to the trash and comes back with the conversation. */
export function screenWorkOf(parentId: string, childLinks: (parentId: string) => Iterable<Session>): Session[] {
  const found = new Map<string, Session>();
  const add = (id: string) => {
    for (const child of childLinks(id)) {
      if (child.parent?.role !== 'screen' || child.id === parentId || found.has(child.id)) continue;
      found.set(child.id, child);
      add(child.id);
    }
  };
  add(parentId);
  return [...found.values()];
}

/**
 * Resolve a new session's parent field. Return undefined without a parent ID. Throw a localized keyed error for missing parents or temporary parents or children.
 * New sessions cannot create cycles because they have no children yet. Depth is unlimited.
 */
export function parentLinkFor(request: CreateSessionParent, now: string, deps: SubSessionDeps): SessionParent | undefined {
  if (request.parentSessionId === undefined) return undefined;
  const parent = deps.session(request.parentSessionId);
  if (!parent) throw new WireError(wire('wireWork.request.parentMissing'), '부모 대화를 찾을 수 없어.');
  if (parent.temporary) throw parentUnavailable();
  return { sessionId: parent.id, createdAt: now, by: request.parentBy ?? 'user', ...(request.parentRole ? { role: request.parentRole } : {}) };
}

/** Maximum hops through nested worktrees. */
const ORIGIN_HOPS = 4;

/**
 * Resolve original paths inside known worktrees as (prepRoot ?? sourceRoot) plus relative path. Repeat up to ORIGIN_HOPS for nested worktrees.
 * With projectPath, a worktree root resolves to the project it was made for when that project sits below the copied folder.
 */
export function originPath(path: string, worktree: PlaceKnown['worktree'], projectPath?: (projectId: string) => string | undefined): string {
  let current = path;
  for (let hop = 0; hop < ORIGIN_HOPS; hop++) {
    const record = worktree(current);
    if (!record) break;
    const rest = relative(record.dir, current);
    if (isAbsolute(rest) || rest === '..' || rest.startsWith('..' + sep)) break;
    const root = record.prepRoot ?? record.sourceRoot;
    const made = !rest && record.projectId ? projectPath?.(record.projectId) : undefined;
    current = made && within(root, made) ? made : join(root, rest);
  }
  return current;
}

/** Values and functions for new session placement. worktree is worktrees.containing and workRoot is the app workspace root or null. */
export interface PlaceKnown {
  projects: ReadonlyMap<string, Project>;
  folders: ReadonlyMap<string, unknown>;
  worktree: (path: string) => Pick<WorktreeRecord, 'dir' | 'sourceRoot' | 'prepRoot' | 'projectId'> | undefined;
  workRoot: string | null;
}

/**
 * Resolve project and organization folder for a new session using the validated working path. Override only returned fields on the request.
 * Inherit each omitted field independently from the parent, including folderId when projectId is supplied. If the parent is uncategorized or its folder no longer exists,
 * leave the folder field empty to inherit no folder. With a parent, createSessionFrom must then skip project default folder selection.
 * Without explicit projectId compare original paths for the parent's projectPath and the new path (up to four worktree substitutions using prepRoot ?? sourceRoot plus relative path). Equal paths inherit the parent project,
 * including none. For differing paths use the deepest registered enclosing project only if deeper than the parent project (nested within it), otherwise retain the parent project.
 * Without parent or projectId, only worktree sessions (worktree isolation or inside a worktree) use the recorded projectId if still registered, then the deepest project containing the original path.
 * Exclude projects equal to or containing the workspace root. Never infer projects for other parentless sessions. Never inherit tags or IDs that no longer exist.
 */
export function inheritedPlace(request: { parentSessionId?: string; projectId?: string; folderId?: string; isolation?: { kind: string } }, path: string,
  known: PlaceKnown, deps: Pick<SubSessionDeps, 'session'>): { projectId?: string; folderId?: string } {
  const place: { projectId?: string; folderId?: string } = {};
  // Projects containing the workspace root cannot represent the source repository. Compare resolved paths as a fallback only once when project lookup is needed.
  let eligible: Map<string, Project> | undefined;
  const candidates = (): Map<string, Project> => {
    if (eligible) return eligible;
    const root = known.workRoot, realRoot = root === null ? null : resolved(root);
    return eligible = new Map([...known.projects].filter(([, project]) => root === null || !(within(project.path, root) || (realRoot !== null && within(resolved(project.path), realRoot)))));
  };
  if (request.parentSessionId !== undefined) {
    const parent = deps.session(request.parentSessionId);
    if (!parent) return place;
    if (request.folderId === undefined && parent.folderId && known.folders.has(parent.folderId)) place.folderId = parent.folderId;
    if (request.projectId !== undefined) return place;
    const parentProject = parent.projectId ? known.projects.get(parent.projectId) : undefined;
    const parentOrigin = originPath(parent.projectPath, known.worktree), origin = originPath(path, known.worktree);
    if (samePath(parentOrigin, origin)) { if (parentProject) place.projectId = parentProject.id; return place; }
    const found = policyProject({ projectPath: origin }, candidates());
    const deeper = found !== undefined && (!parentProject || (within(parentProject.path, found.path) && !within(found.path, parentProject.path)));
    if (deeper) place.projectId = found.id;
    else if (parentProject) place.projectId = parentProject.id;
    return place;
  }
  if (request.projectId !== undefined) return place;
  const record = known.worktree(path);
  if (request.isolation?.kind !== 'worktree' && !record) return place;
  if (record?.projectId && known.projects.has(record.projectId)) return { projectId: record.projectId };
  const found = policyProject({ projectPath: originPath(path, known.worktree) }, candidates());
  return found ? { projectId: found.id } : place;
}

/** Detach a child by clearing and saving parent. Return true on detachment. Throw on save failure without changing anything. */
export function detachFromParent(child: Session, deps: Pick<SubSessionDeps, 'saveHeads' | 'childPane'>): boolean {
  if (!child.parent) return false;
  const next = headCopy(child);
  delete next.parent;
  const placement = deps.childPane(child.parent.sessionId, child.id, 'detach');
  deps.saveHeads([next], placement?.write);
  placement?.committed();
  delete child.parent;
  return true;
}

/** Additional service dependencies for attachToParent. */
export interface AttachPlace {
  /** Throw a refusal if another computer owns the session. */
  assertOwned: (session: Session) => void;
  folderExists: (folderId: string) => boolean;
  /** Does the session have work missing from the turn table, such as send preparation, planning or direct delegation intake? */
  busy: (sessionId: string) => boolean;
}

/**
 * Attach or reparent an existing childId under parentId only when idle and all checks pass.
 * Save header copies together before updating memory. Throw on save failure without changes. Preserve the old parent's results and queue.
 */
export function attachToParent(childId: string, parentId: string, caller: SentFrom | undefined, place: AttachPlace, deps: RelationDeps): Session {
  const child = deps.session(childId);
  if (!child) throw new WireError(wire('wireWork.request.sessionMissing'));
  const parent = deps.session(parentId);
  if (!parent) throw new WireError(wire('wireWork.request.parentMissing'), '부모 대화를 찾을 수 없어.');
  if ([child, parent].some(item => item.temporary || item.settingsAssistant)) throw parentUnavailable();
  place.assertOwned(child);
  place.assertOwned(parent);
  // Walk the full parent chain and reject if it reaches the attaching child. Stop at revisited sessions even if stored data already contains cycles.
  const seenUp = new Set<string>();
  let up: Session | undefined = parent;
  while (up && !seenUp.has(up.id)) {
    if (up.id === child.id) throw new WireError(wire('wireWork.request.parentCycle'), '자기 자신이나 자기 아래 대화 밑으로는 옮길 수 없어.');
    seenUp.add(up.id);
    up = up.parent && deps.session(up.parent.sessionId);
  }
  // Build a direct-child index by parent in one session scan, then collect all descendants breadth-first with a visited set to prevent duplicates and cycles.
  const childrenByParent = new Map<string, Session[]>();
  for (const session of deps.sessions()) {
    if (!session.parent || session.temporary) continue;
    const list = childrenByParent.get(session.parent.sessionId);
    if (list) list.push(session); else childrenByParent.set(session.parent.sessionId, [session]);
  }
  const seenDown = new Set<string>([child.id]);
  const descendants: Session[] = [];
  for (let queue = [child.id], index = 0; index < queue.length; index++) {
    for (const kid of childrenByParent.get(queue[index]) ?? []) {
      if (seenDown.has(kid.id)) continue;
      seenDown.add(kid.id);
      descendants.push(kid);
      queue.push(kid.id);
    }
  }
  // In addition to reporting idleness, require no held items, direct delegations, delegations with uncertain completion, send preparation, planning or work being accepted.
  if (!isIdle(child, deps) || child.queue?.length || child.delegations?.some(item => item.status === 'running' || item.status === 'unknown') || place.busy(child.id)
    || [child, parent].some(item => deps.hasPendingResult(item.id) || deps.deleting(item.id))) {
    throw new WireError(wire('wireWork.request.parentBusy'), '지금 도는 요청·대기·위임이 끝난 뒤 옮길 수 있어.');
  }
  // For AI callers recheck synchronously just before saving. Attach only parentless sessions or the caller's own children and only under the calling session.
  if (caller?.via === 'ai' && (parent.id !== caller.sessionId || (child.parent && child.parent.sessionId !== caller.sessionId))) {
    throw new WireError(wire('wireWork.request.parentNotAllowed'), 'AI 는 자기 밑으로, 부모가 없거나 이미 자기 밑인 대화만 붙일 수 있어.');
  }
  const relink = child.parent?.sessionId !== parent.id;
  const at = new Date().toISOString();
  const lastTurn = child.turns.at(-1)?.id;
  const link: SessionParent = { sessionId: parent.id, createdAt: at, by: caller?.via === 'ai' ? 'ai' : 'user', ...(lastTurn ? { reportedTurnId: lastTurn, reportedAt: at } : {}) };
  const folderId = parent.folderId && place.folderExists(parent.folderId) ? parent.folderId : undefined;
  const moves = [child, ...descendants].filter(item => (item === child && relink) || item.folderId !== folderId);
  if (!moves.length) return child;
  const copies = moves.map(item => {
    const copy = headCopy(item);
    if (folderId) copy.folderId = folderId; else delete copy.folderId;
    if (item === child && relink) copy.parent = link;
    return copy;
  });
  const placement = relink && child.parent ? deps.childPane(child.parent.sessionId, child.id, 'detach') : undefined;
  deps.saveHeads(copies, placement?.write);
  placement?.committed();
  for (const item of moves) {
    if (folderId) item.folderId = folderId; else delete item.folderId;
    if (item === child && relink) item.parent = { ...link };
  }
  if (relink) syncChildPane(child, deps);
  return child;
}

/** On permanent parent deletion clear and save all direct children's parent fields together. Report save failures and leave state unchanged. */
export function releaseChildren(parentIds: ReadonlySet<string>, deps: SubSessionDeps): void {
  const kids = deps.sessions().filter(session => session.parent && parentIds.has(session.parent.sessionId) && !session.temporary);
  if (kids.length) {
    const next = kids.map(live => { const copy = headCopy(live); delete copy.parent; return copy; });
    try { deps.saveHeads(next); }
    catch (error) { deps.reportError(`지운 부모 대화와 하위 대화의 연결을 끊어 저장하지 못했어. ${errorText(error)}`, wire('wireWork.notice.childDetachNotSaved', { reason: errorText(error) })); return; }
    for (const live of kids) delete live.parent;
  }
}

/** One history.list-children row extends session-children with held counts, reasons and raw last error. Preserve full titles. */
export interface SubSessionDetail {
  sessionId: string;
  title: string;
  state: SubSessionChild['state'];
  lastReportedAt?: string;
  worktreeId?: string;
  heldCount?: number;
  heldReason?: string;
  lastError?: string;
}

/** Direct children only, excluding temporary and deleted sessions. State priority is running > waiting > held > failed > idle. */
export function childrenDetail(parentId: string, deps: Pick<SubSessionDeps, 'session' | 'sessions' | 'isRunning'>): SubSessionDetail[] {
  if (!deps.session(parentId)) return [];
  const rows: SubSessionDetail[] = [];
  for (const child of childrenOf(parentId, deps)) {
    const id = child.id;
    if (!child.parent) continue;
    const held = (child.queue ?? []).filter(item => item.state === 'held');
    const facts = unreadFacts(child);
    const last = facts && facts.last?.status !== 'failed' ? undefined : child.turns.at(-1);
    const state = deps.isRunning(id) ? 'running' : child.queue?.some(item => item.state === 'waiting') ? 'waiting' : held.length ? 'held' : last?.status === 'failed' ? 'failed' : 'idle';
    rows.push({ sessionId: id, title: child.title.trim(), state, ...(child.parent.reportedAt ? { lastReportedAt: child.parent.reportedAt } : {}),
      ...(child.worktreeId ? { worktreeId: child.worktreeId } : {}), ...(held.length ? { heldCount: held.length } : {}),
      ...(held[0]?.heldReason ? { heldReason: held[0].heldReason } : {}), ...(last?.status === 'failed' && last.error ? { lastError: last.error } : {}) });
  }
  return rows;
}

/** Convert childrenDetail to the remote session-children shape with 200-character titles and no hold or error fields. */
export function childrenView(parentId: string, deps: Pick<SubSessionDeps, 'session' | 'sessions' | 'isRunning'>): SubSessionChild[] {
  return childrenDetail(parentId, deps).map(row => ({ sessionId: row.sessionId, title: row.title.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ''), state: row.state,
    ...(row.lastReportedAt ? { lastReportedAt: row.lastReportedAt } : {}), ...(row.worktreeId ? { worktreeId: row.worktreeId } : {}) }));
}

/** Where a child turn waits at the concurrency limit, including parent ID, title and children marker. */
export function childWait(child: Session, deps: SubSessionDeps): NonNullable<QueuedRequest['waitingFor']> {
  const parentId = child.parent!.sessionId;
  return { sessionId: parentId, title: deps.session(parentId)?.title.trim() || parentId, children: true };
}

/** Return the queue with items blocked by the chain limit marked held. The caller persists it. */
function holdForChainLimit(queue: QueuedRequest[] | undefined, items: QueuedRequest[], reason: string, i18n: WireText): QueuedRequest[] {
  const ids = new Set(items.map(item => item.id));
  return (queue ?? []).map(item => ids.has(item.id) ? { ...item, state: 'held' as const, heldReason: reason, heldReasonI18n: i18n, chainHeld: true as const } : item);
}
