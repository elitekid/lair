import type { AnsweredFrom, AnswerOriginMark, Approval } from '../shared/approval';
import type { SentFrom, Turn } from '../shared/contracts';
import { adoptableOrigin, type SteerChain } from './steer-steps';
import { BY_MAX } from './inputs/common';
import { identifier } from './requests/common';
import { setAnsweredAi, setAnsweredBy, setAnsweredDevice, setAnsweredFrom, setSentFrom } from './turn-state';

/** Record where an approval or question was answered. Only accept gateway-supplied names, device IDs and source codes. */
export function stampAnswered(target: Approval, request: { by?: string; byDevice?: string; byFrom?: AnsweredFrom; byAi?: Approval['answeredAi'] }): void {
  if (typeof request.by === 'string' && request.by.trim()) setAnsweredBy(target, request.by.trim().slice(0, BY_MAX).replace(/[\uD800-\uDBFF]$/, ''));
  if (typeof request.byDevice === 'string' && identifier.test(request.byDevice)) setAnsweredDevice(target, request.byDevice);
  if (request.byFrom === 'local' || request.byFrom === 'device') setAnsweredFrom(target, request.byFrom);
  if (request.byAi) setAnsweredAi(target, { sessionId: request.byAi.sessionId, turnId: request.byAi.turnId });
}

/**
 * For app actions sent via 'ai', attach the answering chat and request to the request. Return human replies unchanged.
 * Only the main process sets the envelope sender, so UI and remote clients cannot forge it.
 */
export function withAiAnswerer<T extends object>(request: T, sentFrom: SentFrom | undefined): T & { byAi?: Approval['answeredAi'] } {
  return sentFrom?.via === 'ai' ? { ...request, byAi: { sessionId: sentFrom.sessionId, turnId: sentFrom.turnId } } : request;
}

/**
 * When a human answers a question on a turn started by a delegation result without a source, store and return the gateway source (from) on target.
 * Check the captured live turn and its run's claim. Return undefined if unaccepted, missing a source or unable to record it.
 */
export function adoptAnswerOrigin(target: Turn, live: Turn, accepted: boolean, from: SentFrom | undefined, claim: SteerChain['claim']): SentFrom | undefined {
  if (!accepted || !from || !adoptableOrigin(live, claim, from)) return undefined;
  setSentFrom(target, structuredClone(from));
  return from;
}

/** Mark only the first successfully saved answer that supplies a source. The gateway consumes and removes the marker. */
export function markOriginAdopted<T extends object>(result: T): T & AnswerOriginMark {
  return Object.assign(result, { originAdopted: true as const });
}
