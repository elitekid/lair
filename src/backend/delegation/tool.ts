// Descriptions and input schemas for delegate and apply_delegation.
import { selectedLocalModel } from '../provider-accounts';
import { localLightRun, warmLinkContextFor, type ProviderLink } from '../local-context';
import { parseDelegateFolder, roleDefaultMode } from '../role-policy-resolve';
import { parseContractInput } from './contract';
import { cutTitle, firstLine } from '../requests/common';
import { ROLE_IDS, type RoleTarget, type ResolvedPolicy, type RoleId, type WorkerModeId } from '../../shared/role-policy';
import { CHECK_TIMEOUT_DEFAULT, DELEGATION_TIMEOUT_DEFAULT, DELEGATION_TIMEOUT_MAX, WRITE_ATTEMPTS_MAX, WRITE_TIMEOUT_DEFAULT, type EngineId, type Session, type DelegateTargetInput, type Delegation } from '../../shared/contracts';
import { CONTRACT_LIMITS } from '../../shared/delegation-types';
import { PUBLIC_ENGINE_IDS } from '../../shared/engine-release-data';
import { engineText, ENGINE_TEXT, type InstructionLanguage } from '../../shared/engine-text';
import { DELEGATION_TEXT } from './texts';
import { SERVICE_ENGINE_TEXT } from '../../shared/engine-text-service';
import { DELEGATION_AUTO_ACCOUNT } from '../app-action-descriptions';

/** Keep tool instructions stable across requests. rules-text.ts covers size criteria and policy. */
export function delegateDescription(language: InstructionLanguage, engine: EngineId, guides = true, autoAccounts = false): string {
  const tool = engineText(ENGINE_TEXT.delegateTool, language);
  const parts = [`${tool.description}${engine === 'claude' ? tool.cardAuto : tool.cardFirst}${tool.descriptionTail}${guides ? tool.guideRef : ''}`, engineText(DELEGATION_TEXT.tool, language).codes];
  if (autoAccounts) parts.push(engineText(DELEGATION_AUTO_ACCOUNT, language));
  return parts.filter(Boolean).join('\n\n');
}
export const delegateSchema = (language: InstructionLanguage) => ({ type: 'object', additionalProperties: false, required: [], properties: {
  task: { type: 'string', description: engineText(ENGINE_TEXT.delegateTool, language).task },
  done: { type: 'array', items: { type: 'string' }, maxItems: CONTRACT_LIMITS.doneItems, description: engineText(DELEGATION_TEXT.tool, language).done },
  returns: { type: 'string', description: engineText(DELEGATION_TEXT.tool, language).returns },
  continue: { type: 'string', description: engineText(DELEGATION_TEXT.tool, language).continue },
  role: { type: 'string', enum: [...ROLE_IDS], description: engineText(ENGINE_TEXT.delegateTool, language).role },
  mode: { type: 'string', enum: ['research', 'generate', 'command', 'write', 'check'], description: engineText(ENGINE_TEXT.delegateTool, language).mode },
  target: { type: 'object', additionalProperties: false, description: engineText(ENGINE_TEXT.delegateTool, language).target, properties: {
    // Include all released engines at server startup. parseDelegateTarget rejects disabled engines with engine-off.
    engine: { type: 'string', enum: [...PUBLIC_ENGINE_IDS] }, model: { type: 'string' }, effort: { type: 'string' }, account: { type: 'string' },
    speed: { type: 'string', description: engineText(DELEGATION_TEXT.tool, language).targetSpeed } } },
  folder: { type: 'string', description: engineText(ENGINE_TEXT.delegateTool, language).folder },
  directory: { type: 'string', description: engineText(ENGINE_TEXT.delegateTool, language).directory },
  command: { type: 'string', description: engineText(ENGINE_TEXT.delegateTool, language).command },
  description: { type: 'string', description: engineText(ENGINE_TEXT.delegateTool, language).commandDescription },
  attempts: { type: 'integer', minimum: 1, maximum: WRITE_ATTEMPTS_MAX, description: engineText(ENGINE_TEXT.delegateTool, language).attempts },
  // The tool enforces mode limits of 180 minutes for commands and 120 otherwise.
  timeoutMinutes: { type: 'integer', minimum: 1, maximum: 180, description: engineText(ENGINE_TEXT.delegateTool, language).timeoutMinutes },
} });

/** Apply delegation results to the main workspace via apply_delegation. */
export const applySchema = (language: InstructionLanguage) => ({ type: 'object', additionalProperties: false, required: ['id', 'attempt'], properties: {
  id: { type: 'string', description: engineText(ENGINE_TEXT.applyTool, language).id },
  merged: { type: 'boolean', description: engineText(ENGINE_TEXT.applyTool, language).merged },
  attempt: { type: 'integer', minimum: 1, maximum: WRITE_ATTEMPTS_MAX, description: engineText(ENGINE_TEXT.applyTool, language).attempt },
} });

// Pure delegation helpers.
/** Default worker timeouts in minutes for research, generation, writing and verification. */
export const workerMinutes = (item: Pick<Delegation, 'mode' | 'timeoutMinutes'>): number => item.timeoutMinutes
  ?? (item.mode === 'write' ? WRITE_TIMEOUT_DEFAULT : item.mode === 'check' ? CHECK_TIMEOUT_DEFAULT : DELEGATION_TIMEOUT_DEFAULT);
/** Preserve only explicitly supplied target, role, mode, folder and timeoutMinutes for retries. */
export function requestedInput(args: Record<string, unknown>, given: { target?: DelegateTargetInput; role?: RoleId }): NonNullable<Delegation['requested']> {
  const mode = args.mode === 'research' || args.mode === 'generate' || args.mode === 'write' || args.mode === 'check' ? args.mode : undefined;
  return { ...(given.target ? { target: given.target } : {}), ...(given.role ? { role: given.role } : {}), ...(mode ? { mode } : {}),
    ...(typeof args.directory === 'string' && args.directory ? { folder: args.directory } : {}),
    ...(typeof args.timeoutMinutes === 'number' ? { timeoutMinutes: args.timeoutMinutes } : {}) };
}
/** Remaining time in ms. Legacy records use start time plus timeout. Nonpositive values indicate expiry. */
export const remainingMs = (item: Pick<Delegation, 'mode' | 'timeoutMinutes' | 'deadlineAt' | 'createdAt'>): number => {
  const deadline = item.deadlineAt ? Date.parse(item.deadlineAt) : Date.parse(item.createdAt) + workerMinutes(item) * 60_000;
  return deadline - Date.now();
};
// Write preparation deadlines.
/** Baseline or copy preparation exceeded the delegation deadline. */
export class PreparationTimeoutError extends Error { constructor() { super('준비가 제한 시간 안에 끝나지 않았어.'); this.name = 'PreparationTimeoutError'; } }
/** Abort at the ISO deadline. Missing or invalid deadlines never trigger. clear cancels the timer. */
export function deadlineGuard(deadlineAt: string | undefined): { signal: AbortSignal; deadline?: number; clear: () => void } {
  const controller = new AbortController();
  const deadline = deadlineAt ? Date.parse(deadlineAt) : NaN;
  if (!Number.isFinite(deadline)) return { signal: controller.signal, clear: () => undefined };
  const timer = setTimeout(() => controller.abort(new PreparationTimeoutError()), Math.max(0, deadline - Date.now()));
  timer.unref?.();
  return { signal: controller.signal, deadline, clear: () => clearTimeout(timer) };
}
/** Race preparation against cancellation to enforce deadlines even when ignored. Discard late results. */
export function raceDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { work.catch(() => undefined); return Promise.reject(signal.reason); }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { work.catch(() => undefined); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(value => { signal.removeEventListener('abort', onAbort); resolve(value); }, error => { signal.removeEventListener('abort', onAbort); reject(error); });
  });
}
/** Validate tool and direct timeouts as integers from 1 to 120 minutes. Default to 15 for research or generation and 30 for writing or verification. */
export function delegationMinutes(mode: WorkerModeId, value: unknown, language: InstructionLanguage): { minutes: number; error?: undefined } | { minutes: number; error: string } {
  const fallback = workerMinutes({ mode, timeoutMinutes: undefined });
  if (value === undefined) return { minutes: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > DELEGATION_TIMEOUT_MAX) return { minutes: fallback, error: engineText(ENGINE_TEXT.delegateResults, language).timeoutRange(DELEGATION_TIMEOUT_MAX) };
  return { minutes: value };
}

/** Shared task validation for service.ts and write-run.ts. Return a model-facing message or undefined. */
export const TASK_MAX_CHARS = 20_000;

export function taskInputProblem(task: string, language: InstructionLanguage): string | undefined {
  if (!task) return engineText(SERVICE_ENGINE_TEXT.taskRequired, language);
  if (task.length > TASK_MAX_CHARS) return engineText(ENGINE_TEXT.delegateResults, language).taskLength;
  return undefined;
}

/** Workers and screen sub-conversations share role and completion checks. */
export function delegationInput(args: Record<string, unknown>, policy: ResolvedPolicy, language: InstructionLanguage):
  { error: string } | { args: Record<string, unknown>; role?: RoleId; requestedMode: unknown;
    contract: Extract<ReturnType<typeof parseContractInput>, { contract: unknown }>['contract'] } {
  const role = args.role as RoleId | undefined;
  if (role !== undefined && !ROLE_IDS.includes(role)) return { error: engineText(SERVICE_ENGINE_TEXT.roleInvalid, language) };
  const refuse = engineText(DELEGATION_TEXT.refuse, language);
  if (role && policy.roles[role].use !== 'delegate' && (role === 'screen' || args.mode === 'command' || args.target == null)) {
    const name = engineText(DELEGATION_TEXT.rules, language).names[role];
    return { error: policy.roles[role].use === 'main' ? refuse.roleMain(name) : refuse.roleOff(name) };
  }
  const folder = parseDelegateFolder(args.folder, args.directory, language);
  if (folder.error) return { error: folder.error };
  const parsed = parseContractInput(args, args.mode === 'command' ? 'command' : 'task', language);
  if (parsed.error !== undefined) return { error: parsed.error };
  if (role === 'screen') {
    const problem = taskInputProblem(typeof args.task === 'string' ? args.task.trim() : '', language);
    if (problem) return { error: problem };
    if (folder.folder || ['mode', 'command', 'attempts', 'timeoutMinutes', 'continue'].some(key => args[key] !== undefined)) {
      return { error: engineText(DELEGATION_TEXT.screen, language).guide };
    }
  }
  const requestedMode = role === 'screen' ? role : args.mode ?? (role ? roleDefaultMode(role) : 'research');
  return { role, contract: parsed.contract, requestedMode, args: { ...args, directory: folder.folder ?? '' } };
}

// Check only the selected local connection using runtime context checks. The first request may have an empty cache.
export async function screenToolsReady(target: RoleTarget, provider: ProviderLink['config'] | undefined, signal: AbortSignal) {
  if (provider?.kind !== 'local') return true;
  const link = { config: provider };
  await warmLinkContextFor(target.engine, link, selectedLocalModel(link, target.model), signal);
  return !signal.aborted && !localLightRun(link);
}

export function screenRequest(session: Pick<Session, 'noFolder' | 'projectPath'>, target: RoleTarget, task: string,
  contract: { done: string[]; returns?: string }, language: InstructionLanguage) {
  const screen = engineText(DELEGATION_TEXT.screen, language);
  const { engine, model, account, effort, speed } = target;
  return { name: 'request.create-session', args: {
    parentSessionId: 'this', ...(session.noFolder ? { noFolder: true as const } : { projectPath: session.projectPath, place: 'here' as const }),
    engine, model, ...(account ? { account } : {}), ...(effort ? { effort } : {}), ...(speed ? { speed } : {}),
    // The task names the conversation, not the fixed instruction in front of it.
    title: cutTitle(firstLine(task).replace(/\p{Cc}/gu, ' ')) || screen.title, requestTitle: screen.title,
    text: [screen.child, task, ...contract.done, contract.returns].filter(Boolean).join('\n'),
  } };
}
