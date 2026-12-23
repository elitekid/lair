// Machine resource request types. See src/backend/requests/system-resources.ts for handlers.

export const RESOURCE_DANGER_PERCENT = 90;

/** Field length limits shared by desktop IPC validation (computer-resources-ipc) and backend checks (inputs/system-resources). */
export const SYSTEM_RESOURCES_LIMITS = {
  /** Model name length in characters, matching the backend modelSchema pattern. */
  modelMax: 128,
  /** Local model server address length in characters. */
  baseUrlMax: 2048,
  hardwareTagMax: 64,
  /** Session or delegation ID length in characters, allowing room beyond a 36-character UUID. */
  idMax: 64,
} as const;

/** Remote resource error codes used by the UI. Messages travel separately. */
export const COMPUTER_RESOURCES_FAIL_CODES = ['unavailable', 'timeout', 'not-connected', 'bad-request', 'refused'] as const;
export type ComputerResourcesFailCode = (typeof COMPUTER_RESOURCES_FAIL_CODES)[number];

export type SystemResourcesRequest =
  /**
   * Read CPU, memory, GPU and disk information on the execution host without changes.
   * Supply detail for usage rows by chat, delegation and local model and leftover processes from finished chats (leftovers). Omit for the status bar summary only. Returns SystemResourcesResult.
   */
  | { kind: 'system-resources'; detail?: true; cached?: true; hardwareTag?: string }
  /** Terminate leftover processes from finished chats and delegations (leftovers from system-resources) only if both pid and start time still match launch records. Returns SystemResourcesCleanupResult. */
  | { kind: 'system-resources-cleanup' }
  /** Unload one model from local server memory (currently Ollama, keep_alive 0) without stopping the server. baseUrl defaults to http://localhost:11434. Returns { ok: boolean }. */
  | { kind: 'local-model-unload'; provider: 'ollama'; model: string; baseUrl?: string };

/** GPU type. 'unknown' means no reader is available (e.g. Intel on Linux). */
export type GpuVendor = 'apple' | 'nvidia' | 'amd' | 'windows' | 'unknown';

export interface GpuSample {
  name: string;
  vendor: GpuVendor;
  /** Utilization (0–100%), or null if unavailable. */
  busyPercent: number | null;
  /** Bytes, or null if unknown. On Macs with unified memory, this is system memory used by the GPU. */
  memoryUsed: number | null;
  /** Bytes, or null for unified memory. */
  memoryTotal: number | null;
  /** Shared RAM and GPU memory (Apple silicon Macs). */
  unified: boolean;
}

export interface SystemResourcesSummary {
  /** Sample timestamp (ms). */
  at: number;
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  /** Overall CPU usage (%), or null for the first sample with no baseline. */
  cpuPercent: number | null;
  cpuCores: number;
  /** Bytes. used is total minus available on macOS and Linux, total minus free on Windows. */
  memoryUsed: number;
  memoryTotal: number;
  /** Memory pressure, or null if unavailable. */
  memoryPressure: 'normal' | 'warn' | 'critical' | null;
  /** Devices sorted with the largest memoryTotal first, falling back to utilization. Empty with gpuKnown=false if no reader exists. */
  gpus: GpuSample[];
  gpuKnown: boolean;
  /** Volume containing the app data directory, in bytes. Null if unreadable. */
  diskFree: number | null;
  diskTotal: number | null;
}

/** Usage row type. external covers programs outside Lair (e.g. other GPU processes) and has no buttons. */
export type ResourceRowKind = 'session' | 'delegation' | 'local-model' | 'app' | 'external';

export interface ResourceRow {
  kind: ResourceRowKind;
  /** Display name by type. Use the session title, first delegation task line, local model name or external process name. Leave app blank for the UI to fill. */
  title: string;
  sessionId?: string;
  delegationId?: string;
  /** Local model product and server address for unloading. */
  provider?: 'ollama';
  baseUrl?: string;
  /** Currently running and stoppable (sessions and delegations only). */
  running?: boolean;
  /** Process count for this row including the root and descendants, or 0 if unknown. */
  processCount: number;
  /** CPU usage across all cores (100% per core), or null if unknown. */
  cpuPercent: number | null;
  /** Resident memory in bytes, or null if unknown. */
  memory: number | null;
  /** GPU usage (%), or null if per-process readings are unavailable. */
  gpuPercent: number | null;
  /** Bytes, or null if unknown. For local models, the amount loaded into VRAM (Ollama size_vram). */
  gpuMemory: number | null;
  /** Total local model size in bytes. A value above gpuMemory indicates partial CPU offloading. */
  modelSize?: number;
}

/** Connected local physical disk (internal or external), in bytes. Excludes system-only volumes and network drives. */
export interface DiskVolume {
  name: string;
  free: number;
  total: number;
}

export type SystemResourcesReply = SystemResourcesResult | SystemResourcesUpdate;

/** Sample sent when the UI has the matching hardware list. slot is the GPU position in the fixed list order. */
export interface SystemResourcesUpdate extends Omit<SystemResourcesResult, 'platform' | 'cpuCores' | 'memoryTotal' | 'gpus'> {
  hardwareTag: string;
  gpus: (Pick<GpuSample, 'busyPercent' | 'memoryUsed'> & { slot: number })[];
}

export interface SystemResourcesResult extends SystemResourcesSummary {
  /** Hardware list tag returned only to views requesting it. Send an empty tag for the full list. */
  hardwareTag?: string;
  /** Detail only. Connected local disks, or an empty array if unreadable. The status bar uses diskFree and diskTotal for the app data disk only. */
  disks?: DiskVolume[];
  /** Detail only, highest memory use first. */
  rows?: ResourceRow[];
  /** Detail only. Processes left after sessions or delegations end on macOS and Linux. Windows job objects terminate them together, yielding 0. */
  leftovers?: { count: number; memory: number };
}

export interface SystemResourcesCleanupResult {
  /** Number of processes terminated. */
  stopped: number;
  /** Number skipped because a different start time indicated PID reuse. */
  skipped: number;
}
