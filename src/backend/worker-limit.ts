// Classify delegation worker failures due to usage limits or overload.
import type { EngineId, EngineInfo } from '../shared/contracts';
import type { ResolvedPolicy, RoleId, RoleTarget } from '../shared/role-policy';
import { wire, wireLocal, type WireText } from '../shared/i18n/wire';
import { allowedLimits, mergeLimitEvent, mergeLimits } from './limits';
import { processes } from './process-native';
import { failureKind as claudeFailureKind, failureCause as claudeFailureCause } from './claude-cli';
import { EngineFailure, WorkerTimeoutError, type EngineEvent } from './engine-contract';
import { failureOf as grokFailureOf, causeOf as grokFailureCause } from './grok-acp';

export const HANDOFF_REASONS = { 'usage-limit': '사용 한도에 걸렸습니다.', overloaded: '서버가 과부하였습니다.' } as const;

/** For each write candidate use effort and speed from its last assigned role row and the actual execution account. */
export function workerLimitTarget(reason: keyof typeof HANDOFF_REASONS, from: { engine: EngineId; model: string; account?: { id: string } },
  ctx: { policy: ResolvedPolicy; role: RoleId; used: ReadonlySet<number> }): RoleTarget | undefined {
  if (reason !== 'usage-limit') return undefined;
  const last = [...ctx.used].at(-1);
  const slot = last === undefined ? undefined : ctx.policy.roles[ctx.role].targets[last]?.target;
  return { engine: from.engine, model: from.model, effort: slot?.effort, speed: slot?.speed, account: from.account?.id };
}

/** Check whether limits or overload left a worker without results. Prefer engine-classified failures, then reuse Claude or Grok error text classifiers. */
export function workerLimitReason(engine: EngineId, error: unknown): keyof typeof HANDOFF_REASONS | undefined {
  if (error instanceof EngineFailure) return error.failure === 'usage-limit' ? 'usage-limit' : error.failure === 'retry-later' && error.cause === 'overloaded' ? 'overloaded' : undefined;
  if (!(error instanceof Error) || error.name === 'AbortError' || error instanceof WorkerTimeoutError) return undefined;
  const text = error.message;
  // Codex limits and overload already become EngineFailure via codexErrorInfo (codexFailureKind in codex-app-server.ts). Skip text classification.
  if (engine === 'codex') return undefined;
  if (engine === 'grok') return grokFailureOf(text) === 'usage-limit' ? 'usage-limit' : grokFailureCause(text) === 'overloaded' ? 'overloaded' : undefined;
  return claudeFailureKind(undefined, text, false) === 'usage-limit' ? 'usage-limit' : claudeFailureCause(undefined, text) === 'overloaded' ? 'overloaded' : undefined;
}

/** Return both model result and display key when a worker cannot start. Default to usage limits. */
export function workerUnavailable(name: string, reason = '사용 한도에 도달했습니다', reasonEn = 'usage limit reached'): { error: string; errorI18n: WireText } {
  const errorI18n = wire('wireWork.deleg.accountUnavailable', { name, reason, ...{ reasonEn } });
  return { error: wireLocal(errorI18n, '', 'en'), errorI18n };
}

let eventActions: Float64Array | undefined;
let requestWindow = '';
let rejectFlag = 0;

/** Derive the next engine state from runtime limit events. Merge only reported windows. On allowed clear limit status and request-only windows. */
export function limitEventState(info: EngineInfo, event: Extract<EngineEvent, { kind: 'limit' }>): EngineInfo {
  if (!eventActions) {
    const table = new Float64Array(64);
    const end = processes().limitInspectWindowsInto('', table, table.length, 0, -1);
    if (end <= 20 || end > table.length) throw new Error('Invalid limit event table');
    requestWindow = String.fromCharCode(...table.subarray(20, end));
    rejectFlag = table[2];
    eventActions = table;
  }
  if (event.status === 'rejected' && !event.windows?.length && !event.credits && (rejectFlag & 8)) {
    return rejectedState(info, event.resetsAt, info.limits);
  }
  const mode = event.status === 'allowed' ? Number(info.state === 'usage-limit') : event.status === 'rejected' ? 2 : 3;
  const clearMode = eventActions[16 + mode];
  let limits = info.limits;
  let live = false;
  if (event.windows?.length) {
    const merged = mergeLimitEvent(limits, event.windows, event.full === true, Date.now(), clearMode);
    limits = merged.limits;
    // Use only evidence retained after applying the cap. Never reintroduce evicted windows.
    live = merged.liveEvidence;
  } else if (clearMode && limits) {
    for (let i = 0; i < limits.windows.length; i++) {
      if (limits.windows[i].id !== requestWindow) continue;
      const filtered = allowedLimits(limits, clearMode === 2);
      limits = filtered.limits;
      live = filtered.liveEvidence;
      break;
    }
  }
  const credits = event.credits;
  const current = limits?.credits;
  const changed = credits && (credits.hasCredits !== current?.hasCredits || credits.unlimited !== current?.unlimited
    || credits.balance !== current?.balance);
  const flags = eventActions[mode + (changed ? 4 : 0) + (live ? 8 : 0)];
  if (flags & 16) limits = limits ? { ...limits, credits } : { windows: [], credits };
  if (flags & 2) {
    const { limitResetsAt: _reset, limits: _limits, ...rest } = info;
    const next: EngineInfo = rest;
    if (flags & 4) next.state = 'ready';
    if (limits) next.limits = limits;
    return next;
  }
  if (flags & 8) return rejectedState(info, event.resetsAt, limits);
  return limits === info.limits ? info : { ...info, limits };
}

function rejectedState(info: EngineInfo, resetsAt: string | undefined, limits: EngineInfo['limits']): EngineInfo {
  const next: EngineInfo = { ...info, available: true, state: 'usage-limit' };
  if (limits !== info.limits) next.limits = limits;
  if (resetsAt) next.limitResetsAt = resetsAt;
  return next;
}

/**
 * Return the account's next engine state for worker usage limit failures or undefined for other failures or no change.
 * Merge reported EngineFailure.windows even when already usage-limited. Preserve the reset time.
 */
export function workerLimitState(previous: EngineInfo | undefined, engine: EngineId, error: unknown): EngineInfo | undefined {
  if (!previous || workerLimitReason(engine, error) !== 'usage-limit') return undefined;
  const windows = error instanceof EngineFailure ? error.windows : undefined;
  // Grok 429 and rate limit messages can indicate temporary throttling. Record an account limit only with a window parsed from the free quota message.
  if (engine === 'grok' && !windows?.length) return undefined;
  if (!windows?.length) return previous.state === 'usage-limit' ? undefined : { ...previous, available: true, state: 'usage-limit' };
  return { ...previous, available: true, state: 'usage-limit', limits: mergeLimits(previous.limits, windows, false) };
}
