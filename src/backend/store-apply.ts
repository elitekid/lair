// The writes of a write delegation's main apply schedule, outcome and operations (store_mainapply.pruv, store_change.pruv).
// Pruv judges and saves them; this passes values and splices.
import type { Delegation, DelegationApplyOp, DelegationAttempt, Session } from '../shared/contracts';
import { applyRunChanges, publishOperation, replaceRecoveredOperation, type RunChanges } from './delegation-state';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { encodedFields } from './store-settlement';
import { delegationsOf } from './live-copies';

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

interface ApplyInput { kind: ApplyCommand['kind']; id: string; record: string; at: string; data: ReturnType<typeof encodedFields> }
type ApplyResult = Omit<ApplyVerdict, 'wrote' | 'places'> & { saved: SaveResult; changes: RunChanges };

interface ApplyNative {
  swApplyEdit(db: SessionDb, input: ApplyInput, index: number, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): ApplyResult;
  swApplyProblem(record: string, attempt: string, maxOps: number): string;
  swExpireUndo(db: SessionDb, ids: string[], at: string, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): SaveResult;
}
const applyNative = () => storeNative<ApplyNative>();

/** Judge, save and then change in one call. Memory is left alone when saving fails. 'item' is absent when no delegation was found. */
export function savePlan(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, item: Delegation | undefined, command: ApplyCommand): ApplyVerdict {
  const { kind, ...data } = command;
  const input: ApplyInput = { kind, id: item?.id ?? '', record: item ? JSON.stringify(item) : '', at: JSON.stringify(new Date().toISOString()),
    data: encodedFields(data) };
  const index = item ? delegationsOf(session)?.indexOf(item) ?? -1 : -1;
  let result: ApplyResult | undefined;
  store.writeSessionWith(session, (db, save, ...rows) => {
    result = applyNative().swApplyEdit(db, input, index, save, ...rows);
    return result.saved;
  });
  const { code, attempt, attemptId, state, changes } = result!;
  const wrote = changes.patches.length > 0;
  // Read before splicing, which drops the released places from the record.
  const places = (changes.patches[0]?.candidates ?? []).flatMap(edit => {
    const place = item?.write?.attempts[edit.index]?.place;
    return place ? [place] : [];
  });
  if (item && wrote) {
    // Splice the operation list with its own helpers, which keep the other operation objects.
    if (command.kind === 'publish' || command.kind === 'recover' || command.kind === 'noWrite') {
      changes.write = changes.write.filter(field => field.name !== 'ops');
      if (command.kind === 'recover') replaceRecoveredOperation(item.write!, command.op.id, command.op);
      else publishOperation(item.write!, command.op);
    }
    applyRunChanges(item, changes);
  }
  return { code, attempt, attemptId, state, wrote, places };
}

/** Why the candidate with this index cannot be applied, empty when it can. Reads only. */
export function applyProblemCode(item: Delegation, attemptIndex: number, maxOps: number): string {
  return applyNative().swApplyProblem(JSON.stringify(item), JSON.stringify(attemptIndex), maxOps);
}

/** End undo for the listed delegations in one write. On save failure throw. The caller changes memory afterwards. */
export function saveUndoExpiry(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, ids: string[], at: string): void {
  store.writeSessionWith(session, (db, save, ...rows) => applyNative().swExpireUndo(db, ids, JSON.stringify(at), save, ...rows));
}
