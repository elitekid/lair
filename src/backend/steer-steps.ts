import { randomUUID } from 'node:crypto';
import type { QueuedRequest, SentFrom, Session, Steer, Turn } from '../shared/contracts';
import { sameSentFrom } from './app-actions';
import { clearsOnSteer } from './delivery-queue';

/** One engine steering step. User steps carry the queue item they came from so a refusal puts the same item back. Delivery steps and app notices omit it. */
export interface SteerStep { session: Session; turn: Turn; id: string; text: string; delivery?: string[]; item?: QueuedRequest; seq: number }
/**
 * Per-turn steering chain. claim tracks the human source reserved for an unattributed turn and the number of steps still unrejected. It expires with the run.
 * started maps step IDs to engine write start times (delivery attempt at). Keep only in memory for the run.
 * refused holds queue items this channel can never take. retry is set when the engine turned a step down and may take it at its next event.
 */
export interface SteerChain { steps: SteerStep[]; agySteps?: SteerStep[]; working: boolean; seq: number; restored: Map<string, number>; started: Map<string, string>; refused: Set<string>; retry?: true; claim?: { from: SentFrom; live: number } }

export function newSteerChain(): SteerChain {
  return { steps: [], working: false, seq: 0, restored: new Map(), started: new Map(), refused: new Set() };
}

/** Whether the engine turned something down that it may take now. Clears the mark. */
export function takeRetry(chain: SteerChain | undefined): boolean {
  const retry = Boolean(chain?.retry);
  if (chain) delete chain.retry;
  return retry;
}

/** The channel opened again, so nothing counts as refused any more. */
export function reopenChain(chain: SteerChain | undefined): void {
  chain?.refused.clear();
  if (chain) delete chain.retry;
}

/** Let the turn report to the parent chat once it accepts text that asks for it. Delegation and child results leave the setting alone. */
export function clearQuiet(session: Session, turn: Turn, step: SteerStep): void {
  if (step.delivery || step.item?.noParentReport) return;
  if (step.item?.parentReport || clearsOnSteer(session, step.item?.sentFrom)) delete turn.noParentReport;
}

/** The steering record shown on the turn for a user step. */
export function steerOf(item: QueuedRequest, createdAt: string): Steer {
  return { id: item.id, text: item.text, createdAt, status: 'sending', ...(item.requestSource ? { requestSource: item.requestSource } : {}),
    ...(item.attachments?.length ? { attachments: item.attachments } : {}), ...(item.settingsTopic ? { settingsTopic: item.settingsTopic } : {}),
    ...(item.parentReport ? { parentReport: true as const } : {}), ...(item.execution ? { execution: structuredClone(item.execution) } : {}),
    ...(item.sentFrom ? { sentFrom: structuredClone(item.sentFrom) } : {}) };
}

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
  // A schedule handed to someone else's request is not its sender.
  if (from.via === 'local' && from.scheduled) return false;
  // Remote AI messages are ineligible. Accepting them would add the remote computer label above an earlier human message.
  if (from.via === 'remote' && from.ai) return false;
  return !claim || sameSentFrom(claim.from, from);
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
  if (!claim || !step.item?.sentFrom || !sameSentFrom(claim.from, step.item.sentFrom)) return;
  if (--claim.live <= 0) delete chain.claim;
}

/** Restore steering near the queue front in original send order, after earlier restorations for this turn and before later steps. Return the queue item ID. */
export function restoreSteer(next: Session, chain: SteerChain, step: SteerStep, createdAt: string): string {
  let item: QueuedRequest;
  if (step.delivery) {
    // Restore rejected delivery batches to pending. Remove matching IDs from held items created if the turn finished first.
    const back = new Set(step.delivery);
    next.queue = (next.queue ?? []).flatMap(entry => {
      const left = entry.delivery?.filter(delegationId => !back.has(delegationId));
      return !entry.delivery || left!.length ? [entry.delivery ? { ...entry, delivery: left } : entry] : [];
    });
    item = { id: randomUUID(), text: '', createdAt, state: 'pending', delivery: step.delivery };
  } else item = { ...structuredClone(step.item ?? { id: step.id, text: step.text }), createdAt, state: 'pending' };
  const queue = next.queue ?? [];
  let index = 0;
  while (index < queue.length && (chain.restored.get(queue[index]!.id) ?? Infinity) < step.seq) index++;
  chain.restored.set(item.id, step.seq);
  queue.splice(index, 0, item);
  next.queue = queue;
  return item.id;
}

/** Take the unsent steps off the chain. App notices stay on it, because only messages and results have a place in the queue. */
export function takeUnsent(chain: SteerChain): SteerStep[] {
  const steps = chain.steps.filter(step => step.item || step.delivery);
  chain.steps = chain.steps.filter(step => !step.item && !step.delivery);
  return steps;
}

/** Put steps the engine has not taken back in the queue in their send order. Return the queue item IDs. */
export function returnSteps(next: Session, turn: Turn, chain: SteerChain, steps: readonly SteerStep[]): string[] {
  const back = steps.map(step => {
    const createdAt = turn.steers?.find(item => item.id === step.id)?.createdAt ?? new Date().toISOString();
    releaseClaim(chain, step);
    return restoreSteer(next, chain, step, createdAt);
  });
  turn.steers = turn.steers?.filter(item => !steps.some(step => step.id === item.id));
  if (!turn.steers?.length) delete turn.steers;
  return back;
}
