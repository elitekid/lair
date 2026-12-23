import { requireAssets } from '../assets-native';
import type { UpdateStatus } from '../../shared/app-update';
import { wireOf } from '../../shared/i18n/wire';
import type { ConnectionRegistry } from '../targets/connection-registry';

type Pair = NonNullable<UpdateStatus['pair']>;
const LIMIT_MS = 600_000;

/** Schedule one automatic restart per app. Preserve the connection and schedule across window reloads. */
export function createPairRestart(deps: {
  notify(): void;
  ready(): boolean;
  apply(): Promise<boolean>;
  log(line: string): void;
}) {
  let current: Pair | undefined;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cleanup() {
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  function change(next: Pair) {
    cleanup();
    current = next;
    deps.log(next.phase);
    deps.notify();
  }

  function pending(hostId: string): boolean {
    const pair = current;
    if (!pair) return false;
    return requireAssets().pairPending(pair.phase, pair.hostId, hostId);
  }

  async function start(hostId: string, connections: Pick<ConnectionRegistry, 'subscribe' | 'state' | 'has'>,
    target: string, fromResult: string, request: () => Promise<unknown>, readStatus: () => Promise<unknown>) {
    const api = requireAssets();
    const phase = current?.phase;
    if (phase && api.pairBusy(phase)) return;
    const initial = connections.state(hostId);
    const ready = deps.ready();
    const startable = api.pairStart(ready, target, initial?.phase ?? '', !!initial?.permission, initial?.hostBuild ?? '');
    if (!startable || !initial) {
      change({ hostId, phase: 'hostFailed' });
      return;
    }
    const flow: Pair = { hostId, phase: 'waiting' };
    change(flow);
    let accepted = false;
    const applying: Pair = { hostId, phase: 'applying' };
    // Ignore late responses from previous connections, timers and requests to protect the new schedule.
    const event = (kind: 'response' | 'rejected' | 'disconnect' | 'timeout' | 'applied', success = false, error?: unknown) => {
      if (current !== (kind === 'applied' ? applying : flow)) return;
      const action = api.pairEvent(kind === 'applied' ? applying.phase : flow.phase, kind, success);
      if (action === 1) {
        accepted = true;
        check();
      } else if (action === 2) change({ hostId, phase: 'cancelled' });
      else if (action === 3) change({ hostId, phase: 'requestFailed', i18n: wireOf(error), detail: String(error instanceof Error ? error.message : error) });
      else if (action === 4) change({ hostId, phase: 'lost' });
      else if (action === 5) change({ hostId, phase: 'unconfirmed' });
      else if (action === 6) change({ hostId, phase: 'ownFailed', ...(error !== undefined ? { detail: String(error instanceof Error ? error.message : error) } : {}) });
    };
    const check = (freshHello = false) => {
      if (current !== flow || !accepted) return;
      const state = connections.state(hostId);
      if (!state) return;
      // At socket open the previous build is still cached. Accept only the ready build from this handshake.
      const action = api.pairConnection(state.phase, !!state.permission, target, state.hostBuild ?? '', freshHello);
      if (action === 0) return;
      if (action === 1) return change({ hostId, phase: 'mismatch' });
      if (action === 2) return change({ hostId, phase: 'lost' });
      if (action === 3) {
        void readStatus().then(value => {
          const result = (value as UpdateStatus | undefined)?.lastResult;
          if (current !== flow || !result) return;
          const failed = api.pairFailed(result.jobId, fromResult, result.outcome);
          if (failed) change({ hostId, phase: 'hostFailed' });
        }, () => { /* Reevaluate on reconnection. */ });
        return;
      }
      if (action !== 4) return;
      deps.log(`connected ${initial.hostBuild} → ${target}`);
      change(applying);
      void deps.apply().then(closed => event('applied', closed), error => event('applied', false, error === undefined ? 'undefined' : error));
    };
    unsubscribe = connections.subscribe((id, state, previous) => {
      if (id !== hostId || current !== flow) return;
      if (state) check(!previous?.permission && !!state.permission);
      // Manual reconnection closes the old connection and registers its replacement in one call.
      else queueMicrotask(() => {
        if (current === flow) event('disconnect', connections.has(hostId));
      });
    });
    timer = setTimeout(() => event('timeout'), LIMIT_MS);
    try {
      const result = await request();
      if (current !== flow) return;
      event('response', !!result && typeof result === 'object' && 'restarting' in result && result.restarting === true);
    } catch (error) {
      event('rejected', false, error);
    }
  }

  return {
    start,
    status: () => current,
    hostFailed(hostId: string) {
      if (pending(hostId)) change({ hostId, phase: 'hostFailed' });
    },
    cancel(hostId: string) {
      if (pending(hostId)) change({ hostId, phase: 'cancelled' });
    },
    dispose() { cleanup(); current = undefined; },
  };
}
export type PairRestart = ReturnType<typeof createPairRestart>;
