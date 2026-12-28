// Detail rows show usage by session, delegation, app, local model and other GPU programs. leftovers lists processes from finished sessions.
// Inject three narrow queries for session titles and activity, delegation worker PIDs and configured local model provider settings.
import type { ResourceRow, SystemResourcesResult, SystemResourcesSummary } from '../../shared/requests/system-resources';
import type { LocalProviderSetting } from '../../shared/contracts';
import { processes } from '../process-native';
import { ResourceColumns } from './exec';
import { readDisks } from './disks';
import { loadedOllamaModels, type LoadedLocalModel } from './local-model';
import { LOCAL_MODELS_PUBLIC } from '../../shared/engine-release-data';
import { readNvidiaAppColumns } from './gpu-nvidia';
import { leftoverSummary } from './leftovers';
import { endedEngineRoots, liveEngineRoots } from './owners';
import { linuxRoots, linuxStats, readProcessColumns } from './processes';

/** Active delegation worker with pid and startedAt from recordWorkerPid. */
export interface DelegationWorker {
  sessionId: string;
  delegationId: string;
  /** Delegated task. Use the first line as the row label. */
  task: string;
  pid: number;
  /** Recorded start identifier (captureStartId), absent until captured. */
  startedAt?: string;
}

export interface DetailDeps {
  /** Session title and current activity, or undefined for unknown sessions. */
  session: (id: string) => { title: string; running: boolean } | undefined;
  /** Active delegations reporting worker PIDs. */
  delegationWorkers: () => readonly DelegationWorker[];
  /** User-configured local model provider or null. Used only to read this computer's loopback Ollama address. */
  localProviders: () => readonly LocalProviderSetting[] | null;
}

const empty = new Float64Array();
type Session = { sessionId: string; title: string; running: boolean };

// Native rows contain kind, source, original group, count, CPU, RSS, VRAM and two title offsets.
function decodeRows(columns: ResourceColumns, workers: readonly DelegationWorker[], sessions: Session[],
  models: readonly LoadedLocalModel[], nvidia: ResourceColumns | null, amd?: Float64Array): ResourceRow[] {
  const { rows, text } = columns;
  const result: ResourceRow[] = [];
  for (let at = 0; at < rows.length; at += 9) {
    const kind = rows[at];
    const index = rows[at + 1];
    const cpu = rows[at + 4];
    const memory = rows[at + 5];
    const gpu = amd?.[rows[at + 2]] ?? rows[at + 6];
    const usage = { processCount: rows[at + 3], cpuPercent: cpu < 0 ? null : cpu, memory: memory < 0 ? null : memory,
      gpuPercent: null, gpuMemory: gpu < 0 ? null : gpu };
    if (kind === 0) {
      const { sessionId, delegationId } = workers[index];
      result.push({ kind: 'delegation', title: text.toString('utf8', rows[at + 7], rows[at + 8]), sessionId, delegationId, running: true, ...usage });
    } else if (kind === 1) {
      const { title, sessionId, running } = sessions[index];
      result.push({ kind: 'session', title, sessionId, running, ...usage });
    } else if (kind === 2) {
      result.push({ kind: 'app', title: '', ...usage });
    } else if (kind === 3) {
      const model = models[index];
      result.push({ kind: 'local-model', title: model.name, provider: 'ollama', baseUrl: model.baseUrl,
        ...usage, gpuMemory: model.sizeVram, modelSize: model.size });
    } else {
      const app = nvidia!;
      result.push({ kind: 'external', title: app.text.toString('utf8', app.rows[index * 4 + 1], app.rows[index * 4 + 2]), ...usage });
    }
  }
  return result;
}

/** Read detail rows after the summary. The caller caches results. Include local model rows even if the process table fails. */
export async function readDetail(summary: SystemResourcesSummary, deps: DetailDeps): Promise<SystemResourcesResult> {
  const inspect = summary.memoryPressure === 'warn' || summary.memoryPressure === 'critical';
  // Keep CPU, GPU, stop and cleanup available while details are open. Run eligibility checks skip this table.
  const hasNvidia = summary.gpus.some(gpu => gpu.vendor === 'nvidia');
  const [table, nvidia, loaded, disks] = await Promise.all([
    readProcessColumns(true), hasNvidia ? readNvidiaAppColumns() : null,
    LOCAL_MODELS_PUBLIC ? loadedOllamaModels(deps.localProviders()) : Promise.resolve([]), readDisks(),
  ]);
  const api = processes();
  const workers = table ? deps.delegationWorkers() : [];
  const roots = table ? liveEngineRoots() : [];
  const linux = table && process.platform === 'linux';
  // History IDs participate in duplicate row identity only. Never probe them as live roots.
  const ids = Float64Array.from([...workers, ...roots, ...(linux ? endedEngineRoots() : [])], root => root.pid);
  const liveCount = workers.length + roots.length;
  const stats = linux && liveCount ? await linuxRoots(table, ids.subarray(0, liveCount)) : empty;
  const ticks = Array.from({ length: stats.length / 6 }, (_, i) => stats[i * 6 + 1] >= 0 ? String(stats[i * 6 + 1]) : '');
  const sessions: Session[] = [];
  const slots = new Map<string, number>();
  const sessionSlot = (owner: string | undefined) => {
    if (!owner) return -1;
    const slot = slots.get(owner);
    if (slot !== undefined) return slot;
    const info = deps.session(owner);
    const index = info ? sessions.push({ sessionId: owner, ...info }) - 1 : -1;
    slots.set(owner, index);
    return index;
  };
  const owners = new Float64Array(roots.length * 2);
  for (let i = 0; i < roots.length; i++) {
    owners[i * 2] = sessionSlot(roots[i].owner);
    owners[i * 2 + 1] = +(roots[i].startId !== null);
  }
  const app = (process as typeof process & { parentPort?: unknown }).parentPort !== undefined && process.ppid > 1
    ? Float64Array.of(process.ppid, process.pid) : Float64Array.of(process.pid);
  const tasks = workers.map(worker => worker.task);
  const recorded = [...workers.map(worker => worker.startedAt ?? ''), ...roots.map(root => root.startId ?? '')];
  const models = new Float64Array(loaded.length * 2);
  for (let i = 0; i < loaded.length; i++) models.set([loaded[i].size, loaded[i].sizeVram], i * 2);
  let columns = new ResourceColumns(api.resourceDetail(
    table?.rows ?? empty, table?.extra ?? empty, table?.dates() ?? empty, table?.text.toString('utf8') ?? '',
    table ? process.platform : '', ids, recorded, owners, tasks, app, stats, ticks, table && nvidia ? nvidia.rows : empty, models, inspect,
  ));
  let amd: Float64Array | undefined;
  if (linux) {
    const current = await linuxStats(columns.extra, stats);
    columns = new ResourceColumns(api.resourceTotals(columns.rows, current, tasks, inspect));
    if (columns.extra.length && summary.gpus.some(gpu => gpu.vendor === 'amd')) {
      const { rows, extra } = columns;
      const initial = new Float64Array(rows.length / 9);
      for (let i = 0; i < rows.length; i += 9) initial[rows[i + 2]] = rows[i + 6];
      const pids = Array.from({ length: extra.length / 2 }, (_, i) => String(extra[i * 2]));
      const groups = Float64Array.from(pids, (_, i) => extra[i * 2 + 1]);
      amd = await api.readAmdGroupMemory(pids, groups, initial);
    }
  }
  const rows = decodeRows(columns, workers, sessions, loaded, nvidia, amd);
  const leftovers = table && process.platform !== 'win32'
    ? leftoverSummary(table, endedEngineRoots(), liveEngineRoots(), owner => deps.session(owner)?.running === true)
    : { count: 0, memory: 0 };
  return { ...summary, rows, leftovers, disks };
}
