// Handle session engine, model, account, reasoning effort and speed selection and resolve speed tiers.
// Inject functions without importing the service or runtime. Runs keep their initial values until the next request.
import { isAcpEngine } from '../../logic/engines';
import { sameListedModel } from '../../logic/listed-model';
import { WireError, wire } from '../../shared/i18n/wire';
import type { EngineEnabled } from '../../shared/engine-release-data';
import { assertEngineOn } from '../engine-switch';
import type { AppRequest, EngineId, EngineModel, EngineSpeed, Session, Snapshot } from '../../shared/contracts';
import { copySession } from '../turn-detail';
import { recoveryOf } from '../live-copies';

export function supportedEffort(entry: EngineModel | undefined, effort: string | null | undefined): string | null {
  return effort && entry?.efforts?.some(item => item.value === effort) ? effort : null;
}

/** Speed lookup uses the additional account's own advertised list or the engine list for the default account. */
export interface SpeedLists {
  accountModels(account: string): EngineModel[] | undefined;
  engineModels(engine: EngineId): EngineModel[] | undefined;
}

export interface SessionModelDeps extends SpeedLists {
  engineOf(session: Session): EngineId | undefined;
  /** Currently enabled engines resolved from engineEnabled. */
  engineEnabled(): EngineEnabled;
  keepEffort(engine: EngineId, model: string, effort: string | null | undefined, account?: string): string | null;
  explicitEffort(engine: EngineId, model: string, effort: string | null | undefined, account: string | undefined, strict: boolean): string | null;
  assertPickable(account: string): void;
  accountEngine(account: string): EngineId | undefined;
  /** Throw if the selected engine login was removed. */
  assertEngineLogin(engine: EngineId): void;
  invalidatePlanning(sessionId: string): void;
  cancelRecoveryIn(session: Session): void;
  /** Save the full session when recovery is scheduled. */
  save(session: Session): void;
  /** Save only the session header and throw on failure. */
  saveHead(session: Session): void;
  forgetRecovery(live: Session, saved: Session): void;
  changed(): void;
  snapshot(sessionId: string): Snapshot;
}

/**
 * Look up model speed tiers only in the selected account's list. Missing additional account lists yield no tiers.
 * Unlike reasoning effort, speed never falls back to the engine list for additional accounts.
 */
export function speedsOf(lists: SpeedLists, engine: EngineId, model: string, account: string | undefined): EngineSpeed[] | undefined {
  const models = account ? lists.accountModels(account) : lists.engineModels(engine);
  return sameListedModel(models, model)?.speeds;
}

/** Keep supported speeds for the model and account, otherwise return null for the engine default. Check on changes and run startup. */
export function keepSpeed(lists: SpeedLists, engine: EngineId, model: string, speed: string | null | undefined, account: string | undefined): string | null {
  return speed && speedsOf(lists, engine, model, account)?.some(item => item.id === speed) ? speed : null;
}

/** Reject explicit speed strings outside the model's account-specific tiers. Null or omitted values use the engine default. */
export function explicitSpeed(lists: SpeedLists, engine: EngineId, model: string, speed: string | null | undefined, account: string | undefined): string | null {
  const kept = keepSpeed(lists, engine, model, speed, account);
  if (typeof speed === 'string' && !kept) throw new WireError(wire('wireWork.request.speedUnsupported'));
  return kept;
}

/** Reject engines unavailable to temporary sessions, including before local model connections create accounts. */
export function assertTemporaryEngine(session: Session, engine: EngineId): void {
  if (session.temporary && isAcpEngine(engine)) throw new WireError(wire('wireWork.request.temporaryAcp'));
  if (session.temporary && engine === 'grok') throw new WireError(wire('wireWork.request.temporaryGrok'));
}

/** Change the engine, model and account of an existing chat. */
export function setSessionModel(deps: SessionModelDeps, session: Session, request: Extract<AppRequest, { kind: 'set-session-model' }>): Snapshot {
  const engine = request.engine ?? session.engine;
  // Require enabled engines only when switching engines. Allow model and account changes within a disabled current engine.
  if (request.engine && request.engine !== (session.engine ?? 'codex')) assertEngineOn(request.engine, deps.engineEnabled());
  assertTemporaryEngine(session, engine ?? 'codex');
  // Accounts belong to engines. Switching engines without specifying an account selects the default.
  const account = request.account !== undefined ? request.account ?? undefined : engine !== session.engine ? undefined : session.account;
  if (account) {
    deps.assertPickable(account);
    if (deps.accountEngine(account) !== (engine ?? 'codex')) throw new WireError(wire('wireEngine.account.notFound'), '고른 계정을 찾을 수 없어. 계정 목록을 다시 열어 골라 줘.');
  } else if ((engine !== session.engine || request.account === null)) deps.assertEngineLogin(engine ?? 'codex');
  // Explicit effort must be null or supported by the new model and account. Reject invalid changes before saving either.
  // Keep omitted effort only if supported by the new model, otherwise restore the engine default.
  const effort = request.effort !== undefined
    ? deps.explicitEffort(engine ?? 'codex', request.model, request.effort, account, true)
    : deps.keepEffort(engine ?? 'codex', request.model, session.effort, account);
  // Keep the speed only if the new account's own model list advertises that tier.
  const speed = keepSpeed(deps, engine ?? 'codex', request.model, session.speed, account);
  if (session.model === request.model && engine === session.engine && account === session.account && (session.effort ?? null) === effort
    && (session.speed ?? null) === speed) return deps.snapshot(session.id);
  const next = recoveryOf(session) ? copySession(session) : { ...session };
  next.model = request.model;
  if (effort) next.effort = effort; else delete next.effort;
  if (speed) next.speed = speed; else delete next.speed;
  if (engine) next.engine = engine;
  if (account) next.account = account; else delete next.account;
  // Clear scheduled recovery when changing the session model or account.
  deps.invalidatePlanning(session.id);
  deps.cancelRecoveryIn(next);
  if (recoveryOf(session)) deps.save(next); else deps.saveHead(next);
  if (!recoveryOf(next) && recoveryOf(session)) deps.forgetRecovery(session, next);
  // Active runs retain their initial engine and model. Apply changes on the next request,
  // adding handoff text then if the engine changed.
  session.model = request.model;
  if (effort) session.effort = effort; else delete session.effort;
  if (speed) session.speed = speed; else delete session.speed;
  if (engine) session.engine = engine;
  if (account) session.account = account; else delete session.account;
  deps.changed();
  return deps.snapshot(session.id);
}

/** Reasoning effort for the next request. Null uses the engine default. */
export function setSessionEffort(deps: SessionModelDeps, session: Session, request: Extract<AppRequest, { kind: 'set-session-effort' }>): Snapshot {
  const engine = deps.engineOf(session);
  const effort = engine ? deps.keepEffort(engine, session.model, request.effort, session.account) : null;
  if (request.effort && !effort) throw new WireError(wire('wireRequests.service.effortUnsupported'), '이 모델은 그 effort를 지원하지 않아.');
  if ((session.effort ?? null) === effort) return deps.snapshot(session.id);
  const next = { ...session };
  if (effort) next.effort = effort; else delete next.effort;
  deps.saveHead(next);
  // Keep current effort fixed for the active run. Apply changes on the next request.
  if (effort) session.effort = effort; else delete session.effort;
  deps.changed();
  return deps.snapshot(session.id);
}

/** Next request speed tier. Null restores the engine default. Save only tiers advertised by the current model and selected account. */
export function setSessionSpeed(deps: SessionModelDeps, session: Session, request: Extract<AppRequest, { kind: 'set-session-speed' }>): Snapshot {
  const engine = deps.engineOf(session);
  if (request.speed !== null && !engine) throw new WireError(wire('wireWork.request.speedUnsupported'));
  const speed = engine ? explicitSpeed(deps, engine, session.model, request.speed, session.account) : null;
  if ((session.speed ?? null) === speed) return deps.snapshot(session.id);
  const next = { ...session };
  if (speed) next.speed = speed; else delete next.speed;
  deps.saveHead(next);
  // Keep current speed fixed for the active run. Apply changes on the next request.
  if (speed) session.speed = speed; else delete session.speed;
  deps.changed();
  return deps.snapshot(session.id);
}
