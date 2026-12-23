import { randomUUID } from 'node:crypto';
import type { AppRequest, Snapshot } from '../../shared/contracts';
import { roleDefaultMode } from '../../logic/role-policy-core';
// Delegation launch and direct request helpers independent of the service object.
import type { DelegateTargetInput, Delegation, WorkerMode } from '../../shared/delegation-types';
import { wire, WireError } from '../../shared/i18n/wire';
import type { RoleId } from '../../shared/role-policy';
import type { ResolvedTarget } from '../role-policy-resolve';

/**
 * Record resolved account, role, selection layer, effort and skip reasons, resolution evidence and source (direct record or raw tool input).
 * startDelegation and startWrite populate the same fields consistently across modes.
 */
export function selectionFields(selected: ResolvedTarget, account: { id: string; name: string } | undefined, role: RoleId | undefined, direct: NonNullable<Delegation['direct']> | undefined,
  requested: Delegation['requested']): Pick<Delegation, 'account' | 'role' | 'policySource' | 'effort' | 'speed' | 'fallback' | 'fallbackI18n' | 'startChoice' | 'resolved' | 'origin' | 'direct' | 'requested'> {
  return { ...(account ? { account } : {}),
    ...(role ? { role } : {}),
    ...(selected.resolved.by !== 'target' ? { policySource: selected.policySource ?? 'app' } : {}),
    ...(selected.startChoice ? { startChoice: selected.startChoice } : {}),
    ...(selected.effort ? { effort: selected.effort } : {}), ...(selected.speed ? { speed: selected.speed } : {}), ...(selected.fallback ? { fallback: selected.fallback, ...(selected.fallbackI18n ? { fallbackI18n: selected.fallbackI18n } : {}) } : {}),
    resolved: selected.resolved,
    ...(direct ? { origin: 'direct' as const, direct } : { requested }) };
}

/**
 * For direct retries, preserve original instructions, role, mode, folder, timeout and any explicit target.
 * Prefer explicit tool input (requested), filling missing fields only from direct.
 * Leave omitted fields unset so delegateDirect applies role mode, folder and time defaults.
 * Callers handle command mode first.
 */
export function retryDirectFields(item: Delegation): { mode?: WorkerMode; role?: RoleId; target?: DelegateTargetInput; folder?: string; timeoutMinutes?: number } {
  const { requested, direct } = item;
  // For legacy records lacking requested and direct, recover actual mode, folder and timeout plus explicitly selected targets only. Leave role unset.
  // Keep consistent with prefillOf in src/renderer/direct-delegation.ts.
  const legacy = !requested && !direct;
  const legacyMode = legacy && item.mode !== 'command' ? item.mode : undefined;
  const legacyTarget: DelegateTargetInput | undefined = legacy && item.resolved?.by === 'target' && item.engine
    ? { engine: item.engine, ...(item.model ? { model: item.model } : {}), ...(item.effort ? { effort: item.effort } : {}), ...(item.speed ? { speed: item.speed } : {}), ...(item.account ? { account: item.account.id } : {}) }
    : undefined;
  // Direct follow-ups inherit mode, target and folder, so recover them from the record when direct omits them.
  const followed = item.followupOf !== undefined && !direct?.mode && item.mode !== 'command';
  const followedTarget: DelegateTargetInput | undefined = followed && item.engine
    ? { engine: item.engine, ...(item.model ? { model: item.model } : {}), ...(item.effort ? { effort: item.effort } : {}), ...(item.speed ? { speed: item.speed } : {}), ...(item.account ? { account: item.account.id } : {}) }
    : undefined;
  const role = requested?.role ?? direct?.role ?? (followed ? item.role : undefined);
  const target = requested?.target ?? direct?.target ?? legacyTarget ?? followedTarget;
  const folder = requested?.folder ?? direct?.folder ?? ((legacy || followed) && item.directory ? item.directory : undefined);
  const timeoutMinutes = requested?.timeoutMinutes ?? direct?.timeoutMinutes ?? (legacy ? item.timeoutMinutes : undefined);
  const mode = requested?.mode ?? direct?.mode ?? legacyMode ?? (followed ? item.mode as WorkerMode : undefined);
  return { ...(mode ? { mode } : {}), ...(role ? { role } : {}), ...(target ? { target } : {}),
    ...(folder !== undefined ? { folder } : {}), ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}) };
}

/**
 * Prefer direct instructions for retries, then the archived full text from readTask.
 * If archived instructions are unreadable, throw to avoid delegating a truncated preview.
 */
export function retryTask(item: Delegation, readTask: (item: Delegation) => string | undefined): string {
  if (item.direct?.task) return item.direct.task;
  const task = readTask(item);
  if (task === undefined) throw new WireError(wire('wireWork.retry.taskMissing'));
  return task;
}

/**
 * Compare direct requests sharing an ID by content. Compare target engine, model, effort, account and speed.
 * Match follow-ups using continue from requests or continueOf from stored direct records.
 */
export function directSameKey(value: { task?: unknown; target?: DelegateTargetInput; role?: RoleId; mode?: WorkerMode; folder?: string; timeoutMinutes?: number; continue?: string; continueOf?: string }): string {
  return JSON.stringify([
    typeof value.task === 'string' ? value.task.trim() : '', value.target?.engine ?? null, value.target?.model ?? null, value.target?.effort ?? null, value.target?.account ?? null, value.target?.speed ?? null,
    value.role ?? null, value.mode ?? null, value.folder ?? null, value.timeoutMinutes ?? null, value.continue ?? value.continueOf ?? null]);
}

type DirectInfo = NonNullable<Delegation['direct']>;

export function directArguments(request: Extract<AppRequest, { kind: 'delegate-direct' }>, task: string, approval: DirectInfo['approval'],
  sentFrom?: DirectInfo['sentFrom'], attempts?: number, contract?: { done: string[]; returns?: string }) {
  // Follow-ups inherit mode. Skip defaults because startDelegation rejects supplied fixed fields with followup-fixed.
  const continued = request.continue !== undefined;
  const mode = request.mode ?? (continued || request.role === 'screen' ? undefined : request.role ? roleDefaultMode(request.role) : 'research');
  if (mode !== undefined && mode !== 'research' && mode !== 'generate' && mode !== 'write' && mode !== 'check') throw new WireError(wire('wireWork.deleg.direct.modeInvalid'), '직접 위임의 mode 는 research, generate, write, check 만 사용할 수 있습니다.');
  const direct: DirectInfo = { requestId: randomUUID(), clientRequestId: request.clientRequestId, task, at: new Date().toISOString(), approval, ...(sentFrom ? { sentFrom } : {}),
    ...(request.target ? { target: request.target } : {}), ...(request.role ? { role: request.role } : {}), ...(request.mode ? { mode: request.mode } : {}),
    ...(request.folder !== undefined ? { folder: request.folder } : {}), ...(request.timeoutMinutes !== undefined ? { timeoutMinutes: request.timeoutMinutes } : {}),
    ...(request.continue !== undefined ? { continueOf: request.continue } : {}) };
  const args: Record<string, unknown> = { task, ...(continued ? { continue: request.continue } : {}), ...(mode ? { mode } : {}), ...(request.role ? { role: request.role } : {}), ...(request.target ? { target: request.target } : {}),
    ...(request.folder !== undefined ? { folder: request.folder } : {}), ...(request.timeoutMinutes !== undefined ? { timeoutMinutes: request.timeoutMinutes } : {}),
    ...(attempts !== undefined ? { attempts } : {}), ...(contract ? { done: contract.done, ...(contract.returns ? { returns: contract.returns } : {}) } : {}) };
  return { direct, args };
}

export async function directScreen(parentSessionId: string, requestId: string,
  args: Omit<Extract<AppRequest, { kind: 'create-session' }>, 'kind'> & { title: string; requestTitle: string; text: string },
  handle: (request: AppRequest) => Promise<unknown>) {
  const { text, title, requestTitle, ...create } = args;
  const created = await handle({ kind: 'create-session', ...create, parentSessionId, parentRole: 'screen' }) as Snapshot;
  const sessionId = created.session!.id;
  await handle({ kind: 'rename-session', sessionId, title });
  await handle({ kind: 'send', sessionId, requestId, text, requestTitle });
  return { text: sessionId };
}
