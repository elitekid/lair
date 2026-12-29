import { randomUUID } from 'node:crypto';
import type { QueuedRequest, SentFrom, Session, Steer, Turn } from '../shared/contracts';
import { sameSentFrom } from './sent-from';
import { clearsOnSteer } from './delivery-queue';
import { applySteerQueue, publishQueueClone } from './queue-state';
import { applySteerFields, steerInput, steerTurnOrder, type SteerChanges, type SteerCommit, type SteerInput, type StepFacts } from './store-steer';
import { order } from './store-settlement';
import { cancelAskForSteer } from './restart-tool';
import { applySteerAttempts } from './delegation-state';
import { attemptExtra, deliveryPending } from './run-record';
import type { SteerOutcome } from './engine-contract';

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

/** Only project the result of shared restart policy. No live ask is touched. */
export function restartFact(turn: Turn, steer: Steer): string {
  if (!turn.restartAsk) return '';
  const probe = { restartAsk: { ...turn.restartAsk } } as Turn;
  cancelAskForSteer(probe, steer);
  return probe.restartAsk?.state !== turn.restartAsk.state ? JSON.stringify(probe.restartAsk) : '';
}

export function attemptFacts(session: Session, input: SteerInput, applyOnly: ReadonlySet<string>): void {
  if (!input.ids.length) return;
  const ids = new Set(input.ids);
  session.delegations?.forEach((item, index) => {
    if (ids.has(item.id)) input.attempts.push({
      index, extra: attemptExtra(item, applyOnly) ?? '', pending: deliveryPending(item),
      prior: (item.delivery?.attempts ?? []).map(attempt => JSON.stringify(attempt)), order: order(item),
    });
  });
}

export function queueFacts(session: Session, chain?: SteerChain) {
  return (session.queue ?? []).map(item => ({
    seq: chain?.restored.get(item.id) ?? -1, delivery: !!item.delivery, ids: item.delivery ?? [],
  }));
}

export function returnFacts(input: SteerInput, session: Session, turn: Turn, chain: SteerChain,
  steps: SteerStep[], agy: SteerStep[] = []): void {
  input.claim = chain.claim?.live ?? 0;
  input.queue = queueFacts(session, chain);
  const records = new Map<string, Steer>();
  for (const steer of turn.steers ?? []) if (!records.has(steer.id)) records.set(steer.id, steer);
  const project = (step: SteerStep, retained: boolean): StepFacts => {
    const record = records.get(step.id);
    const from = step.item?.sentFrom;
    return {
      id: step.id, seq: step.seq, item: !!step.item, order: order(step.item ?? {}),
      original: step.delivery ? {} : step.item ?? { id: step.id, text: step.text }, body: '',
      delivery: !!step.delivery, ids: step.delivery ?? [], fresh: step.delivery ? randomUUID() : '',
      matches: !!(chain.claim && from && sameSentFrom(chain.claim.from, from)), agy: retained,
      cancelled: !!record?.cancelled, status: record?.status ?? '', created: record?.createdAt ?? '',
    };
  };
  input.steps = [...agy.map(step => project(step, true)), ...steps.map(step => project(step, false))];
}

export function publishRestored(chain: SteerChain, changes: SteerChanges): void {
  for (const { id, seq } of changes.restored) chain.restored.set(id, seq);
  if (chain.claim) {
    if (changes.claim) chain.claim.live = changes.claim;
    else delete chain.claim;
  }
}

export function dropSteers(turn: Turn | undefined, ids: string[]): void {
  if (!turn?.steers || !ids.length) return;
  const removed = new Set(ids);
  turn.steers = turn.steers.filter(item => !removed.has(item.id));
  if (!turn.steers.length) delete turn.steers;
}

/** Keep the active chain in JS. The decision includes what to retain on a
 * failed save, including the identity and ordering of the unsent steps. */
export function finishSteer(commit: SteerCommit, session: Session, turn: Turn, chain: SteerChain, step: SteerStep,
  outcome: SteerOutcome | undefined, started: string | undefined, active: boolean, current: boolean,
  applyOnly: ReadonlySet<string>, noteRefs: () => void, failed: (error: unknown) => void) {
  const input = steerInput('reply', session, turn, step.id);
  const steer = turn.steers?.[input.index];
  input.outcome = outcome?.kind ?? '';
  if (!steer) return;
  // A late acceptance can still supply references and an origin.
  const mode = input.status === 'sending' || input.outcome === 'accepted' ? 'full' : 'none';
  input.unsent = outcome?.kind === 'rejected' && outcome.sent === false;
  input.active = active;
  input.current = current;
  input.claim = chain.claim?.live ?? 0;
  input.delivery = !!step.delivery;
  input.ids = step.delivery ?? [];
  input.at = started ?? '';
  if (outcome?.kind === 'accepted') {
    noteRefs();
    const from = step.item?.sentFrom;
    input.adopt = adoptableOrigin(turn, chain.claim, from) ? JSON.stringify(from) : '';
    input.quiet = !!step.item?.noParentReport;
    input.parent = !!step.item?.parentReport;
    input.clears = clearsOnSteer(session, from);
    input.restart = restartFact(turn, steer);
    // noteRefs may have appended activity after the old final property.
    input.turnOrder = steerTurnOrder(turn);
  } else if (mode === 'full') {
    attemptFacts(session, input, applyOnly);
    if (outcome) returnFacts(input, session, turn, chain, [step, ...chain.steps]);
  }
  let behind: SteerStep[] = [];
  const { changes, error } = commit(session, input, mode, result => {
    applySteerFields(turn, result.early);
    applySteerAttempts(session, result.records);
    if (result.retry) chain.retry = true;
    if (result.refused) chain.refused.add(result.refused);
    if (result.behind.length) {
      const indices = new Set(result.behind);
      behind = result.behind.map(index => chain.steps[index]);
      chain.steps = chain.steps.filter((_, index) => !indices.has(index));
    }
    publishRestored(chain, result);
  });
  if (error !== undefined) {
    failed(error);
    chain.steps.unshift(...behind);
    applySteerFields(steer, changes.failed);
    return { notify: !!changes.failed.length, after: false };
  }
  if (!changes.changed) return;
  applySteerFields(turn, changes.turn);
  turn.steers = structuredClone(turn.steers);
  applySteerFields(turn.steers![input.index], changes.steer);
  dropSteers(turn, changes.dropIds);
  if (changes.replaceQueue) applySteerQueue(session, changes.queue, input.steps);
  publishQueueClone(session, session);
  return { notify: changes.notify, after: changes.after };
}
