// Start command tool runs using only the required functions, without passing the service object.
import { appendDelegation } from './delegation-state';
import type { SessionStore } from './store';
import { saveRun } from './store-run';
import { startCommandRecord } from './store-start';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { COMMAND_CONSENT_VERSION, type Delegation, type QueuedRequest, type SentFrom, type Session, type Turn } from '../shared/contracts';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../shared/engine-text';
import { SERVICE_ENGINE_TEXT } from '../shared/engine-text-service';
import { WireError } from '../shared/i18n/wire';
import type { BudgetWiring } from './budget-wiring';
import { runCommand, type CommandOutcome, type CommandRun } from './command-run';
import type { createApprovalRoute } from './approval-route';
import type { DelegationPolicy } from './requests/delegation-policy';
import type { ApprovalDecision, EngineApproval } from './engine-contract';
import { writeTargetKey } from './folder-status';
import type { WriteHold } from './folder-wait';
import { redactProviderKeys } from './provider-accounts';
import { firstLine, message } from './requests/common';
import { approvalWithSender } from './sender-approval';
import { shellDelegationTarget } from './shell-delegation-check';
import { delegationFolder, within } from './workspace';

const COMMAND_MAX_MINUTES = 180;
const COMMAND_MAX_CHARS = 8000;

/** Formal refusal returned to the model. script bypasses app delegation, while engine runs a model via the engine CLI. */
const SHELL_DELEGATION_REFUSAL = {
  ko: (hit: { name: string; kind: 'script' | 'engine' }) => hit.kind === 'engine'
    ? `셸에서 엔진 CLI(${hit.name})로 모델을 직접 실행하지 않습니다. 앱의 위임 도구로 맡기세요.`
    : `셸에서 모델 위임 스크립트(${hit.name})를 실행하지 않습니다. 앱의 위임 도구로 조사·생성·쓰기·실제 확인을 맡기세요.`,
  en: (hit: { name: string; kind: 'script' | 'engine' }) => hit.kind === 'engine'
    ? `The shell does not run a model directly through the engine CLI (${hit.name}). Hand the work to the app's delegation tool instead.`
    : `The shell does not run model delegation scripts (${hit.name}). Hand research, generation, writing, or checking to the app's delegation tool instead.`,
};

export interface CommandStartDeps {
  sessions(): Map<string, Session>;
  closing(): boolean;
  /** A present value indicates a check is in progress. */
  maintenance(): boolean;
  textLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  engineLanguageOf(session: Pick<Session, 'instructionLanguage'> | undefined): InstructionLanguage;
  policySetting: DelegationPolicy['setting'];
  commandDefaultMinutes: number;
  outputFolder: string;
  storeDirectory(): string;
  /** Saves a new record (store-start.ts) and its run records (store-run.ts) through the native calls that build them. */
  writeSessionWith: SessionStore['writeSessionWith'];
  storageSet(fault: unknown): void;
  delegationApproval(sessionId: string, delegationId: string, request: EngineApproval, idle: boolean): Promise<ApprovalDecision>;
  requestApproval: ReturnType<typeof createApprovalRoute>['requestApproval'];
  approvalClosed(session: Session, turn: Turn, signal: AbortSignal): boolean;
  reserveWrite(id: string, kind: WriteHold['kind'], sessionId: string, key: string): WriteHold | undefined;
  releaseWrite(id: string): void;
  waitingForOf(holder: WriteHold): NonNullable<QueuedRequest['waitingFor']>;
  chargeBudget: BudgetWiring['charge'];
  delegationStarted: BudgetWiring['delegationStarted'];
  worktreeEnvFor(path: string): Record<string, string>;
  commandRunOf(id: string): { run: CommandRun; reason?: 'timeout' | 'user' | 'closing' | 'delete'; timer: ReturnType<typeof setTimeout> } | undefined;
  trackRun(id: string, run: { sessionId: string; controller: AbortController; done: Promise<void>;
    command?: { run: CommandRun; reason?: 'timeout' | 'user' | 'closing' | 'delete'; timer: ReturnType<typeof setTimeout> } }): void;
  finishCommand(sessionId: string, id: string, outcome: CommandOutcome): void;
  noSteerTail(turn: Turn | undefined, session: Session | undefined): string;
  changed(): void;
}

/**
 * Check arguments, consent, paths and limits, then obtain permission under the approval policy.
 * Recheck after approval and run the command in the background under a supervisor. Reserve a slot only after approval.
 */
export async function startCommandRequest(deps: CommandStartDeps, sessionId: string, turnId: string, args: Record<string, unknown>, signal: AbortSignal, retry: boolean | string = false, from?: SentFrom): Promise<{ text: string; isError?: boolean }> {
  const refuse = (text: string) => ({ text, isError: true });
  // Retry refusals go to the user and tool call refusals go to the model.
  const languageOfReader = retry ? deps.textLanguageOf : deps.engineLanguageOf;
  const R = engineText(ENGINE_TEXT.delegateResults, languageOfReader(deps.sessions().get(sessionId)));
  const first = deps.sessions().get(sessionId);
  if (!first || deps.closing()) return refuse(R.commandAppChanged);
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command || command.length > COMMAND_MAX_CHARS || command.includes('\0')) return refuse(R.commandLength(COMMAND_MAX_CHARS.toLocaleString('en-US')));
  if (args.description !== undefined && typeof args.description !== 'string') return refuse(R.descriptionUnknown);
  const rawDescription = typeof args.description === 'string' ? redactProviderKeys(args.description).replace(/\s+/g, ' ').trim() : '';
  const description = rawDescription.slice(0, 200).replace(/[\uD800-\uDBFF]$/, '');
  const ignored = args.task !== undefined || args.target !== undefined || args.attempts !== undefined;
  let minutes = deps.commandDefaultMinutes;
  if (args.timeoutMinutes !== undefined) {
    if (typeof args.timeoutMinutes !== 'number' || !Number.isInteger(args.timeoutMinutes) || args.timeoutMinutes < 1 || args.timeoutMinutes > COMMAND_MAX_MINUTES) {
      return refuse(R.timeoutRange(COMMAND_MAX_MINUTES));
    }
    minutes = args.timeoutMinutes;
  }
  // Before creating an approval card, reject shell commands running models via engine CLIs or registered delegation scripts and direct callers to app delegation tools.
  // Check only command names, including on retries of the same text. Allow embedded text, arguments, normal shells and engine CLIs launched by the app.
  const shellHit = shellDelegationTarget(command, process.platform);
  if (shellHit) return refuse(engineText(SHELL_DELEGATION_REFUSAL, languageOfReader(first))(shellHit));
  // Missing or outdated consent blocks only commands. Research and generation continue.
  const consentProblem = () => (deps.policySetting().commandConsentVersion ?? 0) >= COMMAND_CONSENT_VERSION ? undefined
    : R.consent;
  const turnOf = (session: Session) => session.turns.find(item => item.id === turnId);
  const resolveDirectory = async (session: Session): Promise<string> => {
    let target = session.projectPath;
    if (args.directory !== undefined && args.directory !== '') {
      if (typeof args.directory !== 'string') throw new Error(R.directoryUnknown);
      target = resolve(session.projectPath, args.directory.trim());
      if (!within(session.projectPath, target)) throw new Error(R.commandDirectoryOutside);
      let folder: boolean;
      try { folder = (await lstat(target)).isDirectory(); } catch { throw new Error(R.directoryMissing); }
      if (!folder) throw new Error(R.directoryNotFolder);
    }
    // Just before launch, resolve the canonical path and verify it has no link components and stays within the session working directory.
    return delegationFolder(session.projectPath, target);
  };
  const problem = consentProblem();
  if (problem) return refuse(problem);
  const turn = turnOf(first);
  if (!turn) return refuse(R.callerMissing);
  let directory: string;
  try { directory = await resolveDirectory(first); } catch (error) { return refuse(R.commandNotStarted(message(error))); }
  // Use the shared check with the approval mode pinned to this turn. Full access only logs automatic approval before proceeding. Commands have no file target.
  // Bind interactive approval to this call's cancellation signal so the card expires when Claude cancels the call or the turn ends.
  let decision: ApprovalDecision;
  let autoRetry = false;
  try {
    // A retry has no turn for an approval card. Allow full access through, otherwise ask on the delegation card before restarting.
    // A retry an AI asked for takes the narrower of that request's mode and the original one.
    autoRetry = approvalWithSender(turn.execution?.approval ?? 'ask', from, (id, turnId) => deps.sessions().get(id)?.turns.find(item => item.id === turnId)?.execution?.approval) === 'full';
    decision = retry ? (autoRetry ? 'accept' : typeof retry === 'string'
      ? await deps.delegationApproval(sessionId, retry, { kind: 'command', command, cwd: directory, ...(description ? { reason: description } : {}), signal }, true) : 'decline')
      : await deps.requestApproval(first, turn, { kind: 'command', command, cwd: directory, ...(description ? { reason: description } : {}), signal });
  } catch (error) { return refuse(R.approvalFailed(message(error))); }
  if (decision === 'decline') return refuse(R.declined);
  if (decision !== 'accept') return refuse(R.canceled);
  // After approval, recheck call and turn liveness, delegation enablement, consent version and path. Do not start if any changed.
  const session = deps.sessions().get(sessionId);
  const current = session ? turnOf(session) : undefined;
  if (!session || !current || deps.closing() || (!retry && (signal.aborted || deps.approvalClosed(session, current, signal)))) {
    return refuse(R.ended);
  }
  if (!deps.policySetting().enabled) return refuse(R.disabledNoRun);
  if (deps.maintenance()) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, languageOfReader(deps.sessions().get(sessionId))));
  const recheck = consentProblem();
  if (recheck) return refuse(recheck);
  try { directory = await resolveDirectory(session); } catch (error) { return refuse(R.commandNotStarted(message(error))); }
  const outputDirectory = join(deps.storeDirectory(), deps.outputFolder);
  try { await mkdir(outputDirectory, { recursive: true, mode: 0o700 }); } catch { /* The supervisor reports file creation failures in the result. */ }
  // Resolve the reservation target in the last await too. Check overlap and reserve synchronously below.
  let commandKey: string;
  try { commandKey = await writeTargetKey(session.projectPath); } catch (error) { return refuse(R.realPath(message(error))); }
  // No more awaits. Check slots, record and launch in one synchronous block.
  // After the last awaits for paths and directory creation, synchronously recheck delegation enablement, consent version, turn liveness and limits.
  if (deps.sessions().get(sessionId) !== session || deps.closing() || (!retry && (signal.aborted || deps.approvalClosed(session, current, signal)))) {
    return refuse(R.ended);
  }
  if (!deps.policySetting().enabled) return refuse(R.disabledNoRun);
  if (deps.maintenance()) return refuse(engineText(SERVICE_ENGINE_TEXT.toolMaintenance, languageOfReader(deps.sessions().get(sessionId))));
  const lateConsent = consentProblem();
  if (lateConsent) return refuse(lateConsent);
  const id = randomUUID();
  // Reserve the target for this conversation at command start until confirmed completion, even if the parent turn ends.
  // Allow overlaps within the conversation. Do not start if another conversation holds an overlapping target.
  const commandHolder = deps.reserveWrite(id, 'command', sessionId, commandKey);
  if (commandHolder) return refuse(R.folderBusy(deps.waitingForOf(commandHolder).title));
  // Charge once after launch is confirmed. A command counts as one delegation and one build or command. A retry also counts as a retry.
  // A retry that goes through the approval card is the person's decision, and the AI no longer waits, so its segment neither counts nor refuses it.
  const charged = deps.chargeBudget(session, turnId, Boolean(retry), { delegations: 1, commands: 1, ...(retry ? { retries: 1 } : {}) }, autoRetry ? from : undefined);
  if (charged.refuse) {
    deps.releaseWrite(id);
    if (retry && charged.refuseI18n) throw new WireError(charged.refuseI18n);
    return refuse(retry ? charged.refuseText! : charged.refuse);
  }
  const outputFile = join(outputDirectory, `${id}.log`);
  // Create a new retry record with the original delegation ID and next attempt number, matching supervisor IPC and result files. Preserve the previous record's final state and result.
  let delegation: Delegation;
  try {
    delegation = startCommandRecord(deps, session, { id, turnId, directory, task: description || firstLine(command, 300) || '명령', command, minutes, description, outputFile,
      earlierId: typeof retry === 'string' ? retry : undefined, budget: charged.ref });
  } catch (error) {
    deps.releaseWrite(id);
    deps.storageSet(error);
    return refuse(R.saveFailed(message(error)));
  }
  appendDelegation(session, delegation);
  const attempt = delegation.attempt!;
  const controller = new AbortController();
  // Send the delegation ID and attempt only via supervisor IPC and result files, never the shell environment. Record the reported shell PID, start marker and supervisor PID
  // to check process survival after a crash. A failed save does not stop execution. The next save includes these fields.
  const run = runCommand({ command, cwd: directory, outputFile, env: deps.worktreeEnvFor(directory), delegationId: id, attempt,
    onStarted: started => {
      const live = deps.sessions().get(sessionId);
      const item = live?.delegations?.find(candidate => candidate.id === id);
      if (!live || !item) return;
      try { saveRun(deps, live, item, { kind: 'supervisor', pid: started.pid, startedAt: started.startedAt, supervisorPid: started.supervisorPid }); }
      catch { /* Keep running if saving fails. */ }
    } });
  // Save the reason before sending stop so restoreCommandEnd can classify a result file's stop after a shutdown during cancellation.
  const sendStop = (entry: { run: CommandRun; reason?: 'timeout' | 'user' | 'closing' | 'delete' } | undefined, why: 'timeout' | 'user' | 'closing' | 'delete'): void => {
    if (!entry) return;
    entry.reason ??= why;
    const live = deps.sessions().get(sessionId);
    const item = live?.delegations?.find(candidate => candidate.id === id);
    if (live && item) {
      try { saveRun(deps, live, item, { kind: 'stop', reason: entry.reason }); }
      catch { /* Never delay stopping on save failure. Restore as stopped if no reason was saved. */ }
    }
    entry.run.stop();
  };
  const timer = setTimeout(() => { sendStop(deps.commandRunOf(id), 'timeout'); }, minutes * 60_000);
  timer.unref?.();
  // Card stops, app shutdown and conversation deletion all use this signal. Record the reason before reaping the group.
  controller.signal.addEventListener('abort', () => { sendStop(deps.commandRunOf(id), deps.closing() ? 'closing' : 'user'); }, { once: true });
  const done = run.done.then(outcome => deps.finishCommand(sessionId, id, outcome));
  deps.trackRun(id, { sessionId, controller, done, command: { run, timer } });
  deps.delegationStarted(sessionId, id);
  deps.changed();
  const language = languageOfReader(session);
  const notices = [R.commandAccepted(id.slice(0, 8), minutes) + deps.noSteerTail(current, session)];
  if (rawDescription.length > description.length) notices.push(engineText({
    ko: /* i18n-keep: Message returned as an AI tool result */ 'description은 최대 200자까지 사용할 수 있어 뒷부분을 잘랐습니다.',
    en: 'description is up to 200 characters; it was cut.',
  }, language));
  if (ignored) notices.push(engineText({
    ko: /* i18n-keep: Message returned as an AI tool result */ 'command 모드에서는 command, description, folder, timeoutMinutes, role만 사용합니다. task, target, attempts를 빼세요.',
    en: 'command mode takes only command, description, folder, timeoutMinutes and role. Remove task/target/attempts.',
  }, language));
  return { text: notices.join('\n') };
}
