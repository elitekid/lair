// Values for the writes of a delegation's run records (store_run.pruv). Pruv judges and saves them; this passes values and splices.
import type { Delegation, DelegationAttempt, Session } from '../shared/contracts';
import type { EngineId } from '../shared/core-types';
import type { DelegationHandoffEvent } from '../shared/delegation-types';
import type { PolicyLayer } from '../shared/role-policy';
import { newRunId } from './delegation/contract';
import { applyRunChanges, type RunChanges } from './delegation-state';
import type { WorkerPartial } from './engine-contract';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { encodedFields } from './store-settlement';

interface RunTarget { engine: EngineId; model: string; effort?: string | undefined; speed?: string | undefined; account?: { id: string; name: string } | undefined }

/** One write of the run records. 'at' is the time it records, now if omitted. */
export type RunCommand = { attemptId?: string | undefined; runId?: string | undefined; at?: string | undefined } & (
  | { kind: 'launch'; target: RunTarget; mark: boolean }
  | { kind: 'worker'; pid: number; startedAt?: string | undefined }
  | { kind: 'attempt'; pid: number; pidStartedAt: number }
  | { kind: 'supervisor'; pid: number; startedAt: string | null; supervisorPid: number }
  | { kind: 'stop'; reason: NonNullable<Delegation['stopReason']> }
  | { kind: 'handoff'; event: DelegationHandoffEvent; retarget?: (RunTarget & { policySource?: PolicyLayer | undefined }) | undefined;
    prior?: (RunTarget & { left: WorkerPartial }) | undefined }
  | { kind: 'release' }
  | { kind: 'facts'; facts?: WorkerPartial | undefined; status?: DelegationAttempt['status'] | undefined; openOnly?: boolean }
);

/** An empty setting is left out, which also removes it from a retargeted record. */
function targetValues({ engine, model, effort, speed, account }: RunTarget) {
  return { engine, model, effort: effort || undefined, speed: speed || undefined, account };
}

/** The worker values a run keeps. */
function factValues(facts: WorkerPartial | undefined) {
  if (!facts) return {};
  const { usage, subUsage, usageScope, costUsd, boundary, rulesLoaded, modelCalls, firstToolAt } = facts;
  return { usage, subUsage, usageScope, costUsd, boundary, rulesLoaded, modelCalls, firstToolAt };
}

function values(command: RunCommand): Record<string, unknown> {
  switch (command.kind) {
    case 'launch': return { ...targetValues(command.target), newId: newRunId(), mark: command.mark };
    case 'worker': return { pid: command.pid, startedAt: command.startedAt };
    case 'attempt': return { pid: command.pid, pidStartedAt: command.pidStartedAt };
    case 'supervisor': return { pid: command.pid, startedAt: command.startedAt, supervisorPid: command.supervisorPid };
    case 'stop': return { reason: command.reason };
    case 'handoff': {
      const { event, retarget, prior } = command;
      return { event, update: Boolean(retarget), ...(retarget ? { ...targetValues(retarget), policySource: retarget.policySource } : {}),
        ...(prior ? { priorEngine: prior.engine, priorModel: prior.model, priorAccount: prior.account,
          priorUsage: prior.left.usage, priorModels: prior.left.models, priorCost: prior.left.costUsd } : {}) };
    }
    case 'release': return {};
    case 'facts': return { ...factValues(command.facts), status: command.status, openOnly: command.openOnly };
  }
}

function runInput(item: Delegation, command: RunCommand) {
  const now = new Date().toISOString();
  return { kind: command.kind, id: item.id, record: JSON.stringify(item), attemptId: command.attemptId ?? '', runId: command.runId ?? '',
    at: JSON.stringify(command.at ?? now), now: JSON.stringify(now), data: encodedFields(values(command)) };
}

interface RunNative {
  wrEdit(input: ReturnType<typeof runInput>): RunChanges;
  swRunEdit(db: SessionDb, input: ReturnType<typeof runInput>, index: number, save: boolean,
    ...rows: ReturnType<SaveRows['sessionValues']>): { saved: SaveResult; changes: RunChanges };
}
const runNative = () => storeNative<RunNative>();

/** Change the record in memory. The caller's next save keeps it. */
export function editRun(item: Delegation, command: RunCommand): void {
  applyRunChanges(item, runNative().wrEdit(runInput(item, command)));
}

/** Judge, change and save in one call. Memory keeps the change even when saving fails. */
export function saveRun(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, item: Delegation, command: RunCommand): void {
  const input = runInput(item, command);
  const index = session.delegations?.indexOf(item) ?? -1;
  let changes: RunChanges | undefined;
  try {
    store.writeSessionWith(session, (db, save, ...rows) => {
      const result = runNative().swRunEdit(db, input, index, save, ...rows);
      changes = result.changes;
      return result.saved;
    });
  } finally {
    // The callback may run twice and may not run at all. Apply once.
    applyRunChanges(item, changes ?? runNative().wrEdit(input));
  }
}
