import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { EngineId, Session, Turn } from '../shared/contracts';
import { threadSlot } from '../logic/records';
import { WireError, wire } from '../shared/i18n/wire';
import { writeIoError } from './checkpoint-native';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, sqliteError, type SessionDb } from './store-native';
import { archivedOutcome } from './store-native-load';
import { threadsOf } from './live-copies';

export interface OutcomeBinding { threadId?: string; costTotalUsd?: number }

export function outcomeBinding(session: Session, turn: Turn): OutcomeBinding {
  const binding = threadsOf(session)?.[threadSlot((turn.execution?.engine ?? session.engine ?? 'codex') as EngineId, turn.execution?.account?.id)];
  return binding?.threadId ? { threadId: binding.threadId, costTotalUsd: binding.costTotalUsd } : {};
}

export function turnEndInput(session: Session, turn: Turn, outcomeDirectory: string, temporary: boolean, binding = outcomeBinding(session, turn)) {
  const path = join(outcomeDirectory, `${session.id}-${turn.id}.json`);
  return {
    session: session.id, turn: turn.id,
    original: JSON.stringify(session.turns.find(item => item.id === turn.id) ?? null),
    outcome: JSON.stringify({ sessionId: session.id, turn, ...binding }),
    // A failed temporary file is retained as evidence, so every try uses a different name.
    folder: outcomeDirectory, path, temp: `${path}.${randomUUID()}.pending`,
    temporary, ready: true,
  };
}

export interface TurnEndResult { verdict: number; text: string; code: number; why: { call: string; at: string }; saved: SaveResult }

interface TurnEndNative {
  weTurnEnd(db: SessionDb, input: ReturnType<typeof turnEndInput>, completeRows: string[],
    ...rows: ReturnType<SaveRows['sessionValues']>): TurnEndResult;
}
export const turnEndNative = () => storeNative<TurnEndNative>();

/** Throw the error of a refused or failed turn end. A verdict of 0 passes. */
export function refuseTurnEnd(db: SessionDb, result: TurnEndResult): void {
  switch (result.verdict) {
    case 0: return;
    case 1: throw new WireError(wire('wireRecords.store.archivedResultMismatch'), '보관한 결과와 원래 요청의 내용이 달라. 기존 기록을 보존하고 반영을 멈췄어.');
    case 2: throw new WireError(wire('wireRecords.store.resultRunMismatch'), '확정할 결과가 현재 대화의 실행과 일치하지 않아.');
    case 3: throw new WireError(wire('wireRecords.store.resultAlreadyKept'), '같은 요청 번호에 다른 결과가 이미 보관돼 있어. 기존 결과는 덮어쓰지 않았어.');
    case 4:
      archivedOutcome(db, result.text); // Throws the format or syntax error of this record.
      throw new Error('outcome: invalid record'); // Internal invariant. The read above refuses the same record.
    case 5: throw writeIoError(result.code, result.why.call, result.why.at);
    default: throw sqliteError(result.saved);
  }
}
