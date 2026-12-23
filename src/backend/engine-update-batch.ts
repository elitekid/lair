// Coordinate all engine updates by awaiting existing individual update promises sequentially without a separate installer or updater.
// Keep only the active or last completed batch in memory. Never restore it after restart.
import { randomUUID } from 'node:crypto';
import { ENGINE_IDS, type EngineId, type EngineInfo, type EngineUpdateBatchItem, type EngineUpdateBatchView, type EngineUpdateNote, type EngineUpdatesView } from '../shared/contracts';
import { WireError, wire, wireOf } from '../shared/i18n/wire';
import { processes } from './process-native';
import { isEngineOn } from '../logic/engines';
import type { EngineEnabled } from '../shared/engine-release-data';

/** Narrow service and request dependencies called on demand. */
export interface EngineUpdateBatchDeps {
  /** Schedule one update and return immediately. done resolves after the entire flow finishes. Throw if startup fails. */
  begin(id: EngineId): { jobId: string; done: Promise<void> };
  /** Cancel one update. Throw during file changes. */
  cancel(id: EngineId, jobId: string): void;
  /** Last update result line for this engine. */
  note(id: EngineId): EngineUpdateNote | undefined;
  info(id: EngineId): EngineInfo;
  /** Current enablement map. Update all defaults to enabled engines only. Disabled engines can be selected individually. */
  enabled(): EngineEnabled;
  /** Is installation, updating or an installation startup check underway? */
  busy(id: EngineId): boolean;
  closing(): boolean;
  changed(): void;
}

interface Batch {
  id: string;
  items: EngineUpdateBatchItem[];
  /** Engine and individual job ID for the current item. */
  running?: { engine: EngineId; jobId: string };
  cancelling: boolean;
  finished: boolean;
}

const RESULT_STATES: readonly NonNullable<EngineUpdateNote['code']>[] = ['updated', 'latest', 'failed', 'cancelled', 'unverified'];

let updatePlans: readonly number[] | undefined;

export function createEngineUpdateBatch(deps: EngineUpdateBatchDeps) {
  let current: Batch | undefined;

  const appUpdatable = (id: EngineId) => deps.info(id).source?.update.by === 'app';

  /** Wait for each individual update in sequence, including uninterrupted terminal waits under normal individual rules. */
  async function run(batch: Batch): Promise<void> {
    for (const item of batch.items) {
      if (item.state !== 'queued') continue;
      if (deps.closing() || batch.cancelling) { item.state = 'cancelled'; continue; }
      // Skip engines disabled while waiting.
      if (!isEngineOn(item.engine, deps.enabled())) { item.state = 'cancelled'; deps.changed(); continue; }
      item.state = 'running';
      deps.changed();
      let started: ReturnType<EngineUpdateBatchDeps['begin']>;
      try { started = deps.begin(item.engine); }
      catch (error) {
        item.state = 'failed';
        const reason = wireOf(error);
        if (reason) item.errorI18n = reason;
        deps.changed();
        continue;
      }
      batch.running = { engine: item.engine, jobId: started.jobId };
      let failed = false;
      try { await started.done; } catch { failed = true; }
      batch.running = undefined;
      const code = deps.note(item.engine)?.code;
      item.state = failed ? 'failed' : code && RESULT_STATES.includes(code) ? code : 'unverified';
      deps.changed();
    }
    batch.finished = true;
    if (!deps.closing()) deps.changed();
  }

  return {
    /** An unfinished batch blocks individual installations and updates. */
    active(): boolean {
      return Boolean(current && !current.finished);
    },

    /** Freeze targets and return immediately. Never start another batch while one is unfinished. */
    start(engines?: EngineId[]): void {
      if (current && !current.finished) return;
      // Avoid concurrent npm use by refusing to start during another engine's individual installation or update.
      if (ENGINE_IDS.some(id => deps.busy(id))) throw new WireError(wire('wireEngine.batch.otherRunning'));
      const enabled = deps.enabled();
      const targets = ENGINE_IDS.filter(id => isEngineOn(id, enabled) && (engines ? engines.includes(id) : deps.info(id).latest?.compare === 'newer') && appUpdatable(id));
      if (!targets.length) throw new WireError(wire('wireEngine.batch.nothing'));
      const batch: Batch = { id: randomUUID(), items: targets.map(engine => ({ engine, state: 'queued' as const })), cancelling: false, finished: false };
      current = batch;
      deps.changed();
      void run(batch);
    },

    /** Cancel remaining items for the matching batch ID. Apply individual cancellation rules to the active item. */
    cancel(batchId: string): void {
      const batch = current;
      if (!batch || batch.id !== batchId || batch.finished) return;
      batch.cancelling = true;
      for (const item of batch.items) if (item.state === 'queued') item.state = 'cancelled';
      // Cancellation throws during file changes. Wait for that item to finish.
      if (batch.running) { try { deps.cancel(batch.running.engine, batch.running.jobId); } catch { /* Wait for completion */ } }
      deps.changed();
    },

    /** Clear completed batch indicators when a user starts a full check. */
    clearFinished(): void {
      if (current?.finished) current = undefined;
    },

    /** Read engine info once per enabled engine and check locks only for app update candidates. */
    view(check?: { done: number; total: number }): EngineUpdatesView {
      const eligible: EngineId[] = [];
      const guide: EngineId[] = [];
      const enabled = deps.enabled();
      const plans = updatePlans ??= processes().updateTable();
      for (const id of ENGINE_IDS) {
        if (!enabled[id]) continue;
        const info = deps.info(id);
        const by = info.source?.update.by;
        const plan = plans[Number(by === 'guide') | Number(by === 'app') << 1 | Number(info.latest?.compare === 'newer') << 2];
        if (plan & 1) guide.push(id);
        else if ((plan & 2) && !deps.busy(id)) eligible.push(id);
      }
      const batch: EngineUpdateBatchView | undefined = current && { id: current.id, items: current.items.map(item => ({ ...item })),
        ...(current.cancelling && !current.finished ? { cancelling: true as const } : {}), ...(current.finished ? { finished: true as const } : {}) };
      const view: EngineUpdatesView = { eligible, guide };
      if (check) view.check = check;
      if (batch) view.batch = batch;
      return view;
    },
  };
}

export type EngineUpdateBatch = ReturnType<typeof createEngineUpdateBatch>;
