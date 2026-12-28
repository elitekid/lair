// On Apple silicon read device IDs and PerformanceStatistics from ioreg IOAccelerator output.
// ioreg returns model too because it cannot filter properties. Read names only on device set changes or cache expiry.
import type { GpuSample } from '../../shared/requests/system-resources';
import { resourcePolicy } from './hardware';
import { processes } from '../process-native';
import { COMMAND_OUTPUT_MAX, COMMAND_TIMEOUT_MS, enqueue, ResourceColumns } from './exec';

let hardwareAt = 0;
let retryAt = 0;
type AppleHardware = { ids: string[]; names: string[] };
const emptyHardware: AppleHardware = { ids: [], names: [] };
let hardware = emptyHardware;

export function appleHardware(): AppleHardware {
  return Date.now() - hardwareAt >= resourcePolicy().hardware ? emptyHardware : hardware;
}

export function invalidateAppleHardware(): void {
  hardware = emptyHardware;
  hardwareAt = 0;
  retryAt = 0;
}

export const APPLE_ARGS = ['-r', '-d', '1', '-c', 'IOAccelerator'];

export function shouldReadApple(): boolean {
  return process.arch === 'arm64' && Date.now() >= retryAt;
}

export async function readAppleGpus(): Promise<GpuSample[]> {
  if (!shouldReadApple()) return [];
  const cached = appleHardware();
  const output = await enqueue(() => processes().readAppleGpuSample(
    APPLE_ARGS, COMMAND_TIMEOUT_MS, COMMAND_OUTPUT_MAX, cached.ids,
  ));
  return appleSamples(output ? new ResourceColumns(output) : null, cached);
}

export function appleSamples(output: ResourceColumns | null, cached: AppleHardware, order?: Float64Array): GpuSample[] {
  if (!output?.rows.length) {
    retryAt = Date.now() + resourcePolicy().appleRetry;
    return [];
  }
  const { rows, text } = output;
  const count = rows.length / 6;
  const samples = new Array<GpuSample>(count);
  const next = rows[1] < 0 ? undefined : { ids: new Array<string>(count), names: new Array<string>(count) };
  for (let i = 0; i < count; i++) {
    const at = (order ? order[6 + i] : i) * 6;
    let name: string;
    if (next) {
      next.ids[i] = text.toString('latin1', rows[at], rows[at + 1]);
      name = text.toString('utf8', rows[at + 4], rows[at + 5]) || 'Apple GPU';
      next.names[i] = name;
    } else {
      name = cached.names[rows[at]];
    }
    const busy = rows[at + 2];
    const used = rows[at + 3];
    samples[i] = {
      name,
      vendor: 'apple',
      busyPercent: busy < 0 ? null : busy,
      memoryUsed: used < 0 ? null : used,
      memoryTotal: null,
      unified: true,
    };
  }
  if (next) {
    hardware = next;
    hardwareAt = Date.now();
  }
  return samples;
}
