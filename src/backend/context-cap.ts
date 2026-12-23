// Centralize token thresholds, latest context measurements, level classification and restart decisions for long sessions.
// Use the same boundaries as restartLengthOf in restart-tool.ts after the latest restart or in-place compaction. No service object is needed.
import { AUTO_COMPACT_LEGACY, CONTEXT_CAP_TOKENS, type AutoCompactTokens, type Compaction, type Project, type SetAutoCompactBody, type Session, type Turn } from '../shared/contracts';
import { logLine } from './app-log';
import { message } from './requests/common';
import { restartLengthOf } from './restart-tool';
import { policyProject } from './role-policy-resolve';

/** Default automatic compaction threshold of 150,000 tokens. */
export const AUTO_COMPACT_DEFAULT_TOKENS: AutoCompactTokens = 150000;

/** Resolve projects starting at their own layer. For sessions check the session, nearest ancestors first, then policyProject. */
export type AutoCompactTarget =
  | { project: Pick<Project, 'autoCompactTokens'> | undefined }
  | { session: Session; sessionById: (id: string) => Session | undefined; projects: ReadonlyMap<string, Project> };

/** First explicit value including 0 (off) from the session, parent chain (stop at gaps or cycles), then project. Test !== undefined since undefined inherits the global setting. */
function layerStored(target: AutoCompactTarget): AutoCompactTokens | 0 | undefined {
  if ('project' in target) return target.project?.autoCompactTokens;
  if (!target.session.parent) return target.session.autoCompactTokens ?? policyProject(target.session, target.projects)?.autoCompactTokens;
  const seen = new Set<string>();
  let current: Session | undefined = target.session;
  while (current && !seen.has(current.id)) {
    if (current.autoCompactTokens !== undefined) return current.autoCompactTokens;
    seen.add(current.id);
    current = current.parent ? target.sessionById(current.parent.sessionId) : undefined;
  }
  return policyProject(target.session, target.projects)?.autoCompactTokens;
}

/**
 * Resolve stored settings (0 disables, absent uses defaults). Return null when automatic compaction is off.
 * Check target session, ancestors and project before global, then default to 150,000.
 */
export function effectiveAutoCompact(global: AutoCompactTokens | 0 | undefined, target?: AutoCompactTarget): AutoCompactTokens | null {
  const stored = (target ? layerStored(target) : undefined) ?? global;
  if (stored === 0) return null;
  return stored ?? AUTO_COMPACT_DEFAULT_TOKENS;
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

export type ContextLevel = 'ok' | 'over' | 'cap';
export interface ContextReading { tokens: number; max: number; threshold: number | null; cap: number; level: ContextLevel }

/** Classify latest context tokens as cap at or above the cap, over at or above the threshold, otherwise ok. A null threshold disables that check. */
export function contextLevel(tokens: number, threshold: number | null): ContextLevel {
  if (tokens >= CONTEXT_CAP_TOKENS) return 'cap';
  return threshold !== null && tokens >= threshold ? 'over' : 'ok';
}

/** Latest session context (tokens and window size) and level, or null if unmeasured. Use the last turn with execution data, which imported and queued turns lack. */
export function contextReading(session: Session, slotOf: (turn: Turn) => string, isUserTurn: (turn: Turn) => boolean, threshold: number | null): ContextReading | null {
  const last = [...session.turns].reverse().find(item => item.execution);
  if (!last) return null;
  const { tokens } = restartLengthOf(session, last, slotOf, isUserTurn);
  if (tokens === undefined) return null;
  const slot = slotOf(last);
  const max = [...session.turns].reverse().find(item => item.execution && slotOf(item) === slot && typeof item.context?.max === 'number')?.context?.max;
  if (max === undefined) return null;
  return { tokens, max, threshold, cap: CONTEXT_CAP_TOKENS, level: contextLevel(tokens, threshold) };
}

/** True if compaction was already attempted or completed after this turn in the same engine session. Late steering rejection may trigger queue processing again. */
export function compactedAlready(session: Session, turn: Turn, threadId: string): boolean {
  const previous = session.compactions?.filter(item => item.kind !== 'summary' && item.threadId === threadId).at(-1);
  return !!previous && (previous.afterTurnId === turn.id || (previous.trigger === 'auto' && previous.status === 'failed'));
}

/** Service dependencies needed for a restart at the cap. */
export interface CapRestartDeps {
  /** True during maintenance, shutdown, save errors, execution, preparation or a budget pause. */
  blocked: (session: Session) => boolean;
  slotOf: (turn: Turn) => string;
  isUserTurn: (turn: Turn) => boolean;
  restarting: () => Set<string>;
  begin: (session: Session) => void;
  drain: (session: Session) => void;
  live: (id: string) => Session | undefined;
  isActive: (id: string) => boolean;
}

/** If context reaches the cap after a turn, use the existing summary handoff to restart in a new engine session without further instructions. Return true if started. */
export function restartAtCap(session: Session, turn: Turn, deps: CapRestartDeps): boolean {
  if (deps.restarting().has(session.id) || deps.blocked(session) || turn.status !== 'completed' || session.turns.at(-1)?.id !== turn.id
    || !contextCapReached(session, turn, deps.slotOf, deps.isUserTurn)) return false;
  return startGuardedRestart(deps, session, () => deps.begin(session), error => logLine('backend', /* i18n-keep: log */ `맥락 상한 새로 시작을 하지 못했어. ${message(error)}`));
}

/**
 * Check the cap once after automatic compaction succeeds or fails, before the next queued message. The initiating turn skipped this check at completion.
 * restartLengthOf reads postTokens on success or the turn context on failure. Call once per compaction record to prevent duplicate restarts.
 * Return true if started. The restart handles the queue.
 */
export function restartAfterCompaction(session: Session, record: Compaction, deps: CapRestartDeps): boolean {
  if (record.trigger !== 'auto' || (record.status !== 'completed' && record.status !== 'failed') || session.temporary) return false;
  const last = session.turns.at(-1);
  return !!last && last.id === record.afterTurnId && restartAtCap(session, last, deps);
}

/** Reserve the execution slot and start synchronously. On startup failure call only fail. Drain immediately if already finished, otherwise runSummary drains on completion. */
export function startGuardedRestart(deps: Pick<CapRestartDeps, 'restarting' | 'isActive' | 'drain' | 'live'>, session: Session, begin: () => void, fail: (error: unknown) => void): boolean {
  const restarting = deps.restarting();
  restarting.add(session.id);
  let started = false;
  try { begin(); started = true; }
  catch (error) { fail(error); }
  finally { restarting.delete(session.id); }
  if (started && !deps.isActive(session.id)) deps.drain(deps.live(session.id) ?? session);
  return started;
}

/** Does the last context reach the cap and require a new engine session before the next turn? Call only if automatic compaction did not start. */
export function contextCapReached(session: Session, turn: Turn, slotOf: (turn: Turn) => string, isUserTurn: (turn: Turn) => boolean): boolean {
  // restartLengthOf uses the latest measured context for this slot after the last restart or in-place compaction. If this is the latest turn with execution data,
  // its measurement is below the cap and no record ends here, skip the full calculation. A boundary here would substitute postTokens for this measurement.
  if (turn.execution && typeof turn.context?.tokens === 'number' && turn.context.tokens < CONTEXT_CAP_TOKENS && session.turns.at(-1)?.id === turn.id
    && !session.compactions?.some(item => item.afterTurnId === turn.id && item.status === 'completed')) return false;
  const { tokens } = restartLengthOf(session, turn, slotOf, isUserTurn);
  return tokens !== undefined && tokens >= CONTEXT_CAP_TOKENS;
}
