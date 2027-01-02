// Named commands on the owner's live cell. A failed immediate save leaves
// the command published and dirty. The next head write carries that value.
import type { BudgetCounter, BudgetOrigin, BudgetRef, BudgetSize, BudgetUnit, RequestBudget, WorkCard } from '../shared/request-budget';
import { touchBudget } from './live-copies';
import { publishNotices } from './store-delegations';
import { checkLive, liveCall } from './store-live';
import { sqliteError, storeNative, type SessionDb } from './store-native';

export type ChargeWhat = { delegations?: number; commands?: number; reviews?: number; checks?: number; retries?: number };
export type BudgetChange = '' | 'counts' | 'time' | 'unlimited';
export interface TurnBudget {
  owner: string; budget: string; size: string; unit: string; since: string; elapsed: number; human: boolean; clearCard: boolean;
}

interface Result {
  code: number; message: string; changed: boolean; reason: BudgetCounter | ''; change: BudgetChange; notices: string[];
}
type Command<T extends unknown[]> = (db: SessionDb, owner: string, budget: string, ...args: T) => Result;
interface Native {
  bgOpen: Command<[origin: string, at: string, unit: string, size: string, follows: string]>;
  bgReopen: Command<[]>;
  bgClose: Command<[how: string, at: string, save: boolean]>;
  bgCharge: Command<[what: string, save: boolean]>;
  bgNote: Command<[key: string]>;
  bgClock: Command<[since: string, confirmed: boolean, elapsed: number]>;
  bgHalt: Command<[reason: string, at: string, stopped: string[]]>;
  bgDecide: Command<[choice: string, size: string, unit: string, at: string]>;
  bgRaise: Command<[size: string, unit: string, since: string, elapsed: number, save: boolean]>;
  bgCard: Command<[card: string, onlyIfEmpty: boolean]>;
  bgStartHumanRequest: Command<[clearCard: boolean]>;
  bgAuto: Command<[action: string, value: string]>;
}

export function budgetCommands(db: SessionDb, report: (error: unknown) => void) {
  const native = storeNative<Native>();
  function run(ref: BudgetRef, command: () => Result, notify = false): Result {
    const result = liveCall(ref.sessionId, command, touchBudget);
    if (result.code) {
      // A refused command did not update memory. Only an accepted command
      // can defer its SQLite failure to the next save.
      if (!result.changed) checkLive(result.code);
      if (notify) report(sqliteError({ value: result.code, message: result.message }));
    }
    publishNotices(result.notices);
    return result;
  }
  return {
    open(ref: BudgetRef, origin: BudgetOrigin, at: string, unit: BudgetUnit, size?: BudgetSize, follows?: string) {
      run(ref, () => native.bgOpen(db, ref.sessionId, ref.budgetId, origin, at, JSON.stringify(unit), String(size ?? ''), follows ?? ''));
    },
    reopen(ref: BudgetRef) {
      return run(ref, () => native.bgReopen(db, ref.sessionId, ref.budgetId)).changed;
    },
    close(ref: BudgetRef, at: string, save: boolean) {
      run(ref, () => native.bgClose(db, ref.sessionId, ref.budgetId, 'quiet', at, save));
    },
    charge(ref: BudgetRef, what: ChargeWhat, save: 'later' | 'silent' | 'report') {
      return run(ref, () => native.bgCharge(db, ref.sessionId, ref.budgetId, JSON.stringify(what), save !== 'later'), save === 'report').reason;
    },
    note(ref: BudgetRef, key: 'tools' | 'failures') {
      run(ref, () => native.bgNote(db, ref.sessionId, ref.budgetId, key));
    },
    clock(ref: BudgetRef, since: string, elapsed?: number) {
      run(ref, () => native.bgClock(db, ref.sessionId, ref.budgetId, since, elapsed !== undefined, elapsed ?? 0));
    },
    halt(ref: BudgetRef, reason: BudgetCounter, at: string, stopped: string[]) {
      return run(ref, () => native.bgHalt(db, ref.sessionId, ref.budgetId, reason, at, stopped), true).changed;
    },
    decide(ref: BudgetRef, choice: 'extend' | 'end', size: BudgetSize, unit: BudgetUnit, at: string) {
      return run(ref, () => native.bgDecide(db, ref.sessionId, ref.budgetId, choice, String(size), JSON.stringify(unit), at), true).reason;
    },
    raise(ref: BudgetRef, input: TurnBudget, save: boolean) {
      return run(ref, () => native.bgRaise(db, ref.sessionId, ref.budgetId, input.size, input.unit, input.since, input.elapsed, save)).change;
    },
    card(ref: BudgetRef, value: WorkCard, onlyIfEmpty = false) {
      return run(ref, () => native.bgCard(db, ref.sessionId, ref.budgetId, JSON.stringify(value), onlyIfEmpty), true).changed;
    },
    startHumanRequest(ref: BudgetRef) {
      run(ref, () => native.bgStartHumanRequest(db, ref.sessionId, ref.budgetId, false));
    },
    record(ref: BudgetRef, value: RequestBudget['autoContinue']) {
      return run(ref, () => native.bgAuto(db, ref.sessionId, ref.budgetId, value ? 'record' : 'undo', value ? JSON.stringify(value) : '')).changed;
    },
    stop(ref: BudgetRef, sessionId: string) {
      return run(ref, () => native.bgAuto(db, ref.sessionId, ref.budgetId, 'stop', sessionId), true).changed;
    },
  };
}

export type BudgetCommands = ReturnType<typeof budgetCommands>;
