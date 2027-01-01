// The writes of a write delegation's main apply schedule, outcome and operations (store_mainapply.pruv, store_change.pruv).
import type { Delegation, DelegationApplyOp, DelegationAttempt, Session } from '../shared/contracts';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { encodedFields } from './store-settlement';

type MainApply = NonNullable<Delegation['mainApply']>;

export type ApplyCommand =
  /** The AI tool. 'attempt' is 0 when unusable, 'detail' is used only for a merge report. */
  | { kind: 'request'; key: string; attempt: number; matches: number; merged: boolean; locked: boolean; detail: string }
  /** The card. Refused with a reason when the candidate cannot be applied. */
  | { kind: 'user'; attempt: number; maxOps: number }
  /** An apply or undo operation. 'recover' only replaces a recorded one. */
  | { kind: 'publish' | 'recover'; op: DelegationApplyOp }
  | { kind: 'discard' }
  /** Retention removed these candidates' copies. */
  | { kind: 'expire'; ids: string[]; when: string; reason: string }
  /** 'keep' is the candidate whose copy stays for its conflicts. */
  | { kind: 'applied'; attemptId: string; opId: string; by?: 'main' | 'user' | undefined; keep?: string | undefined }
  /** An apply with nothing to write. 'detail' is present for a verification by the main AI. */
  | { kind: 'noWrite'; op: DelegationApplyOp; attempt: number; by?: 'main' | 'user' | undefined; detail?: string | undefined }
  | { kind: 'cancel'; ai: boolean; applying: boolean }
  | { kind: 'clear' }
  | { kind: 'finish'; attempt: number; by?: MainApply['by'] | undefined; state: MainApply['state']; conflicts: number; detail: string };

export interface ApplyVerdict {
  code: 'idInvalid' | 'attemptInvalid' | 'notFound' | 'ambiguous' | 'mergeInvalid' | 'merged' | 'attemptMissing' | 'notCompleted' | 'verify'
    | 'existing' | 'alreadyScheduled' | 'userApplied' | 'userDiscarded' | 'userUndone' | 'stillRunning' | 'scheduled'
    | 'noSchedule' | 'running' | 'canceled' | 'cleared' | 'kept' | 'finished'
    | 'alreadyApplied' | 'alreadyDiscarded' | 'runningApply' | 'reapFailed' | 'blocked' | 'opsFull' | 'noFileList' | 'noChangedFiles'
    | 'published' | 'runningDiscard' | 'writingDiscard' | 'removedKept' | 'discarded' | 'applied' | 'released';
  attempt: number;
  attemptId: string;
  /** The recorded apply state for 'existing', or the candidate status for 'notCompleted'. */
  state: string;
  /** The record changed. */
  wrote: boolean;
  /** The candidate copies this write released. The caller removes them from disk. */
  places: NonNullable<DelegationAttempt['place']>[];
}

interface ApplyInput { kind: ApplyCommand['kind']; id: string; session: string; at: string; data: ReturnType<typeof encodedFields> }
type ApplyResult = Omit<ApplyVerdict, 'places'> & { saved: SaveResult; places: string[] };

interface ApplyNative {
  swApplyEdit(db: SessionDb, input: ApplyInput, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): ApplyResult;
  swApplyProblem(record: string, attempt: string, maxOps: number): string;
  swExpireUndo(db: SessionDb, session: string, ids: string[], at: string, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): SaveResult;
}
const applyNative = () => storeNative<ApplyNative>();

/** Judge, save and then change in one call. Memory is left alone when saving fails. 'id' is absent when no delegation was found. */
export function savePlan(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, id: string | undefined, command: ApplyCommand): ApplyVerdict {
  const { kind, ...data } = command;
  const input: ApplyInput = { kind, id: id ?? '', session: session.id, at: JSON.stringify(new Date().toISOString()),
    data: encodedFields(data) };
  let result: ApplyResult | undefined;
  store.writeSessionWith(session, (db, save, ...rows) => {
    result = applyNative().swApplyEdit(db, input, save, ...rows);
    return result.saved;
  });
  const { code, attempt, attemptId, state, wrote, places } = result!;
  return { code, attempt, attemptId, state, wrote, places: places.map(place => JSON.parse(place)) };
}

/** Why the candidate with this index cannot be applied, empty when it can. Reads only. */
export function applyProblemCode(item: Delegation, attemptIndex: number, maxOps: number): string {
  return applyNative().swApplyProblem(JSON.stringify(item), JSON.stringify(attemptIndex), maxOps);
}

/** End undo for the listed delegations in one write. On save failure throw. */
export function saveUndoExpiry(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, ids: string[], at: string): void {
  store.writeSessionWith(session, (db, save, ...rows) => applyNative().swExpireUndo(db, session.id, ids, JSON.stringify(at), save, ...rows));
}
