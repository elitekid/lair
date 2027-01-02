// Delegation blockers and notices for fresh starts, independent of the service object.
import type { Delegation, QueuedRequest, RestartAsk, Session, Turn } from '../shared/contracts';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { askedByPerson } from '../logic/delegation-sender';
import { delegationUndelivered, inFlightIds } from './delivery-queue';
import { restartUserInput } from './restart-tool';
import { firstLine } from './requests/common';
import { delegationOf, delegationsOf, queueOf } from './live-copies';
import { deliveryPending } from './run-record';
import { copySession } from './turn-detail';
import { setRestartAsk } from './turn-state';

/** Prefix the next instruction with an unknown-outcome notice only for confirmed absent processes. Advise against rerunning the command and direct users to delegate again from the card. */
const UNKNOWN_NOTICE_TEXT = {
  ko: (id: string, task: string, partial: boolean) => partial
    ? `결과를 알 수 없는 위임(프로세스는 없음, 출력 일부가 위임 카드에 남아 있음): ${id} ${task}`
    : `결과를 알 수 없는 위임(프로세스는 없음, 종료 기록 없음): ${id} ${task}`,
  en: (id: string, task: string, partial: boolean) => partial
    ? `Delegation with unknown result (process is gone, partial output remains in the delegation card): ${id} ${task}`
    : `Delegation with unknown result (process is gone, no end record): ${id} ${task}`,
};

/** Announce results with no automatic delivery route (only held delivery or no queue entry) before the next instruction. Leave them undelivered. */
const PARKED_NOTICE_TEXT = {
  ko: (id: string, task: string) => /* i18n-keep: Notice before the AI's next instruction, separate from UI text. English counterpart in en. */ `결과가 아직 전달되지 않은 위임(결과는 이전 대화의 위임 카드에 남아 있음. 그 대화에 멈춘 전달이 있으면 사람이 이어서 실행해 그 대화로 받을 수 있음): ${id} ${task}`,
  en: (id: string, task: string) => `Delegation whose result has not been delivered (the result remains in the previous chat's delegation card; if that chat has a paused delivery, a person can resume it to receive the result there): ${id} ${task}`,
};

/**
 * A write delegation permits a fresh start if applied or discarded, or if its candidate has an unknown outcome because worker termination after shutdown was unconfirmed.
 * Keep normal result delivery and queue entries intact. Use this single check everywhere fresh start blocking is evaluated.
 */
export function writeSettled(item: Delegation | undefined): boolean {
  return Boolean(item && item.mode === 'write' && item.write && (item.write.outcome || item.write.attempts.some(attempt => attempt.resultUnknown)));
}

export interface RestartBlockers { running: Delegation[]; waiting: Delegation[]; notices: Delegation[]; parked: Delegation[] }

/** Automatic delivery includes pending and non-stuck waiting entries. Held entries (including heldFor and chainHeld) require manual resumption. */
function autoQueued(item: QueuedRequest): boolean {
  return item.state === 'pending' || (item.state === 'waiting' && !item.waitingFor?.stuck);
}

/**
 * Count fresh start blockers by category. running covers active delegations. waiting covers results headed automatically to the engine, including queued and unconfirmed deliveries.
 * notices covers delegations interrupted by shutdown with only a notice and no result. Announce via restartNoticeLines without blocking.
 * parked covers missing automatic delivery or unresolved write failures and conflicts. Announce once without blocking or marking delivered.
 */
export function restartBlockersOf(session: Session): RestartBlockers {
  const running: Delegation[] = [];
  const waiting = new Map<string, Delegation>();
  const notices: Delegation[] = [];
  const parked: Delegation[] = [];
  // Collect queue and follow-up IDs once per check. inFlight tracks unconfirmed follow-ups on the active request (steerLive).
  const auto = new Set<string>();
  const listed = new Set<string>();
  for (const queued of queueOf(session) ?? []) for (const id of queued.delivery ?? []) { listed.add(id); if (autoQueued(queued)) auto.add(id); }
  const inFlight = inFlightIds(session);
  const unconfirmed = new Set<string>();
  for (const turn of session.turns) for (const steer of turn.steers ?? []) {
    if (steer.status !== 'delivered') for (const id of steer.delivery ?? []) unconfirmed.add(id);
  }
  // Use the delivery-queue.ts definition of delivery targets. Supply in-flight status as a set to avoid rescanning requests per ID.
  const undelivered = (item: Delegation): boolean => delegationUndelivered(item, inFlight.has(item.id));
  for (const item of delegationsOf(session) ?? []) {
    // A person's direct delegations bypass the main model and never block. Hold their results until the user resumes delivery.
    // One an AI handed off through app actions is its own work and blocks like a delegate call.
    if (askedByPerson(item)) continue;
    if (item.status === 'running') { running.push(item); continue; }
    // Unknown command outcome blocks like an unconfirmed write lock if the shell is live or unverifiable. Even after delivery a process may remain, so deliveredTurnId cannot release it.
    // Confirmed absence (gone) permits restart. Keep any outstanding notice in notices. Previously all undelivered unknowns blocked as waiting.
    // Apply the same rule to unknown engine worker outcomes. Treat user-confirmed completion (unknownReleasedAt) like gone.
    if (item.status === 'unknown' && item.mode !== 'write') {
      if (item.unknownProcess !== 'gone' && !item.unknownReleasedAt) running.push(item);
      else if (!item.deliveredTurnId) notices.push(item);
      continue;
    }
    if (item.mode === 'write') {
      if (writeSettled(item) || item.deliveredTurnId) continue;
      // Resolve failed or conflicting apply attempts on the previous card. Even if queued, avoid blocking again in settled below.
      if (item.write && !item.deliveryCanceled && (item.mainApply?.state === 'failed' || item.mainApply?.state === 'conflict')) {
        parked.push(item);
        continue;
      }
      if (item.status === 'interrupted' || undelivered(item) || inFlight.has(item.id) || unconfirmed.has(item.id)) waiting.set(item.id, item);
      continue;
    }
    // Apply identical conditions to initial and correction deliveries.
    if (!deliveryPending(item)) continue;
    const onAuto = auto.has(item.id) || inFlight.has(item.id);
    if (item.status === 'interrupted') {
      // Delegations from requests marked interrupted on app restart also have unknown outcomes. Announce if flagged and missing a result.
      if (item.restartNotice === true && item.interruption === 'app-exit' && !item.result && !item.hasResult && !item.archived?.result) notices.push(item);
      // Queued or in-flight appended results awaiting confirmation still have a delivery route.
      else if (onAuto) waiting.set(item.id, item);
      // If present only in held delivery or unconfirmed follow-ups, announce without blocking because no automatic route remains.
      else if (listed.has(item.id) || unconfirmed.has(item.id)) parked.push(item);
      // Delivery (undelivered) skips legacy interruptions without markers. If also unqueued, announce without blocking or marking received.
      else notices.push(item);
      continue;
    }
    if (onAuto) waiting.set(item.id, item);
    else if (undelivered(item)) parked.push(item);
  }
  const settled = new Set([...notices, ...parked].map(item => item.id));
  for (const queued of queueOf(session) ?? []) for (const id of queued.delivery ?? []) {
    const entry = delegationOf(session, id);
    if (!entry || askedByPerson(entry) || settled.has(id) || writeSettled(entry) || !undelivered(entry)) continue;
    if (entry.mode === 'write' || autoQueued(queued)) waiting.set(id, entry);
  }
  return { running, waiting: [...waiting.values()], notices, parked };
}

const DECISION_NOTICE_TEXT = {
  ko: (id: string, task: string) => /* i18n-keep: AI instructions for the new conversation. English counterpart in en. */ `결정이 남은 위임(이전 대화의 위임 카드에서 적용 또는 버림): ${id} ${task}`,
  en: (id: string, task: string) => `Delegation awaiting a decision (apply or discard in the previous chat's delegation card): ${id} ${task}`,
};

/** Include both the actual blocking state and how to resolve it in tool refusals. */
export function restartBlockerDetails({ running, waiting }: RestartBlockers, language: InstructionLanguage): string {
  const R = engineText(ENGINE_TEXT.restartResults, language);
  const lines: string[] = [];
  for (const item of running) {
    lines.push(`${item.id} (${item.status}) ${item.status === 'unknown' ? R.checkProcess : R.waitForFinish}`);
  }
  for (const item of waiting) {
    const apply = item.mainApply?.state;
    const action = apply === 'scheduled' ? R.waitForApply : item.mode === 'write' ? R.checkWrite : R.waitForDelivery;
    lines.push(`${item.id} (${item.status}${apply ? ', apply=' + apply : ''}) ${action}`);
  }
  return lines.join('\n');
}

/** Notice prefix for the next instruction. Use eight-character IDs for notices and full IDs for parked items to allow record lookup. Empty if neither exists. */
export function restartNoticeLines(notices: Delegation[], parked: Delegation[], language: InstructionLanguage, phase: 'reserve' | 'start'): string {
  const R = engineText(ENGINE_TEXT.restartResults, language);
  const U = engineText(UNKNOWN_NOTICE_TEXT, language);
  const P = engineText(PARKED_NOTICE_TEXT, language);
  const D = engineText(DECISION_NOTICE_TEXT, language);
  const lines = notices.map(item => item.status === 'unknown' ? U(item.id.slice(0, 8), firstLine(item.task, 60), Boolean(item.result || item.hasResult || item.archived?.result))
    : R.interruptedNotice(item.id.slice(0, 8), firstLine(item.task, 60), Boolean(item.result || item.hasResult || item.archived?.result)));
  for (const item of parked) {
    // Write decisions may change after scheduling. Announce them once using the state immediately before execution.
    if (phase === 'reserve' && item.mode === 'write') continue;
    lines.push((item.mode === 'write' ? D : P)(item.id, firstLine(item.task, 60)));
  }
  return lines.length ? `${lines.join('\n')}\n\n` : '';
}

/**
 * Return a revised schedule with new notices prepended immediately before execution. Return undefined if none.
 * Skip known notice IDs and non-write parked entries whose full IDs already appear in the text. Never mark delivered or remove held entries.
 */
export function askWithFreshNotices(ask: RestartAsk, blockers: RestartBlockers, known: ReadonlySet<string>, language: InstructionLanguage): RestartAsk | undefined {
  const notices = blockers.notices.filter(item => !known.has(item.id));
  const parked = blockers.parked.filter(item => item.mode === 'write' || !ask.next.includes(item.id));
  return notices.length || parked.length ? { ...ask, next: `${restartNoticeLines(notices, parked, language, 'start')}${ask.next}` } : undefined;
}

/** Try saving the schedule with the revised instruction on the request. Return the error on failure or undefined on success. Leave the original conversation untouched. */
export function saveRestartAsk(save: (session: Session) => void, session: Session, turnId: string, ask: RestartAsk): { error: unknown } | undefined {
  const copy = copySession(session);
  setRestartAsk(copy.turns.find(item => item.id === turnId)!, structuredClone(ask));
  try { save(copy); return undefined; }
  catch (error) { return { error }; }
}

/**
 * IDs of announced delegations that still have only a notice. saveRestart records the announcing request on them and removes their delivery entries. Never resend or rerun.
 * If results were restored after scheduling and are now parked or waiting, keep their queue entries and leave them undelivered.
 */
export function currentRestartNotices(target: Session, noticed: string[]): string[] {
  const current = new Set(restartBlockersOf(target).notices.map(item => item.id));
  return [...new Set(noticed.filter(id => current.has(id)))];
}

/** Why the request's own record and what arrived since rule out its scheduled fresh start. */
export function restartSkipReason(session: Session, turn: Turn, ask: RestartAsk): string | undefined {
  if (turn.status !== 'completed') return '요청이 끝까지 완료되지 않아 새로 시작하지 않았어.';
  if (session.turns.at(-1)?.id !== turn.id) return '그사이 새 요청이 와서 새로 시작하지 않았어.';
  // If the request changed files after scheduling new work, skip restart to avoid repeating work already done. Use the file change event flag independently of progress log position.
  if (ask.kind === 'new_work' && ask.afterWork) return '새 일을 넘긴다고 예약한 뒤 이 요청에서 그 일을 해서 새로 시작하지 않았어.';
  if (turn.steers?.some(steer => restartUserInput(steer, ask.askedAt))
    || queueOf(session)?.some(item => restartUserInput(item))) return '부른 뒤 사용자 글이 와서 새로 시작하지 않았어.';
  const { running, waiting } = restartBlockersOf(session);
  return running.length || waiting.length ? '위임 결과를 아직 다 받지 않아 새로 시작하지 않았어.' : undefined;
}
