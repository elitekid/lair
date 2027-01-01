import type { QueuedRequest, Session, Turn } from '../shared/contracts';
import type { WireText } from '../shared/i18n/wire';
import { ATTACHMENTS_PER_REQUEST } from '../shared/session-run';
import { order, turnRow } from './store-settlement';
import { unreadFacts } from './turn-facts';
import { senderRow } from './sent-from';
import { childResultsOf, delegationsOf } from './live-copies';
import type { SaveResult } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';

export type QueueFlow =
  | { kind: 'hold'; reason: string; i18n?: WireText; after?: Pick<Turn, 'id' | 'status' | 'recovery' | 'stopRequestedAt' | 'completedAt'> }
  | { kind: 'release'; origin: string }
  | { kind: 'drain'; userFirst: boolean };

export interface FlowChanges {
  changed: boolean; keepOnError: boolean; from: number[]; batch: number[];
}

// Keep the first row for each requested ID, as Array.find does. Supply both
// records since stop times and delivery eligibility use different precedence.
function byId<T extends { id: string }>(rows: T[] | undefined, ids: Set<string>) {
  const index = new Map<string, T>();
  if (ids.size) for (const row of rows ?? []) if (ids.has(row.id) && !index.has(row.id)) index.set(row.id, row);
  return index;
}

export function deliveryRows(session: Session, ids: Set<string>) {
  const children = byId(childResultsOf(session), ids);
  const delegations = byId(delegationsOf(session), ids);
  return (item: QueuedRequest) => ids.size ? (item.delivery ?? []).map(id => {
    const child = children.get(id), row = delegations.get(id);
    return {
      id, child: !!child, received: !!child?.deliveredTurnId, dropped: !!child?.droppedAt, created: child?.createdAt ?? '',
      delegation: !!row, status: row?.status ?? '', restart: row?.restartNotice === true, canceled: !!row?.deliveryCanceled,
      delivered: !!row?.deliveredTurnId, corrected: row?.correctedAt !== undefined,
      correctionSent: row?.correctionDeliveredTurnId !== undefined,
      completed: row?.completedAt ?? '', hasCompleted: row?.completedAt != null,
    };
  }) : [];
}

export function flowInput(session: Session, queue: QueuedRequest[], command: QueueFlow) {
  const hold = command.kind === 'hold' ? command : undefined;
  const stopped = hold?.after?.stopRequestedAt ?? hold?.after?.completedAt;
  const drain = command.kind === 'drain';
  const ids = new Set(drain || stopped !== undefined ? queue.flatMap(item => item.delivery ?? []) : []);
  const results = deliveryRows(session, ids);
  const turns = drain && ids.size && unreadFacts(session)?.open !== 0 ? session.turns : [];
  return {
    kind: command.kind, origin: JSON.stringify(command.kind === 'release' ? command.origin : hold?.after?.recovery?.origin) ?? '',
    turnId: JSON.stringify(hold?.after?.id) ?? '',
    reason: JSON.stringify(hold?.reason) ?? '', i18n: JSON.stringify(hold?.i18n) ?? '',
    status: hold?.after?.status ?? '', timed: stopped !== undefined, stopped: stopped ?? '',
    userFirst: drain && command.userFirst, limit: ATTACHMENTS_PER_REQUEST,
    turns: turns.filter(turn => turn.steers?.length).map(turnRow),
    queue: queue.map(item => ({
      state: item.state, heldFor: JSON.stringify(item.heldFor) ?? '', created: item.createdAt,
      delivery: !!item.delivery, units: item.text.length, files: item.attachments?.length ?? 0,
      continuation: !!item.continuation, folder: !!item.folderWait, execution: !!item.execution, topic: !!item.settingsTopic,
      sender: senderRow(item.sentFrom), aiWritten: !!item.aiWritten, budget: !!item.budget,
      owner: item.budget?.sessionId ?? '', budgetId: item.budget?.budgetId ?? '', order: drain ? [] : order(item),
      results: results(item),
    })),
  };
}

interface FlowNative {
  wfPlan(input: ReturnType<typeof flowInput>): FlowChanges;
  swQueueFlow(db: SessionDb, input: ReturnType<typeof flowInput>, save: boolean, head: string[], notice: string[],
    cold: string[], compact: string[], ids: string[], texts: string[], plan: number[]): { saved: SaveResult; changes: FlowChanges };
}

export const flowNative = () => storeNative<FlowNative>();
