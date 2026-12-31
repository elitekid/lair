// Values for the start of a delegation (store_start.pruv). Pruv assembles the record, numbers retries and saves it.
// The record comes back only after the save, so callers register it then.
import { randomUUID } from 'node:crypto';
import type { Delegation, Session } from '../shared/contracts';
import type { EngineId } from '../shared/core-types';
import type { DelegationRunContract } from '../shared/delegation-types';
import type { BudgetRef } from '../shared/request-budget';
import type { RoleId } from '../shared/role-policy';
import { newRunId } from './delegation/contract';
import type { ResolvedTarget } from './role-policy-resolve';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';

type Account = { id: string; name: string };
type Store = Pick<SessionStore, 'writeSessionWith'>;

interface AttemptInput { id: string; engine: string; model: string; effort: string; speed: string; account: string; run: string }
interface StartInput {
  kind: 'task' | 'write' | 'command'; id: string; turn: string; mode: string; engine: string; model: string; directory: string; task: string;
  command: string; description: string; outputFile: string; timeout: string; deadline: string; created: string;
  assigned: string; contract: string; account: string; role: string; explicitTarget: boolean; policySource: string;
  startChoice: string; effort: string; speed: string; fallback: string; fallbackWire: string; resolved: string;
  direct: string; requested: string; followupOf: string; followupBefore: number; earlier: string; budget: string;
  run: string; root: string; git: string; scopeRel: string; startRel: string; distributed: boolean;
  attempts: AttemptInput[];
}

interface StartNative {
  swStart(db: SessionDb, input: StartInput, save: boolean, ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; record: string };
}

/** An absent or falsy value is left out of the record. */
const optional = (value: unknown): string => value ? JSON.stringify(value) : '';

const BLANK = {
  engine: '', model: '', command: '', description: '', outputFile: '', deadline: '', assigned: '', contract: '', account: '', role: '',
  explicitTarget: false, policySource: '', startChoice: '', effort: '', speed: '', fallback: '', fallbackWire: '', resolved: '', direct: '', requested: '',
  followupOf: '', followupBefore: 0, earlier: '', budget: '', budgetOwner: '', run: '', root: '', git: '', scopeRel: '', startRel: '', distributed: false, attempts: [] as AttemptInput[],
};

function start(store: Store, session: Session, input: StartInput): Delegation {
  let record = '';
  store.writeSessionWith(session, (db, save, ...rows) => {
    const result = storeNative<StartNative>().swStart(db, input, save, ...rows);
    record = result.record;
    return result.saved;
  });
  return JSON.parse(record) as Delegation;
}

/** The record names the budget's conversation only when that is another one (the originating request cannot always tell). */
const budgetFields = (ref: BudgetRef | undefined, sessionId: string) => ({ budget: optional(ref?.budgetId), budgetOwner: optional(ref?.sessionId === sessionId ? undefined : ref?.sessionId) });

/** What the start of a worker delegation knows about its record. */
export interface WorkerStart {
  id: string; turnId: string; mode: Delegation['mode']; directory: string; task: string; minutes: number; startedAt: number;
  contract: DelegationRunContract; setting: { engine: EngineId; model: string }; selected: ResolvedTarget; account: Account | undefined; role: RoleId | undefined;
  direct: Delegation['direct']; requested: Delegation['requested']; followup: Delegation | undefined; earlierId: string | undefined; budget: BudgetRef | undefined;
}

function workerInput(kind: 'task' | 'write', from: WorkerStart, sessionId: string): StartInput {
  const { selected, followup } = from;
  return { ...BLANK, kind, id: from.id, turn: from.turnId, mode: JSON.stringify(from.mode), engine: JSON.stringify(from.setting.engine), model: JSON.stringify(from.setting.model),
    directory: JSON.stringify(from.directory), task: JSON.stringify(from.task), timeout: JSON.stringify(from.minutes),
    deadline: JSON.stringify(new Date(from.startedAt + from.minutes * 60_000).toISOString()), created: JSON.stringify(new Date().toISOString()),
    assigned: JSON.stringify(new Date(from.startedAt).toISOString()), contract: JSON.stringify(from.contract),
    account: optional(from.account), role: optional(from.role), explicitTarget: selected.resolved.by === 'target', policySource: optional(selected.policySource),
    startChoice: optional(selected.startChoice), effort: optional(selected.effort), speed: optional(selected.speed),
    fallback: optional(selected.fallback), fallbackWire: optional(selected.fallbackI18n), resolved: JSON.stringify(selected.resolved),
    direct: optional(from.direct), requested: optional(from.requested),
    followupOf: optional(followup?.id), followupBefore: followup?.followupCount ?? 0, earlier: from.earlierId ?? '', ...budgetFields(from.budget, sessionId) };
}

/** Save a new research, generation or check delegation. */
export function startTaskRecord(store: Store, session: Session, from: WorkerStart): Delegation {
  return start(store, session, { ...workerInput('task', from, session.id), run: JSON.stringify(newRunId()) });
}

/** The target and account one write candidate runs with. */
export interface CandidateStart { engine: EngineId; model: string; effort?: string | undefined; speed?: string | undefined; account?: Account | undefined }

/** Save a new write delegation with one preparing candidate and run per entry. */
export function startWriteRecord(store: Store, session: Session, from: WorkerStart, write: {
  place: { root: string; git: boolean; scopeRel: string; startRel: string }; candidates: CandidateStart[]; distributed: boolean;
}): Delegation {
  const { place, candidates, distributed } = write;
  return start(store, session, { ...workerInput('write', from, session.id), root: JSON.stringify(place.root), git: JSON.stringify(place.git),
    scopeRel: JSON.stringify(place.scopeRel), startRel: JSON.stringify(place.startRel), distributed,
    attempts: candidates.map(item => ({ id: randomUUID(), engine: JSON.stringify(item.engine), model: JSON.stringify(item.model),
      effort: optional(item.effort), speed: optional(item.speed), account: optional(item.account), run: JSON.stringify(newRunId()) })) });
}

/** Save a new command record. A retry takes the next attempt number of its lineage. */
export function startCommandRecord(store: Store, session: Session, from: {
  id: string; turnId: string; directory: string; task: string; command: string; minutes: number; description: string; outputFile: string;
  earlierId: string | undefined; budget: BudgetRef | undefined;
}): Delegation {
  return start(store, session, { ...BLANK, kind: 'command', id: from.id, turn: from.turnId, mode: JSON.stringify('command'), directory: JSON.stringify(from.directory),
    task: JSON.stringify(from.task), command: JSON.stringify(from.command), timeout: JSON.stringify(from.minutes), description: optional(from.description),
    outputFile: JSON.stringify(from.outputFile), created: JSON.stringify(new Date().toISOString()), earlier: from.earlierId ?? '', ...budgetFields(from.budget, session.id) });
}
