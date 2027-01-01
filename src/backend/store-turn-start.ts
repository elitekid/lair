import { randomUUID } from 'node:crypto';
import type { QueuedRequest, Session, Turn } from '../shared/contracts';
import { wire } from '../shared/i18n/wire';
import { applyDeliveryChanges, removePendingRecovery, replaceOrDeleteQueue } from './queue-state';
import { queueOf, recoveryOf } from './live-copies';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { deliveryRows } from './store-queue-flow';
import { order, turnRow } from './store-settlement';
import { applySteerFields } from './store-steer';
import type { TurnStartSpec } from './turn-start-types';
import { setRecoveryEnd } from './turn-state';

export interface TurnAdmission {
  spec: TurnStartSpec;
  turn: Turn;
  receiptRefs: NonNullable<TurnStartSpec['receiptRefs']>;
  queuedDeliveries: QueuedRequest[];
  delivery: { included: string[]; deferred: string[] };
  carried: boolean;
  unsent: number[];
  candidate: string;
  legacy: string;
  failed: string;
}

type Fields = { name: string; value: string }[];
export interface TurnChanges {
  append: boolean; fields: Fields; first: Fields; relocations: { index: number; fields: Fields }[];
  recoveryEnd: 'cancelled' | ''; from: number[]; edits: { index: number; fields: Fields }[]; additions: string[];
  filterFiles: boolean; pending: number[]; title: string;
  receipts: { hostId: string; requestId: string; state: 'accepted'; executionId: string; rebind: boolean }[];
}

function json(value: unknown): string { return JSON.stringify(value) ?? ''; }

export function turnStartInput(session: Session, command: TurnAdmission, blocked: boolean, temporary: boolean) {
  const { spec, turn, delivery, queuedDeliveries } = command;
  const recovery = recoveryOf(session);
  const taken = new Set(queuedDeliveries.map(item => item.id));
  const ids = new Set(taken.size ? (queueOf(session) ?? []).flatMap(item => taken.has(item.id) ? item.delivery ?? [] : []) : []);
  const results = deliveryRows(session, ids);
  const execution = turn.execution!;
  const sent = temporary || blocked ? '' : json(spec.text);
  return {
    session: session.id, turn: turn.id, now: turn.createdAt, count: session.turns.length,
    blocked, temporary, removed: false, archived: false, revision: '', sent,
    continuing: !!spec.recovery, previous: json(session.turns.at(-1)?.id), expected: json(spec.recovery?.turnId),
    reservation: json(recovery?.id), required: json(spec.recovery?.pendingId),
    recovery: !!recovery, stale: recovery?.turnId ?? '', origin: json(recovery?.next.origin),
    legacy: command.legacy, failed: json(command.failed), failedI18n: json(wire('wireWork.held.previousFailed')),
    select: !!spec.recovery?.select, engine: json(execution.engine), model: json(execution.model),
    account: json(execution.account?.id), effort: spec.recovery?.effort ?? '',
    branch: !!session.branch, first: json(session.branch?.first?.id), carried: command.carried, refs: !!turn.chatRefs,
    relocated: !!turn.relocated, unsent: command.unsent,
    locations: turn.relocated ? (session.relocations ?? []).map(item => ({ keys: order(item) })) : [],
    custom: !!session.customTitle, transient: !!session.temporary, scheduled: !!session.scheduled,
    candidate: sent && command.candidate === spec.text ? '' : json(command.candidate),
    queued: !!spec.fromQueue, batch: spec.fromQueue?.map(item => item.id) ?? [],
    taken: [...taken], included: delivery.included, deferred: delivery.deferred,
    fresh: spec.fromQueue && delivery.deferred.length ? randomUUID() : '',
    pending: spec.fromQueue ? [] : (session.pendingAttachments ?? []).map(file => file.id),
    files: spec.fromQueue ? [] : spec.attachments.map(file => file.id),
    turns: ids.size ? session.turns.filter(item => item.steers?.length).map(turnRow) : [],
    queue: (queueOf(session) ?? []).map(item => ({
      id: item.id, state: item.state, heldFor: recovery ? json(item.heldFor) : '',
      key: recovery ? item.heldReasonI18n?.key ?? '' : '', reason: recovery && !item.heldReasonI18n ? item.heldReason ?? '' : '',
      results: taken.has(item.id) ? results(item) : [], order: recovery ? order(item) : [],
    })),
    receipts: command.receiptRefs.map(ref => ({ ...ref, at: '' })),
    headOrder: [] as string[],
  };
}

interface TurnStartNative {
  swStartTurn(db: SessionDb, input: ReturnType<typeof turnStartInput>, turn: string,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; changes: TurnChanges; conflict: boolean };
}
export const turnStartNative = () => storeNative<TurnStartNative>();

export function publishTurnStart(session: Session, turn: Turn, changes: TurnChanges): void {
  if (!changes.append) return;
  session.turns.push(turn);
  if (changes.recoveryEnd) {
    const stale = session.turns.find(item => item.id === recoveryOf(session)?.turnId);
    if (stale) setRecoveryEnd(stale, changes.recoveryEnd);
  }
  // The native plan only ever removes the scheduled recovery, so that field goes through its own writer.
  applySteerFields(session, changes.fields.filter(field => field.name !== 'recovery'));
  if (changes.fields.some(field => field.name === 'recovery')) removePendingRecovery(session);
  if (changes.first.length) applySteerFields(session.branch!.first!, changes.first);
  for (const edit of changes.relocations) applySteerFields(session.relocations![edit.index], edit.fields);
  applyDeliveryChanges(session, { edits: changes.edits, additions: [] });
  const queue = changes.from.map(index => queueOf(session)![index]);
  for (const item of changes.additions) queue.push(JSON.parse(item));
  replaceOrDeleteQueue(session, queue);
  if (changes.filterFiles) session.pendingAttachments = changes.pending.map(index => session.pendingAttachments![index]);
  if (changes.title) session.title = JSON.parse(changes.title);
}
