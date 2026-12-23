import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { incomingRequestSource, requestTitle } from './request-source';
import type { RequestSource } from '../shared/request-source';
import { randomUUID } from 'node:crypto';
import type { AppRequest, ChildResult, Delegation, SentFrom, Session, Turn } from '../shared/contracts';
import type { QueuedRequest } from '../shared/queued-request';
import { chatRefText } from '../shared/chat-ref';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { wire, WireError, type WireText } from '../shared/i18n/wire';
import { DELIVERY_RESULT_FULL, DELIVERY_RESULT_HEAD, deliveryBlock as batchBlock, deliveryHead, deliverySteerTail } from '../shared/delivery-text';
import { isAcpEngine } from '../logic/engines';
import { followupChainLine, receivingRule, remainingLines, reportLines, stillRunningLines } from './delegation/contract';
import { stampQueuedRun } from './delegation/runs';
import { codexAppToolsReach } from './codex-app-server';
import { applyDeliveryBlock, writeDeliveryBlock } from './delegation-write';
import { archivedTask, deliveryView, redactedCommandItem, viewDelegation, type DelegationTextTable } from './delegation-texts';
import { deliveryPending, markChildDelivered, markDelivered } from './run-record';
import { turnUserText } from './handoff';
import { identifier } from './requests/common';
import { delegationBudgetRef } from './budget-ref';

const DELIVERY_LIMIT = 80_000;
/** Prefix corrected results with this line when a delegation previously reported as unknown regains a final state. Never rerun the work. */
const CORRECTION_NOTICE_TEXT = {
  ko: (id: string) => `정정: 앞서 결과 불명으로 알린 위임 ${id}의 결과가 뒤늦게 확인됐습니다. 아래 상태가 맞고 앞 알림은 취소합니다. 이 위임을 다시 실행하지 마세요.`,
  en: (id: string) => `Correction: the result of delegation ${id}, reported earlier as unknown, was confirmed later. The state below is correct and replaces the earlier notice. Do not run this delegation again.`,
};

/** Service dependencies for composing delivery text. */
export interface DeliveryDeps {
  engineLanguageOf: (session: Session) => InstructionLanguage;
  textTable: () => DelegationTextTable;
  applyOnlyDelivery: Set<string>;
}

/** Full delegation result text prepended to a turn, preserved verbatim from service.readDelivery. */
export function readTurnDelivery(sessions: ReadonlyMap<string, Session>, sessionId: unknown, turnId: unknown, fill: (session: Session, turn: Turn) => void): { text: string; status: Turn['status'] } {
  if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof turnId !== 'string' || !identifier.test(turnId)) {
    throw new WireError(wire('wireRequests.deliveryQueue.readInvalid'), '읽을 요청을 확인할 수 없습니다.');
  }
  const session = sessions.get(sessionId);
  const found = session?.turns.find(turn => turn.id === turnId);
  if (session && found) fill(session, found); // Populate skeletal turns before reading
  const text = found?.delivery?.text;
  if (text === undefined) throw new WireError(wire('wireRequests.deliveryQueue.readMissing'), '이 요청에는 실어 보낸 위임 결과가 없습니다.');
  return { text, status: found!.status };
}

/** Original user message, reply and delivered results for one past turn. After restart verify facts absent from the summary without guessing. The caller handles pagination. */
export function readTurnPart(sessions: ReadonlyMap<string, Session>, sessionId: unknown, turnId: unknown, part: 'prompt' | 'answer' | 'delivery', fill: (session: Session, turn: Turn) => void): { text: string; status: Turn['status'] } {
  if (part === 'delivery') { const found = readTurnDelivery(sessions, sessionId, turnId, fill); return { text: found.text, status: found.status }; }
  if (typeof sessionId !== 'string' || !identifier.test(sessionId) || typeof turnId !== 'string' || !identifier.test(turnId)) {
    throw new WireError(wire('wireRequests.deliveryQueue.readInvalid'), '읽을 요청을 확인할 수 없습니다.');
  }
  const session = sessions.get(sessionId);
  const turn = session?.turns.find(item => item.id === turnId);
  if (!session || !turn) throw new WireError(wire('wireRequests.deliveryQueue.readInvalid'), '읽을 요청을 확인할 수 없습니다.');
  // Skeletal turns already contain user text and replies. Skip filling details, which adds only activity, approvals and deliveries.
  return { text: part === 'answer' ? turn.reply ?? '' : turnUserText(turn), status: turn.status };
}

/**
 * Does this turn receive app action tools including read-delegation for continued reading? appToolsFor and result truncation share this test.
 * Require enabled settings, an engine that accepts app tools and a session that is neither temporary nor the settings assistant.
 */
export function appActionToolsOn(appActionsOn: boolean, session: Pick<Session, 'temporary' | 'settingsAssistant'>, engine: string | undefined): boolean {
  if (!appActionsOn || session.temporary || session.settingsAssistant) return false;
  return engine === 'claude' || engine === 'codex' || engine === 'grok' || engine === 'agy' || (engine !== undefined && isAcpEngine(engine));
}

export function canReadMoreOn(appActionsOn: boolean, session: Pick<Session, 'temporary' | 'settingsAssistant'>, engine: string | undefined,
  run: { threadId: string | undefined; appTools?: readonly { name: string }[] }): boolean {
  if (!appActionToolsOn(appActionsOn, session, engine)) return false;
  return engine !== 'codex' || codexAppToolsReach({ resumed: Boolean(run.threadId), appTools: run.appTools });
}

/** Append a delegation result delivery to the queue. The caller saves it. */
export function queueDelivery(session: Session, ids: string[], state: 'pending' | 'held', heldReason?: string, heldReasonI18n?: WireText, heldFor?: string): void {
  // Skip IDs already queued to prevent duplicate entries.
  const index = ids.length > 1 ? deliveryIndex(session) : undefined;
  let pending: string[];
  if (index) {
    const queued = new Set<string>();
    for (const entry of session.queue ?? []) for (const id of entry.delivery ?? []) queued.add(id);
    pending = ids.filter(id => !queued.has(id) && undelivered(session, id, index));
  } else {
    pending = ids.filter(id => undelivered(session, id) && !(session.queue ?? []).some(item => item.delivery?.includes(id)));
  }
  if (!pending.length) return;
  const at = new Date().toISOString();
  const chosen = pending.length > 1 ? new Set(pending) : undefined;
  // Record the actual enqueue time in run history, independent of delegation completion time.
  for (const item of session.delegations ?? []) if (chosen ? chosen.has(item.id) : pending.includes(item.id)) stampQueuedRun(item, at);
  // Retain the originating turn's budget on the item. Never combine different budgets in one turn.
  const owner = (session.delegations ?? []).find(item => (chosen ? chosen.has(item.id) : pending.includes(item.id)) && item.budgetId);
  const budget = owner ? delegationBudgetRef(session, owner) : undefined;
  session.queue = [...(session.queue ?? []), { id: randomUUID(), text: '', createdAt: at, state, delivery: pending, ...(budget ? { budget } : {}),
    ...(heldReason ? { heldReason, ...(heldReasonI18n ? { heldReasonI18n } : {}), ...(heldFor ? { heldFor } : {}) } : {}) }];
}

/**
 * Suppress parent reporting at turn start only for an explicit schedule flag (spec.noParentReport) or an entirely silent queue selection.
 * Judge delegation results by the assigning turn even after splitting, restoring rejected steering or recovering unsent items.
 * An item is silent if explicitly marked or if every ID is a delegation assigned by a noParentReport turn. Mixed child results fail the latter test.
 */
export function quietStart(session: Pick<Session, 'turns' | 'delegations'>, spec: { noParentReport?: true; fromQueue?: QueuedRequest[] }): boolean {
  if (!spec.fromQueue?.length) return spec.noParentReport === true;
  return spec.fromQueue.every(item => item.noParentReport === true || (Boolean(item.delivery?.length) && item.delivery!.every(id => {
    const delegation = session.delegations?.find(entry => entry.id === id);
    return Boolean(delegation && session.turns.some(turn => turn.id === delegation.turnId && turn.noParentReport));
  })));
}

/**
 * Should this child session report results to its parent for this source? Report AI requests even from another computer. Exclude direct human messages.
 * Include requests from the parent AI or another session's AI so the parent knows about instructions from other coordinators.
 * For result-triggered turns require an earlier reportable request in this child with the same chainId (grandchild results).
 * If this chain started in the child, follow the originating turn's flag regardless of sender.
 * delivery means a turn triggered solely by delegation or child results. The sender produced the result, so decide by chain alone.
 */
export function reportsToParent(session: Pick<Session, 'parent' | 'id' | 'turns'>, from: SentFrom | undefined, delivery = false): boolean {
  const parent = session.parent;
  // Report remote AI requests too. Remote human messages count as direct input.
  if (parent && from?.via === 'remote') return Boolean(from.ai);
  if (!parent || from?.via !== 'ai') return false;
  if (from.sessionId === parent.sessionId) return true;
  // When a chain returns through another session or grandchild, honor the originating child turn. Direct human work stays silent on return.
  const home = session.turns.find(turn => turn.id === from.chainId);
  if (home) return !home.noParentReport;
  if (!delivery && from.sessionId !== session.id) return true;
  return session.turns.some(turn => turn.sentFrom?.via === 'ai' && turn.sentFrom.chainId === from.chainId
    && (turn.sentFrom.sessionId === parent.sessionId || !turn.noParentReport));
}

/**
 * Suppress reporting only for a child starting a nonreportable request. Always return false without a parent.
 * Report AI requests (reportsToParent), scheduled runs with parentReport enabled and delegation-only starts
 * where all assigning turns were reportable. Mixed child result IDs exclude the last case.
 * Continuation, recovery and restart carry forward the previous flag without assigning it here.
 */
export function childQuiet(session: Pick<Session, 'parent' | 'id' | 'turns' | 'delegations'>,
  spec: { parentReport?: true; recovery?: unknown; autoContinue?: unknown; fromQueue?: QueuedRequest[] }, origin: SentFrom | undefined): boolean {
  if (!session.parent || spec.parentReport || spec.fromQueue?.some(item => item.parentReport === true) || spec.recovery || spec.autoContinue || spec.fromQueue?.some(item => item.continuation)) return false;
  const queued = spec.fromQueue ?? [];
  if (reportsToParent(session, origin, queued.length > 0 && queued.every(item => Boolean(item.delivery?.length)))) return false;
  return !(queued.length > 0 && queued.every(item => Boolean(item.delivery?.length) && item.delivery!.every(id => {
    const delegation = session.delegations?.find(entry => entry.id === id);
    return Boolean(delegation && session.turns.some(turn => turn.id === delegation.turnId && !turn.noParentReport));
  })));
}

/** Can steering clear the suppression flag? Always for parentless sessions. For children require a reportable AI source. */
export function clearsOnSteer(session: Pick<Session, 'parent' | 'id' | 'turns'>, from: SentFrom | undefined): boolean {
  return !session.parent || reportsToParent(session, from);
}

/** Look up a child result by delivery ID. Delegation and child result UUIDs are disjoint. */
export function childResultOf(session: Session, id: string): ChildResult | undefined {
  return session.childResults?.find(entry => entry.id === id);
}

/** Mark delivery via markDelivered for delegations or deliveredTurnId and deliveredAt for child results. Return true if recorded as a correction. */
export function markDeliveredAny(session: Session, id: string, turnId: string, at: string): boolean {
  const child = childResultOf(session, id);
  if (child) { markChildDelivered(child, turnId, at); return false; }
  const item = session.delegations?.find(entry => entry.id === id);
  return item ? markDelivered(item, turnId) : false;
}

// Edit queued text for queueAction.
export function editQueuedItem(session: Pick<Session, 'parent'>, item: QueuedRequest, text: string, sentFrom: SentFrom | undefined): void {
  if (item.delivery) throw new WireError(wire('wireRequests.deliveryQueue.editDeliveryDenied'), '위임 결과 항목은 고칠 수 없어. 취소하면 그 결과는 보내지 않아.');
  if (!text.trim() && !item.attachments?.length) throw new WireError(wire('wireRequests.deliveryQueue.textRequired'), '보낼 내용을 적어 줘.');
  item.text = text;
  const sources = incomingRequestSource(session, sentFrom, text).requestSource;
  if (sources) item.requestSource = sources;
  else delete item.requestSource;
  // Attribute edits to the editor. Never let AI edits retain user attribution and broaden approval scope. Leave unknown sources unknown.
  if (sentFrom) item.sentFrom = structuredClone(sentFrom); else delete item.sentFrom;
  // A changed source must never inherit the previous source's history approval.
  delete item.originApproval;
  // Exclude AI edits from reply language detection.
  if (sentFrom?.via === 'ai') item.aiWritten = true; else delete item.aiWritten;
}

/** When AI resumes a held item, attribute it to that AI and clear the chain stop and previous source's history approval. */
export function resumeQueuedAsAi(item: QueuedRequest, sentFrom: SentFrom): void {
  item.sentFrom = structuredClone(sentFrom);
  delete item.chainHeld;
  delete item.originApproval;
}

/** For batch ID processing only. Keep the first record per ID like find. */
export function deliveryIndex(session: Session, delivered = false) {
  const children = new Map<string, ChildResult>();
  const delegations = new Map<string, Delegation>();
  for (const child of session.childResults ?? []) if (!children.has(child.id)) children.set(child.id, child);
  for (const item of session.delegations ?? []) if (!delegations.has(item.id)) delegations.set(item.id, item);
  const inFlight = new Set<string>();
  if (!delivered) for (const turn of session.turns) {
    if (!steerLive(turn)) continue;
    for (const steer of turn.steers ?? []) {
      if (steer.status !== 'delivered') for (const id of steer.delivery ?? []) inFlight.add(id);
    }
  }
  return { children, delegations, inFlight };
}

export function childPending(child: ChildResult): boolean {
  return !child.deliveredTurnId && !child.droppedAt;
}

export function undelivered(session: Session, id: string, index?: ReturnType<typeof deliveryIndex>): boolean {
  const child = index ? index.children.get(id) : childResultOf(session, id);
  if (child) return childPending(child) && !(index ? index.inFlight.has(id) : inFlightDelivery(session, id));
  const item = index ? index.delegations.get(id) : session.delegations?.find(entry => entry.id === id);
  return Boolean(item && delegationUndelivered(item, false) && !(index ? index.inFlight.has(id) : inFlightDelivery(session, id)));
}

/** Is the result still eligible for delivery? The caller supplies inFlight, precomputed for restart checks. Deliver shutdown interruptions only once after relaunch when tagged restartNotice. */
export function delegationUndelivered(item: Delegation, inFlight: boolean): boolean {
  return item.status !== 'running' && (item.status !== 'interrupted' || item.restartNotice === true) && deliveryPending(item) && !inFlight;
}

/** Can this active turn hold unconfirmed steering (running, awaiting approval or stopping)? */
export function steerLive(turn: Turn): boolean {
  return turn.status === 'running' || turn.status === 'waiting-approval' || turn.status === 'stopping';
}

/** Delegations held in unconfirmed steering (sending, received by engine or unknown) on active turns do not count as undelivered. */
export function inFlightDelivery(session: Session, id: string): boolean {
  return session.turns.some(turn => steerLive(turn) && turn.steers?.some(steer => steer.delivery?.includes(id) && steer.status !== 'delivered'));
}

/**
 * Build a prefix of queued results up to 80,000 characters. Defer overflow until next time.
 * Share calculations for text prepended to new turns and steerText for active turns. End both with recipient rules, after steerTail for steering.
 * Include previously delivered IDs when options.delivered is true to reconstruct sent steering for reading.
 * options.cutLong indicates actual access to continued reading (canReadMoreOn). Never truncate without it.
 */
export function composeDelivery(deps: DeliveryDeps, session: Session, ids: string[], options: { delivered?: boolean; cutLong?: boolean } = {}): { included: string[]; deferred: string[]; text: string; steerText: string; childIds: string[]; sources: RequestSource[] } {
  // Use only the model's language because the UI displays the exact sent text.
  const language = deps.engineLanguageOf(session);
  const T = engineText(SERVICE_ENGINE_TEXT.childResult, language);
  // Keep separate delegation and child header groups. Return the delegation heading even when nothing fits.
  const delegationHead = deliveryHead(language);
  const delegationBlocks: string[] = [];
  const childBlocks: string[] = [];
  let delegationSize = 0;
  let childSize = 0;
  // Length of both groups joined by a blank line. Include two leading newline characters in each block size.
  const lengthOf = (delegations: number, children: number, delegationBlockSize: number, childBlockSize: number): number =>
    (delegations || !children ? delegationHead.length + delegationBlockSize : 0) + (children ? (delegations ? 2 : 0) + T.head.length + childBlockSize : 0);
  const sources: RequestSource[] = [];
  const included: string[] = [];
  const deferred: string[] = [];
  // Outcome for choosing recipient rules for regular delegations (research, creation or verification). Undefined unless completed.
  const outcomes: (Delegation['outcome'])[] = [];
  const judged: Delegation[] = [];
  const unique = [...new Set(ids)];
  const index = unique.length > 1 ? deliveryIndex(session, options.delivered) : undefined;
  for (const id of unique) {
    const result = index ? index.children.get(id) : childResultOf(session, id);
    const item = result ? undefined : index ? index.delegations.get(id) : session.delegations?.find(entry => entry.id === id);
    if ((!result && !item) || (!options.delivered && !undelivered(session, id, index))) continue;
    // Formatting and escaping closing markers cannot shorten text. Surrogate pairs can shorten truncated bodies by one code unit.
    if (included.length && item?.status === 'completed' && !item.archived && item.mode !== 'write' && item.mode !== 'command' && item.result) {
      const min = options.cutLong && item.result.length > DELIVERY_RESULT_FULL ? DELIVERY_RESULT_HEAD - 1 : item.result.length;
      if (lengthOf(delegationBlocks.length + 1, childBlocks.length, delegationSize + min + 2, childSize) > DELIVERY_LIMIT) {
        deferred.push(id);
        continue;
      }
    }
    // Append a lineage line for follow-up delegations.
    const chainLine = item ? followupChainLine(item, language) : undefined;
    const block = result ? childBlock(T, result) : [deliveryBlock(deps, session, item!, language, options.cutLong), chainLine].filter(Boolean).join('\n');
    const next = result
      ? lengthOf(delegationBlocks.length, childBlocks.length + 1, delegationSize, childSize + block.length + 2)
      : lengthOf(delegationBlocks.length + 1, childBlocks.length, delegationSize + block.length + 2, childSize);
    if (included.length && next > DELIVERY_LIMIT) { deferred.push(id); continue; }
    if (result) { childBlocks.push(block); childSize += block.length + 2; } else { delegationBlocks.push(block); delegationSize += block.length + 2; }
    // Omit outcome for legacy regular delegations without runs because it holds the old completion result.
    if (item?.runs?.length && item.mode !== 'command' && item.mode !== 'write') { outcomes.push(item.status === 'completed' ? item.outcome : undefined); judged.push(item); }
    included.push(id);
    if (!options.delivered) sources.push(result
      ? { kind: 'delegation-result', id, title: requestTitle(result.childTitle), sessionId: result.childSessionId }
      : { kind: 'delegation-result', id, title: requestTitle(item?.description || item?.task || session.title), sessionId: session.id });
  }
  const body = [...(delegationBlocks.length || !childBlocks.length ? [[delegationHead, ...delegationBlocks].join('\n\n')] : []),
    ...(childBlocks.length ? [[T.head, ...childBlocks].join('\n\n')] : [])].join('\n\n');
  // For any incomplete result append remaining follow-up counts per delegation after recipient rules. Leave rules alone if all completed.
  const notDone = judged.filter(entry => !(entry.status === 'completed' && entry.outcome === 'done'));
  const baseRule = receivingRule(outcomes, language);
  const rule = baseRule && notDone.length ? [baseRule, ...remainingLines(notDone, language)].join('\n') : baseRule;
  // When sending finished results first after a deadline, mention still-running siblings assigned in the same turn. Omit on reread (delivered) since past state is unknown.
  const turnIds = new Set(included.map(id => (index ? index.delegations.get(id) : session.delegations?.find(entry => entry.id === id))?.turnId));
  const running = options.delivered ? [] : stillRunningLines((session.delegations ?? []).filter(entry => entry.status === 'running' && turnIds.has(entry.turnId)), Date.now(), language);
  let text: string;
  let steerText: string;
  if (index) {
    // Append shared guidance to the body without duplicating long texts across two arrays.
    const notice = [rule, running.join('\n')].filter(Boolean).join('\n\n');
    const tail = notice ? '\n\n' + notice : '';
    text = body + tail;
    steerText = body + '\n\n' + deliverySteerTail(language) + tail;
  } else {
    text = [body, rule, running.join('\n')].filter(Boolean).join('\n\n');
    steerText = [body, deliverySteerTail(language), rule, running.join('\n')].filter(Boolean).join('\n\n');
  }
  // Record included child result IDs on the turn so the UI retains their type after result cleanup.
  return { included, deferred, text, steerText, sources, childIds: included.filter(id => index ? index.children.has(id) : childResultOf(session, id)) };
}

/** One child result block with session link, type line and body fixed at recording time. */
function childBlock(T: typeof SERVICE_ENGINE_TEXT.childResult.ko, result: ChildResult): string {
  return `${chatRefText(result.childTitle, result.childSessionId)}\n${T.kindLine(T.kind[result.kind])}\n${result.text}`;
}

/** Set cutLong only when the receiving turn actually has the continued reading tool. Default to full results. */
export function deliveryBlock(deps: DeliveryDeps, session: Session, head: Delegation, language: InstructionLanguage, cutLong?: boolean): string {
  if (head.mode === 'write') {
    const turnNumber = session.turns.findIndex(turn => turn.id === head.turnId) + 1;
    const base = () => { const view = deliveryView(viewDelegation(deps.textTable(), session.id, head), language); return writeDeliveryBlock(view.item, view.item.task, view.result, turnNumber, language); };
    // Include completed main-scheduled apply results. If candidate results already arrived, send only the apply result and read full instructions without loading archived results.
    if (head.mainApply && head.mainApply.state !== 'scheduled') {
      const applied = applyDeliveryBlock(head, archivedTask(deps.textTable(), session.id, head) ?? head.task, head.mainApply.detail ?? '', turnNumber, language);
      return deps.applyOnlyDelivery.has(head.id) ? applied : `${applied}\n\n${base()}`;
    }
    return base();
  }
  const viewed = viewDelegation(deps.textTable(), session.id, head);
  const view = deliveryView({ ...viewed, item: redactedCommandItem(viewed.item) }, language);
  const item = view.item;
  // One line of engine-reported tool totals. Read details via read-delegation part activity.
  const activityLine = item.activitySummary && item.activitySummary.total > 0 ? engineText(ENGINE_TEXT.delivery, language).activityLine(item.activitySummary) : undefined;
  const block = batchBlock(item, item.task, view.result, session.turns.findIndex(turn => turn.id === item.turnId) + 1, language, activityLine, cutLong ?? false,
    item.mode === 'command' ? undefined : reportLines(item, language));
  // Prefix a correction to the earlier unknown-result notice when redelivering a recovered result.
  return item.deliveredTurnId && item.correctedAt !== undefined && item.correctionDeliveredTurnId === undefined
    ? `${engineText(CORRECTION_NOTICE_TEXT, language)(item.id.slice(0, 8))}\n\n${block}` : block;
}

export function changeQueuedItem(next: Session, request: Extract<AppRequest, { kind: 'queue-edit' | 'queue-cancel' }>, sentFrom?: SentFrom): QueuedRequest | undefined {
  const queue = next.queue ?? [];
  const index = queue.findIndex(entry => entry.id === request.itemId);
  const item = queue[index];
  if (!item) throw new WireError(wire('wireRequests.service.queueItemMissing'), '대기 항목을 찾을 수 없어. 이미 실행을 시작했을 수 있어.');
  if (request.kind === 'queue-edit') {
    const edited = structuredClone(item);
    editQueuedItem(next, edited, request.text, sentFrom);
    next.queue = queue.slice();
    next.queue[index] = edited;
    return;
  }
  next.queue = queue.filter(entry => entry !== item);
  // Return canceled attachments to pending attachments in the composer.
  if (item.attachments?.length) {
    const pending = next.pendingAttachments ?? [];
    if (pending.length + item.attachments.length > ATTACHMENTS_PER_REQUEST) throw new WireError(wire('wireRequests.service.queueCancelAttachFull'), '입력창의 첨부가 많아 이 대기의 첨부를 돌려줄 수 없어. 첨부를 줄인 뒤 다시 취소해 줘.');
    next.pendingAttachments = [...pending, ...item.attachments];
  }
  return item;
}
