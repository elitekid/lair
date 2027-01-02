// Shared allowlist for turn and delegation fields when packaging and importing sessions.
// Omit unlisted fields such as local processes, checkpoints, budgets, accounts and device origins. Drop malformed optional fields and reject invalid required fields.
import { ENGINE_IDS, type Turn } from '../../shared/contracts';
import type { Delegation } from '../../shared/delegation-types';
import { FAILURE_CAUSES } from '../../shared/turn-parts';
import { storedShape } from '../store';

type Check = (value: unknown) => boolean;
type Fields = Readonly<Record<string, Check>>;
type Plain = Record<string, unknown>;

const isString: Check = value => typeof value === 'string';
const isNumber: Check = value => typeof value === 'number' && Number.isFinite(value);
const isBoolean: Check = value => typeof value === 'boolean';
const isTrue: Check = value => value === true;
const isObject: Check = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const oneOf = (values: readonly unknown[]): Check => value => values.includes(value);
const listOf = (check: Check): Check => value => Array.isArray(value) && value.every(check);
const orNull = (check: Check): Check => value => value === null || check(value);

/** Copy only correctly typed fields from fields to a fresh object. Return undefined for missing or mistyped required fields. */
function pick(source: unknown, fields: Fields, required: readonly string[]): Plain | undefined {
  if (!isObject(source)) return undefined;
  const record = source as Plain;
  const out: Plain = {};
  for (const [key, check] of Object.entries(fields)) {
    const value = Object.hasOwn(record, key) ? record[key] : undefined;
    if (value !== undefined && check(value)) out[key] = value;
    else if (required.includes(key)) return undefined;
  }
  return out;
}

const ENGINE: Check = oneOf(ENGINE_IDS);
/** Activity row fields used by result cards. */
const activityItem: Check = value => isObject(value) && isString((value as Plain).id) && isString((value as Plain).kind)
  && isString((value as Plain).status) && isString((value as Plain).title);

const ATTACHMENT_FIELDS: Fields = {
  id: isString, name: isString, path: isString, mode: oneOf(['reference', 'copy']), size: isNumber, sha256: isString,
  createdAt: isString, durationMs: isNumber, scene: isObject,
};
const ATTACHMENT_REQUIRED = ['id', 'name', 'path', 'mode', 'size', 'createdAt'];
/** Fixed execution settings excluding account and engine login aliases. */
const EXECUTION_FIELDS: Fields = {
  engine: ENGINE, model: isString, projectPath: isString, approvalPolicy: oneOf(['on-request']),
  sandbox: oneOf(['read-only', 'none', 'workspace-write', 'full-access']), approval: isString, effort: orNull(isString), speed: isString,
  requestScoped: isTrue, folders: listOf(isString),
};
// Never send or accept the local outputFolder path. Imported paths must never define local engine write scope.
const EXECUTION_REQUIRED = ['engine', 'model', 'projectPath', 'approvalPolicy', 'sandbox'];
const TURN_DELIVERY_FIELDS: Fields = { delegationIds: listOf(isString), chars: isNumber, text: isString, childIds: listOf(isString) };
const AUTO_CONTINUE_FIELDS: Fields = { of: isString, round: isNumber };
/** One additional instruction without sentFrom. Check nested delivery and cut types because the UI reads arrays and objects. */
const STEER_FIELDS: Fields = {
  id: isString, text: isString, createdAt: isString, status: oneOf(['sending', 'accepted', 'delivered', 'unknown']),
  delivery: listOf(isString), deliveryCut: isBoolean, attachments: listOf(isObject), cut: isObject, cancelled: isTrue, settingsTopic: isString, parentReport: isTrue,
};
const STEER_CUT_FIELDS: Fields = { at: isString, reply: isString, messageId: isString };

/** Reapply the allowlist to each list element and drop invalid entries. */
function pickEach(list: unknown, fields: Fields, required: readonly string[]): Plain[] {
  return (list as unknown[]).flatMap(item => {
    const kept = pick(item, fields, required);
    return kept ? [kept] : [];
  });
}
/** Omit engine turn and attempt IDs, checkpoints, budgets, restart record IDs, automatic memory markers, sentFrom and engine end IDs. */
const TURN_FIELDS: Fields = {
  id: isString, status: oneOf(['completed', 'failed', 'interrupted', 'unknown']), prompt: isString, reply: isString, createdAt: isString,
  progress: isString, usage: orNull(isObject), completedAt: isString, stopRequestedAt: isString,
  error: isString, errorI18n: isObject, progressI18n: isObject,
  failure: oneOf(['usage-limit', 'context-window', 'retry-later', 'auth', 'policy', 'sandbox', 'other']), failureCause: oneOf(FAILURE_CAUSES),
  interruption: oneOf(['app-exit']), unknownResolvedAt: isString, persistenceError: isString,
  dispatch: oneOf(['pending', 'sent']), dispatchedAt: isString,
  approvals: listOf(isObject), appActions: listOf(isObject), asyncQuestions: listOf(isObject), browser: isObject,
  attachments: listOf(isObject), resultFiles: listOf(isObject), generated: listOf(isObject), execution: isObject,
  requestSource: isObject, restartAsk: isObject, noParentReport: isTrue, answerLanguage: isObject, copiedFrom: isObject, imported: isObject,
  engineModels: listOf(isString), costUsd: isNumber,
  handoff: isObject, relocated: isObject, delivery: isObject, rules: isObject, context: isObject, evidence: isObject,
  chatRefs: listOf(isObject), merged: listOf(isObject), steers: listOf(isObject), activity: listOf(activityItem),
  nativeAgents: listOf(isObject), activityDropped: isNumber, recovery: isObject, autoContinue: isObject,
  recoveryEnd: isString, changes: listOf(isObject), changesDropped: isNumber, suggestions: listOf(isString), report: isObject,
  memory: isObject, memoryCandidates: listOf(isObject), settingsTopic: isString, autoCompactions: listOf(isObject),
};
const TURN_REQUIRED = ['id', 'status', 'prompt', 'reply', 'createdAt'];

/** Prepare a turn for transfer or import. Reject invalid required fields with 'transfer-invalid-record'. */
export function transferTurn(turn: Turn): Turn {
  const out = pick(turn, TURN_FIELDS, TURN_REQUIRED);
  if (!out) throw new Error('transfer-invalid-record');
  if (out.progress === undefined) out.progress = '';
  if (out.usage === undefined) out.usage = null;
  const execution = out.execution === undefined ? undefined : pick(out.execution, EXECUTION_FIELDS, EXECUTION_REQUIRED);
  if (execution) out.execution = execution;
  else delete out.execution;
  if (Array.isArray(out.attachments)) out.attachments = pickEach(out.attachments, ATTACHMENT_FIELDS, ATTACHMENT_REQUIRED);
  // Normalize memory fields with the disk read rule: candidate expiration becomes UTC ISO and unreadable parts are dropped.
  const { memory, memoryAuto, memoryCandidates } = out;
  delete out.memory; delete out.memoryAuto; delete out.memoryCandidates;
  Object.assign(out, storedShape('mFields', { memory, memoryAuto, memoryCandidates }));
  if (Array.isArray(out.steers)) {
    out.steers = pickEach(out.steers, STEER_FIELDS, ['id', 'text', 'createdAt', 'status']).map(steer => {
      if (Array.isArray(steer.attachments)) steer.attachments = pickEach(steer.attachments, ATTACHMENT_FIELDS, ATTACHMENT_REQUIRED);
      const cut = steer.cut === undefined ? undefined : pick(steer.cut, STEER_CUT_FIELDS, ['at']);
      if (cut) steer.cut = cut;
      else delete steer.cut;
      return steer;
    });
  }
  const delivery = out.delivery === undefined ? undefined : pick(out.delivery, TURN_DELIVERY_FIELDS, ['delegationIds', 'chars']);
  if (delivery) out.delivery = delivery;
  else delete out.delivery;
  const autoContinue = out.autoContinue === undefined ? undefined : pick(out.autoContinue, AUTO_CONTINUE_FIELDS, ['of', 'round']);
  if (autoContinue) out.autoContinue = autoContinue;
  else delete out.autoContinue;
  return structuredClone(out) as unknown as Turn;
}

/** Delegation target without account data. */
const TARGET_FIELDS: Fields = { engine: ENGINE, model: isString, effort: isString, speed: isString };
const WORKER_MODE: Check = oneOf(['research', 'generate', 'write', 'check']);
const REQUESTED_FIELDS: Fields = { target: isObject, role: isString, mode: WORKER_MODE, folder: isString, timeoutMinutes: isNumber };
/** Direct request record without sentFrom. */
const DIRECT_FIELDS: Fields = {
  requestId: isString, clientRequestId: isString, task: isString, at: isString, approval: isString,
  target: isObject, role: isString, mode: WORKER_MODE, folder: isString, timeoutMinutes: isNumber, continueOf: isString,
};
const DIRECT_REQUIRED = ['requestId', 'clientRequestId', 'task', 'at', 'approval'];
/** Pre-handoff usage without account data. */
const PRIOR_USAGE_FIELDS: Fields = { engine: ENGINE, model: isString, usage: orNull(isObject), engineModels: listOf(isString), costUsd: isNumber };
/** Omit accounts from run history. Retain only attempt times and reasons, excluding local PIDs. */
const RUN_FIELDS: Fields = {
  id: isString, kind: oneOf(['initial', 'followup', 'attempt', 'reassign']), attemptId: isString, turnId: isString, contract: isObject,
  engine: ENGINE, model: isString, effort: isString, speed: isString, end: isString, reportState: isString, report: isObject,
  contractMet: isBoolean, times: isObject, launches: listOf(isObject), usage: orNull(isObject), subUsage: isObject, usageScope: isString,
  costUsd: isNumber, boundary: isObject, rulesLoaded: listOf(isString), modelCalls: isNumber,
};
const RUN_REQUIRED = ['id', 'kind', 'turnId', 'contract', 'engine', 'model', 'times', 'launches'];
const LAUNCH_FIELDS: Fields = { at: isString, reason: oneOf(['start', 'retry-after-refusal']) };
const CONTRACT_FIELDS: Fields = { task: isString, done: listOf(isString), doneSource: oneOf(['input', 'task']), returns: isString };
const TIMES_FIELDS: Fields = { assignedAt: isString, launchedAt: isString, firstToolAt: isString, endedAt: isString, queuedAt: isString };
/**
 * Exclude local output files, supervisors, worker processes, PIDs, budgets, delivery history, pending approvals, write copies, pending applications, restart markers,
 * account and defaultAccount, handoffs containing account names and display-only fields.
 */
const DELEGATION_FIELDS: Fields = {
  id: isString, turnId: isString, status: oneOf(['completed', 'failed', 'timeout', 'stopped', 'interrupted', 'unknown']),
  mode: oneOf(['research', 'generate', 'command', 'write', 'check']), directory: isString, task: isString, createdAt: isString,
  engine: ENGINE, model: isString, command: isString, description: isString, timeoutMinutes: isNumber, exitCode: orNull(isNumber),
  outputTruncated: isBoolean, outputFileError: isString, outputFileErrorI18n: isObject, resultFileError: isString,
  unknownReason: isString, unknownReasonI18n: isObject, unknownProcess: oneOf(['alive', 'gone', 'unchecked']), unknownReleasedAt: isString,
  attempt: isNumber, retryOf: isString, followupOf: isString, followupCount: isNumber,
  stopReason: oneOf(['user', 'timeout', 'delete', 'closing']), completedAt: isString,
  result: isString, resultTruncated: isBoolean, hasResult: isBoolean, archived: isObject, partialResult: isString,
  toolFailures: listOf(isObject), error: isString, errorI18n: isObject, usage: orNull(isObject), engineModels: listOf(isString), costUsd: isNumber,
  deliveredTurnId: isString, correctedAt: isString, correctionDeliveredTurnId: isString,
  role: isString, policySource: isString, effort: isString, speed: isString, fallback: isString, fallbackI18n: isObject, startChoice: isObject,
  requested: isObject, deliveryCanceled: isTrue, interruption: oneOf(['app-exit']), origin: oneOf(['tool', 'direct']), direct: isObject,
  deadlineAt: isString, resolved: isObject, priorUsage: listOf(isObject), leftover: isString,
  activitySummary: isObject, activity: listOf(isObject), runs: listOf(isObject),
  outcome: oneOf(['done', 'partial', 'blocked', 'empty', 'unstructured']),
};
const DELEGATION_REQUIRED = ['id', 'turnId', 'status', 'mode', 'directory', 'task', 'createdAt'];

/** Rebuild targeted records (requested and direct) from the allowlist and reconstruct targets without accounts. */
function withTarget(value: unknown, fields: Fields, required: readonly string[]): Plain | undefined {
  const out = pick(value, fields, required);
  if (!out) return undefined;
  const target = out.target === undefined ? undefined : pick(out.target, TARGET_FIELDS, []);
  if (target) out.target = target;
  else delete out.target;
  return out;
}

/** Prepare a delegation for transfer or import. Reject invalid required fields with 'transfer-invalid-record'. */
export function transferDelegation(item: Delegation): Delegation {
  const out = pick(item, DELEGATION_FIELDS, DELEGATION_REQUIRED);
  if (!out) throw new Error('transfer-invalid-record');
  const requested = out.requested === undefined ? undefined : withTarget(out.requested, REQUESTED_FIELDS, []);
  if (requested) out.requested = requested;
  else delete out.requested;
  const direct = out.direct === undefined ? undefined : withTarget(out.direct, DIRECT_FIELDS, DIRECT_REQUIRED);
  if (direct) out.direct = direct;
  else delete out.direct;
  if (Array.isArray(out.priorUsage)) {
    out.priorUsage = out.priorUsage.flatMap(entry => {
      const usage = pick(entry, PRIOR_USAGE_FIELDS, ['engine', 'model']);
      return usage ? [usage] : [];
    });
  }
  if (Array.isArray(out.runs)) {
    out.runs = out.runs.flatMap(entry => {
      const run = pick(entry, RUN_FIELDS, RUN_REQUIRED);
      if (!run) return [];
      const contract = pick(run.contract, CONTRACT_FIELDS, ['done', 'doneSource']);
      const times = pick(run.times, TIMES_FIELDS, ['assignedAt']);
      if (!contract || !times) return [];
      run.contract = contract;
      run.times = times;
      run.launches = pickEach(run.launches, LAUNCH_FIELDS, ['at', 'reason']);
      return [run];
    });
  }
  return structuredClone(out) as unknown as Delegation;
}
