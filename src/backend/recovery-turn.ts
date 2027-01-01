// Stateless calculations for automatic recovery after disconnects and continuation after limits.
// Build continuation specs, validate settings, identify schedules affected by changes, check eligibility, track chains and decide recovery actions.
import { ENGINE_IDS, type Activity, type EngineId, type PendingRecovery, type RecoveryEnd, type RecoveryKind, type RecoveryStep, type RecoverySettings, type RecoveryTarget, type Turn,
  type Session, type TurnRecovery } from '../shared/contracts';
import { copiedTurn, threadSlot } from '../logic/records';
import { RECOVERY_REBOOT_MS } from './recovery-postpone';
import { decisionAccountSwitch } from './process-decision-state';
import { recoveryInstruction } from '../shared/engine-text';
import { WireError, wire, wireKo } from '../shared/i18n/wire';
import { randomUUID } from 'node:crypto';
import type { RecoveryStart, TurnStartSpec } from './turn-start-types';

/**
 * For AI-origin continuations (resume, account or model failover, automatic or batch continuation), use the narrowed approval ceiling recorded when the stopped turn began.
 * Avoid sender lookup so deleting the sending subsession cannot revert to ask. Use the value before any card upgrade to full access, which applies only to the active turn. Omit for human requests.
 */
export function originApprovalOf(turn: Turn): Pick<TurnStartSpec, 'originApproval'> {
  const started = turn.approvals?.find(item => item.raisedToFull)?.raisedToFull?.from ?? turn.execution?.approval;
  return turn.sentFrom?.via === 'ai' && started ? { originApproval: started } : {};
}

/** Continuation constants for automatic resume intervals, maximum limit waits and failover caps. */
import { reproducedRequestSource } from './request-source';
import { setErrorI18n, setFailure, setFailureCause, setProgressI18n, setProgressText, setTurnError, setTurnStatus } from './turn-state';

const RECOVERY_RESUME_MINUTES = [5, 15, 45] as const;
const RECOVERY_WAIT_FAR_MS = 6 * 60 * 60_000;
const RECOVERY_HOP_LIMIT = 3;
export const RECOVERY_WORK_KINDS = new Set<Activity['kind']>(['command', 'file-change', 'tool', 'web-search', 'image', 'agent']);
/**
 * True when the engine stopped without work (no reply, changed files, tool actions or missing records) and the turn carried no delegation results.
 * Resend the original text and attachments instead of continuation instructions in this case. After an initial 529 rejection,
 * resuming the same engine session left the original request invisible to the model.
 */
export function recoveryIdle(turn: Turn): boolean {
  return !turn.reply.trim() && !turn.changes?.length && !turn.activityDropped && !turn.delivery
    && !(turn.activity ?? []).some(item => RECOVERY_WORK_KINDS.has(item.kind));
}
/** Try switching to credits only once per account in a chain. */
export const recoveryCreditKey = (engine: EngineId, account?: string): string => `credit/${engine}/${account ?? ''}`;
export const recoveryKey = (engine: EngineId, model: string, account?: string): string => `${engine}/${model}/${account ?? ''}`;

/** Spec passed to startTurn for continuation. Use fixed instructions per reason or the original text and attachments if the engine never received the request. */
export function recoveryTurnSpec(turn: Turn, start: Pick<RecoveryStart, 'chain' | 'to' | 'pendingId' | 'select' | 'effort' | 'redeliver'>): TurnStartSpec {
  const reuse = turn.dispatch === 'pending' || (turn.failureCause !== 'backend-exit' && recoveryIdle(turn));
  const language = turn.answerLanguage?.code ?? 'ko';
  const kind = start.chain.kind;
  const reason = kind === 'resume' ? (turn.failure === 'usage-limit' ? 'limit' : 'server') : kind === 'limit-wait' ? 'limit' : kind === 'overload' ? 'overload' : 'moved';
  const sameModelSwitch = kind === 'fallback' && start.to.engine === turn.execution?.engine && start.to.model === turn.execution.model;
  const kept = start.effort ?? (sameModelSwitch || kind === 'resume' || kind === 'limit-wait' ? turn.execution?.effort ?? undefined : undefined);
  const id = randomUUID();
  return { id, text: reuse ? turn.prompt : recoveryInstruction(reason, language, turn.prompt),
    attachments: reuse ? structuredClone(turn.attachments ?? []) : [],
    ...reproducedRequestSource(turn, { id, copyMessage: true, copyResults: false, attachmentId: reuse ? id => id : undefined }),
    // Inherit the stopped turn's origin unchanged.
    ...(turn.sentFrom ? { sentFrom: structuredClone(turn.sentFrom) } : {}),
    ...originApprovalOf(turn),
    // Preserve per-turn execution target provenance. Keep prior effort only when resuming the same target. Recompute effort for a different recovery target.
    ...(turn.execution?.requestScoped ? { execution: { ...start.to, ...(kept ? { effort: kept } : {}) } } : {}),
    ...(turn.noParentReport ? { noParentReport: true as const } : {}),
    recovery: { ...start, ...(sameModelSwitch ? { effort: kept, speed: turn.execution?.speed } : {}),
      turnId: turn.id, ...(turn.answerLanguage ? { answerLanguage: turn.answerLanguage } : {}) } };
}

/** Validate stop recovery settings and return normalized failover order entries. */
export function recoverySettingsOrder(value: RecoverySettings): RecoveryStep[] {
  if (!value || typeof value.autoResume !== 'boolean' || typeof value.overloadFallback !== 'boolean' || !['stop', 'wait', 'fallback'].includes(value.onLimit)
    || !Array.isArray(value.order) || value.order.length > 3) throw new WireError(wire('wireWork.recovery.settingsCheck'), '멈췄을 때 설정을 확인해 줘.');
  const order: RecoveryStep[] = value.order.map(step => {
    if (!step || !ENGINE_IDS.includes(step.engine) || typeof step.model !== 'string' || !step.model.trim()
      || (step.account !== undefined && (typeof step.account !== 'string' || !step.account))) throw new WireError(wire('wireWork.recovery.orderLineCheck'), '넘길 순서의 줄을 확인해 줘.');
    return { engine: step.engine, model: step.model, ...(step.account !== undefined ? { account: step.account } : {}) };
  });
  return order;
}

/** Schedule types whose required settings disappeared after a change. */
export function staleRecoveryKinds(before: RecoverySettings, after: RecoverySettings): Set<RecoveryKind> {
  const stale = new Set<RecoveryKind>();
  if (before.autoResume && !after.autoResume) stale.add('resume');
  if (before.chatAccountSwitch !== after.chatAccountSwitch) stale.add('fallback');
  if (before.onLimit !== after.onLimit) { stale.add('limit-wait'); stale.add('fallback'); }
  if (JSON.stringify(before.order) !== JSON.stringify(after.order)) { stale.add('fallback'); stale.add('overload'); }
  if (before.overloadFallback && !after.overloadFallback) stale.add('overload');
  return stale;
}

/** Do current settings still permit this schedule type? */
export function recoveryAllowed(pending: PendingRecovery, settings: RecoverySettings): boolean {
  // Recheck even legacy scheduled limit failovers against current settings immediately before execution. For same-engine account switching,
  // read the global decisionAccountSwitch populated by replaceDecisionSettings instead of settings.
  const { kind, target: to } = pending;
  const from = pending.next.from;
  if (kind === 'fallback' && from && to && from.engine === to.engine && from.account !== to.account
    && !decisionAccountSwitch) return false;
  return kind === 'resume' ? settings.autoResume : kind === 'limit-wait' ? settings.onLimit === 'wait'
    : kind === 'fallback' ? settings.onLimit === 'fallback' : kind === 'overload' ? settings.overloadFallback : true;
}

/** Inherit chain history from the stopped turn, initially zero with its engine and account. slotOf identifies the engine session slot used. */
export function recoveryChainOf(turn: Turn, slotOf: (turn: Turn) => string): TurnRecovery {
  const exec = turn.execution!;
  const prev = turn.recovery;
  const accounts = { ...(prev?.accounts ?? {}) };
  if (accounts[exec.engine] === undefined) accounts[exec.engine] = exec.account?.id ?? null;
  // Carry the slot of any turn containing delegation results through the rest of the chain.
  const deliverySlot = prev?.deliverySlot ?? (turn.delivery ? slotOf(turn) : undefined);
  return { kind: prev?.kind ?? 'resume', origin: prev?.origin ?? turn.id, resumes: prev?.resumes ?? 0, waits: prev?.waits ?? 0, hops: prev?.hops ?? 0,
    overload: prev?.overload ?? 0, visited: [...new Set([...(prev?.visited ?? []), recoveryKey(exec.engine, exec.model, exec.account?.id)])], accounts,
    ...(deliverySlot ? { deliverySlot } : {}) };
}

/** Minimal service dependencies for recovery decisions. */
export interface RecoveryDecideDeps {
  /** First usable entry in order, or reason none is available. */
  step(chain: TurnRecovery, canContinue: (target: RecoveryTarget) => boolean): { target: RecoveryTarget } | { end: 'order-empty' | 'order-end' };
  /** Reason continuation cannot use the destination. */
  block(target: RecoveryTarget, chain: TurnRecovery): RecoveryEnd | undefined;
  /** Time in milliseconds when the engine account limit clears, or undefined if unknown. */
  resetAt(engine: EngineId, account: string | undefined): Promise<number | undefined>;
}

function recoveryFactory(turn: Turn, chain: TurnRecovery, from: RecoveryTarget, now: number) {
  return (kind: RecoveryKind, dueAt: number, patch: Partial<TurnRecovery>, target?: RecoveryTarget): PendingRecovery => ({ id: randomUUID(), turnId: turn.id, kind,
    dueAt: new Date(dueAt).toISOString(), at: new Date(now).toISOString(), next: { ...chain, ...patch, kind, from, to: target ?? from }, ...(target ? { target } : {}) });
}

/** When only the runner changes within the app, schedule continuation only for sessions whose engine received this turn. */
export function recoverBackendTurn(session: Session, turn: Turn): boolean {
  const exec = turn.execution;
  if (!exec || turn.status !== 'running' || turn.dispatch !== 'sent' || turn.persistenceError || copiedTurn(turn)
    || session.temporary || session.recovery || session.turns.at(-1) !== turn) return false;
  const slot = threadSlot(exec.engine, exec.account?.id);
  const binding = session.engineThreads?.[slot];
  if (!binding?.threadId || binding.lastTurnId !== turn.id) return false;
  // sent and bindings are also saved just before sending. Require evidence the engine actually responded to this turn.
  if (!turn.engineTurnId && !turn.engineEndId && !turn.reply.trim()
    && !turn.activity?.some(item => RECOVERY_WORK_KINDS.has(item.kind))) return false;
  const chain = recoveryChainOf(turn, () => slot);
  if (chain.resumes >= RECOVERY_RESUME_MINUTES.length || (chain.deliverySlot && chain.deliverySlot !== slot)) return false;
  const now = Date.now();
  const make = recoveryFactory(turn, chain, { engine: exec.engine, model: exec.model, ...(exec.account ? { account: exec.account.id } : {}) }, now);
  session.recovery = make('resume', now + RECOVERY_REBOOT_MS, { resumes: chain.resumes + 1 });
  setTurnStatus(turn, 'failed');
  setFailure(turn, 'retry-later');
  setFailureCause(turn, 'backend-exit');
  const progressI18n = wire('wireWork.progress.interrupted');
  setProgressI18n(turn, progressI18n);
  setProgressText(turn, wireKo(progressI18n));
  const errorI18n = wire('wireWork.exit.backend');
  setErrorI18n(turn, errorI18n);
  setTurnError(turn, wireKo(errorI18n));
  return true;
}

/** Choose a recovery action. Return pending for scheduling or end with the reason it cannot proceed. */
export async function decideRecovery(turn: Turn, settings: RecoverySettings, chain: TurnRecovery, from: RecoveryTarget, deps: RecoveryDecideDeps): Promise<{ pending?: PendingRecovery; end?: RecoveryEnd }> {
  const now = Date.now();
  const make = recoveryFactory(turn, chain, from, now);
  const moved = (target: RecoveryTarget): Partial<TurnRecovery> => ({ visited: [...chain.visited, recoveryKey(target.engine, target.model, target.account),
      ...(target.credit ? [recoveryCreditKey(target.engine, target.account)] : [])],
    accounts: { ...chain.accounts, [target.engine]: target.account ?? null } });
  if (turn.failure === 'retry-later') {
    let wanted: RecoveryEnd | undefined;
    if (turn.failureCause === 'overloaded' && settings.overloadFallback) {
      if (chain.overload === 0) {
        const pick = deps.step(chain, () => true);
        if ('target' in pick) {
          wanted = deps.block(pick.target, chain);
          if (!wanted) return { pending: make('overload', now, { overload: chain.overload + 1, ...moved(pick.target) }, pick.target) };
        } else wanted = pick.end;
      } else wanted = 'order-end';
    }
    // Fall back to ordinary automatic resume if overload failover is unavailable.
    if (!settings.autoResume) return { end: wanted };
    if (chain.resumes >= RECOVERY_RESUME_MINUTES.length) return { end: 'resume-cap' };
    const blocked = deps.block(from, chain);
    if (blocked) return { end: blocked };
    const delay = RECOVERY_RESUME_MINUTES[chain.resumes] * 60_000 * (1 + Math.random() * 0.2);
    return { pending: make('resume', now + delay, { resumes: chain.resumes + 1 }) };
  }
  if (turn.failure === 'usage-limit' && settings.onLimit === 'wait') {
    if (chain.waits >= 1) return { end: 'wait-used' };
    const reset = await deps.resetAt(from.engine, from.account);
    if (reset === undefined) return { end: 'reset-unknown' };
    if (reset - Date.now() > RECOVERY_WAIT_FAR_MS) return { end: 'reset-far' };
    const blocked = deps.block(from, chain);
    if (blocked) return { end: blocked };
    return { pending: make('limit-wait', reset + 2 * 60_000 + Math.random() * 3 * 60_000, { waits: chain.waits + 1 }) };
  }
  if (turn.failure === 'usage-limit' && settings.onLimit === 'fallback') {
    if (chain.hops >= RECOVERY_HOP_LIMIT) return { end: 'order-end' };
    let firstBlock: RecoveryEnd | undefined;
    const pick = deps.step(chain, target => {
      const blocked = deps.block(target, chain);
      firstBlock ??= blocked;
      return !blocked;
    });
    if (!('target' in pick)) return { end: firstBlock ?? pick.end };
    return { pending: make('fallback', now, { hops: chain.hops + 1, ...moved(pick.target) }, pick.target) };
  }
  return {};
}
