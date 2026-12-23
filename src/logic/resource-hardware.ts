import type { GpuSample } from '../shared/requests/system-resources';

export type GpuHardware = Pick<GpuSample, 'name' | 'vendor' | 'memoryTotal' | 'unified'>;

/** Keep hardware order stable because usage rankings can change between samples. */
export function orderedGpuHardware(gpus: readonly GpuSample[]) {
  return gpus.map(({ name, vendor, memoryTotal, unified }, index) => {
    const hardware = { name, vendor, memoryTotal, unified };
    return { hardware, index, key: JSON.stringify(hardware) };
  }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}
