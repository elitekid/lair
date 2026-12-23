import { randomUUID } from 'node:crypto';
import type { ApprovalMode, Attachment, QueuedRequest, SentFrom, Session, Turn } from '../shared/contracts';
import type { BudgetRef } from '../shared/request-budget';
import type { StartChoice } from '../shared/start-choice';
import { narrowerApproval, sameSentFrom } from './app-actions';

/** One engine steering step. User steps carry sentFrom and the acceptance-time budget for requeuing. Delivery steps omit them. */
export interface SteerStep { session: Session; turn: Turn; id: string; text: string; delivery?: string[]; attachments?: Attachment[]; receiptRefs?: Array<{ hostId: string; requestId: string }>; seq: number; sentFrom?: SentFrom; budget?: BudgetRef; aiWritten?: true; startChoice?: StartChoice }
/**
 * Per-turn steering chain. claim tracks the human source reserved for an unattributed turn and the number of steps still unrejected. It expires with the run.
 * started maps step IDs to engine write start times (delivery attempt at). Keep only in memory for the run.
 */
export interface SteerChain { steps: SteerStep[]; agySteps?: SteerStep[]; working: boolean; seq: number; restored: Map<string, number>; started: Map<string, string>; claim?: { from: SentFrom; live: number } }

/** agy separates acceptance from model invocation. Preserve original budget and order for restoration if cancellation is confirmed before execution ends. */
export function enqueueSteer(chain: SteerChain, step: SteerStep): void {
  chain.steps.push(step);
  if (step.turn.execution?.engine === 'agy') (chain.agySteps ??= []).push(step);
}

/** Call immediately before writing to the engine. Record the start time on the chain and return it. */
export function markSteerStart(chain: SteerChain, id: string): string {
  const at = new Date().toISOString();
  chain.started.set(id, at);
  return at;
}

/** Claim an unattributed turn only for local or remote humans when the existing claim is absent or matches. */
export function adoptableOrigin(turn: Turn | undefined, claim: SteerChain['claim'], from: SentFrom | undefined): boolean {
  if (!turn || turn.sentFrom || !from) return false;
  if (from.via !== 'local' && from.via !== 'remote') return false;
  // Remote AI messages are ineligible. Accepting them would add the remote computer label above an earlier human message.
  if (from.via === 'remote' && from.ai) return false;
  return !claim || sameSentFrom(claim.from, from);
}

/**
 * Allow matching sources or eligible human messages on unattributed turns. AI-started turns also accept human input from the device that started the chain
 * and the originating session's first instruction in a new chain with the same budget. Reject messages with narrower approval than the turn.
 */
export function steerableOrigin(turn: Turn | undefined, claim: SteerChain['claim'], from: SentFrom | undefined, approvalOf: () => ApprovalMode, budgetOf: () => BudgetRef | undefined): boolean {
  if (sameSentFrom(turn?.sentFrom, from) || adoptableOrigin(turn, claim, from)) return true;
  const origin = turn?.sentFrom;
  if (!turn || origin?.via !== 'ai' || !from) return false;
  if (from.via === 'ai') {
    if (from.sessionId !== origin.sessionId || from.chainCount !== 1 || !sameSentFrom(from.root, origin.root)) return false;
    const budget = budgetOf();
    if (budget?.sessionId !== turn.budget?.sessionId || budget?.budgetId !== turn.budget?.budgetId) return false;
  } else if (!sameSentFrom(from, origin.root)) return false;
  const turnApproval = turn.execution?.approval ?? 'ask';
  return narrowerApproval(approvalOf(), turnApproval) === turnApproval;
}

/** Claim the source or increment its count when adding a human step to an unattributed turn. */
export function claimOrigin(chain: SteerChain, turn: Turn, from: SentFrom | undefined): void {
  if (!from || !adoptableOrigin(turn, chain.claim, from)) return;
  if (chain.claim) chain.claim.live++;
  else chain.claim = { from: structuredClone(from), live: 1 };
}

/** On rejection or rollback decrement matching claims and release at zero. */
export function releaseClaim(chain: SteerChain, step: SteerStep): void {
  const claim = chain.claim;
  if (!claim || !step.sentFrom || !sameSentFrom(claim.from, step.sentFrom)) return;
  if (--claim.live <= 0) delete chain.claim;
}

/** Restore steering near the queue front in original send order, after earlier restorations for this turn and before later steps. Retain user sources. */
export function restoreSteer(next: Session, chain: SteerChain, step: SteerStep, createdAt: string): void {
  let item: QueuedRequest;
  if (step.delivery) {
    // Restore rejected delivery batches to pending. Remove matching IDs from held items created if the turn finished first.
    const back = new Set(step.delivery);
    next.queue = (next.queue ?? []).flatMap(entry => {
      const left = entry.delivery?.filter(delegationId => !back.has(delegationId));
      return !entry.delivery || left!.length ? [entry.delivery ? { ...entry, delivery: left } : entry] : [];
    });
    item = { id: randomUUID(), text: '', createdAt, state: 'pending', delivery: step.delivery };
  } else item = { requestSource: step.turn.steers?.find(steer => steer.id === step.id)?.requestSource, id: step.id, text: step.text, createdAt, state: 'pending', ...(step.attachments?.length ? { attachments: step.attachments } : {}),
    ...(step.sentFrom ? { sentFrom: structuredClone(step.sentFrom) } : {}), ...(step.budget ? { budget: { ...step.budget } } : {}),
    ...(step.aiWritten ? { aiWritten: true as const } : {}), ...(step.startChoice ? { startChoice: structuredClone(step.startChoice) } : {}) };
  const queue = next.queue ?? [];
  let index = 0;
  while (index < queue.length && (chain.restored.get(queue[index]!.id) ?? Infinity) < step.seq) index++;
  chain.restored.set(item.id, step.seq);
  queue.splice(index, 0, item);
  next.queue = queue;
}
