// List attached physical local disks (internal and external) by name, free space and capacity. Exclude internal system volumes and network drives.
// Discover disks via commands and mount tables only for details, off the status sampling path. Prefetch on first summary, cache for 1 minute and serve stale lists during background refresh.
// Read free and total space with lightweight statfs calls each time.
import type { StatsFs } from 'node:fs';
import { readdir, readlink, stat, statfs } from 'node:fs/promises';
import { basename } from 'node:path';
import type { DiskVolume } from '../../shared/requests/system-resources';
import { processes } from '../process-native';
import { systemPowerShellPath } from '../windows-system';
import { COMMAND_OUTPUT_MAX, COMMAND_TIMEOUT_MS, enqueue, POWERSHELL_TIMEOUT_MS, ResourceColumns } from './exec';

/** Discovery cache lifetime bounds the delay for detecting attached or removed disks. */
const LIST_TTL_MS = 60_000;

/** dev records the device number at discovery. Unmounting redirects the path to its parent volume with a different number. */
interface DiskEntry { name: string; path: string; dev?: number }

let cached: { at: number; list: DiskEntry[] } | undefined;
let pending: Promise<DiskEntry[]> | undefined;

/** On macOS show only the data volume and confirmed physical external volumes. */
async function discoverMac(): Promise<DiskEntry[] | null> {
  const output = await enqueue(() => processes().discoverMacVolumes(COMMAND_TIMEOUT_MS, COMMAND_OUTPUT_MAX));
  if (output === null) return null;
  const list: DiskEntry[] = [];
  for (let i = 0; i < output.length;) {
    const end = output.indexOf('\0', i);
    const next = output.indexOf('\0', end + 1);
    if (end < 0 || next < 0) return null;
    const path = output.slice(i, end);
    list.push({ path, name: output.slice(end + 1, next) || basename(path) });
    i = next + 1;
  }
  return list;
}

/** Windows includes fixed (3) and removable (2) drives. Exclude network (4), CD (5), RAM and File Backed Virtual disks such as VHDX and ISO. Return an empty list if virtual disk detection fails. Force UTF-8 for Korean labels. */
async function discoverWindows(): Promise<DiskEntry[] | null> {
  const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; "
    + "$v=@(try{Get-Disk -ErrorAction Stop | Where-Object BusType -eq 'File Backed Virtual' | Get-Partition -ErrorAction Stop | ForEach-Object { [string]$_.DriveLetter }}catch{exit 1}); "
    + "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2 OR DriveType=3' | Where-Object { $v -notcontains $_.DeviceID.TrimEnd(':') } | ForEach-Object { $_.DeviceID + ';' + $_.VolumeName }";
  const output = await enqueue(() => processes().discoverWindowsVolumes(systemPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-Command', script], POWERSHELL_TIMEOUT_MS, COMMAND_OUTPUT_MAX));
  if (output === null) return null;
  const list: DiskEntry[] = [];
  for (let i = 0; i < output.length;) {
    const drive = output.slice(i, i + 2);
    const next = output.indexOf('\0', i + 3);
    if (next < 0) return null;
    const label = output.slice(i + 3, next);
    i = next + 1;
    list.push({ name: label ? `${label} (${drive})` : drive, path: `${drive}\\` });
  }
  return list;
}

/** Linux includes real filesystems on /dev/ devices in /proc/self/mounts. Keep only the first mount per device across bind mounts and subvolumes. Prefer filesystem labels over mount paths. */
async function discoverLinux(): Promise<DiskEntry[] | null> {
  const labels = new Map<string, string>();
  const names = await readdir('/dev/disk/by-label').catch(() => [] as string[]);
  // Read label links alongside the mount table to avoid repeated thread pool waits on sequential round trips.
  const [data, targets] = await Promise.all([
    processes().readLinuxMounts(names),
    Promise.all(names.map(name => readlink(`/dev/disk/by-label/${name}`).catch(() => ''))),
  ]);
  if (!data) return null;
  const rows = new ResourceColumns(data);
  for (let i = 0; i < names.length; i++) {
    if (targets[i]) labels.set(basename(targets[i]), rows.field(i));
  }
  const list: DiskEntry[] = [];
  for (let i = names.length; i < rows.extra.length; i += 2) {
    const mount = rows.field(i + 1);
    list.push({ name: labels.get(basename(rows.field(i))) ?? mount, path: mount });
  }
  return list;
}

/** Return null for discovery failure to distinguish it from an empty disk list. */
function discoverEntries(): Promise<DiskEntry[] | null> {
  if (process.platform === 'darwin') return discoverMac();
  if (process.platform === 'win32') return discoverWindows();
  if (process.platform === 'linux') return discoverLinux();
  return Promise.resolve([]);
}

/** Attach current device numbers to discovered entries. Return null for a failed listing. */
async function discover(): Promise<DiskEntry[] | null> {
  const list = await discoverEntries();
  if (!list?.length) return list;
  // Write directly to newly discovered unshared entries to preserve discovery order regardless of completion order.
  const readDevice = async (entry: DiskEntry): Promise<void> => {
    try {
      entry.dev = (await stat(entry.path)).dev;
    } catch {
      entry.dev = undefined;
    }
  };
  if (list.length === 1) {
    await readDevice(list[0]);
    return list[0].dev === undefined ? [] : list;
  }
  await Promise.all(list.map(readDevice));
  // Omit entries with unreadable device numbers because later removal cannot be verified.
  return list.filter(entry => entry.dev !== undefined);
}

/** Start discovery or reuse its promise. On failure retain the previous list and timestamp the attempt to prevent immediate retries. */
function refreshList(): Promise<DiskEntry[]> {
  pending ??= (async () => {
    let list: DiskEntry[] | null;
    try {
      list = await discover();
    } catch {
      list = null;
    }
    cached = { at: Date.now(), list: list ?? cached?.list ?? [] };
    pending = undefined;
    return cached.list;
  })();
  return pending;
}

/** Prefetch once on first summary read. Skip if already discovered or in progress. */
export function warmDisks(): void {
  if (!cached && !pending) void refreshList();
}

async function readVolume(entry: DiskEntry): Promise<StatsFs | null> {
  try {
    // Verify device numbers before statfs because removed disks redirect paths to parent volumes.
    if (entry.dev !== undefined && (await stat(entry.path)).dev !== entry.dev) return null;
    return await statfs(entry.path);
  } catch { return null; }
}

/** Name, free bytes and total bytes per attached local disk. Omit unreadable disks. */
export async function readDisks(): Promise<DiskVolume[]> {
  // Await only initial discovery. Refresh expired lists in the background while verifying devices at known paths.
  if (cached && Date.now() - cached.at >= LIST_TTL_MS) void refreshList();
  const list = cached?.list ?? await refreshList();
  if (!list.length) return [];
  const volumes = await Promise.all(list.map(readVolume));
  const stats = new Float64Array(list.length * 4);
  for (let i = 0; i < volumes.length; i++) {
    const item = volumes[i];
    if (!item) continue;
    stats[i * 4] = item.blocks;
    stats[i * 4 + 1] = item.bfree;
    stats[i * 4 + 2] = item.bavail;
    stats[i * 4 + 3] = item.bsize;
  }
  const rows = processes().diskVolumes(stats);
  const result: DiskVolume[] = [];
  for (let i = 0; i < rows.length; i += 3) {
    result.push({ name: list[rows[i]].name, free: rows[i + 1], total: rows[i + 2] });
  }
  return result;
}
