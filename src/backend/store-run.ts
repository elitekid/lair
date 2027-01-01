// Values for the writes of a delegation's run and write-candidate records (store_run.pruv). Pruv judges and saves them; this passes values and splices.
import type { Delegation, DelegationAttempt, Session } from '../shared/contracts';
import type { EngineId } from '../shared/core-types';
import type { DelegationHandoffEvent } from '../shared/delegation-types';
import { WRITE_BLOCKED_MAX, WRITE_FILES_ERROR_MAX } from '../shared/delegation-write-limits';
import type { WireText } from '../shared/i18n/wire';
import type { PolicyLayer } from '../shared/role-policy';
import { newRunId } from './delegation/contract';
import { lastAttemptRun } from './delegation/runs';
import { applyRunChanges, type RunChanges } from './delegation-state';
import type { WorkerPartial } from './engine-contract';
import type { SessionStore } from './store';
import type { SaveResult, SaveRows } from './store-delegations';
import { storeNative, type SessionDb } from './store-native';
import { encodedFields } from './store-settlement';
import { delegationOf, delegationsOf } from './live-copies';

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
  // Write candidates (store_candidate.pruv).
  | { kind: 'base'; checkpoint: string }
  | { kind: 'placed'; place: Place; checkpoint: string; running: boolean }
  | { kind: 'started' }
  | { kind: 'end'; status: DelegationAttempt['status']; error?: string | undefined; errorI18n?: WireText | undefined; place?: Place | undefined; removed?: boolean | undefined }
  | { kind: 'finished'; partial?: WorkerPartial | undefined; completed: boolean; status: DelegationAttempt['status']; reapFailed: boolean }
  | { kind: 'reassign'; from: Pick<RunTarget, 'engine' | 'model' | 'account'>; next: RunTarget }
  | ({ kind: 'capture' } & CaptureResult)
);

type Place = NonNullable<DelegationAttempt['place']>;

/** What one result capture observed. Pruv decides what of it the candidate keeps and whether the copy goes. */
interface CaptureResult {
  status: DelegationAttempt['status']; error?: string | undefined; errorI18n?: WireText | undefined; unconfirmed: boolean; afterId?: string | undefined;
  files?: DelegationAttempt['files']; filesError?: string | undefined; filesErrorI18n?: WireText | undefined; blocked?: string | undefined; blockedI18n?: WireText | undefined;
  ignoredNew?: string[] | undefined; reapFailed: boolean; reapBlocked: string; reapI18n: WireText;
}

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
    case 'base': return { checkpoint: command.checkpoint };
    case 'placed': return { place: command.place, checkpoint: command.checkpoint, running: command.running };
    case 'started': return {};
    case 'end': return { status: command.status, error: command.error, errorI18n: command.errorI18n, place: command.place, removed: command.removed };
    case 'finished': {
      const { partial, completed, status, reapFailed } = command;
      return { ...factValues(partial), status, completed, reapFailed, reply: partial?.reply, partialReply: partial?.partialReply,
        toolFailures: partial?.toolFailures, engineModels: partial?.models };
    }
    case 'reassign': {
      const { from, next } = command;
      return { fromEngine: from.engine, fromModel: from.model, fromAccount: from.account, ...targetValues(next) };
    }
    case 'capture': return { status: command.status, error: command.error, errorI18n: command.errorI18n, unconfirmed: command.unconfirmed,
      afterId: command.afterId, files: command.files, filesError: command.filesError, filesErrorI18n: command.filesErrorI18n,
      blocked: command.blocked, blockedI18n: command.blockedI18n, ignoredNew: command.ignoredNew, reapFailed: command.reapFailed,
      reapBlocked: command.reapBlocked, reapI18n: command.reapI18n, filesErrorMax: WRITE_FILES_ERROR_MAX, blockedMax: WRITE_BLOCKED_MAX };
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

/** A launch reuses the assigned run until Pruv returns a new one. The caller's next save keeps the edit. */
export function editRun(session: Session, id: string, command: RunCommand): string | undefined {
  const item = delegationOf(session, id)!;
  const prior = command.kind === 'launch'
    ? (command.attemptId ? lastAttemptRun(item.runs, command.attemptId) : item.runs?.at(-1))?.id
    : undefined;
  return applyRunChanges(session, id, runNative().wrEdit(runInput(item, command))) ?? prior;
}

/** Judge, change and save in one call. Memory keeps the change even when saving fails. */
export function saveRun(store: Pick<SessionStore, 'writeSessionWith'>, session: Session, id: string, command: RunCommand): void {
  const input = runInput(delegationOf(session, id)!, command);
  const index = delegationsOf(session)?.findIndex(entry => entry.id === id) ?? -1;
  let changes: RunChanges | undefined;
  try {
    store.writeSessionWith(session, (db, save, ...rows) => {
      const result = runNative().swRunEdit(db, input, index, save, ...rows);
      changes = result.changes;
      return result.saved;
    });
  } finally {
    // The callback may run twice and may not run at all. Apply once.
    applyRunChanges(session, id, changes ?? runNative().wrEdit(input));
  }
}
