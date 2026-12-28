// The native selector uses the same six ps columns for a decoded table and a packed table.
import { processes } from '../process-native';
import type { EngineRoot } from './owners';
import type { ProcessColumns, ProcessRow } from './processes';

export interface Leftover {
  pid: number;
  startText: string;
  memory: number;
  root: EngineRoot;
  probe?: number;
}

type ProcessTable = readonly ProcessRow[] | ProcessColumns;

function columns(table: ProcessTable) {
  if ('rows' in table) return { rows: table.rows, dates: table.dates() };
  const rows = new Float64Array(table.length * 6);
  const dates = new Float64Array(table.length);
  for (let i = 0; i < table.length; i++) {
    const row = table[i];
    rows.set([row.pid, row.ppid, row.pgid, row.cpu ?? -1, row.memory, i * 8], i * 6);
    dates[i] = row.start ?? NaN;
  }
  return { rows, dates };
}

function selection(table: ProcessTable, ended: readonly EngineRoot[], live: readonly EngineRoot[],
  ownerRunning: (owner: string) => boolean, cleanup: boolean, summary: boolean) {
  if (!ended.length) return [0, 0];
  const { rows, dates } = columns(table);
  const roots = new Float64Array(ended.length * 5);
  for (let i = 0; i < ended.length; i++) {
    const root = ended[i];
    roots.set([root.pid, Number(!!root.groupLeader), Number(root.endedAtMs !== undefined), root.startedAtMs, root.endedAtMs ?? NaN], i * 5);
  }
  const owners = new Float64Array(ended.length);
  const api = processes();
  for (const i of api.resourceAbsent(rows, roots)) {
    const owner = ended[i].owner;
    owners[i] = owner !== undefined && ownerRunning(owner) ? 2 : 1;
  }
  return api.resourceLeftovers(rows, dates, roots, owners, Float64Array.from(live, root => root.pid), process.pid, cleanup, summary);
}

export function selectLeftovers(table: ProcessTable, ended: readonly EngineRoot[], live: readonly EngineRoot[],
  ownerRunning: (owner: string) => boolean, cleanup = false): Leftover[] {
  const picked = selection(table, ended, live, ownerRunning, cleanup, false);
  const items: Leftover[] = [];
  for (let i = 2; i < picked.length; i += 3) {
    const index = picked[i + 1];
    const { pid, startText, memory } = 'rows' in table ? table.row(index) : table[index];
    const item: Leftover = { pid, startText, memory, root: ended[picked[i]] };
    if (cleanup) item.probe = picked[i + 2];
    items.push(item);
  }
  return items;
}

export function leftoverSummary(table: ProcessColumns, ended: readonly EngineRoot[], live: readonly EngineRoot[],
  ownerRunning: (owner: string) => boolean): { count: number; memory: number } {
  const [count, memory] = selection(table, ended, live, ownerRunning, false, true);
  return { count, memory };
}
