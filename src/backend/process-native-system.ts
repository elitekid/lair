export type ResourceKind = 'starts' | 'state';

/** Native system resource functions for ps, disk, memory, GPU and cleanup. */
export interface SystemNative {
  resourceMounts(targets: readonly string[], fields: readonly string[]): string[];
  resourceModels(urls: readonly string[], names: readonly string[], unload: boolean, requested: string): number[];
  resourcePolicy(): number[];
  resourceAbsent(rows: Float64Array, roots: Float64Array): number[];
  resourceLeftovers(rows: Float64Array, dates: Float64Array, roots: Float64Array, owners: Float64Array,
    live: Float64Array, own: number, cleanup: boolean, summary: boolean): number[];
  cleanupFree(states: readonly string[]): number[];
  cleanupResults(codes: Float64Array, verify: boolean): number[];
  resourceRootStats(rows: Float64Array, extra: Float64Array, ids: Float64Array): Promise<Uint8Array>;
  resourceDetail(rows: Float64Array, extra: Float64Array, dates: Float64Array, text: string, platform: string,
    ids: Float64Array, recorded: readonly string[], owners: Float64Array, tasks: readonly string[], app: Float64Array,
    roots: Float64Array, ticks: readonly string[], nvidia: Float64Array, models: Float64Array, inspect: boolean): Uint8Array;
  resourceTotals(projected: Float64Array, stats: Float64Array, tasks: readonly string[], inspect: boolean): Uint8Array;
  readLinuxStatColumns(pids: Float64Array, roots: Float64Array, previous: Float64Array): Promise<Uint8Array>;
  readLinuxOwnerStartId(path: string): Promise<string | null>;
  readLinuxMounts(labels: readonly string[]): Promise<Uint8Array | null>;
  readAmdGroupColumns(dirs: readonly string[], groups: Float64Array, initial: Float64Array): Promise<Uint8Array>;
  readAmdSample(root: string, procRoot: string, pids: readonly string[], now: number, cache: Float64Array, fields: readonly string[]): Promise<Uint8Array>;
  /** See hit_sample in index.pruv for io fields. Zero means a command is required. On a hit write eight summary numbers at the start of io and return 8. */
  cachedWindowsSample(io: Float64Array): number;
  cachedSystemSample(io: Float64Array): number;
  collectPcSample(source: Float64Array, previousIdle: number, previousTotal: number, available: number,
    memory: number, danger: number, now: number, cache: Float64Array, fields: readonly string[], shell: string,
    scripts: readonly string[], timeout: number, shellTimeout: number, cap: number): Promise<Uint8Array>;
  discoverMacVolumes(timeout: number, cap: number): Promise<string | null>;
  discoverWindowsVolumes(file: string, args: readonly string[], timeout: number, cap: number): Promise<string | null>;
  readMacOwnerStartId(args: readonly string[], timeout: number, cap: number): Promise<string | null>;
  readAppleGpuSample(args: readonly string[], timeout: number, cap: number, cachedIds: readonly string[]): Promise<Uint8Array | null>;
  readNvidiaAppColumns(args: readonly string[], timeout: number, cap: number): Promise<Uint8Array | null>;
  readProcessColumns(file: string, args: readonly string[], timeout: number, cap: number, windows: boolean): Promise<Uint8Array | null>;
  readDetailProcessColumns(file: string, args: readonly string[], timeout: number, cap: number, windows: boolean): Promise<Uint8Array | null>;
  gpuLayout(keys: readonly string[], values: Float64Array, previous: readonly string[], prior: Float64Array,
    platform: string, oldPlatform: string, known: string, tag: string): Float64Array;
  gpuSlots(count: number, candidates: number): number;
  gpuSlotGroups(groups: Float64Array, requested: Float64Array): number[];
  gpuOrder(keys: readonly string[]): number[];
  readProcessOutput(file: string, args: readonly string[], timeout: number, cap: number): Promise<string | null>;
  /** In nums, follow three counts (row values, auxiliary values and text bytes) with row and auxiliary columns. Store raw start times in text. Return 1 on success, -1 to resize per header and retry or 0 over limit. */
  parseProcessRows(output: string, windows: boolean, nums: Float64Array, text: Uint8Array): number;
  parseNvidiaAppColumns(output: string): Uint8Array;
  resourceCommand(kind: ResourceKind, file: string, args: readonly string[], timeout: number, cap: number,
    ids: Float64Array, expected: string): Promise<Uint8Array | null>;
  workerTitles(tasks: readonly string[], recorded: readonly string[], ticks: readonly string[], starts: Float64Array, platform: string): Uint8Array;
  ollamaServers(raw: string, parts: string, port: string, target: boolean): string;
  /** Both PIDs use >>> 0 keys. Overwrite bytes from the start with original row indices in place of keys (both u32 LE) and return the count. */
  rootRowIndices(bytes: Uint8Array, ids: Float64Array): number;
  normalizeStart(text: string): string;
  /** Return an empty array for a match, [-1] if unknown or local Date arguments otherwise. */
  psStart(text: string, expected: string, compare: boolean): number[];
  /** Unused by TS. Keep the public N-API export for handwritten Windows Rust code calling generated::windows_start_matches. */
  windowsStartMatches(recorded: readonly string[], starts: Float64Array): number[];
  /** Append used memory and risk status after display device IDs in resourceSample. */
  collectSystemSample(source: Float64Array, previousIdle: number, previousTotal: number, available: number,
    memory: number, danger: number, refresh: boolean, cached: number, apple: boolean, args: readonly string[], cachedIds: readonly string[],
    timeout: number, cap: number): Promise<Uint8Array>;
  summarySampleRows(out: Float64Array, source: Float64Array, previousIdle: number, previousTotal: number, available: number,
    memory: number, names: readonly string[], values: Float64Array, info: Uint8Array, danger: number): number;
  /** Four statfs fields plus five per core or a three-field IPC summary. The first result is the mobile ratio and GPU IDs to display start at the seventh field. */
  resourceSample(source: Float64Array, previousIdle: number, previousTotal: number, used: number, memory: number, names: readonly string[], values: Float64Array): number[];
  diskVolumes(stats: Float64Array): Float64Array;
  delegationSlotPlan(): Uint8Array;
}

// Read only numeric pack_columns columns. system-resources/exec uses process-native.
export function numericRows(bytes: Uint8Array): Float64Array {
  const data = bytes.byteOffset % 8 ? Uint8Array.from(bytes) : bytes;
  const count = new Uint32Array(data.buffer, data.byteOffset, 2)[0];
  if (data.byteLength !== 8 + count * 8) throw new RangeError('Invalid process columns');
  return new Float64Array(data.buffer, data.byteOffset + 8, count);
}

export function systemReaders(api: SystemNative) {
  return {
    async readAmdGroupMemory(dirs: readonly string[], groups: Float64Array, initial: Float64Array): Promise<Float64Array> {
      return numericRows(await api.readAmdGroupColumns(dirs, groups, initial));
    },
  };
}

/** Export names used to verify module composition. */
export const SYSTEM_NATIVE: readonly (keyof SystemNative)[] = [
  'resourceMounts', 'resourceModels', 'resourcePolicy', 'resourceAbsent', 'resourceLeftovers', 'cleanupFree', 'cleanupResults',
  'resourceRootStats', 'resourceDetail', 'resourceTotals',
  'readLinuxStatColumns', 'readLinuxOwnerStartId', 'readLinuxMounts', 'readAmdSample', 'readAmdGroupColumns', 'collectPcSample',
  'cachedWindowsSample', 'cachedSystemSample',
  'discoverMacVolumes', 'discoverWindowsVolumes', 'readMacOwnerStartId', 'readAppleGpuSample',
  'readNvidiaAppColumns', 'readProcessColumns', 'readDetailProcessColumns',
  'gpuLayout', 'gpuSlots', 'gpuSlotGroups', 'gpuOrder', 'workerTitles', 'ollamaServers',
  'resourceCommand', 'readProcessOutput', 'parseProcessRows', 'parseNvidiaAppColumns', 'rootRowIndices',
  'normalizeStart', 'psStart', 'windowsStartMatches', 'summarySampleRows', 'collectSystemSample', 'resourceSample',
  'diskVolumes', 'delegationSlotPlan',
];
