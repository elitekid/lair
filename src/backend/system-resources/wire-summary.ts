import { hash } from 'node:crypto';
import type { SystemResourcesResult, SystemResourcesSummary, SystemResourcesUpdate } from '../../shared/requests/system-resources';
import type { GpuHardware } from '../../logic/resource-hardware';
import { primaryGpu, type ResourcePercents } from '../../logic/resource-percents';
import { processes } from '../process-native';

function samplePercent(bits: number, value: number | null): number | null {
  if (bits !== 127) return bits;
  return value === null ? null : Math.round(value);
}

// Retain the input and four decoded values. Release original devices and objects returned to the phone.
type PhoneSample = ResourcePercents & {
  cpu: number | null;
  memoryUsed: number;
  memoryTotal: number;
  gpu: number | null;
  diskFree: number | null;
  diskTotal: number | null;
};
const phoneSamples = new WeakMap<SystemResourcesSummary, PhoneSample>();
let previousPhoneSample: PhoneSample | undefined;
// Store compressed sample values only for the latest summary and decode on phone reads.
let packedSummary: SystemResourcesSummary | undefined;
let packedSample = 0;

export function phoneResourcePercents(summary: SystemResourcesSummary): ResourcePercents {
  const { cpuPercent, memoryUsed, memoryTotal, diskFree, diskTotal } = summary;
  const gpu = primaryGpu(summary)?.busyPercent ?? null;
  let sample = phoneSamples.get(summary) ?? previousPhoneSample;
  if (summary === packedSummary) {
    packedSummary = undefined;
    sample = readPhoneSample(cpuPercent, memoryUsed, memoryTotal, gpu, diskFree, diskTotal, packedSample);
    previousPhoneSample = sample;
    phoneSamples.set(summary, sample);
  }
  if (!sample || !Object.is(sample.cpu, cpuPercent) || !Object.is(sample.gpu, gpu)
    || !Object.is(sample.memoryUsed, memoryUsed) || !Object.is(sample.memoryTotal, memoryTotal)
    || !Object.is(sample.diskFree, diskFree) || !Object.is(sample.diskTotal, diskTotal)) {
    sample = readPhoneSample(cpuPercent, memoryUsed, memoryTotal, gpu, diskFree, diskTotal);
    previousPhoneSample = sample;
    phoneSamples.set(summary, sample);
  }
  return {
    cpuPercent: sample.cpuPercent,
    memoryPercent: sample.memoryPercent,
    gpuPercent: sample.gpuPercent,
    diskPercent: sample.diskPercent,
  };
}

export function rememberPhoneSample(summary: SystemResourcesSummary, packed: number): void {
  packedSummary = summary;
  packedSample = packed;
}

function readPhoneSample(
  cpuPercent: number | null, memoryUsed: number, memoryTotal: number, gpu: number | null,
  diskFree: number | null, diskTotal: number | null,
  packed = processes().resourceSample(
    Float64Array.of(cpuPercent ?? NaN, diskFree ?? 0, diskFree === null ? 0 : diskTotal ?? 0),
    0, -1, memoryUsed, memoryTotal, [], Float64Array.of(gpu ?? NaN),
  )[0],
): PhoneSample {
  const memory = (packed >>> 7) & 127;
  const disk = packed >>> 21;
  return {
    cpu: cpuPercent, memoryUsed, memoryTotal, gpu, diskFree, diskTotal,
    cpuPercent: samplePercent(packed & 127, cpuPercent),
    memoryPercent: memory === 126 ? NaN : memory,
    gpuPercent: samplePercent((packed >>> 14) & 127, gpu),
    diskPercent: disk === 127 ? null : disk === 126 ? NaN : disk,
  };
}

const MASK_LIMIT = 5;
type SlotApi = ReturnType<typeof processes>;

type GpuOrder = {
  devices: GpuHardware[];
  keys: string[];
} & (
  | { slots: number; masks: number[] }
  | { slots: number[]; groups: Float64Array; scratch: Float64Array }
);
type ResourceHardware = Pick<SystemResourcesResult, 'platform' | 'cpuCores' | 'memoryTotal'> & {
  order: GpuOrder;
  tag: string;
};
let hardware: ResourceHardware | undefined;

function sameGpu(a: GpuHardware, b: GpuHardware): boolean {
  return a.name === b.name && a.vendor === b.vendor && a.memoryTotal === b.memoryTotal && a.unified === b.unified;
}

// Try other candidates only when the previous slot mismatches. Native code selects slots for identical models.
function findSlot(gpu: GpuHardware, previous: number, devices: GpuHardware[]): number {
  if (sameGpu(gpu, devices[previous])) return previous;
  for (let i = 0; i < devices.length; i++) {
    if (i !== previous && sameGpu(gpu, devices[i])) return i;
  }
  return devices.length;
}

function smallSlots(api: SlotApi, gpus: readonly GpuHardware[], state: Extract<GpuOrder, { masks: number[] }>) {
  const { devices, masks } = state;
  let previous = state.slots;
  let mask = 0;
  // Reading the last input first allows direct reuse of the previous decision's low 3 bits.
  for (let i = gpus.length - 1; i >= 0; i--) {
    const gpu = gpus[i];
    const slot = previous & 7;
    previous >>>= 3;
    const candidate = findSlot(gpu, slot, devices);
    mask = (mask << MASK_LIMIT) | (candidate === devices.length ? 0 : masks[candidate]);
  }
  const packed = api.gpuSlots(gpus.length, mask);
  return packed < 0 ? undefined : packed;
}

function largeSlots(api: SlotApi, gpus: readonly GpuHardware[], state: Extract<GpuOrder, { groups: Float64Array }>) {
  const { devices, slots, groups, scratch } = state;
  for (let i = 0; i < gpus.length; i++) {
    const gpu = gpus[i];
    const previous = slots[i];
    const candidate = findSlot(gpu, previous, devices);
    scratch[i] = candidate === devices.length ? devices.length : groups[candidate];
  }
  const order = api.gpuSlotGroups(groups, scratch);
  return order.length === gpus.length ? order : undefined;
}

function nativeOrder(api: SlotApi, gpus: readonly GpuHardware[], previous?: GpuOrder): GpuOrder {
  const devices = new Array<GpuHardware>(gpus.length);
  const keys = new Array<string>(gpus.length);
  for (let i = 0; i < gpus.length; i++) {
    // Keep separate sort input slots even for consecutive identical models.
    if (i && sameGpu(gpus[i], devices[i - 1])) {
      devices[i] = devices[i - 1];
      keys[i] = keys[i - 1];
      continue;
    }
    // Recheck fixed ordering even for CPU-only or partial device changes. Reuse serialization for unchanged devices.
    if (previous && i < previous.devices.length) {
      const slot = typeof previous.slots === 'number'
        ? (previous.slots >>> (3 * (previous.devices.length - 1 - i))) & 7
        : previous.slots[i];
      if (sameGpu(gpus[i], previous.devices[slot])) {
        devices[i] = previous.devices[slot];
        keys[i] = previous.keys[slot];
        continue;
      }
    }
    const { name, vendor, memoryTotal, unified } = gpus[i];
    devices[i] = { name, vendor, memoryTotal, unified };
    keys[i] = JSON.stringify(devices[i]);
  }
  const order = api.gpuOrder(keys);
  const count = order.length;
  let packed = 0;
  let slots: number[] | undefined;
  if (count <= MASK_LIMIT) {
    for (let slot = 0; slot < count; slot++) {
      packed |= slot << (3 * (count - 1 - order[slot]));
    }
  } else {
    // With fixed order the native array already maps inputs to slots.
    slots = order;
    for (let slot = 0; slot < count; slot++) {
      if (order[slot] === slot) continue;
      slots = new Array<number>(count);
      for (let i = 0; i < count; i++) slots[order[i]] = i;
      break;
    }
  }

  // Apply the native permutation in place only to internal copies. Completed slots point to themselves.
  for (let start = 0; start < count; start++) {
    if (order[start] === start) continue;
    const device = devices[start];
    const key = keys[start];
    let slot = start;
    while (order[slot] !== start) {
      const index = order[slot];
      devices[slot] = devices[index];
      keys[slot] = keys[index];
      order[slot] = slot;
      slot = index;
    }
    devices[slot] = device;
    keys[slot] = key;
    order[slot] = slot;
  }

  if (!slots) {
    const masks = new Array<number>(count);
    for (let start = 0; start < count;) {
      let end = start + 1;
      while (end < count && keys[end] === keys[start]) end++;
      const mask = (1 << end) - (1 << start);
      for (let i = start; i < end; i++) masks[i] = mask;
      start = end;
    }
    return { devices, keys, slots: packed, masks };
  }
  const groups = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    groups[i] = i > 0 && keys[i] === keys[i - 1] ? groups[i - 1] : i;
  }
  return { devices, keys, slots, groups, scratch: new Float64Array(count) };
}

/** After the UI receives the list, send only positions and usage. Standard requests and older clients get full results. */
export function resourceSummaryForPeer(result: SystemResourcesResult, known: string | undefined): SystemResourcesResult | SystemResourcesUpdate {
  if (known === undefined) return result;
  const { platform, cpuCores, memoryTotal, gpus } = result;
  const api = processes();
  let state = hardware;
  let slots: number | number[] | undefined;
  if (state && state.platform === platform && state.cpuCores === cpuCores && state.memoryTotal === memoryTotal
    && state.order.devices.length === gpus.length) {
    const order = state.order;
    if ('masks' in order) slots = smallSlots(api, gpus, order);
    else slots = largeSlots(api, gpus, order);
  }
  if (!state || slots === undefined) {
    const order = nativeOrder(api, gpus, state?.order);
    const tag = hash('sha256', JSON.stringify([platform, cpuCores, memoryTotal, order.keys]), 'hex');
    state = { platform, cpuCores, memoryTotal, order, tag };
    hardware = state;
    slots = order.slots;
  } else {
    state.order.slots = slots;
  }
  return known === state.tag ? usageUpdate(result, slots, state.tag) : { ...result, hardwareTag: state.tag };
}

function usageUpdate(result: SystemResourcesResult, slots: number | number[], hardwareTag: string): SystemResourcesUpdate {
  const { platform: _platform, cpuCores: _cpuCores, memoryTotal: _memoryTotal, gpus, ...usage } = result;
  const updates = new Array<SystemResourcesUpdate['gpus'][number]>(gpus.length);
  for (let i = gpus.length - 1; i >= 0; i--) {
    const { busyPercent, memoryUsed } = gpus[i];
    let slot: number;
    if (typeof slots === 'number') {
      slot = slots & 7;
      slots >>>= 3;
    } else {
      slot = slots[i];
    }
    updates[i] = { slot, busyPercent, memoryUsed };
  }
  return Object.assign(usage, { hardwareTag, gpus: updates });
}
