// Three system resource handlers. src/backend/system-resources/ handles reading and cleanup.
// Resolve sessions and delegation workers locally from the app data path, local model provider settings, sessions, run status and delegations.
import type { Session } from '../../shared/contracts';
import type { SystemResourcesRequest } from '../../shared/requests/system-resources';
import { delegationsOf } from '../live-copies';
import { processes } from '../process-native';
import { cleanupLeftovers } from '../system-resources/cleanup';
import { readDetail, type DelegationWorker, type DetailDeps } from '../system-resources/detail';
import { warmDisks } from '../system-resources/disks';
import { cacheForOneSecond } from '../system-resources/exec';
import { unloadLocalModel } from '../system-resources/local-model';
import { assertLocalModelsPublic } from '../engine-switch';
import { readSummary } from '../system-resources/sample';
import { resourceSummaryForPeer } from '../system-resources/wire-summary';
import type { AppRequestHandlers } from './types';

export type SystemResourcesKind = SystemResourcesRequest['kind'];
export type { DelegationWorker } from '../system-resources/detail';

/** The service supplies data only. Resolve sessions and derive worker lists here. */
export interface SystemResourcesDeps {
  /** App data directory whose volume supplies free space. */
  dataDirectory: () => string;
  /** User-configured local model provider or null. */
  localProviders: DetailDeps['localProviders'];
  /** Read-only sessions. */
  sessions: ReadonlyMap<string, Pick<Session, 'id' | 'title' | 'delegations'>>;
  /** Whether this session is running. */
  running: (sessionId: string) => boolean;
  /** Active delegations. Only owner session IDs are needed. */
  delegationRuns: () => Iterable<{ sessionId: string }>;
}

let delegationPlan: Uint8Array | undefined;

/**
 * Active delegation workers with recorded PIDs. Engine workers store PID and start ID in item.worker and commands in item.supervisor.
 * For commands, supervisor.pid identifies the shell and uses the same captureStartId value.
 */
export function delegationWorkersOf(sessions: Iterable<Pick<Session, 'id' | 'delegations'>>): DelegationWorker[] {
  const found: DelegationWorker[] = [];
  for (const owner of sessions) {
    const items = delegationsOf(owner);
    if (!items) continue;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.status !== 'running') continue;
      const attempts = item.write?.attempts;
      const recorded = item.mode === 'command' ? item.supervisor : item.worker;
      if (!attempts?.length && !recorded) continue;
      const plan = delegationPlan ??= processes().delegationSlotPlan();
      if (attempts) {
        for (let j = 0; j < attempts.length; j++) {
          const attempt = attempts[j];
          const slot = (attempt.status === 'running' ? 1 : 0) | (attempt.pid ? 2 : 0);
          if (plan[slot]) {
            found.push({ sessionId: owner.id, delegationId: item.id, task: item.task, pid: attempt.pid! });
          }
        }
      }
      if (recorded && plan[4]) {
        found.push({ sessionId: owner.id, delegationId: item.id, task: item.task, pid: recorded.pid, startedAt: recorded.startedAt });
      }
    }
  }
  return found;
}

/** Share reads for 1 second so concurrent windows run external commands once. Detail views reuse recent summaries. */
export function systemResourcesHandlers(deps: SystemResourcesDeps): AppRequestHandlers<SystemResourcesKind> {
  const detailDeps: DetailDeps = {
    session: id => { const found = deps.sessions.get(id); return found ? { title: found.title, running: deps.running(id) } : undefined; },
    // Deduplicate sessions owning multiple delegations.
    delegationWorkers: () => {
      const owners = new Set<Pick<Session, 'id' | 'delegations'>>();
      for (const run of deps.delegationRuns()) {
        const owner = deps.sessions.get(run.sessionId);
        if (owner) owners.add(owner);
      }
      return delegationWorkersOf(owners);
    },
    localProviders: deps.localProviders,
  };
  const summary = (cached = false) => { warmDisks(); return readSummary(deps.dataDirectory(), cached); };
  const detail = cacheForOneSecond(async () => readDetail(await summary(), detailDeps));
  // Match detail view leftovers checks. Skip roots whose owner session is active.
  const ownerRunning = (owner: string): boolean => detailDeps.session(owner)?.running === true;
  return {
    'system-resources': async request => resourceSummaryForPeer(await (request.detail === true ? detail() : summary(request.cached)), request.hardwareTag),
    'system-resources-cleanup': () => cleanupLeftovers(ownerRunning),
    'local-model-unload': request => { assertLocalModelsPublic(); return unloadLocalModel(request, deps.localProviders()); },
  };
}
