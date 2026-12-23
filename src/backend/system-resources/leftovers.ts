// Share leftover process selection for finished sessions and delegations between details and cleanup on macOS and Linux.
// Select only processes remaining in a group after its Lair-launched detached engine root exits (group ID equals root PID). Exclude unrelated programs.
import { processes } from '../process-native';
import type { EngineRoot } from './owners';
import type { ProcessColumns, ProcessRow } from './processes';

/** Tolerance in ms when comparing second-resolution lstart with launch time. */
const START_SLACK_MS = 2_000;

type EndedRoot = EngineRoot & { endedAtMs: number };

function isEndedRoot(root: EngineRoot): root is EndedRoot {
  return !!root.groupLeader && root.endedAtMs !== undefined;
}

export interface Leftover {
  pid: number;
  /** Raw start time at selection. Verify again immediately before cleanup. */
  startText: string;
  memory: number;
  root: EngineRoot;
}

// Avoid arrays for single-row groups. Null marks a lookup target with no members yet.
type ProcessTable = readonly ProcessRow[] | ProcessColumns;
type Groups = Map<number, ProcessRow | ProcessRow[] | null>;

function collectGroupRows(
  table: ProcessTable, groups: Groups, pids?: Uint32Array,
): void {
  const only = groups.size === 1 ? groups.keys().next().value : undefined;
  const direct = only !== undefined && !Number.isNaN(only);
  for (let i = 0; i < table.length; i++) {
    const pgid = 'rows' in table ? table.rows[i * table.width + 2] : table[i].pgid;
    if (pids && !('rows' in table)) pids[i] = table[i].pid;
    if (pgid == null || (direct && pgid !== only)) continue;
    const group = groups.get(pgid);
    if (group === undefined) continue;
    const row = 'rows' in table ? table.row(i) : table[i];
    if (group === null) groups.set(pgid, row);
    else if (Array.isArray(group)) group.push(row);
    else groups.set(pgid, [group, row]);
  }
}

// Retain only two numeric columns between synchronous calls. Discard oversized columns after this call.
type PidColumns = { pids?: Uint32Array; bytes?: Uint8Array; ids?: Float64Array };
const MAX_POOLED_PIDS = 32_768;
const MAX_POOLED_IDS = 1_024;
let spareColumns: PidColumns | undefined = {};

function visitRootRows(
  table: ProcessTable,
  wanted: ReadonlyMap<number, unknown>,
  visit: (row: ProcessRow) => void,
  groups?: Groups,
): void {
  if ('rows' in table) {
    if (table.indexed) {
      for (const pid of wanted.keys()) {
        const row = table.findPid(pid);
        if (row) visit(row);
      }
    } else {
      for (let i = 0; i < table.length; i++) {
        if (wanted.has(table.rows[i * table.width])) visit(table.row(i));
      }
    }
    if (groups?.size) collectGroupRows(table, groups);
    return;
  }
  const api = processes();
  const columns: PidColumns = spareColumns ?? {};
  spareColumns = undefined;
  try {
    // On supported x64 and arm64 systems u32 is little-endian like the native input. Both views share a buffer.
    const length = table.length;
    let pids = columns.pids;
    let bytes = columns.bytes;
    if (!pids || pids.length < length) {
      pids = new Uint32Array(Math.max(length, Math.min((pids?.length ?? 0) * 2, MAX_POOLED_PIDS)));
      bytes = undefined;
    }
    if (!bytes || bytes.length !== length * 4) {
      bytes = new Uint8Array(pids.buffer, 0, length * 4);
      if (length <= MAX_POOLED_PIDS) {
        columns.pids = pids;
        columns.bytes = bytes;
      }
    }
    if (groups?.size) collectGroupRows(table, groups, pids);
    else for (let i = 0; i < length; i++) pids[i] = table[i].pid;

    let ids = columns.ids;
    if (!ids || ids.length < wanted.size) {
      ids = new Float64Array(Math.max(wanted.size, Math.min((ids?.length ?? 0) * 2, MAX_POOLED_IDS)));
      if (wanted.size <= MAX_POOLED_IDS) columns.ids = ids;
    }
    if (ids.length !== wanted.size) ids = ids.subarray(0, wanted.size);
    let next = 0;
    for (const pid of wanted.keys()) ids[next++] = pid >>> 0;

    const matches = api.rootRowIndices(bytes, ids);
    for (let i = 0; i < matches; i++) {
      const row = table[pids[i]];
      // Require matching original PIDs even for key collisions involving NaN, negative or out-of-range PIDs.
      if (wanted.has(row.pid)) visit(row);
    }
  } finally {
    spareColumns = columns;
  }
}

/** Keep only IDs queried in this table. A key without a value indicates an unused ID. */
export function indexRootRows(table: ProcessTable, ids: readonly number[]): Map<number, ProcessRow | undefined> {
  const rows = new Map<number, ProcessRow | undefined>();
  for (const pid of ids) rows.set(pid, undefined);
  visitRootRows(table, rows, row => rows.set(row.pid, row));
  return rows;
}

function indexAbsentGroups(
  table: ProcessTable,
  roots: readonly EndedRoot[],
  detailRows?: ReadonlyMap<number, ProcessRow | undefined>,
): Groups {
  const groups: Groups = new Map();
  // Reuse results from the same table only if all roots that exited during detail collection were queried too.
  if (detailRows && roots.every(root => detailRows.has(root.pid))) {
    for (const root of roots) if (!detailRows.get(root.pid)) groups.set(root.pid, null);
    if (groups.size && roots.length > 1) collectGroupRows(table, groups);
  } else {
    // Insert target IDs directly into the group index and exclude groups whose roots appear in the table.
    for (const root of roots) groups.set(root.pid, null);
    visitRootRows(table, groups, row => groups.delete(row.pid), roots.length > 1 ? groups : undefined);
  }
  return groups;
}

/**
 * Select processes remaining in groups of exited roots from table.
 * - Skip groups with a root PID still in use because the root may still be running or its PID reused.
 * - Count only processes started after root launch. Require at least one predating root exit to rule out a reused group ID.
 * - Exclude the app itself and live roots.
 * - Skip roots owned by active sessions to preserve their background processes.
 */
export function selectLeftovers(
  table: ProcessTable, ended: readonly EngineRoot[], live: readonly EngineRoot[],
  ownerRunning: (owner: string) => boolean, detailRows?: ReadonlyMap<number, ProcessRow | undefined>,
): Leftover[] {
  const candidates = ended.every(isEndedRoot) ? ended : ended.filter(isEndedRoot);
  const count = candidates.length;
  if (!count) return [];
  const groups = indexAbsentGroups(table, candidates, detailRows);
  if (!groups.size) return [];

  const liveRoots = live.length ? new Set<number>() : undefined;
  if (liveRoots) for (const root of live) liveRoots.add(root.pid);
  const self = process.pid;
  const picked: Leftover[] = [];
  let pickedPids: Set<number> | undefined;
  for (let i = 0; i < count; i++) {
    const root = candidates[i];
    const group = groups.get(root.pid);
    if (group === undefined) continue;
    if (root.owner !== undefined && ownerRunning(root.owner)) continue;
    // For a single root, scan the table only after checking liveness and ownership.
    const rows = count === 1 ? table : group;
    if (!rows) continue;
    const earliest = root.startedAtMs - START_SLACK_MS;
    const latest = root.endedAtMs + START_SLACK_MS;
    const pid = root.pid;
    const nanPid = Number.isNaN(pid);
    const single = 'pid' in rows;
    const length = single ? 1 : rows.length;
    const first = picked.length;
    let confirmed = false;
    for (let j = 0; j < length; j++) {
      if (count === 1 && !single) {
        const groupId = 'rows' in rows ? rows.rows[j * rows.width + 2] : rows[j].pgid;
        if (groupId !== pid && !(nanPid && Number.isNaN(groupId))) continue;
      }
      const row = single ? rows : 'rows' in rows ? rows.row(j) : rows[j];
      const start = row.start;
      if (start === null || !(start >= earliest)) continue;
      const child = row.pid;
      if (child === self || liveRoots?.has(child)) continue;

      // Duplicate PIDs also provide evidence of membership before exit.
      if (start <= latest) confirmed = true;
      pickedPids ??= new Set<number>();
      pickedPids.add(child);
      if (pickedPids.size === picked.length) continue;
      picked.push({ pid: child, startText: row.startText, memory: row.memory, root });
    }
    // On failed verification roll back candidates only for this root. Avoid rescanning verified groups.
    if (!confirmed && pickedPids) {
      for (let k = first; k < picked.length; k++) pickedPids.delete(picked[k].pid);
      picked.length = first;
    }
  }
  return picked;
}

/** Process count and total resident memory for the detail view. */
export function summarizeLeftovers(items: readonly Leftover[]): { count: number; memory: number } {
  return { count: items.length, memory: items.reduce((sum, item) => sum + item.memory, 0) };
}
