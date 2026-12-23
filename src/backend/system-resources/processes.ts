// For details only, read the process table with one ps call on macOS or Linux or one PowerShell Win32_Process query on Windows. Serialize via exec.ts.
import { processes } from '../process-native';
import { numericRows } from '../process-native-system';
import { systemPowerShellPath } from '../windows-system';
import { COMMAND_OUTPUT_MAX, COMMAND_TIMEOUT_MS, enqueue, POWERSHELL_TIMEOUT_MS, ResourceColumns } from './exec';

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** Process group, zero on Windows. */
  pgid: number;
  /** CPU percent (100 per core) from macOS ps recent averages, Linux sample deltas or Windows performance counters. Null on first Linux read or missing counters. */
  cpu: number | null;
  /** Resident memory in bytes. */
  memory: number;
  /** Unix start time in ms or null if unreadable. */
  start: number | null;
  /** Raw ps lstart with whitespace collapsed for PID identity checks. Empty string on Windows. */
  startText: string;
  /** Linux /proc stat start ticks matching process-tree.ts captureStartId. Present only on rows with stat after applyLinuxCpu. */
  startId?: string;
}

/** Parse ps lstart as a local Date because it uses the machine's time zone. */
function localStart(rows: ArrayLike<number>, i: number): number | null {
  return rows[i] < 0 ? null : new Date(rows[i], rows[i + 1], rows[i + 2], rows[i + 3], rows[i + 4], rows[i + 5]).getTime();
}

export function normalizeStart(text: string): string {
  return processes().normalizeStart(text);
}

export function parseLstart(text: string): number | null {
  return localStart(processes().psStart(text, '', false), 0);
}

export function parsePs(output: string): ProcessRow[] {
  return parsedTable(output, false);
}

// Reuse parsing buffers because allocation in Windows Electron cost more than parsing small tables. Discard large buffers.
const KEEP_NUMBERS = 16384;
const KEEP_TEXT = 65536;
let tableNumbers = new Float64Array(1024);
let tableText = Buffer.allocUnsafeSlow(4096);

function parsedTable(output: string, windows: boolean): ProcessRow[] {
  let nums = tableNumbers;
  let text = tableText;
  let result = processes().parseProcessRows(output, windows, nums, text);
  if (result < 0) {
    const size = 3 + nums[0] + nums[1];
    const bytes = nums[2];
    if (size > nums.length) nums = new Float64Array(size);
    if (bytes > text.length) text = Buffer.allocUnsafeSlow(bytes);
    if (nums.length <= KEEP_NUMBERS) tableNumbers = nums;
    if (text.length <= KEEP_TEXT) tableText = text;
    result = processes().parseProcessRows(output, windows, nums, text);
  }
  return result > 0 ? tableRows(nums, text, windows) : [];
}

// nums contains three header fields followed by rows and auxiliary columns for six time arguments and raw text ranges.
function tableRows(nums: Float64Array, text: Buffer, windows: boolean): ProcessRow[] {
  const end = 3 + nums[0];
  if (windows) {
    const rows = new Array<ProcessRow>(nums[0] / 5);
    for (let i = 0, at = 3; i < rows.length; i++, at += 5) rows[i] = windowsRow(nums, at);
    return rows;
  }
  // Build full rows directly from numeric columns because ProcessColumns construction outweighed row costs on small tables.
  const rows = new Array<ProcessRow>(nums[0] / 6);
  let lastStamp = -1;
  let lastStart: number | null = null;
  let lastText = '';
  for (let i = 0, at = 3; i < rows.length; i++, at += 6) {
    const stamp = nums[at + 5];
    if (stamp !== lastStamp) {
      lastStamp = stamp;
      lastStart = localStart(nums, end + stamp);
      lastText = text.toString('utf8', nums[end + stamp + 6], nums[end + stamp + 7]);
    }
    const cpu = nums[at + 3];
    rows[i] = { pid: nums[at], ppid: nums[at + 1], pgid: nums[at + 2], cpu: cpu < 0 ? null : cpu, memory: nums[at + 4], start: lastStart, startText: lastText };
  }
  return rows;
}

function windowsRow(values: Float64Array, at: number): ProcessRow {
  const start = values[at + 3];
  const cpu = values[at + 4];
  return {
    pid: values[at], ppid: values[at + 1], pgid: 0,
    cpu: cpu < 0 ? null : cpu, memory: values[at + 2],
    start: start < 0 ? null : start, startText: '',
  };
}

// Match Win32_PerfFormattedData_PerfProc_Process PercentProcessorTime by IDProcess. Each core contributes up to 100, so totals may exceed 100.
// This matches ProcessRow.cpu and macOS/Linux ps. Skip Task Manager's division by core count. Missing counter values yield null.
const WINDOWS_SCRIPT = [
  '$c = @{}',
  "Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue | ForEach-Object { $c[[int]$_.IDProcess] = [int64]$_.PercentProcessorTime }",
  'Get-CimInstance Win32_Process | ForEach-Object { $t = 0; if ($_.CreationDate) { $t = $_.CreationDate.ToUniversalTime().Ticks }; $u = $c[[int]$_.ProcessId]; "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$t,$u" }',
].join('; ');

/** Empty CPU and start time fields in Win32_Process rows yield null. */
export function parseWindowsProcesses(output: string): ProcessRow[] {
  return parsedTable(output, true);
}

// PID, start ticks, CPU, exit flag, baseline ticks and time. The first query has no previous table.
const emptyStats = new Float64Array(0);
let previousStats: Float64Array = emptyStats;

/** Root checks preserve history. Only the final query replaces the full table including roots. */
export async function applyLinuxCpu(
  byPid: ReadonlyMap<number, ProcessRow | undefined>, pids: number[], gone: Set<number>, roots?: Float64Array,
): Promise<Float64Array> {
  const columns = pids.length || roots?.length
    ? numericRows(await processes().readLinuxStatColumns(
      Float64Array.from(pids), roots ?? emptyStats, roots ? previousStats : emptyStats,
    ))
    : emptyStats;
  for (let i = 0; i < columns.length; i += 6) {
    const pid = columns[i];
    const row = byPid.get(pid);
    if (!row) continue;
    const start = columns[i + 1];
    if (start >= 0 && row.startId === undefined) row.startId = String(start);
    const cpu = columns[i + 2];
    row.cpu = cpu >= 0 ? cpu : null;
    if (columns[i + 3]) gone.add(pid);
  }
  if (roots) previousStats = columns;
  return columns;
}

/**
 * Compare a recorded captureStartId with this row. Return null if the table alone is insufficient, without launching more processes.
 * Compare macOS ps lstart (null for unreadable locales with LC_ALL=C), Linux stat ticks on applyLinuxCpu rows, or Windows CIM creation time against .NET ticks within 1 second.
 */
export function sameStart(row: ProcessRow, recorded: string): boolean | null {
  const match = processes().rowStartMatch(recorded, row.startText, row.start ?? NaN, row.startId);
  return match < 0 ? null : match === 1;
}

/** Query numeric columns first and reconstruct only rows needed for display or comparison. */
export class ProcessColumns extends ResourceColumns {
  readonly width: number;
  readonly length: number;
  private readonly cache = new Map<number, ProcessRow>();
  private lastStamp = -1;
  private lastStart: number | null = null;
  private lastText = '';

  readonly windows: boolean;
  readonly indexed: boolean;

  constructor(data: Uint8Array, windows: boolean, indexed: boolean) {
    super(data);
    this.windows = windows;
    this.indexed = indexed;
    this.width = windows ? 5 : 6;
    this.length = this.rows.length / this.width;
  }

  private slot(pid: number): number {
    return pid >= 0 && pid <= 2147483647 ? Math.trunc(pid) % this.length : 0;
  }

  firstChild(pid: number): number {
    return this.extra[this.extra.length - this.length * 2 + this.slot(pid)];
  }

  nextChild(index: number): number {
    return this.extra[this.extra.length - 1 - index];
  }

  findPid(pid: number): ProcessRow | undefined {
    if (!this.length || !this.indexed) return undefined;
    const base = this.extra.length - this.length * 4;
    const slot = this.slot(pid);
    for (let i = this.extra[base + slot]; i >= 0; i = this.extra[base + this.length + i]) {
      if (this.rows[i * this.width] === pid) return this.row(i);
    }
    return undefined;
  }

  row(i: number): ProcessRow {
    const old = this.cache.get(i);
    if (old) return old;
    const row = this.decodeRow(i);
    this.cache.set(i, row);
    return row;
  }

  private decodeRow(i: number): ProcessRow {
    const { rows, extra, windows } = this;
    const at = i * this.width;
    if (windows) return windowsRow(rows, at);
    const cpu = rows[at + 3];
    const stamp = rows[at + 5];
    if (stamp !== this.lastStamp) {
      this.lastStamp = stamp;
      this.lastStart = localStart(extra, stamp);
      this.lastText = this.text.toString('utf8', extra[stamp + 6], extra[stamp + 7]);
    }
    return {
      pid: rows[at], ppid: rows[at + 1], pgid: rows[at + 2],
      cpu: cpu < 0 ? null : cpu, memory: rows[at + 4],
      start: this.lastStart,
      startText: this.lastText,
    };
  }
}

const cimArgs = ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT];
const psArgs = ['-ax', '-o', 'pid=,ppid=,pgid=,pcpu=,rss=,lstart='];

function tableCommand(windows: boolean) {
  return windows
    ? { file: systemPowerShellPath(), args: cimArgs, timeout: POWERSHELL_TIMEOUT_MS }
    : { file: 'ps', args: psArgs, timeout: COMMAND_TIMEOUT_MS };
}

function readTableBytes(windows: boolean, detail: boolean) {
  const { file, args, timeout } = tableCommand(windows);
  return enqueue(() => detail
    ? processes().readDetailProcessColumns(file, args, timeout, COMMAND_OUTPUT_MAX, windows)
    : processes().readProcessColumns(file, args, timeout, COMMAND_OUTPUT_MAX, windows));
}

export async function readProcessColumns(detail = false): Promise<ProcessColumns | null> {
  const windows = process.platform === 'win32';
  const data = await readTableBytes(windows, detail);
  return data ? new ProcessColumns(data, windows, detail) : null;
}

/** For callers needing full rows. Details and cleanup select only required rows from columns. */
export async function readProcessTable(): Promise<ProcessRow[] | null> {
  const windows = process.platform === 'win32';
  const { file, args, timeout } = tableCommand(windows);
  const output = await enqueue(() => processes().readProcessOutput(file, args, timeout, COMMAND_OUTPUT_MAX));
  return output == null ? null : parsedTable(output, windows);
}
