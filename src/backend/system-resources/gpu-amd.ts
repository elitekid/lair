import type { GpuSample } from '../../shared/requests/system-resources';
import { processes } from '../process-native';
import { ResourceColumns } from './exec';

export type DeviceCache = { rows: Float64Array; fields: string[] };
export const emptyDevices: DeviceCache = { rows: new Float64Array(), fields: [] };
const vendors = ['nvidia', 'amd', 'windows'] as const;
const known = (n: number) => n >= 0 ? n : null;

export function deviceGpus(cache: DeviceCache, sample: Float64Array, offset: number, end: number): GpuSample[] {
  const { rows, fields } = cache;
  const gpus = new Array<GpuSample>(end - offset);
  for (let j = 0; j < gpus.length; j++) {
    const i = sample[offset + j];
    const at = 5 + i * 7;
    gpus[j] = {
      name: fields[i * 3],
      vendor: vendors[rows[at] - 1],
      busyPercent: known(rows[at + 1]),
      memoryUsed: known(rows[at + 2]),
      memoryTotal: known(rows[at + 3]),
      unified: false,
    };
  }
  return gpus;
}

// Reuse the finish_devices cache region for the next sample.
export function deviceColumns(data: Uint8Array) {
  const columns = new ResourceColumns(data);
  const { rows, extra } = columns;
  const start = 2 + rows[1];
  const end = start + rows[0];
  const count = (rows[0] - 5) / 7;
  const fields = new Array<string>(count * 3);
  let from = 0;
  for (let i = 0; i < fields.length; i++) {
    const to = extra[i];
    fields[i] = from === to ? '' : columns.text.toString('utf8', from, to);
    from = to;
  }
  const cache = { rows: rows.subarray(start, end), fields };
  function vram(pids: readonly number[]) {
    const result = new Map<number, Map<string, number>>();
    for (let i = fields.length, j = end; i < extra.length; i++, j += 2) {
      const pid = pids[rows[j]];
      let clients = result.get(pid);
      if (!clients) result.set(pid, clients = new Map());
      clients.set(columns.field(i), rows[j + 1]);
    }
    return result;
  }
  return { sample: rows.subarray(2, start), cache, vram };
}

let inventory = emptyDevices;

export function invalidateAmdHardware(): void {
  inventory = emptyDevices;
}

async function amdSample(root: string, procRoot: string, pids: readonly number[]) {
  const cache = root === '/sys' ? inventory : emptyDevices;
  const dirs = pids.map(pid => `${procRoot}/${pid}/fdinfo`);
  const result = deviceColumns(await processes().readAmdSample(root, dirs, Date.now(), cache.rows, cache.fields));
  if (root === '/sys' && inventory === cache) {
    // Release per-PID keys and usage before the next device query.
    inventory = pids.length ? { rows: result.cache.rows.slice(), fields: result.cache.fields } : result.cache;
  }
  return result;
}

export async function readAmdProcessVram(pids: readonly number[], procRoot = '/proc') {
  return (await amdSample('', procRoot, pids)).vram(pids);
}

export async function readAmd(sysRoot = '/sys', procRoot = '/proc', pids: readonly number[] = []) {
  const result = await amdSample(sysRoot, procRoot, pids);
  return { gpus: deviceGpus(result.cache, result.sample, 0, result.sample.length), vramByPid: result.vram(pids) };
}

export async function readAmdGpus(sysRoot = '/sys'): Promise<GpuSample[]> {
  return (await readAmd(sysRoot)).gpus;
}
