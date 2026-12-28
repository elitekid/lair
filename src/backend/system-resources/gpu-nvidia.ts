// On Windows and Linux use nvidia-smi for device utilization, memory and GPU processes. Return empty results for missing or failed commands and wait 1 minute before retrying.
import { resourcePolicy } from './hardware';
import { processes } from '../process-native';
import { COMMAND_OUTPUT_MAX, COMMAND_TIMEOUT_MS, enqueue, ResourceColumns } from './exec';

/** Retry timestamp in ms after failure to avoid repeated launches on machines without NVIDIA hardware. */
const appsRetry = { at: 0 };

export interface NvidiaApp { pid: number; name: string; /** Bytes or null if unknown. */ memory: number | null }

/** nvidia-smi -q -d PIDS includes graphics and compute processes. Sum memory for PIDs on multiple devices. */
export function parseNvidiaApps(output: string): NvidiaApp[] {
  return appTable(new ResourceColumns(processes().parseNvidiaAppColumns(output)));
}

/** GPU processes including compute and graphics apps. Query only for details. */
export async function readNvidiaAppColumns(): Promise<ResourceColumns | null> {
  if (Date.now() < appsRetry.at) return null;
  const output = await enqueue(() => processes().readNvidiaAppColumns(['-q', '-d', 'PIDS'], COMMAND_TIMEOUT_MS, COMMAND_OUTPUT_MAX));
  if (!output) {
    appsRetry.at = Date.now() + resourcePolicy().nvidiaRetry;
    return null;
  }
  return new ResourceColumns(output);
}

function appTable({ rows, text }: ResourceColumns): NvidiaApp[] {
  const apps = new Array<NvidiaApp>(rows.length / 4);
  for (let i = 0; i < rows.length; i += 4) {
    const memory = rows[i + 3];
    apps[i / 4] = { pid: rows[i], name: text.toString('utf8', rows[i + 1], rows[i + 2]), memory: memory < 0 ? null : memory };
  }
  return apps;
}

export async function readNvidiaApps(): Promise<NvidiaApp[]> {
  const columns = await readNvidiaAppColumns();
  return columns ? appTable(columns) : [];
}
