import { randomUUID } from 'node:crypto';
import type { TurnStartSpec } from './turn-start-types';
import type { BranchFirst, SentFrom, Session, Turn } from '../shared/contracts';
import { REQUEST_TITLE_MAX, type RequestSource, type RequestSourceFields } from '../shared/request-source';
import { redactProviderKeys } from './provider-accounts';
import { storeNative } from './store-native';
import { applySteerFields } from './store-steer';
import { queueOf } from './live-copies';

export function requestTitle(text: string): string {
  return redactProviderKeys(text.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, REQUEST_TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

export function incomingRequestSource(session: Pick<Session, 'parent'>, from: SentFrom | undefined,
  text: string, title?: string, scheduled?: RequestSource, spoken?: true): RequestSourceFields {
  if (scheduled) return { requestSource: { message: scheduled } };
  if (from?.via !== 'ai' && !(from?.via === 'remote' && from.ai)) return spoken ? { requestSource: { spoken } } : {};
  const summary = requestTitle(title ?? '') || requestTitle(text.trim().split(/(?<=[.!?])\s|(?<=[。！？])/, 1)[0] ?? '');
  if (from?.via === 'ai') return { requestSource: { message: {
    kind: session.parent?.sessionId === from.sessionId ? 'parent' : 'session',
    id: from.sessionId, sessionId: from.sessionId, senderTitle: from.sessionTitle, title: summary,
  } } };
  if (from?.via === 'remote' && from.ai) return { requestSource: { message: {
    kind: 'session', id: from.ai.sessionId ?? from.deviceId, senderTitle: [from.deviceName || from.deviceId, from.ai.sessionTitle].filter(Boolean).join(' · '), title: summary,
  } } };
  return {};
}

export function reproducedRequestSource(turn: Pick<Turn, 'id' | 'requestSource' | 'merged'>,
  options: { id: string; copyMessage: boolean; copyResults: boolean; attachmentId?: (id: string) => string | undefined }): RequestSourceFields & Pick<Turn, 'merged'> {
  const message = options.copyMessage ? turn.requestSource?.message : undefined;
  const result = options.copyResults ? turn.requestSource?.result : undefined;
  const merged = options.copyMessage && turn.merged?.some(part => part.requestSource?.message)
    ? turn.merged.map(({ attachmentIds, ...part }) => {
      const files = attachmentIds?.map(id => options.attachmentId?.(id)).filter((id): id is string => id !== undefined);
      return { ...part, id: part.id === turn.id ? options.id : randomUUID(), ...(files?.length ? { attachmentIds: files } : {}) };
    }) : undefined;
  return { ...(message || result ? { requestSource: { message, result } } : {}), ...(merged ? { merged } : {}) };
}

export function queuedDeliveriesForStart(session: Pick<Session, 'queue'>, spec: TurnStartSpec) {
  // New turns in idle sessions carry pending results. Recovery and history approvals retain their existing delivery policies.
  return spec.fromQueue || spec.recovery?.redeliver || spec.originApproval ? []
    : (queueOf(session) ?? []).filter(item => item.state === 'pending' && item.delivery && !item.text && !item.attachments?.length);
}

export function clearBranchSource(first: BranchFirst | undefined, carried: boolean): void {
  if (!first) return;
  applySteerFields(first, storeNative<{ wtSourceFields(carried: boolean): { name: string; value: string }[] }>().wtSourceFields(carried));
}

export function applyTurnDelivery(session: Session, turn: Turn, spec: TurnStartSpec,
  delivery: { included: string[]; text: string; childIds: string[]; sources: RequestSource[] }): boolean {
  // Initial branch turns and account recovery reproduce prior deliveries.
  const first = session.branch?.first?.id === spec.id ? session.branch.first : undefined;
  // For the first alternative reply or comparison request, copy the initially read excerpt unchanged without rereading the source session.
  if (first?.chatRefs?.length && (session.branch!.kind === 'regenerate' || session.branch!.kind === 'compare')) turn.chatRefs = structuredClone(first.chatRefs);
  const carried = first?.delivery;
  if (first?.requestSource) turn.requestSource = structuredClone(first.requestSource);
  const merged = first?.merged ?? spec.merged;
  if (merged) turn.merged = structuredClone(merged);
  if (carried || spec.recovery?.redeliver) {
    turn.delivery = structuredClone(carried ?? spec.recovery!.redeliver);
    if (!carried && spec.recovery?.redeliver) {
      const ids = new Set(spec.recovery.redeliver.delegationIds);
      const start = session.turns.findIndex(previous => previous.id === spec.recovery!.chain.origin);
      const sources: RequestSource[] = [];
      for (const previous of start < 0 ? session.turns.slice(-1) : session.turns.slice(start)) {
        for (const source of previous.requestSource?.result ?? []) {
          if (ids.delete(source.id)) sources.push(source);
        }
      }
      if (sources.length) turn.requestSource = { ...turn.requestSource, result: sources };
    }
  } else if (delivery.included.length) {
    turn.delivery = { delegationIds: delivery.included, chars: delivery.text.length, text: delivery.text,
      ...(delivery.childIds.length ? { childIds: delivery.childIds } : {}) };
    turn.requestSource = { ...turn.requestSource, result: delivery.sources };
  }
  return Boolean(carried);
}
