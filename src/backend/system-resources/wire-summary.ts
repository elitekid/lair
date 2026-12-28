import { hash } from 'node:crypto';
import type { SystemResourcesResult, SystemResourcesSummary, SystemResourcesUpdate } from '../../shared/requests/system-resources';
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

type ResourceHardware = { platform: string; keys: string[]; values: Float64Array; tag: string };
let hardware: ResourceHardware | undefined;
const emptyValues = new Float64Array();

/** JSON and SHA-256 are the peer protocol. Native order maps equal devices to distinct slots. */
export function resourceSummaryForPeer(result: SystemResourcesResult, known: string | undefined): SystemResourcesResult | SystemResourcesUpdate {
  if (known === undefined) return result;
  const { platform, cpuCores, memoryTotal, gpus, ...usage } = result;
  const values = new Float64Array(2 + 2 * gpus.length);
  values.set([cpuCores, memoryTotal]);
  const keys = gpus.map(({ name, vendor, memoryTotal, unified }, i) => {
    values[2 + 2 * i] = +(memoryTotal !== null);
    values[3 + 2 * i] = memoryTotal ?? 0;
    return JSON.stringify({ name, vendor, memoryTotal, unified });
  });
  const layout = processes().gpuLayout(keys, values, hardware?.keys ?? [], hardware?.values ?? emptyValues,
    platform, hardware?.platform ?? '', known, hardware?.tag ?? '');
  let delta = layout[0] === 2;
  if (!hardware || layout[0] === 0) {
    const sorted = keys.map((_, i) => keys[layout[i + 1]]);
    const prior = new Float64Array(values.length);
    prior.set([cpuCores, memoryTotal]);
    for (let i = 0; i < keys.length; i++) {
      const at = 2 + 2 * layout[i + 1];
      prior.set(values.subarray(at, at + 2), 2 + 2 * i);
    }
    const tag = hash('sha256', JSON.stringify([platform, cpuCores, memoryTotal, sorted]), 'hex');
    hardware = { platform, keys: sorted, values: prior, tag };
    delta = known === tag;
  }
  const hardwareTag = hardware.tag;
  if (!delta) return { ...result, hardwareTag };
  const updates = gpus.map(({ busyPercent, memoryUsed }, i) => ({ slot: layout[1 + gpus.length + i], busyPercent, memoryUsed }));
  return Object.assign(usage, { hardwareTag, gpus: updates });
}
