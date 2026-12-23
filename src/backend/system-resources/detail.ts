// Detail rows show usage by session, delegation, app, local model and other GPU programs. leftovers lists processes from finished sessions.
// Inject three narrow queries for session titles and activity, delegation worker PIDs and configured local model provider settings.
import type { ResourceRow, SystemResourcesResult, SystemResourcesSummary } from '../../shared/requests/system-resources';
import type { LocalProviderSetting } from '../../shared/contracts';
import { processes } from '../process-native';
import { ResourceColumns } from './exec';
import { readDisks } from './disks';
import { loadedOllamaModels } from './local-model';
import { LOCAL_MODELS_PUBLIC } from '../../shared/engine-release-data';
import { readNvidiaAppColumns } from './gpu-nvidia';
import { indexRootRows, selectLeftovers, summarizeLeftovers } from './leftovers';
import { endedEngineRoots, liveEngineRoots, type EngineRoot } from './owners';
import { applyLinuxCpu, readProcessColumns, sameStart, type ProcessColumns, type ProcessRow } from './processes';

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

type Group = { tree: ProcessRow[] } & Pick<ResourceRow, 'kind' | 'title'> & Partial<Pick<ResourceRow, 'sessionId' | 'delegationId' | 'running'>>;

const round1 = (value: number): number => Math.round(value * 10) / 10;
const bySize = (a: ResourceRow, b: ResourceRow): number => (b.memory ?? -1) - (a.memory ?? -1);

/** Retry roots with permission errors once after grouping. */
function loadStats(
  byPid: ReadonlyMap<number, ProcessRow | undefined>, gone: Set<number>, roots: Float64Array | undefined,
  ...sources: Iterable<number>[]
): Promise<Float64Array> {
  const pending: number[] = [];
  for (const pids of sources) {
    for (const pid of pids) {
      const row = byPid.get(pid);
      if (row && row.startId === undefined && !gone.has(pid)) pending.push(pid);
    }
  }
  return applyLinuxCpu(byPid, pending, gone, roots);
}

/** Inside an Electron utilityProcess, process.ppid identifies the Electron main process. */
const inDesktopApp = (): boolean => (process as typeof process & { parentPort?: unknown }).parentPort !== undefined && process.ppid > 1;

/** Group processes by delegation, session and app in order. Assign each process to only one row. */
function groupsOf(
  table: ProcessColumns, byPid: Map<number, ProcessRow | undefined>, deps: DetailDeps,
  workers: readonly DelegationWorker[], roots: readonly EngineRoot[], claimed: Set<number>,
): Group[] {
  const claim = (pid: number, tree: ProcessRow[]): void => {
    const root = byPid.get(pid);
    if (!root || claimed.has(pid)) return;
    const first = tree.length;
    tree.push(root);
    claimed.add(pid);
    for (let at = first; at < tree.length; at++) {
      const parent = tree[at];
      for (let i = table.firstChild(parent.pid); i >= 0; i = table.nextChild(i)) {
        if (table.rows[i * table.width + 1] !== parent.pid) continue;
        const child = table.row(i);
        if (claimed.has(child.pid)) continue;
        if (child.start !== null && parent.start !== null && child.start < parent.start) continue;
        claimed.add(child.pid);
        if (process.platform === 'linux' && !byPid.has(child.pid)) byPid.set(child.pid, child);
        tree.push(child);
      }
    }
  };
  const groups: Group[] = [];
  const titles = workers.length ? new ResourceColumns(processes().workerTitles(
    workers.map(worker => worker.task),
    workers.map(worker => worker.startedAt ?? ''),
    workers.map(worker => {
      const row = byPid.get(worker.pid);
      return (process.platform === 'linux' ? row?.startId : row?.startText) ?? '';
    }),
    Float64Array.from(workers, worker => byPid.get(worker.pid)?.start ?? NaN),
    process.platform,
  )) : undefined;
  for (let i = 0; i < workers.length; i++) {
    const worker = workers[i];
    const row = byPid.get(worker.pid);
    if (!row || claimed.has(worker.pid)) continue;
    if (!titles!.rows[i]) continue;
    const tree: ProcessRow[] = [];
    claim(worker.pid, tree);
    groups.push({ kind: 'delegation', title: titles!.field(i), sessionId: worker.sessionId, delegationId: worker.delegationId, running: true, tree });
  }
  const owned = new Map<string, number[]>();
  for (const root of roots) {
    if (!root.owner) continue;
    // Require a verifiable match for recorded start IDs to prevent PID reuse. On Windows owners.ts records no start ID, so only PID matching is possible.
    const row = byPid.get(root.pid);
    if (root.startId !== null && row && sameStart(row, root.startId) !== true) continue;
    const pids = owned.get(root.owner);
    if (pids) pids.push(root.pid);
    else owned.set(root.owner, [root.pid]);
  }
  for (const [owner, pids] of owned) {
    const info = deps.session(owner);
    if (!info) continue;
    const tree: ProcessRow[] = [];
    for (const pid of pids) claim(pid, tree);
    if (tree.length) groups.push({ kind: 'session', title: info.title, sessionId: owner, running: info.running, tree });
  }
  // Include the entire Electron parent tree with renderer and GPU processes for desktop apps. Include only the backend itself when launched from a shell.
  const app: ProcessRow[] = [];
  if (inDesktopApp()) claim(process.ppid, app);
  claim(process.pid, app);
  if (app.length) groups.push({ kind: 'app', title: '', tree: app });
  return groups;
}

function rowOf(group: Group, gpuByPid: ReadonlyMap<number, number>): ResourceRow {
  const { tree, ...head } = group;
  // Sum all NVIDIA values before AMD to preserve floating-point addition order. Keep null when measurements are missing.
  let gpuMemory: number | null = null;
  let cpu: number | null = 0;
  let memory = 0;
  for (const row of tree) {
    memory += row.memory;
    if (row.cpu === null) cpu = null;
    else if (cpu !== null) cpu += row.cpu;
    const vram = gpuByPid.get(row.pid);
    if (vram !== undefined) gpuMemory = (gpuMemory ?? 0) + vram;
  }
  return {
    ...head,
    processCount: tree.length,
    cpuPercent: cpu === null ? null : round1(cpu),
    memory,
    gpuPercent: null,
    gpuMemory,
  };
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
  const claimed = new Set<number>();
  const workers = table ? deps.delegationWorkers() : [];
  const roots = table ? liveEngineRoots() : [];
  const ids = [process.pid];
  if (inDesktopApp()) ids.push(process.ppid);
  for (const worker of workers) ids.push(worker.pid);
  for (const root of roots) ids.push(root.pid);
  if (nvidia) for (let i = 0; i < nvidia.rows.length; i += 4) ids.push(nvidia.rows[i]);
  if (table && process.platform !== 'win32') for (const root of endedEngineRoots()) ids.push(root.pid);
  const byPid = table ? indexRootRows(table, ids) : new Map<number, ProcessRow | undefined>();
  const gone = new Set<number>();
  let rootStats: Float64Array | undefined;
  // On Linux first read stat only for delegation and engine root PIDs requiring start ticks.
  if (process.platform === 'linux' && (workers.length || roots.length)) {
    const pids = new Set<number>();
    for (const worker of workers) pids.add(worker.pid);
    for (const root of roots) pids.add(root.pid);
    rootStats = await loadStats(byPid, gone, undefined, pids);
  }
  let groups = table ? groupsOf(table, byPid, deps, workers, roots, claimed) : [];
  const external = new Map<number, { name: string; memory: number | null }>();
  // Native code already aggregated by PID. Decode only external program names.
  const gpuByPid = new Map<number, number>();
  if (table && nvidia) for (let i = 0; i < nvidia.rows.length; i += 4) {
    const pid = nvidia.rows[i];
    const used = nvidia.rows[i + 3];
    if (used >= 0) gpuByPid.set(pid, used);
    if (!claimed.has(pid)) external.set(pid, {
      name: nvidia.text.toString('utf8', nvidia.rows[i + 1], nvidia.rows[i + 2]),
      memory: used < 0 ? null : used,
    });
  }
  if (table && process.platform === 'linux') {
    // For Linux CPU usage read stat only for displayed session, delegation, app and other GPU PIDs. Drop exited processes (ENOENT or ESRCH), such as ps itself. Retain other failures including permission errors with null CPU.
    await loadStats(byPid, gone, rootStats ?? new Float64Array(0), claimed, external.keys());
    if (gone.size) {
      for (const group of groups) group.tree = group.tree.filter(row => !gone.has(row.pid));
      groups = groups.filter(group => group.tree.length > 0);
    }
  }
  const rows = groups.map(group => rowOf(group, gpuByPid));
  if (process.platform === 'linux' && groups.length && summary.gpus.some(gpu => gpu.vendor === 'amd')) {
    const dirs: string[] = [];
    const indices: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      for (const { pid, startId } of groups[i].tree) {
        dirs.push(`/proc/${pid}/fdinfo`);
        indices.push(startId !== undefined ? i : -1);
      }
    }
    const memory = await processes().readAmdGroupMemory(
      dirs, Float64Array.from(indices), Float64Array.from(rows, row => row.gpuMemory ?? -1),
    );
    for (let i = 0; i < rows.length; i++) rows[i].gpuMemory = memory[i] < 0 ? null : memory[i];
  }
  if (!inspect) for (const row of rows) {
    if (row.kind === 'session' || row.kind === 'delegation') row.memory = null;
  }
  for (const model of loaded) {
    rows.push({ kind: 'local-model', title: model.name, provider: 'ollama', baseUrl: model.baseUrl, processCount: 0, cpuPercent: null, memory: Math.max(0, model.size - model.sizeVram),
      gpuPercent: null, gpuMemory: model.sizeVram, modelSize: model.size });
  }
  for (const [pid, app] of external) {
    const row = byPid.get(pid);
    rows.push({ kind: 'external', title: app.name, processCount: 1, cpuPercent: row?.cpu ?? null, memory: row?.memory ?? null, gpuPercent: null, gpuMemory: app.memory });
  }
  const leftovers = table && process.platform !== 'win32'
    ? summarizeLeftovers(selectLeftovers(table, endedEngineRoots(), liveEngineRoots(), owner => deps.session(owner)?.running === true, byPid))
    : { count: 0, memory: 0 };
  return { ...summary, rows: rows.sort(bySize), leftovers, disks };
}
