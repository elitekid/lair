import { asyncReplyDisplay } from '../shared/async-reply';
import type { AttentionEvent, AttentionItem, Delegation, Session, Turn } from '../shared/contracts';
import { wire, wireKo, type WireKey, type WireText } from '../shared/i18n/wire';
import { openWaits } from './browser-wait';
import { budgetOf, delegationsOf, queueOf } from './live-copies';
import { appActionHumanName } from './app-action-descriptions';
import { livePending } from './pending-approval';
import { firstLine, RUNNING } from './requests/common';
import { autoOrigin } from './run-end';
import { unreadFacts } from './turn-facts';

/**
 * Reduce completed results from automated turns when building the list.
 * Drop turns that only delivered delegation results and keep the latest run per schedule ID. Preserve all other rows and ordering.
 * Each scheduled run creates a chat (session.scheduled). Only its first request (turns[0]) represents the run.
 * This handles old runs and deleted schedules without schedule history and preserves follow-ups from other schedules.
 * Choose the latest createdAt across chats regardless of read status so reading the latest run cannot resurface earlier results.
 * Search backward because result rows represent the last completed request.
 */
export function quietAutoResults(items: AttentionItem[], sessions: ReadonlyMap<string, Session>): AttentionItem[] {
  const origins = new Map<AttentionItem, { origin: 'delivery' | 'schedule'; scheduleId?: string }>();
  let hasSchedule = false;
  for (const item of items) {
    if (item.kind !== 'result' || !item.turnId) continue;
    const session = sessions.get(item.sessionId);
    if (!session) continue;
    let turn: Turn | undefined;
    for (let i = session.turns.length - 1; i >= 0; i--) if (session.turns[i].id === item.turnId) { turn = session.turns[i]; break; }
    if (!turn) continue;
    const firstId = session.turns[0]?.id;
    const origin = autoOrigin(turn, session.turns, session.scheduled ? id => id === firstId : () => false);
    if (origin === 'delivery') origins.set(item, { origin });
    else if (origin === 'schedule' && session.scheduled?.scheduleId) { origins.set(item, { origin, scheduleId: session.scheduled.scheduleId }); hasSchedule = true; }
  }
  if (!origins.size) return items;
  const newest = new Map<string, { id: string; at: number }>();
  if (hasSchedule) {
    for (const [id, session] of sessions) {
      const scheduleId = session.scheduled?.scheduleId;
      if (!scheduleId) continue;
      const at = Date.parse(session.createdAt);
      const best = newest.get(scheduleId);
      if (!best || at > best.at) newest.set(scheduleId, { id, at });
    }
  }
  return items.filter(item => {
    const entry = origins.get(item);
    if (!entry) return true;
    return entry.origin === 'schedule' && !!entry.scheduleId && newest.get(entry.scheduleId)?.id === item.sessionId;
  });
}

/** Only the service values and functions needed to compute attention items. */
export interface AttentionDeps {
  /** Unseen check failures routed to this chat. */
  githubCheckEvents: (sessionId: string) => Array<{ id: string; record: Record<string, unknown> }>;
  /** Command approval blocking a delegation, or undefined. */
  delegationPending: (delegationId: string) => { command: string; at: string } | undefined;
  latestEnded: (turns: Turn[]) => Turn | undefined;
  delegationApprovalText: string;
}

/** First request line. Convert Codex asynchronous replies to human-readable text before truncating. */
function promptLine(text: string | undefined): string {
  return firstLine(asyncReplyDisplay(text ?? ''));
}

const DETAIL_ARG_MAX = 200;

/** Limit string arguments to 200 characters. Reuse the object if none exceed the limit since this runs on every snapshot and tail can reach 16 KB. */
function clippedKey(key: WireText): WireText {
  const args = key.args;
  if (!args || !Object.values(args).some(value => typeof value === 'string' && value.length > DETAIL_ARG_MAX)) return key;
  return { key: key.key, args: Object.fromEntries(Object.entries(args).map(([name, value]) => [name, typeof value === 'string' && value.length > DETAIL_ARG_MAX ? value.slice(0, DETAIL_ARG_MAX).replace(/[\uD800-\uDBFF]$/, '') : value])) };
}

/** Shared delegation request line. Supply the default delegation label and key only for empty instructions. */
function delegationRequest(item: Delegation): { request: string; requestI18n?: WireText } {
  const task = firstLine(item.task);
  return task ? { request: task } : { request: '위임', requestI18n: wire('wireWork.attention.delegationRequest') };
}

/** Build detailI18n for completed requests. Omit keys for unkeyed text to avoid mixing fragments. Pass keys without rendering on this frequent path. */
function endedDetailI18n(ended: Turn, kind: 'result' | 'unknown' | 'failed', line: string): { detailI18n?: WireText } {
  if (kind === 'result') return line ? {} : { detailI18n: wire('wireWork.attention.noReply') };
  if (line) return ended.errorI18n ? { detailI18n: clippedKey(ended.errorI18n) } : {};
  return { detailI18n: wire(kind === 'unknown' ? 'wireWork.progress.unknown' : 'wireWork.progress.failed') };
}

/** Map notification kinds to title keys combining status and chat title. Leave unlisted schedule titles unchanged. */
const NOTICE_TITLE_KEYS = {
  result: 'wireWork.attention.noticeTitle.result', failed: 'wireWork.attention.noticeTitle.failed',
  unknown: 'wireWork.attention.noticeTitle.unknown', held: 'wireWork.attention.noticeTitle.held', approval: 'wireWork.attention.noticeTitle.approval',
  question: 'wireWork.attention.noticeTitle.question', delegation: 'wireWork.attention.noticeTitle.delegation', checks: 'wireWork.attention.noticeTitle.checks',
  budget: 'wireWork.attention.noticeTitle.budget',
} as const satisfies Partial<Record<AttentionItem['kind'], WireKey>>;

/** Map legacy body keys containing status to content-only keys, preserving arguments. */
const NOTICE_DETAIL_KEYS: Partial<Record<string, WireKey>> = {
  'wireWork.attention.finishedNotice': 'wireWork.attention.noticeBody.finished',
  'wireWork.attention.failedNotice': 'wireWork.attention.noticeBody.failed',
  'wireWork.attention.heldNotice': 'wireWork.attention.noticeBody.held',
  'wireWork.attention.approvalNotice': 'wireWork.attention.noticeBody.approval',
  'wireWork.attention.questionNotice': 'wireWork.attention.noticeBody.question',
  'wireWork.attention.elicitationNotice': 'wireWork.attention.noticeBody.elicitation',
  'wireWork.attention.mcpApproval': 'wireWork.attention.noticeBody.mcpApproval',
};

/**
 * Send title and detail together. Return an empty object for unmapped kinds, unmapped body keys or missing bodyI18n to preserve the legacy shape.
 */
export function noticeTextI18n(title: string, event: Pick<AttentionEvent, 'kind' | 'bodyI18n'>): { titleI18n?: WireText; detailI18n?: WireText } {
  const key = event.kind in NOTICE_TITLE_KEYS ? NOTICE_TITLE_KEYS[event.kind as keyof typeof NOTICE_TITLE_KEYS] : undefined;
  const detailKey = event.bodyI18n ? NOTICE_DETAIL_KEYS[event.bodyI18n.key] : undefined;
  if (!key || !detailKey) return {};
  return { titleI18n: wire(key, { title: title || 'Lair' }), detailI18n: event.bodyI18n!.args ? { key: detailKey, args: event.bodyI18n!.args } : { key: detailKey } };
}

const NO_PENDING: ReturnType<typeof livePending> = { last: undefined, approval: undefined };

/** Whether a time is not after another. Times written by the app have one fixed UTC form that compares as text, without parsing two dates per conversation. */
function notAfter(at: string, seen: string): boolean {
  return at.length === 24 && seen.length === 24 && at[23] === 'Z' && seen[23] === 'Z' ? at <= seen : Date.parse(at) <= Date.parse(seen);
}

/** The stored totals already show that no turn has anything to list. */
function turnsQuiet(session: Session): boolean {
  const facts = unreadFacts(session);
  if (!facts || facts.open || facts.waits || budgetOf(session)?.state === 'halted') return false;
  if (facts.ended && (!session.seenAt || !notAfter(facts.ended.at, session.seenAt))) return false;
  return !session.compactions?.some(item => item.kind === 'summary' && item.status === 'failed' && item.restart?.auto);
}

function turnRequestLine(turn: Turn) {
  return turn.requestSource?.message?.title || promptLine(turn.prompt);
}

/**
 * Per chat, show the oldest pending approval on the active request and the first item in a stalled queue.
 * Include the most recently completed request excluding stops if it finished after the last read.
 */
export function attentionOf(session: Session, deps: AttentionDeps): AttentionItem[] {
  const items: AttentionItem[] = [];
  // Truncating a title from the first request at 48 characters can leave trailing spaces.
  const base = { sessionId: session.id, sessionTitle: session.title.trim() };
  // Show unseen check failures routed to this chat until the PR panel opens (seen). Passing checks leave no item.
  try {
    for (const event of deps.githubCheckEvents(session.id)) {
      const { number, title, folder, url, at } = event.record as { number?: number; title?: string; folder?: string; url?: string; at?: string };
      if (typeof number !== 'number' || typeof title !== 'string' || typeof folder !== 'string') continue;
      items.push({ ...base, key: `checks:${event.id}`, kind: 'checks', detail: `검사 실패 #${number} · ${firstLine(title, 80)}`,
        detailI18n: wire('wireWork.attention.checksFailed', { number, title: firstLine(title, 80) }), at: typeof at === 'string' ? at : session.updatedAt,
        checks: { number, title, outcome: 'fail', folder, url: typeof url === 'string' ? url : '' } });
    }
  } catch { /* Still show chat items if the event table is unreadable. */ }
  // Pending approvals and unseen turn completions open the corresponding engine terminal pane.
  if (session.terminal) {
    const terminal = session.terminal;
    if (terminal.state === 'asking') {
      items.push({ ...base, key: `terminal-ask:${terminal.stateAt ?? ''}`, kind: 'approval', request: terminal.lastPrompt,
        detail: '터미널에서 승인을 기다려.', at: terminal.stateAt ?? session.updatedAt });
    }
    if (terminal.doneAt && (!session.seenAt || Date.parse(terminal.doneAt) > Date.parse(session.seenAt))) {
      items.push({ ...base, key: `terminal-done:${terminal.doneAt}`, kind: 'result', request: terminal.lastPrompt,
        detail: '터미널에서 작업이 끝났습니다.', at: terminal.doneAt });
    }
    return items;
  }
  const quiet = turnsQuiet(session);
  const { last, approval } = quiet ? NO_PENDING : livePending(session);
  if (last && approval?.kind === 'elicitation') {
    // Tool prompts count as questions. Open the card for a response and omit inline approval buttons.
    const server = firstLine(approval.elicitation?.serverName, 80);
    const message = firstLine(approval.elicitation?.message, 240);
    items.push({ ...base, key: `question:${approval.id}`, kind: 'question', turnId: last.id, approvalId: approval.id, request: turnRequestLine(last),
      detail: `도구 ${server}: ${message || '추가 입력을 요청했어.'}`, at: approval.createdAt,
      detailI18n: message ? wire('wireWork.attention.elicitationRow', { server, message }) : wire('wireWork.attention.elicitationRowEmpty', { server }),
      // Include the approval kind so phones can identify tool prompts before downloading the chat.
      approval: { id: approval.id, attemptId: approval.attemptId, kind: approval.kind, cwd: approval.cwd } });
  } else if (last && approval?.kind === 'question') {
    // Answer questions on the question card in the chat.
    const question = firstLine(approval.questions?.[0]?.question, 300);
    items.push({ ...base, key: `question:${approval.id}`, kind: 'question', turnId: last.id, approvalId: approval.id, request: turnRequestLine(last),
      detail: question || '질문', at: approval.createdAt, ...(question ? {} : { detailI18n: wire('wireWork.attention.questionFallback') }) });
  } else if (last && approval) {
    // Inline responses require the full chat approval card content. Route long items to the chat.
    const whole = (approval.command ?? '').length <= 2000 && (approval.reason ?? '').length <= 1000;
    const command = firstLine(approval.command, 300);
    items.push({ ...base, key: `approval:${approval.id}`, kind: 'approval', turnId: last.id, request: turnRequestLine(last),
      detail: approval.kind === 'browser-origin' ? `외부 주소 열기 · ${firstLine(approval.origin, 300)}`
        : approval.kind === 'browser-handoff' ? `브라우저 넘겨받기 · ${firstLine(approval.reason, 300)}`
        : approval.kind === 'browser-action' ? firstLine(approval.browserAction?.target?.name, 200) || firstLine(approval.browserAction?.origin, 200)
        : approval.kind === 'app-action' ? firstLine(approval.appAction?.title, 300) || '앱 동작'
        : command || (approval.kind === 'file-change' ? '파일 변경' : '명령 실행'), at: approval.createdAt,
      ...(approval.kind === 'browser-action' ? { detailI18n: wire('wireWork.attention.browserAction', { target: firstLine(approval.browserAction?.target?.name, 200) || firstLine(approval.browserAction?.origin, 200) }) }
        // Carry commandI18n into the summary only for unnamed tools using a fallback label. Browser actions have a separate kind.
        : approval.kind === 'command' && approval.commandI18n ? { detailI18n: approval.commandI18n }
        : approval.kind === 'browser-origin' ? { detailI18n: wire('wireWork.attention.browserOrigin', { origin: firstLine(approval.origin, 300) }) }
        : approval.kind === 'browser-handoff' ? { detailI18n: wire('wireWork.attention.browserHandoff', { reason: firstLine(approval.reason, 300) }) }
        // App action detail falls back to the instruction language. Include a UI translation key for readable names and preserve AI-generated plan names.
        : approval.kind === 'app-action' && approval.appAction && approval.appAction.action !== 'plan' && appActionHumanName(approval.appAction.action, 'ko')
          ? { detailI18n: wire('wireWork.attention.appAction', { action: appActionHumanName(approval.appAction.action, 'ko')!, ...{ actionEn: appActionHumanName(approval.appAction.action, 'en')! } }) }
        // Include a fallback file change or command key for empty commands. App action titles use the chat language.
        : !command && approval.kind !== 'app-action'
          ? { detailI18n: wire(approval.kind === 'file-change' ? 'wireWork.attention.fileChange' : 'wireWork.attention.runCommand') } : {}),
      ...(whole ? { approval: { id: approval.id, attemptId: approval.attemptId, kind: approval.kind, command: approval.command, ...(approval.commandI18n ? { commandI18n: approval.commandI18n } : {}),
        cwd: approval.cwd, reason: approval.reason, ...(approval.reasonI18n ? { reasonI18n: approval.reasonI18n } : {}), ...(approval.kind === 'browser-origin' ? { origin: approval.origin, url: approval.url } : {}),
        ...(approval.kind === 'command' && approval.repeat ? { repeat: { ...approval.repeat } } : {}),
        // Include the tab ID so users can answer handoffs above the tab while viewing another chat.
        ...(approval.kind === 'browser-handoff' ? { tabId: approval.tabId, url: approval.url } : {}),
        // Preserve appAction so the list shows the target, proposed value and argument summary in details.
        ...(approval.kind === 'app-action' && approval.appAction ? { appAction: structuredClone(approval.appAction) } : {}),
        // Include tabId and browserAction to show the risky action kind, target, destination and image in the list.
        ...(approval.kind === 'browser-action' && approval.browserAction ? { tabId: approval.tabId, browserAction: structuredClone(approval.browserAction) } : {}),
        // Show the server, tool, write flag and input for app MCP tool approvals in the list.
        ...(approval.kind === 'mcp-tool' && approval.mcp ? { mcp: { label: approval.mcp.label, tool: approval.mcp.tool, ...(approval.mcp.title ? { title: approval.mcp.title } : {}),
          ...(approval.mcp.readOnly !== undefined ? { readOnly: approval.mcp.readOnly } : {}), ...(approval.mcp.destructive ? { destructive: true as const } : {}),
          ...(approval.mcp.changed ? { changed: true as const } : {}), ...(approval.mcp.writeConfirm ? { writeConfirm: true as const } : {}), ...(approval.mcp.input ? { input: approval.mcp.input } : {}) } } : {}) } } : {}) });
  }
  const ended = quiet ? undefined : deps.latestEnded(session.turns);
  const endedAt = ended ? ended.completedAt ?? ended.createdAt : '';
  // Classify requests left unsent by app shutdown as failures rather than user stops.
  if (ended && (ended.status !== 'interrupted' || ended.interruption === 'app-exit')
    && (!session.seenAt || Date.parse(endedAt) > Date.parse(session.seenAt))) {
    const kind = ended.status === 'completed' ? 'result' : ended.status === 'unknown' ? 'unknown' : 'failed';
    const line = firstLine(kind === 'result' ? ended.reply : ended.error);
    const endedRequest = turnRequestLine(ended) || ended.attachments?.[0]?.name;
    const deliveryCount = ended.delivery?.delegationIds.length ?? 0;
    items.push({ ...base, key: `${kind}:${ended.id}`, kind, turnId: ended.id,
      request: endedRequest || (ended.delivery ? `위임 결과 ${deliveryCount}건` : undefined),
      ...(!endedRequest && ended.delivery ? { requestI18n: wire('wireWork.attention.deliveryRequest', { count: deliveryCount }) } : {}),
      detail: line || (kind === 'result' ? '답 없이 끝났어.' : kind === 'unknown' ? '실행 결과를 확인하지 못했어.' : '실행에 실패했어.'), at: endedAt,
      ...endedDetailI18n(ended, kind, line) });
  }
  // Keep delegation command approvals for verification or retries visible after request completion until answered.
  for (const item of delegationsOf(session) ?? []) {
    const waiting = deps.delegationPending(item.id);
    if (!waiting) continue;
    items.push({ ...base, key: `delegation-approval:${item.id}`, kind: 'delegation', turnId: item.turnId, delegationId: item.id,
      ...delegationRequest(item), detail: `${deps.delegationApprovalText} · ${firstLine(waiting.command, 200)}`,
      detailI18n: wire('wireWork.attention.delegationApprovalCommand', { command: firstLine(waiting.command, 200) }), at: waiting.at });
  }
  // Show failed automatic restarts, including summary failures, until read (seenAt).
  // Remove the item after a successful restart at that point or a new request.
  const failedRestart = [...(session.compactions ?? [])].reverse().find(item => item.kind === 'summary' && item.status === 'failed' && item.restart?.auto
    && item.afterTurnId === last?.id && !(session.compactions ?? []).some(other => other.status === 'completed' && other.restart && other.afterTurnId === item.afterTurnId
    && Date.parse(other.createdAt) > Date.parse(item.completedAt ?? item.createdAt)));
  if (failedRestart && last) {
    const at = failedRestart.completedAt ?? failedRestart.createdAt;
    if (!session.seenAt || Date.parse(at) > Date.parse(session.seenAt)) {
      const restartError = firstLine(failedRestart.error, 200);
      // Pass through the error key to show only the reason without a prefix.
      items.push({ ...base, key: `restart-failed:${failedRestart.id}`, kind: 'failed', turnId: last.id, request: turnRequestLine(last),
        detail: `자동 새로 시작을 하지 못했어 · ${restartError || '이유를 알 수 없어'}`,
        detailI18n: failedRestart.errorI18n ? clippedKey(failedRestart.errorI18n)
          : restartError ? wire('wireWork.attention.restartFailed', { error: restartError }) : wire('wireWork.attention.restartFailedUnknown'), at });
    }
  }
  // At the request limit, offer extension or termination in the chat budget bar. Use budget.attention.halted for the title and budget.attention.note for the queue pause reason.
  const current = budgetOf(session);
  const budget = current?.state === 'halted' ? current : undefined;
  if (budget) {
    items.push({ ...base, key: `budget:${budget.id}`, kind: 'budget', request: firstLine(budget.card?.deliverable) || promptLine(last?.prompt) || undefined,
      detail: wireKo(wire('budget.attention.halted')), detailI18n: wire('budget.attention.halted'), at: budget.halt?.at ?? session.updatedAt });
  }
  // The budget item already covers the paused queue. Avoid duplicate rows.
  const held = (queueOf(session) ?? []).filter(item => item.state === 'held' && !(budget && item.budget?.budgetId === budget.id));
  if (held.length) {
    const heldRequest = held[0].requestSource?.message?.title || promptLine(held[0].text);
    const heldDelivery = held[0].delivery?.length ?? 0;
    items.push({ ...base, key: `held:${session.id}`, kind: 'held', queueItemId: held[0].id,
      request: heldRequest || (held[0].delivery ? `위임 결과 ${heldDelivery}건` : '(첨부만)'),
      ...(heldRequest ? {} : { requestI18n: held[0].delivery ? wire('wireWork.attention.deliveryRequest', { count: heldDelivery }) : wire('wireWork.attention.attachmentsOnly') }),
      detail: held[0].heldReason ?? '멈춰 뒀어.', detailI18n: held[0].heldReason ? held[0].heldReasonI18n : wire('wireWork.held.default'), at: held[0].createdAt, count: held.length });
  }
  // Show only an open handoff awaiting the tab's return on the last request. Skip active runs because completion already triggers a notification.
  if (last && !RUNNING.has(last.status)) {
    for (const wait of openWaits(last)) {
      const reason = firstLine(wait.reason, 300);
      items.push({ ...base, key: `browser-wait:${wait.id}`, kind: 'browser-wait', turnId: last.id, request: turnRequestLine(last),
        detail: wait.kind === 'handoff' ? `브라우저 탭을 돌려주길 기다려 · ${reason}` : '넘겨받은 브라우저 탭을 돌려주길 기다려',
        detailI18n: wait.kind === 'handoff' ? wire('wireWork.attention.browserWait', { reason }) : wire('wireWork.attention.browserWaitTakeover'), at: wait.at });
    }
  }
  return items;
}

export function attentionEvent(session: Session, event: Omit<AttentionEvent, 'sessionId' | 'title'>): AttentionEvent {
  // Omit temporary chat titles, questions, commands, paths and raw errors. Retain the ID for local window navigation.
  return session.temporary
    ? { ...event, sessionId: session.id, title: 'Lair', body: event.kind === 'result' ? '임시 대화 답이 끝났어' : '임시 대화가 기다리고 있어', bodyI18n: wire(event.kind === 'result' ? 'wireWork.attention.temporaryResult' : 'wireWork.attention.temporaryWaiting'), temporary: true }
    : { sessionId: session.id, title: session.title.trim(), ...noticeTextI18n(session.title.trim(), event), ...event };
}

type BadgeCounts = { count: number; remoteCount: number; tempCount: number };

/** Maintain per-chat totals without sorting. The latest scheduled run can affect other chats. */
export class AttentionCounts {
  private readonly rows = new Map<string, BadgeCounts & { scheduled: boolean }>();
  private readonly dirty = new Set<string>();
  private count = 0;
  private remoteCount = 0;
  private tempCount = 0;
  private sent?: BadgeCounts;
  private rebuild = true;

  mark(id: string): void {
    if (this.rows.has(id)) this.dirty.add(id);
  }

  forget(id: string): void {
    this.rows.delete(id);
    this.dirty.delete(id);
    this.rebuild = true;
  }

  announce(id: string | undefined, sessions: ReadonlyMap<string, Session>, itemsOf: (session: Session) => AttentionItem[],
    temporary: (id: string) => boolean, extra: number, send: (counts: BadgeCounts) => void): void {
    const added = id && !this.rebuild && !this.rows.has(id) && sessions.size === this.rows.size + 1 ? sessions.get(id) : undefined;
    // A new conversation adds one row. Counting all the others again would grow with the number of conversations.
    if (added && !added.scheduled) this.rows.set(added.id, { count: 0, remoteCount: 0, tempCount: 0, scheduled: false });
    if (id) this.mark(id);
    if (!id || !this.rows.has(id) || sessions.size !== this.rows.size) this.rebuild = true;
    for (const key of this.dirty) {
      const session = sessions.get(key);
      if (!session || session.scheduled || this.rows.get(key)?.scheduled) this.rebuild = true;
    }

    if (this.rebuild) {
      this.rows.clear();
      this.count = this.remoteCount = this.tempCount = 0;
      const items: AttentionItem[] = [];
      for (const session of sessions.values()) {
        this.rows.set(session.id, { count: 0, remoteCount: 0, tempCount: 0, scheduled: !!session.scheduled });
        for (const item of itemsOf(session)) items.push(item);
      }
      for (const item of quietAutoResults(items, sessions)) this.add(item, temporary);
      this.rebuild = false;
    } else {
      for (const key of this.dirty) {
        const row = this.rows.get(key)!;
        const items = quietAutoResults(itemsOf(sessions.get(key)!), sessions);
        this.count -= row.count;
        this.remoteCount -= row.remoteCount;
        this.tempCount -= row.tempCount;
        row.count = row.remoteCount = row.tempCount = 0;
        for (const item of items) this.add(item, temporary);
      }
    }
    this.dirty.clear();
    // Count global schedule items only on this computer.
    const count = this.count + extra;
    const { remoteCount, tempCount } = this;
    if (this.sent?.count === count && this.sent.remoteCount === remoteCount && this.sent.tempCount === tempCount) return;
    this.sent = { count, remoteCount, tempCount };
    try { send(this.sent); }
    catch { this.sent = undefined; } // Retry on the next change.
  }

  private add(item: AttentionItem, temporary: (id: string) => boolean): void {
    const row = this.rows.get(item.sessionId)!;
    row.count++;
    this.count++;
    if (item.kind === 'schedule') return;
    row.tempCount++;
    this.tempCount++;
    if (temporary(item.sessionId)) return;
    row.remoteCount++;
    this.remoteCount++;
  }
}
