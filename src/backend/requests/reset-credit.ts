// Codex limit reset credits use only the required service and settings dependencies.
// Only account-status.ts calls consume. Automatic fallback, delegation handoff, recovery and scheduling never call it.
import { randomUUID } from 'node:crypto';
import type { EngineAccount, EngineId, ResetCreditOutcome, ResetCreditResult } from '../../shared/contracts';
import type { AccountRef, CodingEngine } from '../engine-contract';

export interface ResetCreditDeps {
  /** Engine credit redemption function or undefined if unsupported. */
  consumer(engine: EngineId): CodingEngine['consumeResetCredit'];
  /** Default account authentication type (account.kind in engine status) or undefined if unknown. */
  defaultKind(engine: EngineId): string | undefined;
  /** Whether the engine login was removed. */
  engineLoginRemoved(engine: EngineId): boolean;
  /** Whether the engine is being installed or updated. */
  engineLocked(engine: EngineId): boolean;
  /** Read an additional account by ID. */
  accountById(id: string): EngineAccount | undefined;
  /** Directory and connection references for the additional account. */
  accountRef(account: EngineAccount): AccountRef;
  /** Blocking reason for login, logout, deletion or uncertain cleanup. */
  accountAuthBlocked(id: string): string | undefined;
  /** Whether the app is shutting down. */
  closing(): boolean;
  /** Refresh the account after redemption. Failure leaves the result unchanged. */
  reread(engine: EngineId, account: 'default' | string): Promise<void>;
  /** Known credit count for this account. undefined means unknown, distinct from zero. */
  resetCreditCount(engine: EngineId, account: 'default' | string): number | undefined;
}

export function createResetCredit(deps: ResetCreditDeps) {
  /** In-flight accounts (engine:account), retained until refresh completes. */
  const inFlight = new Set<string>();
  const controllers = new Set<AbortController>();
  const result = (outcome: ResetCreditOutcome, limitsRead?: boolean): ResetCreditResult => (limitsRead === undefined ? { outcome } : { outcome, limitsRead });

  return {
    /**
     * Redeem one credit. Return unsupported, unavailable or busy without sending if unsupported, currently unavailable or already sending for this account.
     * Return unavailable for unknown counts (including failed post-use refreshes) or noCredit for zero without sending.
     * Check counts after unsupported and before busy so an already open approval card cannot submit with an unknown count.
     * Errors after sending, including timeouts and disconnects, yield unknown. Use a fresh key per attempt and never retry automatically.
     * limitsRead indicates whether the post-send refresh returned a count. Omit it for unsent requests.
     */
    async consume(engine: EngineId, account: 'default' | string): Promise<ResetCreditResult> {
      const send = deps.consumer(engine);
      if (!send) return result('unsupported');
      let ref: AccountRef | undefined;
      let blocked = false;
      if (account === 'default') {
        const kind = deps.defaultKind(engine);
        if (kind === 'api-key' || kind === 'bedrock') return result('unsupported');
        blocked = deps.engineLoginRemoved(engine);
      } else {
        const found = deps.accountById(account);
        if (!found || found.engine !== engine) return result('unavailable');
        if (found.provider || found.providerInvalid) return result('unsupported');
        blocked = Boolean(deps.accountAuthBlocked(account));
        ref = deps.accountRef(found);
      }
      if (blocked || deps.closing() || deps.engineLocked(engine)) return result('unavailable');
      const count = deps.resetCreditCount(engine, account);
      if (count === undefined) return result('unavailable');
      if (count <= 0) return result('noCredit');
      // Check and add synchronously before the first await to prevent duplicate sends on double clicks.
      const slot = `${engine}:${account}`;
      if (inFlight.has(slot)) return result('busy');
      inFlight.add(slot);
      const controller = new AbortController();
      controllers.add(controller);
      try {
        let outcome: ResetCreditOutcome;
        try { outcome = await send(randomUUID(), controller.signal, ref); } catch { outcome = 'unknown'; }
        if (outcome === 'unsupported') return result(outcome);
        let limitsRead = false;
        if (!deps.closing()) {
          try { await deps.reread(engine, account); } catch { /* Refresh failure leaves the redemption result unchanged. */ }
          // A successful refresh restores the count. An absent count means the read failed.
          limitsRead = deps.resetCreditCount(engine, account) !== undefined;
        }
        return result(outcome, limitsRead);
      } finally {
        controllers.delete(controller);
        inFlight.delete(slot);
      }
    },
    /** Abort in-flight redemption calls at shutdown. */
    abortForClose(): void {
      for (const controller of controllers) controller.abort();
    },
  };
}
