// The writes of a write delegation's main apply schedule (store_mainapply.pruv). Pruv judges and saves them; this passes values and splices.
import type { Delegation, Session } from '../shared/contracts';
import { applyRunChanges, type RunChanges } from './delegation-state';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { encodedFields } from './store-settlement';

type MainApply = NonNullable<Delegation['mainApply']>;

export type ApplyCommand =
  /** The AI tool. 'attempt' is 0 when unusable, 'detail' is used only for a merge report. */
  | { kind: 'request'; key: string; attempt: number; matches: number; merged: boolean; locked: boolean; detail: string }
  /** The card. The caller has checked the candidate. */
  | { kind: 'user'; attempt: number }
  | { kind: 'cancel'; ai: boolean; applying: boolean }
  | { kind: 'clear'; requestEnd: boolean }
  | { kind: 'finish'; attempt: number; by?: MainApply['by'] | undefined; state: MainApply['state']; conflicts: number; detail: string };

export interface ApplyVerdict {
  code: 'idInvalid' | 'attemptInvalid' | 'notFound' | 'ambiguous' | 'mergeInvalid' | 'merged' | 'attemptMissing' | 'notCompleted' | 'verify'
    | 'existing' | 'alreadyScheduled' | 'userApplied' | 'userDiscarded' | 'userUndone' | 'stillRunning' | 'scheduled'
    | 'noSchedule' | 'running' | 'canceled' | 'cleared' | 'kept' | 'finished';
  attempt: number;
  attemptId: string;
  /** The recorded apply state for 'existing', or the candidate status for 'notCompleted'. */
  state: string;
  /** The record changed. */
  wrote: boolean;
}

interface ApplyInput { kind: ApplyCommand['kind']; id: string; record: string; at: string; data: ReturnType<typeof encodedFields> }
type ApplyResult = Omit<ApplyVerdict, 'wrote'> & { saved: SaveResult; changes: RunChanges };

interface ApplyNative {
  swApplyEdit(db: SessionDb, input: ApplyInput, index: number, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): ApplyResult;
}
const applyNative = () => storeNative<ApplyNative>();

/** Judge, save and then change in one call. Memory is left alone when saving fails. 'item' is absent when no delegation was found. */
export function savePlan(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, item: Delegation | undefined, command: ApplyCommand): ApplyVerdict {
  const { kind, ...data } = command;
  const input: ApplyInput = { kind, id: item?.id ?? '', record: item ? JSON.stringify(item) : '', at: JSON.stringify(new Date().toISOString()),
    data: encodedFields(data) };
  const index = item ? session.delegations?.indexOf(item) ?? -1 : -1;
  let result: ApplyResult | undefined;
  store.writeSessionWith(session, (db, save, ...rows) => {
    result = applyNative().swApplyEdit(db, input, index, save, ...rows);
    return result.saved;
  });
  const { code, attempt, attemptId, state, changes } = result!;
  const wrote = changes.patches.length > 0;
  if (item && wrote) applyRunChanges(item, changes);
  return { code, attempt, attemptId, state, wrote };
}
