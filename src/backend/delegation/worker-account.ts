import { ENGINE_LABELS, type EngineId, type EngineInfo } from '../../shared/contracts';
import { wire, wireLocal, type WireText } from '../../shared/i18n/wire';
import type { AccountRef } from '../engine-contract';
import { decisionLimit } from '../process-decision-state';
import type { AccountReadiness } from '../role-policy-resolve';
import { message } from '../requests/common';
import { workerUnavailable } from '../worker-limit';

/** Narrow dependencies for worker account checks. */
export interface WorkerAccountDeps {
  engineLoginBlocked: (engine: EngineId) => { text: string } | undefined;
  engineInfo: (engine: EngineId) => EngineInfo;
  /** Whether the default engine account allows credits after reaching quota. */
  defaultCreditUse: (engine: EngineId) => boolean;
  readiness: (id: string) => AccountReadiness | undefined;
  turnAccountId: (sessionId: string, turnId: string) => string | undefined;
  refOf: (accountId: string, turnId?: string) => AccountRef | undefined;
}

/**
 * Resolve account and execution context before worker launch. Missing IDs select the default engine account (empty result). Reject deleted, mismatched or unavailable accounts.
 * With useCredits false (e.g. skill translation), enforce quotas even if credits are enabled. Record only ID and name. Keys stay in execution context.
 */
export function resolveWorkerAccount(deps: WorkerAccountDeps, sessionId: string, turnId: string, engine: EngineId, accountId: string | undefined,
  useCredits: boolean): { ref?: AccountRef; account?: { id: string; name: string }; error?: string; errorI18n?: WireText } {
  // Without an ID, use engine login and reject removed logins without fallback. Workers, reassignment, direct delegation and skill translation share this check.
  if (!accountId) {
    const removed = deps.engineLoginBlocked(engine);
    if (removed) return workerUnavailable(ENGINE_LABELS[engine], /* i18n-keep: Sentence returned as an AI tool result */ '엔진 로그인이 제거되었습니다', 'engine login was removed');
    const limited = decisionLimit(engine, undefined, deps.engineInfo(engine), useCredits ? 'blocksPicked' : 'blocksNoCredits',
      useCredits && deps.defaultCreditUse(engine));
    return limited ? workerUnavailable(ENGINE_LABELS[engine]) : {};
  }
  const readiness = deps.readiness(accountId);
  if (!readiness || readiness.engine !== engine) {
    const errorI18n = wire('wireWork.deleg.accountMissing', { name: accountId, engine });
    return { error: wireLocal(errorI18n, '', 'en'), errorI18n };
  }
  const name = readiness.name;
  if (readiness.blocked) return workerUnavailable(name, wireLocal(readiness.blockedI18n, '계정이 차단되었습니다', 'ko'), wireLocal(readiness.blockedI18n, 'account blocked', 'en'));
  const info = readiness.info;
  if (info.state === 'login-required') return workerUnavailable(name, /* i18n-keep: Sentence returned as an AI tool result */ '로그인이 필요합니다', 'login required');
  if (decisionLimit(engine, accountId, info, useCredits ? 'blocksPicked' : 'blocksNoCredits', readiness.creditUse === true)) return workerUnavailable(name);
  if (info.state === 'missing' || info.state === 'unsupported-version') return workerUnavailable(name, wireLocal(info.detailI18n, '엔진을 사용할 수 없습니다', 'ko'), wireLocal(info.detailI18n, 'engine unavailable', 'en'));
  // Reuse connection settings and keys pinned by the main request only for that same account.
  const sameAsMain = deps.turnAccountId(sessionId, turnId) === accountId;
  try { return { ref: deps.refOf(accountId, sameAsMain ? turnId : undefined), account: { id: accountId, name } }; }
  catch (error) { return { error: message(error) }; }
}
