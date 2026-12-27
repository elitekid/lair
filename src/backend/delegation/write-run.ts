import { randomUUID } from 'node:crypto';
import { WRITE_BLOCKED_MAX, WRITE_FILES_ERROR_MAX } from '../../shared/delegation-write-limits';
import { lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ENGINE_LABELS, WRITE_ATTEMPTS_MAX, WRITE_IGNORED_NEW_MAX, type CheckpointRecord, type Delegation, type DelegateTargetInput, type DelegationAttempt, type DelegationStatus, type DelegationWrite, type EngineId, type Session, type Turn } from '../../shared/contracts';
import type { DelegationRun } from '../../shared/delegation-types';
import { wire, WireError, wireLocal, wireOf, type WireText } from '../../shared/i18n/wire';
import { wireReason } from '../wire-reason';
import type { ResolvedPolicy, RoleId, RoleTarget, WorkerModeId } from '../../shared/role-policy';
import type { ConversationLanguages } from '../conversation-language';
import { ENGINE_TEXT, engineText, type InstructionLanguage } from '../../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../../shared/engine-text-service';
import { appToolName } from '../app-tool-names';
import { HANDOFF_REASONS, workerLimitReason } from '../worker-limit';
import { targetAccountId, type ResolvedTarget } from '../role-policy-resolve';
import { unreachableTaskPaths, type BaseTreeLister } from './task-paths';
import { deadlineGuard, delegationMinutes, remainingMs, requestedInput, taskInputProblem, workerMinutes } from './tool';
import { newRunId, parseContractInput, workerTask } from './contract';
import { closeAttemptRun, emptyFailure, endRunOnly, firstToolTracker, lastAttemptRun, markLaunched, openRun, recordLaunch, runForLaunch } from './runs';
import { followupFields, retryLineage, type FollowupPlan } from './followup';
import { selectionFields } from './direct-request';
import { effectiveCapabilities } from './capabilities';
import { attemptAccount, attemptLive, collectChanges, createPlace, DIFF_TEXT_LIMIT, removePlace, resolveScope, settleAttempt, settleWriteRecord, workerDirectory, type WriteScope } from '../delegation-write';
import { clipText } from '../delegation-paths';
import { WorkerTimeoutError, type AccountRef, type CodingEngine, type WorkerPartial, type WorkerResult } from '../engine-contract';
import { attachActivity, type DelegationActivityTracker } from '../delegation-activity';
import { gitRunBytes } from '../git-changes';
import { queueDelivery } from '../delivery-queue';
import { RUNNING, message } from '../requests/common';
import type { DelegationPolicy } from '../requests/delegation-policy';
import { delegationFolder, within } from '../workspace';
import { delegationBase } from '../output-folder';
import { localLinkReady } from '../engine-run';
import { withoutStartNotice } from '../system-resources/owners';
import { engineInstallJob, engineUpdateRunning, installingMessage } from '../engine-children';
import type { SessionStore } from '../store';
import type { CheckpointVault } from '../checkpoints';
import type { BudgetRef } from '../../shared/request-budget';
import type { ChargeWhat } from '../request-budget';

/** Policy context for quota reassignment. used holds previously tried target indices in list order. */
export interface DelegationHandoff { policy: ResolvedPolicy; role: RoleId; used: Set<number> }
/** Direct delegation record shape (Delegation.direct). */
type DirectInfo = NonNullable<Delegation['direct']>;
type WorkerRunner = NonNullable<CodingEngine['runWorker']>;

/**
 * Wrap worker execution in last-minute preparation shared by research, generation, verification and writing.
 * After preparation, skip stopped workers and subtract elapsed time from the timeout. Preparation exceptions alone do not block launch.
 * With engine supplied, apply conversation server and context checks to local accounts. Fail with diagnostics before launch if insufficient.
 */
export function preparedWorker(run: WorkerRunner, prepare: (accountId: string | undefined, directory: string) => Promise<void>, engine: EngineId, commonRules: (home?: string, account?: string) => Promise<string | undefined>): WorkerRunner {
  return async input => {
    const deadline = Date.now() + input.timeoutMs;
    await prepare(input.account?.id, input.directory).catch(() => undefined);
    const stopped = () => Object.assign(new Error('Delegation stopped before the worker started.'), { name: 'AbortError' });
    // Include local checks (up to 120 seconds for model loading) in cancellation and timeout handling. Prioritize cancellation over concurrent errors.
    if (engine && !input.signal.aborted) await localLinkReady(engine, input.account?.provider, input.model, AbortSignal.any([input.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]))
      .catch(error => { throw input.signal.aborted ? stopped() : error; });
    if (input.signal.aborted) throw stopped();
    if (Date.now() >= deadline) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
    // Preserve original instructions. Assemble once for the current worker engine even on retry or reassignment.
    const rules = await commonRules(input.account?.home, input.account?.id);
    if (input.signal.aborted) throw stopped();
    if (Date.now() >= deadline) throw new WorkerTimeoutError(Math.round(input.timeoutMs / 60_000));
    const task = rules ? `${rules}\n\n${input.task}` : input.task;
    return withoutStartNotice(() => run({ ...input, task, timeoutMs: Math.max(1000, deadline - Date.now()) }));
  };
}

/** Truncate localized string arguments such as detail and detailEn to max characters. Leave messages without arguments unchanged. */
function clipDetailArgs(text: WireText | undefined, max: number): WireText | undefined {
  if (!text?.args) return text;
  return { ...text, args: Object.fromEntries(Object.entries(text.args).map(([name, value]) => [name, typeof value === 'string' ? clipText(value, max) : value])) };
}

/** Reason worker termination could not be verified after shutdown. */
const UNKNOWN_RESULT_TEXT = '작업자가 끝났는지 확인하지 못해 결과를 모르는 상태야. 사본은 남겨 뒀어.';

/** Assigned candidate target and account for distributed selection. target.index is its position in the role list. */
interface CandidateSlot { target: RoleTarget & { index?: number }; account?: { id: string; name: string } }

/**
 * Check treeReaped after worker exit on the result, then the error, then the error's partial.
 * True confirms no survivors. False means survivors or failed verification. Null or undefined means unchecked and permits normal collection and automatic application.
 */
function reapVerdict(result: WorkerResult | undefined, error: unknown, partial: Partial<WorkerResult> | undefined): boolean | null | undefined {
  // Test only. Simulate cleanup failure because surviving SIGKILL cannot be reproduced reliably. Read this environment variable only here.
  if (process.env.LAIR_NEXT_TEST_REAP_VERDICT === 'false') return false;
  const fromError = (error as { treeReaped?: boolean | null } | undefined)?.treeReaped;
  return result?.treeReaped ?? fromError ?? partial?.treeReaped;
}

/** Safely extract the remaining copy location when createPlace throws after failing to remove it. */
function leftoverOf(error: unknown): DelegationAttempt['place'] {
  const value = (error as { leftover?: unknown } | null | undefined)?.leftover;
  if (!value || typeof value !== 'object') return undefined;
  const { kind, dir } = value as { kind?: unknown; dir?: unknown };
  return (kind === 'worktree' || kind === 'copy') && typeof dir === 'string' ? { kind, dir } : undefined;
}

/** Without a worker result, close only this candidate's latest open run with its final state. Preserve closed runs and other candidates. */
function closeOpenAttemptRun(item: Delegation, attemptId: string, status: DelegationAttempt['status'], at: string): void {
  const run = lastAttemptRun(item.runs, attemptId);
  if (run && !run.end && status !== 'preparing') endRunOnly(run, status, at);
}

/** Baseline refusal reason including text, excluded starting directory and instruction paths missing from the copy. */
type BaselineProblem = string | { excluded: string } | { unreachable: string[] };

/** Check HEAD for tracked files under rel. Assume none outside Git or on nonzero exit, timeout or exception. */
async function trackedInHead(write: Pick<DelegationWrite, 'root' | 'git'>, rel: string, signal: AbortSignal): Promise<boolean> {
  if (!write.git) return false;
  try {
    const listed = await gitRunBytes(write.root, ['ls-tree', '-r', '--name-only', 'HEAD', '--', rel], { timeoutMs: 8000, limit: 4096, signal });
    return !listed.timedOut && listed.code === 0 && listed.stdout.length > 0;
  } catch { return false; }
}

/**
 * Return the root-relative starting directory if it contains files on disk but neither the baseline nor HEAD includes any under it.
 * Use snapshot rules even when info/exclude differs. HEAD files populate the copy at checkout. Allow on read failure.
 */
async function excludedStart(listTree: BaseTreeLister, write: Pick<DelegationWrite, 'root' | 'git' | 'scopeRel' | 'startRel'>, signal: AbortSignal): Promise<string | undefined> {
  const rel = [write.scopeRel, write.startRel].filter(Boolean).join('/');
  if (!rel) return undefined;
  try {
    for (const path of (await listTree(signal)).keys()) if (path.startsWith(`${rel}/`)) return undefined;
    const folders = [join(write.root, ...rel.split('/'))];
    while (folders.length) {
      const folder = folders.pop()!;
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (entry.name === '.git') continue;
        if (entry.isDirectory()) folders.push(join(folder, entry.name));
        else return await trackedInHead(write, rel, signal) ? undefined : rel;
      }
    }
  } catch { /* Allow on read failure. */ }
  return undefined;
}

/** Dependencies for write delegation, excluding the service object, settings and engine map. */
export interface WriteRunDeps {
  session: (id: string) => Session | undefined;
  closing: () => boolean;
  maintenance: () => boolean;
  policySetting: () => ReturnType<DelegationPolicy['setting']>;
  textLanguageOf: (session: Pick<Session, 'instructionLanguage'> | undefined) => InstructionLanguage;
  engineLanguageOf: (session: Pick<Session, 'instructionLanguage'> | undefined) => InstructionLanguage;
  workerAnswerLine: ConversationLanguages['workerAnswerLine'];
  /** language identifies the refusal reader's language. */
  resolveTarget: (session: Session, policy: ResolvedPolicy, mode: WorkerModeId, given: { target?: DelegateTargetInput; role?: RoleId; fromSchedule?: boolean; writeAttempts?: number }, calling: Turn | undefined, language: InstructionLanguage) => { selected?: ResolvedTarget; error?: string };
  /** Select one target per candidate starting with first, preferring unassigned accounts. */
  spreadTargets: (session: Session, policy: ResolvedPolicy, role: RoleId, first: ResolvedTarget, count: number) => Array<RoleTarget & { index?: number }>;
  workerAccount: (sessionId: string, turnId: string, engine: EngineId, accountId: string | undefined, useCredits?: boolean) => { ref?: AccountRef; account?: { id: string; name: string }; error?: string; errorI18n?: WireText };
  delegationMain: (session: Session) => { engine: EngineId; account?: string } | undefined;
  /** Bound engine worker function, or undefined if unavailable. */
  findWorker: (engine: EngineId) => WorkerRunner | undefined;
  /** Bound engine worker function. Throw if unavailable. */
  bindWorker: (engine: EngineId, projectPath: string, memoryOff?: boolean) => WorkerRunner;
  /** Whether the engine supports write workers. */
  writeSupported: (engine: EngineId) => boolean;
  store: Pick<SessionStore, 'save' | 'readCheckpoint' | 'directory'>;
  checkpoints: CheckpointVault;
  storageFailed: (error: unknown) => void;
  reportError: (text: string) => void;
  changed: () => void;
  /** Register a delegation run with the write marker. */
  trackRun: (id: string, run: { sessionId: string; controller: AbortController; done: Promise<void>; write: true }) => void;
  /** Remove the run and its progress indicator together. */
  dropRun: (id: string) => void;
  noSteerTail: (turn: Turn | undefined, session: Session | undefined) => string;
  writeItem: (sessionId: string, delegationId: string) => { session: Session; item: Delegation; write: DelegationWrite } | undefined;
  saveSessionQuietly: (session: Session, id: string) => void;
  activity: Pick<DelegationActivityTracker, 'record' | 'markDropped' | 'take' | 'drop'>;
  markWorkerLimited: (engine: EngineId, accountId: string | undefined, error: unknown) => void;
  handoffTarget: (session: Session, item: Delegation, reason: keyof typeof HANDOFF_REASONS, from: { engine: EngineId; model: string; account?: { id: string; name: string } },
    mode: WorkerModeId, ctx: DelegationHandoff, update: boolean, note?: string) => { engine: EngineId; model: string; effort?: string; speed?: string; account?: { id: string; name: string }; ref?: AccountRef } | undefined;
  settleDelivery: (session: Session, id: string) => void;
  drain: (session: Session) => void;
  /** Identify scheduled requests via fromScheduleRun in schedule-credit-stop.ts to prevent automatic post-quota credit use. */
  fromSchedule: (sessionId: string, turnId: string) => boolean;
  /** Charge before each candidate launch. Return refuse for models and refuseText for users on rejection, or an empty object without a budget. */
  chargeForWrite: (sessionId: string, turnId: string, human: boolean, what: ChargeWhat) => { ref?: BudgetRef; refuse?: string; refuseText?: string; refuseI18n?: WireText };
  /** Delegation runtime now counts toward the budget. */
  delegationStarted: (sessionId: string, delegationId: string) => void;
  /** After completion and queueing, count failures and evaluate budget closure. */
  delegationDone: (sessionId: string, delegationId: string) => void;
}

/** Start and run write delegations, collect candidate results and finalize. */
export class WriteRunner {
  constructor(private readonly deps: WriteRunDeps) {}

  /**
   * Validate arguments, paths and limits. Record preparing candidates, reserve a slot and finish the baseline before acknowledging acceptance.
   * Create each copy, run its worker and snapshot results in the background. Keep the original directory untouched.
   */
  async startWrite(sessionId: string, turnId: string, args: Record<string, unknown>, signal: AbortSignal, policy: ResolvedPolicy, given: { target?: DelegateTargetInput; role?: RoleId; fromSchedule?: boolean }, retry: boolean | string = false, direct?: DirectInfo, startedAt = Date.now(), followup?: FollowupPlan, earlierId?: string): Promise<{ text: string; isError?: boolean }> {
    const refuse = (text: string) => ({ text, isError: true });
    // Select refusal language by reader. Use text for direct requests and retries, engine for model calls.
    const reader = (of: Session | undefined = this.deps.session(sessionId)): InstructionLanguage => direct || retry ? this.deps.textLanguageOf(of) : this.deps.engineLanguageOf(of);
    const R = engineText(ENGINE_TEXT.delegateResults, reader());
    const role = given.role;
    const first = this.deps.session(sessionId);
    let setting = this.deps.policySetting();
    if (!first || this.deps.closing()) return refuse(R.appChanged);
    const picked = this.deps.resolveTarget(first, policy, 'write', given, direct ? undefined : first.turns.find(item => item.id === turnId), reader(first));
    if (!picked.selected) return refuse(picked.error!);
    let selected: ResolvedTarget = picked.selected;
    setting = { ...setting, engine: selected.engine, model: selected.model };
    if (this.deps.maintenance()) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, reader()));
    if (!setting.enabled) return refuse(R.disabled);
    const worker = this.deps.findWorker(setting.engine);
    if (!worker) return refuse(R.appChanged);
    if (!this.deps.writeSupported(setting.engine)) return refuse(engineText(SERVICE_ENGINE_TEXT.modeUnsupported, reader())(ENGINE_LABELS[setting.engine], 'write'));
    if (engineInstallJob(setting.engine)) return refuse(installingMessage(setting.engine, reader()));
    const task = typeof args.task === 'string' ? args.task.trim() : '';
    const taskProblem = taskInputProblem(task, reader()); if (taskProblem) return refuse(taskProblem);
    const parsedContract = parseContractInput(args, 'write', reader(first));
    if (parsedContract.error !== undefined) return refuse(parsedContract.error);
    let attempts = 1;
    if (args.attempts !== undefined) {
      if (typeof args.attempts !== 'number' || !Number.isInteger(args.attempts) || args.attempts < 1 || args.attempts > WRITE_ATTEMPTS_MAX) return refuse(R.attemptsRange(WRITE_ATTEMPTS_MAX));
      attempts = args.attempts;
    }
    const sized = delegationMinutes('write', args.timeoutMinutes, reader());
    if (sized.error) return refuse(sized.error);
    const minutes = sized.minutes;
    const calling = direct ? undefined : first.turns.find(item => item.id === turnId);
    if (!direct && !calling) return refuse(R.callerMissing);
    let target = first.projectPath;
    let base = first.projectPath;
    if (args.directory !== undefined && args.directory !== '') {
      if (typeof args.directory !== 'string') return refuse(R.directoryUnknown);
      ({ base, target } = delegationBase(first, resolve(first.projectPath, args.directory.trim()), this.deps.store.directory));
      if (!within(base, target)) return refuse(R.directoryOutside);
      try { if (!(await lstat(target)).isDirectory()) return refuse(R.directoryNotFolder); }
      catch { return refuse(R.directoryMissing); }
    }
    let directory: string;
    let scope: WriteScope;
    try {
      directory = delegationFolder(base, target);
      // Root copies at the results directory regardless of parent repository to exclude sibling conversation results.
      scope = base === first.projectPath ? await resolveScope(base, directory)
        : { root: await realpath(base), git: false, scopeRel: '', startRel: relative(await realpath(base), directory).split(sep).join('/') };
      if (scope.startRel.startsWith('..') || isAbsolute(scope.startRel)) throw new Error(R.directoryOutside);
    } catch (error) {
      const said = wireOf(error);
      return refuse(R.writeNotStarted(said ? wireLocal(said, message(error), reader()) : message(error)));
    }
    // State may change during path checks. Reserve the slot and register the record synchronously together.
    const session = this.deps.session(sessionId);
    const callingTurn = direct ? undefined : session?.turns.find(item => item.id === turnId);
    if (!session || signal.aborted || this.deps.closing() || (!direct && (!callingTurn || (!retry && !RUNNING.has(callingTurn.status))))) return refuse(R.appChanged);
    if (this.deps.maintenance()) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, reader()));
    const latest = this.deps.policySetting();
    if (!latest.enabled) return refuse(R.disabled);
    const gate = followup?.gate();
    if (gate) return refuse(gate);
    const human = Boolean(direct) || Boolean(retry);
    const fromSchedule = given.fromSchedule || selected.fromSchedule || (!human && this.deps.fromSchedule(sessionId, turnId));
    const again = this.deps.resolveTarget(session, policy, 'write', { ...given, fromSchedule, writeAttempts: attempts }, callingTurn, reader(session));
    if (!again.selected) return refuse(again.error!);
    selected = again.selected;
    setting = { ...setting, engine: selected.engine, model: selected.model };
    // An engine update may have acquired the lock during path checks. Reject now to avoid a failed launch.
    if (engineUpdateRunning(setting.engine)) return refuse(installingMessage(setting.engine, reader()));
    // Preserve scheduled AI origin through candidate execution even for direct requests.
    const useCredits = !(fromSchedule || selected.fromSchedule);
    // Use the target account or inherit the main account for matching engines. Recheck before launching each candidate.
    const workerAccount = this.deps.workerAccount(sessionId, turnId, setting.engine, targetAccountId({ engine: setting.engine, model: setting.model, account: selected.account }, this.deps.delegationMain(session), policy.rules.delegationAccounts), useCredits);
    if (workerAccount.error) return refuse(human ? wireLocal(workerAccount.errorI18n, workerAccount.error, reader()) : workerAccount.error);
    // Check the wrapped length including completion conditions against the 20,000-character storage limit to prevent record loss on restart.
    const writeTask = workerTask({ task, mode: 'write', contract: parsedContract.contract, runId: newRunId(), language: this.deps.engineLanguageOf(session), carry: followup?.carry, baseline: followup?.baseline });
    if (writeTask.length > 20_000) return refuse(engineText({
      ko: /* i18n-keep: Sentence returned as an AI tool result */ '완료 조건과 이어 맡기기 문맥을 포함한 작업 지시가 20,000자를 넘습니다. task 또는 완료 조건을 줄이세요.',
      en: 'The task with completion criteria and continuation context exceeds 20,000 characters. Shorten task or the completion criteria.',
    }, reader()));
    const id = randomUUID();
    const now = new Date().toISOString();
    const recordRole = role ?? selected.listRole;
    // Distribute accounts synchronously only across multiple candidates selected from role lists without explicit targets.
    // Check each assigned account and reuse the first target and account if blocked. Single candidates keep the original selection.
    const spread = selected.listRole && selected.resolved.by !== 'target' && attempts > 1
      ? selected.writeTargets ?? this.deps.spreadTargets(session, policy, selected.listRole, selected, attempts) : undefined;
    const firstSlot: CandidateSlot = { target: selected, ...(workerAccount.account ? { account: workerAccount.account } : {}) };
    const slots: CandidateSlot[] = Array.from({ length: attempts }, (_, position) => {
      const target = spread?.[position];
      if (!target || target === spread?.[0]) return firstSlot;
      const judged = this.deps.workerAccount(sessionId, turnId, target.engine, targetAccountId({ engine: target.engine, model: target.model, account: target.account }, this.deps.delegationMain(session), policy.rules.delegationAccounts), useCredits);
      if (judged.error) return firstSlot;
      return { target, ...(judged.account ? { account: judged.account } : {}) };
    });
    const delegation: Delegation = { id, turnId, engine: setting.engine, model: setting.model, mode: 'write', directory, timeoutMinutes: minutes, status: 'running', createdAt: now,
      task: writeTask,
      deadlineAt: new Date(startedAt + minutes * 60_000).toISOString(),
      ...selectionFields(selected, workerAccount.account, recordRole, direct, direct ? undefined : requestedInput(args, given)),
      ...(followup ? followupFields(followup.prev) : {}), ...retryLineage(session.delegations ?? [], earlierId),
      write: { root: scope.root, git: scope.git, scopeRel: scope.scopeRel, startRel: scope.startRel, attemptsRequested: attempts,
        attempts: Array.from({ length: attempts }, (_, index): DelegationAttempt => {
          // Record separate targets and accounts only for distributed candidates. Mark defaultAccount to prevent inheriting the delegation account.
          const slot = spread ? slots[index] : undefined;
          if (!slot) return { id: randomUUID(), index: index + 1, engine: setting.engine, model: setting.model, ...(selected.effort ? { effort: selected.effort } : {}), ...(selected.speed ? { speed: selected.speed } : {}), ...(workerAccount.account ? { account: workerAccount.account } : {}), status: 'preparing', startedAt: now };
          return { id: randomUUID(), index: index + 1, engine: slot.target.engine, model: slot.target.model, ...(slot.target.effort ? { effort: slot.target.effort } : {}),
            ...(slot.target.speed ? { speed: slot.target.speed } : {}), ...(slot.account ? { account: slot.account } : { defaultAccount: true as const }), status: 'preparing', startedAt: now };
        }) } };
    // Open an attempt run per candidate for runAttempt to select.
    delegation.runs = delegation.write!.attempts.map(attempt => openRun({ kind: 'attempt', attemptId: attempt.id, turnId, contract: parsedContract.contract, engine: attempt.engine, model: attempt.model,
      ...(attempt.effort ? { effort: attempt.effort } : {}), ...(attempt.speed ? { speed: attempt.speed } : {}), ...(attempt.account ? { account: attempt.account } : {}), assignedAt: new Date(startedAt).toISOString() }));
    // Record the associated budget. Reject paused budgets here and charge each candidate in runAttempt just before launch.
    const attached = this.deps.chargeForWrite(sessionId, turnId, human, {});
    if (attached.refuse) {
      // For direct requests, throw localized errors as for excluded starting directories to preserve the service return type.
      if (direct && attached.refuseI18n) throw new WireError(attached.refuseI18n);
      return refuse(human ? attached.refuseText! : attached.refuse);
    }
    if (attached.ref) delegation.budgetId = attached.ref.budgetId;
    session.delegations = [...(session.delegations ?? []), delegation];
    try { this.deps.store.save(session, { delegationId: delegation.id }); }
    catch (error) {
      session.delegations = session.delegations.filter(item => item !== delegation);
      this.deps.storageFailed(error);
      return refuse(R.saveFailed(message(error)));
    }
    const controller = new AbortController();
    let baselineDone!: (problem?: BaselineProblem) => void;
    const baseline = new Promise<BaselineProblem | undefined>(resolveBaseline => { baselineDone = resolveBaseline; });
    const languageLine = this.deps.workerAnswerLine(callingTurn, session, task, earlierId);
    const handoff: DelegationHandoff | undefined = selected.listRole && selected.index !== undefined ? { policy, role: selected.listRole, used: new Set([selected.index]) } : undefined;
    // Initialize used with only the actual candidate target index, defaulting to the delegation index without distribution.
    const usedSlot = new Map<string, number>();
    if (spread) delegation.write!.attempts.forEach((attempt, position) => { const index = slots[position].target.index; if (index !== undefined) usedSlot.set(attempt.id, index); });
    const done = this.runWrite(sessionId, id, controller, languageLine, baselineDone, handoff, usedSlot, human, useCredits).catch(error => this.deps.reportError(`쓰기 위임 처리 중 오류가 났습니다. ${message(error)}`));
    this.deps.trackRun(id, { sessionId, controller, done, write: true });
    this.deps.delegationStarted(sessionId, id);
    this.deps.changed();
    // Capture the original directory at acceptance by completing the baseline before acknowledging.
    const problem = await baseline;
    if (typeof problem === 'object' && 'unreachable' in problem) {
      // Reject instructions referencing paths excluded from the copy to avoid empty worker results.
      const paths = problem.unreachable.join(', ');
      if (direct) throw new WireError(wire('wireWork.deleg.write.taskPathsMissing', { paths }));
      return refuse(R.writeTaskPathsMissing(paths));
    }
    if (typeof problem === 'object') {
      // Reject excluded starting directories. Throw localized errors for direct requests to preserve the service return type.
      if (direct) throw new WireError(wire('wireWork.deleg.write.startExcluded', { path: problem.excluded }));
      return refuse(R.writeStartExcluded(problem.excluded));
    }
    if (problem) return refuse(R.writeNotStarted(problem));
    // Choose the apply tool name for the calling request's engine. Direct delegation uses the bare name.
    const applyName = appToolName(callingTurn?.execution?.engine, 'apply_delegation');
    const A = engineText(ENGINE_TEXT.delegateResults, this.deps.engineLanguageOf(session));
    const accepted = A.writeAccepted(id.slice(0, 8), ENGINE_LABELS[setting.engine], setting.model, attempts, minutes, applyName);
    return { text: accepted + this.deps.noSteerTail(callingTurn, session) + (followup?.ignoredNotice ? `\n${followup.ignoredNotice}` : '') };
  }

  /** Capture the baseline, run each candidate via runAttempt and collect results. baselineDone signals completion or a failure reason. */
  private async runWrite(sessionId: string, id: string, controller: AbortController, languageLine: string | undefined,
    baselineDone: (problem?: BaselineProblem) => void, handoff: DelegationHandoff | undefined, usedSlot: ReadonlyMap<string, number>, human: boolean, useCredits: boolean): Promise<void> {
    const find = () => this.deps.writeItem(sessionId, id);
    const first = find();
    if (!first) { baselineDone('위임 기록을 찾지 못했어.'); return; }
    const abandon = (problem: BaselineProblem): void => {
      // Baseline failure prevented launch. Remove the record and reject without delivering a result.
      this.deps.dropRun(id);
      // Before removing a failed preparation record, retrieve its budget reference and close the budget if its owner conversation is idle.
      this.deps.delegationDone(sessionId, id);
      first.session.delegations = (first.session.delegations ?? []).filter(item => item.id !== id);
      try { this.deps.store.save(first.session); } catch (error) { this.deps.storageFailed(error); }
      this.deps.changed();
      baselineDone(problem);
    };
    let base: CheckpointRecord;
    // Combine stop and deadline signals for setup. Await baseline cleanup directly to retain ownership. Since it locks the same key and blocks acceptance, use its default 30 seconds without an explicit deadline.
    const guard = deadlineGuard(first.item.deadlineAt);
    const prepared = AbortSignal.any([controller.signal, guard.signal]);
    const timeoutText = `준비가 제한 시간(${workerMinutes(first.item)}분) 안에 끝나지 않았어.`;
    const stoppedText = engineText(SERVICE_ENGINE_TEXT.writeBaselineStopped, this.deps.textLanguageOf(first.session));
    try {
      // Keep the baseline outside the active request's chain to preserve changed-file and rewind checks for the same key.
      const taken = await this.deps.checkpoints.snapshot({ key: first.write.root, dir: first.write.root, sessionId, turnId: first.item.turnId, stage: 'op', opId: id, opPhase: 'before', owner: 'outside', detached: true,
        signal: prepared });
      // Distinguish delegation cancellation from deadline expiry after completion.
      if (controller.signal.aborted) { abandon(stoppedText); return; }
      if (guard.signal.aborted) { abandon(timeoutText); return; }
      if (!taken.ok) { abandon(`원래 폴더의 기준 스냅숏을 남기지 못했어. ${taken.reason}`); return; }
      base = taken.record;
    } catch (error) { abandon(controller.signal.aborted ? stoppedText : guard.signal.aborted ? timeoutText : message(error)); return; }
    finally { guard.clear(); }
    if (this.deps.closing()) { abandon('앱 상태가 바뀌어 시작하지 않았어.'); return; }
    // Check once per submission. Reject missing baseline starting directories before launching workers in empty copies.
    // Share one baseline file listing between starting directory and instruction path checks.
    let tree: Promise<Map<string, unknown>> | undefined;
    const baseTree: BaseTreeLister = (signal, deadline) => (tree ??= this.deps.checkpoints.listTree(base.id, signal, false, deadline));
    const excluded = await excludedStart(baseTree, first.write, controller.signal);
    if (excluded) { abandon({ excluded }); return; }
    // Bound path checks by the delegation deadline and reject immediately on cancellation or expiry to unblock acceptance.
    const check = deadlineGuard(first.item.deadlineAt);
    let unreachable: string[];
    try { unreachable = await unreachableTaskPaths(baseTree, first.write, first.item.task ?? '', AbortSignal.any([controller.signal, check.signal]), check.deadline); }
    catch (error) { abandon(controller.signal.aborted ? stoppedText : check.signal.aborted ? timeoutText : message(error)); return; }
    finally { check.clear(); }
    if (unreachable.length) { abandon({ unreachable }); return; }
    first.write.baseCheckpoint = base.id;
    try { this.deps.store.save(first.session, { delegationId: id }); }
    catch (error) { this.deps.storageFailed(error); abandon(`위임 기록을 저장하지 못했어. ${message(error)}`); return; }
    baselineDone();
    await Promise.all(first.write.attempts.map(attempt => this.runAttempt(sessionId, id, attempt.id, base, controller, languageLine,
      handoff && { ...handoff, used: new Set(usedSlot.has(attempt.id) ? [usedSlot.get(attempt.id)!] : handoff.used) }, human, useCredits)));
    await this.finishWrite(sessionId, id, false);
  }

  /** Create a copy, verify its starting snapshot, run the worker and capture results and changes. Other candidates continue on failure. */
  private async runAttempt(sessionId: string, id: string, attemptId: string, base: CheckpointRecord,
    controller: AbortController, languageLine: string | undefined, handoff: DelegationHandoff | undefined, human: boolean, useCredits: boolean): Promise<void> {
    const current = () => {
      const found = this.deps.writeItem(sessionId, id);
      const attempt = found?.write.attempts.find(entry => entry.id === attemptId);
      return found && attempt ? { ...found, attempt } : undefined;
    };
    const end = (status: DelegationAttempt['status'], error?: string, leftover?: DelegationAttempt['place'], errorI18n?: WireText): void => {
      const found = current();
      if (!found) return;
      // Record leftover copy locations after failed preparation. Set placeRemoved only on actual removal.
      if (leftover) found.attempt.place = leftover;
      found.attempt.status = status;
      found.attempt.completedAt = new Date().toISOString();
      delete found.attempt.pid; delete found.attempt.pidStartedAt;
      closeOpenAttemptRun(found.item, attemptId, status, found.attempt.completedAt);
      if (error) {
        found.attempt.error = error.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '');
        if (errorI18n) found.attempt.errorI18n = errorI18n; else delete found.attempt.errorI18n;
      }
      this.deps.saveSessionQuietly(found.session, id);
      this.deps.changed();
    };
    const first = current();
    if (!first) return;
    if (controller.signal.aborted) { end('stopped'); return; }
    // On quota or overload, retry this candidate on the next target with a new copy and run. Preserve the delegation target.
    let engine = first.attempt.engine;
    let model = first.attempt.model;
    let effort = first.attempt.effort ?? first.item.effort;
    // Use candidate speed alone to preserve an absent speed even when the delegation has one.
    let speed = first.attempt.speed;
    let account: { id: string; name: string } | undefined = attemptAccount(first.item, first.attempt);
    let runner = this.deps.bindWorker(engine, first.item.directory ?? first.session.projectPath, first.session.memoryOff);
    let error: unknown;
    let status: DelegationStatus = 'failed';
    let reapFailed = false;
    let rerun = false;
    for (;;) {
    let made: Awaited<ReturnType<typeof createPlace>>;
    // Combine stop and deadline signals. Await createPlace directly so it can stop between steps and clean up its own work.
    const prep = deadlineGuard(first.item.deadlineAt);
    const prepared = AbortSignal.any([controller.signal, prep.signal]);
    try {
      made = await createPlace({ vault: this.deps.checkpoints, dataDir: this.deps.store.directory, root: first.write.root, git: first.write.git, delegationId: id, attemptId,
        sessionId, turnId: first.item.turnId, base, signal: prepared, ...(prep.deadline !== undefined ? { deadlineAt: prep.deadline } : {}) });
    } catch (prepFailure) {
      // Map delegation cancellation to stopped and deadline expiry to timeout.
      const leftover = leftoverOf(prepFailure);
      if (controller.signal.aborted) { end('stopped', undefined, leftover); return; }
      if (prep.signal.aborted) { end('timeout', `사본 준비가 제한 시간(${workerMinutes(first.item)}분) 안에 끝나지 않았어.`, leftover, wire('wireWork.deleg.prepare.timeout', { minutes: workerMinutes(first.item) })); return; }
      end('failed', `사본을 만들지 못했어. ${message(prepFailure)}`, leftover, wireOf(prepFailure) ?? wire('wireWork.deleg.prepare.failed', { detail: wireReason(prepFailure).reason, ...{ detailEn: wireReason(prepFailure).reasonEn } })); return;
    } finally { prep.clear(); }
    if (this.deps.closing()) {
      // On shutdown, remove the copy before returning. Save its location on the candidate if removal fails.
      const removed = await removePlace(this.deps.store.directory, made.place, first.write.root).then(() => true, () => false);
      const live = removed ? undefined : current();
      if (live) {
        live.attempt.place = made.place;
        live.attempt.startCheckpoint = made.start.id;
        this.deps.saveSessionQuietly(live.session, id);
      }
      return;
    }
    const placed = current();
    if (!placed) { await removePlace(this.deps.store.directory, made.place, first.write.root).catch(() => undefined); return; }
    if (controller.signal.aborted) {
      // If stopped before launch, remove the unchanged copy immediately. Mark removal only on success and preserve its location on failure.
      const removed = await removePlace(this.deps.store.directory, made.place, first.write.root).then(() => true, () => false);
      const stopped = current();
      if (!stopped) return;
      if (removed) stopped.attempt.placeRemoved = { at: new Date().toISOString(), reason: 'no-changes' };
      else stopped.attempt.place = made.place;
      end('stopped');
      return;
    }
    placed.attempt.place = made.place;
    placed.attempt.startCheckpoint = made.start.id;
    placed.attempt.status = 'running';
    this.deps.saveSessionQuietly(placed.session, id);
    this.deps.changed();
    // Copy preparation and reassigned runs share a deadline. If exhausted, time out before launching.
    const left = remainingMs(placed.item);
    if (left <= 0) { const timeoutError = new WorkerTimeoutError(workerMinutes(placed.item)); await this.captureAttempt(sessionId, id, attemptId, 'timeout', timeoutError.message, false, true, wireOf(timeoutError)); return; }
    // Recheck the account immediately before launch. Fail the candidate on changes without falling back to the default account.
    const ready = this.deps.workerAccount(sessionId, placed.item.turnId, engine, account?.id, !rerun && useCredits);
    if (ready.error) { await this.captureAttempt(sessionId, id, attemptId, 'failed', ready.error, false, true, ready.errorI18n); return; }
    // Charge one delegation per candidate start and one additional retry for quota or overload reassignment. On refusal, fail with the reason before launch.
    const charged = this.deps.chargeForWrite(sessionId, placed.item.turnId, human, { delegations: 1, ...(rerun ? { retries: 1 } : {}) });
    if (charged.refuse) { await this.captureAttempt(sessionId, id, attemptId, 'failed', charged.refuseText); return; }
    let outcome: { result?: WorkerResult; error?: unknown };
    const tracker = firstToolTracker();
    // Resolve the run by ID each time because conversation cloning can invalidate retained objects.
    let runId: string | undefined;
    const runOf = (): DelegationRun | undefined => (runId ? current()?.item.runs?.find(entry => entry.id === runId) : undefined);
    try {
      placed.attempt.workerStarted = true;
      // Empty starting directories disappear from snapshot copies. Launching there would report a missing executable.
      const startDir = workerDirectory(made.place, placed.write);
      await mkdir(startDir, { recursive: true });
      const launching = current();
      if (launching?.item.runs?.some(entry => entry.attemptId === attemptId)) {
        const launchRun = runForLaunch(launching.item.runs, { engine, model, effort, speed, ...(account ? { account } : {}) }, new Date().toISOString(), attemptId);
        markLaunched(launchRun, new Date().toISOString());
        runId = launchRun.id;
      }
      const result = await runner({ directory: startDir, model, effort, ...(speed ? { speed } : {}), mode: 'write', capabilities: effectiveCapabilities(engine, 'write'), task: placed.item.task, signal: controller.signal,
        timeoutMs: Math.max(1000, left), instructionLanguage: this.deps.engineLanguageOf(this.deps.session(sessionId)), textLanguage: this.deps.textLanguageOf(this.deps.session(sessionId)), writeRoot: made.place.dir, ...(ready.ref ? { account: ready.ref } : {}),
        // Prefix activity IDs with candidate numbers to prevent collisions.
        onActivity: tracker.wrap(item => this.deps.activity.record(sessionId, id, { ...item, id: `${first.attempt.index}:${item.id}` })), onActivityDropped: () => this.deps.activity.markDropped(sessionId, id), ...(languageLine ? { answerLanguageLine: languageLine } : {}),
        onPid: (pid, startedAt) => {
          const live = current();
          if (!live) return;
          live.attempt.pid = pid;
          live.attempt.pidStartedAt = startedAt;
          const launched = runOf();
          if (launched) recordLaunch(launched, { pid, at: new Date().toISOString() });
          this.deps.saveSessionQuietly(live.session, id);
        } }).then(value => tracker.stamp(value), failure => { tracker.stampError(failure, runOf); throw failure; });
      outcome = { result };
    } catch (error) { outcome = { error }; }
    // During shutdown, only append received activities. recoverWriteDelegations terminates remaining workers and collects results on restart.
    if (this.deps.closing()) { this.keepWriteActivity(sessionId, id); return; }
    error = outcome.error;
    const partial = outcome.result ?? (error as { partial?: Partial<WorkerResult> } | undefined)?.partial;
    status = outcome.result ? 'completed' : error instanceof WorkerTimeoutError ? 'timeout' : error instanceof Error && error.name === 'AbortError' ? 'stopped' : 'failed';
    // Record write candidate quota failures regardless of reassignment availability.
    if (status === 'failed') this.deps.markWorkerLimited(engine, account?.id, error);
    const done = current();
    if (!done) return;
    // Store only the first 10,000 answer characters and include up to 6,000 in result text.
    if (partial?.reply) done.attempt.reply = partial.reply.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, '');
    // Retain available answer fragments and tool diagnostics on failure or stop. Leave missing answers absent.
    if (!outcome.result && partial?.partialReply?.trim()) done.attempt.partialReply = partial.partialReply.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/, '');
    if (partial?.toolFailures?.length) done.attempt.toolFailures = partial.toolFailures.slice(0, 20);
    if (partial?.usage !== undefined) done.attempt.usage = partial.usage;
    if (partial?.models?.length) done.attempt.engineModels = partial.models;
    if (partial?.costUsd !== undefined) done.attempt.costUsd = partial.costUsd;
    // Resolve by run ID and record worker facts and outcome alongside candidate usage. Persist together below or during reassignment or captureAttempt.
    const doneRun = runId ? done.item.runs?.find(entry => entry.id === runId) : undefined;
    if (doneRun) closeAttemptRun(doneRun, { status, endedAt: new Date().toISOString(), worker: partial });
    // False cleanup status means surviving processes or verification failure. Flag the candidate and finalize the message in captureAttempt.
    reapFailed = reapVerdict(outcome.result, error, partial) === false;
    if (reapFailed) done.attempt.reapFailed = true;
    if (partial || reapFailed) this.deps.saveSessionQuietly(done.session, id); // Persist replies and usage while awaiting the result snapshot.
    // After quota or overload without results, remove the copy and retry the same candidate on a fresh copy if another target exists. Skip reassignment on cleanup failure.
    if (status === 'failed' && handoff && !reapFailed && !controller.signal.aborted && !outcome.result) {
      const reason = workerLimitReason(engine, error);
      const live = current();
      const next = reason && live ? this.deps.handoffTarget(live.session, live.item, reason, { engine, model, ...(account ? { account } : {}) }, 'write', handoff, false, `후보 ${live.attempt.index}: `) : undefined;
      if (live && next) {
        const place = live.attempt.place;
        // Retain previous account and usage separately across reassignment.
        live.attempt.priorUsage = [...(live.attempt.priorUsage ?? []), { engine, model, ...(account ? { account } : {}),
          ...(live.attempt.usage !== undefined ? { usage: live.attempt.usage } : {}), ...(live.attempt.engineModels?.length ? { engineModels: live.attempt.engineModels } : {}),
          ...(live.attempt.costUsd !== undefined ? { costUsd: live.attempt.costUsd } : {}) }];
        for (const key of ['place', 'startCheckpoint', 'workerStarted', 'pid', 'pidStartedAt', 'reply', 'partialReply', 'toolFailures', 'usage', 'engineModels', 'costUsd'] as const) delete live.attempt[key];
        live.attempt.status = 'preparing';
        live.attempt.engine = next.engine; live.attempt.model = next.model;
        if (next.effort) live.attempt.effort = next.effort; else delete live.attempt.effort;
        if (next.speed) live.attempt.speed = next.speed; else delete live.attempt.speed;
        if (next.account) live.attempt.account = next.account; else delete live.attempt.account;
        this.deps.saveSessionQuietly(live.session, id);
        this.deps.changed();
        if (place) await removePlace(this.deps.store.directory, place, live.write.root).catch(() => undefined);
        engine = next.engine; model = next.model; effort = next.effort; speed = next.speed; account = next.account;
        runner = this.deps.bindWorker(next.engine, live.item.directory ?? live.session.projectPath, live.session.memoryOff);
        rerun = true;
        continue;
      }
    }
    break;
    }
    const text = status === 'failed' || status === 'timeout' ? message(error) : undefined;
    // For empty error messages, record diagnostics such as exit code and stderr tail as for ordinary delegations.
    const empty = text !== undefined && !text.trim() ? emptyFailure(error, (error as { partial?: WorkerPartial } | undefined)?.partial) : undefined;
    const failure = empty ? empty.error : text;
    await this.captureAttempt(sessionId, id, attemptId, status, failure, false, true, empty ? empty.errorI18n : failure ? wireOf(error) : undefined, reapFailed);
  }

  /** On shutdown, persist received activities and clear tracking timers without changing status or recovery policy. */
  private keepWriteActivity(sessionId: string, id: string): void {
    const found = this.deps.writeItem(sessionId, id);
    if (found) { attachActivity(found.item, this.deps.activity.take(id)); this.deps.saveSessionQuietly(found.session, id); }
    this.deps.activity.drop(id);
  }

  /**
   * Snapshot results, record changes and finalize status. On snapshot failure or truncated lists, keep the copy as blocked. Remove unchanged copies immediately.
   * Shutdown recovery follows this path too. If confirmed is false, skip capture, leave the outcome unknown and preserve copy and pid.
   */
  async captureAttempt(sessionId: string, id: string, attemptId: string, status: DelegationAttempt['status'], error?: string, recovered = false, confirmed = true, errorI18n?: WireText, reapFailed = false): Promise<void> {
    const lookup = () => {
      const found = this.deps.writeItem(sessionId, id);
      const attempt = found?.write.attempts.find(entry => entry.id === attemptId);
      return found && attempt ? { ...found, attempt } : undefined;
    };
    const first = lookup();
    if (!first) return;
    const { attempt } = first;
    let files: DelegationAttempt['files'];
    let blocked: string | undefined;
    let ignoredNew: string[] | undefined;
    let filesError: string | undefined;
    let filesErrorI18n: WireText | undefined;
    let blockedI18n: WireText | undefined;
    let afterId: string | undefined;
    const startRecord = attempt.startCheckpoint ? this.deps.store.readCheckpoint(attempt.startCheckpoint) : undefined;
    const unconfirmed = recovered && !confirmed && Boolean(attempt.place);
    if (unconfirmed) {
      blocked = UNKNOWN_RESULT_TEXT;
      filesError = UNKNOWN_RESULT_TEXT;
      blockedI18n = wire('wireWork.deleg.capture.unknownResult');
      filesErrorI18n = wire('wireWork.deleg.capture.unknownResult');
    } else if (!attempt.place || !startRecord) {
      if (recovered) {
        filesError = '사본이 만들어지기 전에 멈췄어.';
        filesErrorI18n = wire('wireWork.deleg.capture.stoppedBeforePlace');
      }
    } else if (!await stat(attempt.place.dir).then(info => info.isDirectory(), () => false)) {
      blocked = recovered ? '결과 모름(사본 폴더를 찾지 못했어).' : '사본 폴더를 찾지 못해 결과를 확인하지 못했어. 적용할 수 없어.';
      filesError = '사본 폴더를 찾지 못했어.';
      blockedI18n = wire(recovered ? 'wireWork.deleg.capture.placeMissingRecovered' : 'wireWork.deleg.capture.placeMissingBlocked');
      filesErrorI18n = wire('wireWork.deleg.capture.placeMissing');
    } else {
      try {
        const taken = await this.deps.checkpoints.snapshot({ key: attempt.place.dir, dir: attempt.place.dir, sessionId, turnId: first.item.turnId, stage: 'op', opId: attempt.id, opPhase: 'after' });
        if (!taken.ok) {
          filesError = `결과 스냅숏을 뜨지 못했어. ${taken.reason}`;
          blocked = recovered ? `결과 모름. ${filesError} 적용할 수 없어.` : `${filesError} 적용할 수 없어.`;
          const { reason: detail, reasonEn: detailEn } = taken.reasonI18n ? wireReason(new WireError(taken.reasonI18n, taken.reason)) : { reason: taken.reason, reasonEn: taken.reason };
          const failedArgs = { detail, detailEn };
          filesErrorI18n = wire('wireWork.deleg.capture.snapshotFailed', failedArgs);
          const blockedArgs = { detail: wireLocal(filesErrorI18n, filesError, 'ko'), detailEn: wireLocal(filesErrorI18n, filesError, 'en') };
          blockedI18n = wire(recovered ? 'wireWork.deleg.capture.snapshotRecoveredBlocked' : 'wireWork.deleg.capture.snapshotBlocked', blockedArgs);
        } else {
          afterId = taken.record.id;
          const changes = await collectChanges(this.deps.checkpoints, startRecord, taken.record, first.write.scopeRel, attempt.place.dir);
          files = changes.files;
          blocked = changes.blocked;
          blockedI18n = changes.blockedI18n;
          ignoredNew = changes.ignoredNew?.length ? changes.ignoredNew.slice(0, WRITE_IGNORED_NEW_MAX) : undefined;
        }
      } catch (reason) {
        filesError = `바뀐 파일을 확인하지 못했어. ${message(reason)}`;
        blocked = `${filesError} 적용할 수 없어.`;
        const { reason: detail, reasonEn: detailEn } = wireReason(reason);
        const changesArgs = { detail, detailEn };
        filesErrorI18n = wire('wireWork.deleg.capture.changesFailed', changesArgs);
        const blockedArgs = { detail: wireLocal(filesErrorI18n, filesError, 'ko'), detailEn: wireLocal(filesErrorI18n, filesError, 'en') };
        blockedI18n = wire('wireWork.deleg.capture.snapshotBlocked', blockedArgs);
      }
    }
    const last = lookup();
    if (!last) return;
    // Set cleanup failure last so collection blocks such as out-of-scope changes cannot overwrite it. Show collected changes but prevent application.
    if (reapFailed || last.attempt.reapFailed) {
      last.attempt.reapFailed = true;
      blocked = engineText(SERVICE_ENGINE_TEXT.writeReapFailed, this.deps.textLanguageOf(last.session));
      blockedI18n = wire('wireWork.deleg.capture.reapFailed');
    }
    // Enforce store.ts reload limits centrally (filesError 1000 characters, blocked 2000). Oversized fields would be dropped and unblock application.
    if (filesError !== undefined) filesError = clipText(filesError, WRITE_FILES_ERROR_MAX);
    if (blocked !== undefined) blocked = clipText(blocked, WRITE_BLOCKED_MAX);
    filesErrorI18n = clipDetailArgs(filesErrorI18n, WRITE_FILES_ERROR_MAX);
    blockedI18n = clipDetailArgs(blockedI18n, WRITE_BLOCKED_MAX);
    closeOpenAttemptRun(last.item, attemptId, status, new Date().toISOString());
    const removing = settleAttempt(last.attempt, { status, error, errorI18n, unconfirmed, afterId, files, filesError, filesErrorI18n, blocked, blockedI18n, ignoredNew });
    this.deps.saveSessionQuietly(last.session, id);
    this.deps.changed();
    if (removing) await removePlace(this.deps.store.directory, removing, last.write.root).catch(() => undefined);
  }

  /** Finalize status and text once all candidates finish and queue once. On shutdown recovery, queue without immediate delivery. */
  async finishWrite(sessionId: string, id: string, recovered: boolean): Promise<void> {
    const found = this.deps.writeItem(sessionId, id);
    if (!found || found.item.status !== 'running' || found.write.attempts.some(attemptLive)) return;
    if (this.deps.closing()) { this.keepWriteActivity(sessionId, id); return; }
    // Compute unified diffs per candidate. If the total exceeds the limit, omit all diffs and include only file lists.
    const diffs = new Map<string, string>();
    let omitted = false;
    let total = 0;
    for (const attempt of found.write.attempts) {
      const start = attempt.startCheckpoint ? this.deps.store.readCheckpoint(attempt.startCheckpoint) : undefined;
      const after = attempt.afterCheckpoint ? this.deps.store.readCheckpoint(attempt.afterCheckpoint) : undefined;
      if (!start || !after || !attempt.files?.length) continue;
      try {
        const patch = await this.deps.checkpoints.diffPatch(start, after, DIFF_TEXT_LIMIT * 2);
        if ('overflow' in patch) { omitted = true; continue; }
        total += patch.text.length;
        diffs.set(attempt.id, patch.text);
      } catch { omitted = true; }
    }
    if (total > DIFF_TEXT_LIMIT) { diffs.clear(); omitted = true; }
    const session = this.deps.session(sessionId);
    const item = session?.delegations?.find(entry => entry.id === id);
    if (this.deps.closing()) { this.keepWriteActivity(sessionId, id); return; }
    if (!session || !item?.write || item.status !== 'running' || item.write.attempts.some(attemptLive)) return;
    settleWriteRecord(item, { recovered, language: this.deps.textLanguageOf(session), diffs, omitted, sessionId });
    attachActivity(item, this.deps.activity.take(id));
    this.deps.dropRun(id);
    // Hold shutdown recovery results for one delivery to the main conversation when the user resumes.
    if (recovered) queueDelivery(session, [id], 'held', '앱 종료로 중단된 쓰기 위임 결과가 있어 멈춰 뒀어. 이어서 실행하면 메인이 알아.', wire('wireWork.held.exitWriteDelegation'));
    else this.deps.settleDelivery(session, id); // delivery-batch.ts queues one entry after all delegations for this request finish.
    this.deps.saveSessionQuietly(session, id);
    this.deps.changed();
    if (!recovered) this.deps.drain(session);
    this.deps.delegationDone(sessionId, id);
  }
}
