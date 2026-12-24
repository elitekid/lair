// Centralize auto-compaction thresholds, latest context measurements and level classification for long sessions.
// Use the same boundaries as restartLengthOf in restart-tool.ts after the latest restart or in-place compaction. No service object is needed.
import { AUTO_COMPACT_LEGACY, type AutoCompactTokens, type ModelCompactRange, type Project, type SetAutoCompactBody, type Session, type Turn } from '../shared/contracts';
import type { AutoCompactOver } from '../shared/requests/auto-compact';
import { restartLengthOf } from './restart-tool';
import { policyProject } from './role-policy-resolve';

/** Resolve projects at their own layer. For sessions check the session, then policyProject. Parent chats do not pass their threshold on. */
export type AutoCompactTarget =
  | { project: Pick<Project, 'autoCompactTokens'> | undefined }
  | { session: Session; projects: ReadonlyMap<string, Project> };

/** First explicit value including 0 (engine default) from the session, then project. undefined follows the global setting. */
function layerStored(target: AutoCompactTarget): AutoCompactTokens | 0 | undefined {
  if ('project' in target) return target.project?.autoCompactTokens;
  return target.session.autoCompactTokens ?? policyProject(target.session, target.projects)?.autoCompactTokens;
}

/** Resolve the chosen threshold from the target layers, then global. Return null for the engine default (0 or nothing chosen). */
export function effectiveAutoCompact(global: AutoCompactTokens | 0 | undefined, target?: AutoCompactTarget): AutoCompactTokens | null {
  return ((target ? layerStored(target) : undefined) ?? global) || null;
}

/** Threshold to use with one model. max is that model's highest threshold when known. */
export interface AppliedAutoCompact { tokens: AutoCompactTokens | null; max?: number; over?: AutoCompactOver }

/** Fit a chosen threshold to the model. Above its limit use the engine default and report it, below its minimum use the minimum. Without a known range pass it through, or report it unused when the engine needs the range. */
export function appliedAutoCompact(chosen: AutoCompactTokens | null, range: ModelCompactRange | undefined, needsRange = false): AppliedAutoCompact {
  if (chosen === null) return { tokens: null };
  if (!range) return needsRange ? { tokens: null, over: { tokens: chosen } } : { tokens: chosen };
  if (chosen > range.max) return { tokens: null, over: { tokens: chosen, max: range.max } };
  return { tokens: Math.max(chosen, range.min), max: range.max };
}

/** Map legacy percentages (50 and 70) to tokens for phones and older clients. Only these conversions read the shared AUTO_COMPACT_LEGACY table. */
export function autoCompactToPhone(tokens: AutoCompactTokens | null): 50 | 70 | null {
  return tokens === null ? null : AUTO_COMPACT_LEGACY.find(([, value]) => value === tokens)?.[0] ?? AUTO_COMPACT_LEGACY[0][0];
}
export function autoCompactFromPhone(percent: number | null): AutoCompactTokens | null {
  return percent === null ? null : AUTO_COMPACT_LEGACY.find(([key]) => key === percent)?.[1] ?? AUTO_COMPACT_LEGACY[0][1];
}
/** Convert a set-auto-compact payload (tokens or legacy percent) to a token threshold. */
export function autoCompactOfRequest(body: SetAutoCompactBody): AutoCompactTokens | null {
  return 'tokens' in body ? body.tokens : autoCompactFromPhone(body.percent);
}

export type ContextLevel = 'ok' | 'over';
export interface ContextReading { tokens: number; max: number; threshold: number | null; level: ContextLevel }

/** Latest session context (tokens and window size) and level, or null if unmeasured. Use the last turn with execution data, which imported and queued turns lack. */
export function contextReading(session: Session, slotOf: (turn: Turn) => string, isUserTurn: (turn: Turn) => boolean, threshold: number | null): ContextReading | null {
  const last = [...session.turns].reverse().find(item => item.execution);
  if (!last) return null;
  const { tokens } = restartLengthOf(session, last, slotOf, isUserTurn);
  if (tokens === undefined) return null;
  const slot = slotOf(last);
  const max = [...session.turns].reverse().find(item => item.execution && slotOf(item) === slot && typeof item.context?.max === 'number')?.context?.max;
  if (max === undefined) return null;
  return { tokens, max, threshold, level: threshold !== null && tokens >= threshold ? 'over' : 'ok' };
}

/** True if compaction was already attempted or completed after this turn in the same engine session. Late steering rejection may trigger queue processing again. */
export function compactedAlready(session: Session, turn: Turn, threadId: string): boolean {
  const previous = session.compactions?.filter(item => item.kind !== 'summary' && item.threadId === threadId).at(-1);
  return !!previous && (previous.afterTurnId === turn.id || (previous.trigger === 'auto' && previous.status === 'failed'));
}

/** Service dependencies for a guarded restart. */
export interface GuardedRestartDeps {
  restarting: () => Set<string>;
  drain: (session: Session) => void;
  live: (id: string) => Session | undefined;
  isActive: (id: string) => boolean;
}

/** Reserve the execution slot and start synchronously. On startup failure call only fail. Drain immediately if already finished, otherwise runSummary drains on completion. */
export function startGuardedRestart(deps: GuardedRestartDeps, session: Session, begin: () => void, fail: (error: unknown) => void): boolean {
  const restarting = deps.restarting();
  restarting.add(session.id);
  let started = false;
  try { begin(); started = true; }
  catch (error) { fail(error); }
  finally { restarting.delete(session.id); }
  if (started && !deps.isActive(session.id)) deps.drain(deps.live(session.id) ?? session);
  return started;
}
