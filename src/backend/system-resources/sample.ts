// Read-only CPU, memory, disk and GPU summary samples without synchronous I/O.
// CPU deltas yield null on first read. The UI sets sampling frequency without a persistent timer. exec.ts coalesces reads for 1 second and serializes commands.
import { cpus, freemem, totalmem } from 'node:os';
import { statfs } from 'node:fs/promises';
import { RESOURCE_DANGER_PERCENT, type GpuSample, type SystemResourcesSummary } from '../../shared/requests/system-resources';
import { processes } from '../process-native';
import { rememberPhoneSample } from './wire-summary';
import { macMemoryQuery, rememberMacMemory } from './memory';
import { cacheForOneSecond, COMMAND_OUTPUT_MAX, COMMAND_TIMEOUT_MS, POWERSHELL_TIMEOUT_MS, enqueue, ResourceColumns } from './exec';
import { HARDWARE_TTL_MS } from './hardware';
import { APPLE_ARGS, appleHardware, appleSamples, invalidateAppleHardware, shouldReadApple } from './gpu-mac';
import { deviceColumns, deviceGpus, emptyDevices, invalidateAmdHardware } from './gpu-amd';
import { WINDOWS_GPU_SCRIPTS } from './gpu-windows';
import { systemPowerShellPath } from '../windows-system';

let devicesCache = emptyDevices;

// Scan cpus() objects once per read and retain only two totals for the next sample.
let previousIdle = 0;
let previousTotal: number | undefined;

let memoryTotal = 0;
let hardwareAt = 0;
let cpuCores = 0;
let spareTimes: Float64Array | undefined;
const noNames: string[] = [];
const noValues = new Float64Array();
// Last sample that read devices. Reuse its display order on cache hits.
let deviceSample: Float64Array = noValues;
const noInfo = new Uint8Array();
// Other platforms share numeric summary output across overlapping reads because all fields are consumed before any await.
let summaryOut = new Float64Array(32);

// If native output exceeds out, resize and retry once. Use the returned length from the start of summaryOut.
function intoSummary(call: (out: Float64Array) => number): number {
  const count = call(summaryOut);
  if (count <= summaryOut.length) return count;
  summaryOut = new Float64Array(count);
  return call(summaryOut);
}

// macOS and Windows cache hit buffer contains 9 header fields, 9 sample inputs and utilization for the first displayed GPU. See hit_sample in native/processes/index.pruv.
// Inputs include 4 disk fields and 5 aggregated CPU fields (user, nice, sys, idle, irq). Native code only sums cores. Write 8 result fields at the start of io.
const IO_HEAD = 9;
const SAMPLE_INPUT = 9;
const IO_END = IO_HEAD + SAMPLE_INPUT;
const HIT_LENGTH = 8;

async function collectSummary(directory: string): Promise<SystemResourcesSummary> {
  // Start independent statfs requests before CPU collection so they overlap.
  const diskRead = statfs(directory).catch(() => null);
  const cores = cpus();
  if (cores.length !== cpuCores || Date.now() - hardwareAt >= HARDWARE_TTL_MS) {
    hardwareAt = Date.now();
    memoryTotal = totalmem();
    cpuCores = cores.length;
  }
  // Keep in-flight inputs separate even when asynchronous reads overlap across directories.
  // On macOS and Windows cache hits pass only this buffer to native code.
  const io = spareTimes ?? new Float64Array(IO_END + 1);
  spareTimes = undefined;
  let idle = 0;
  let busy = 0;
  for (let i = 0; i < cores.length; i++) {
    const core = cores[i].times;
    idle += core.idle;
    busy += core.user + core.nice + core.sys + core.irq;
  }
  io[0] = SAMPLE_INPUT;
  io[IO_HEAD + 4] = busy;
  io[IO_HEAD + 5] = 0;
  io[IO_HEAD + 6] = 0;
  io[IO_HEAD + 7] = idle;
  io[IO_HEAD + 8] = 0;
  const disk = await diskRead;
  if (disk) {
    io[IO_HEAD] = disk.blocks;
    io[IO_HEAD + 1] = disk.bfree;
    io[IO_HEAD + 2] = disk.bavail;
    io[IO_HEAD + 3] = disk.bsize;
  } else {
    io.fill(0, IO_HEAD, IO_HEAD + 4);
  }
  io[1] = previousIdle;
  io[2] = previousTotal ?? -1;
  io[4] = memoryTotal;
  io[5] = RESOURCE_DANGER_PERCENT;
  // The command path receives only sample inputs without header fields.
  const times = () => io.subarray(IO_HEAD, IO_END);
  let sample: Float64Array;
  let memoryAt: number;
  let gpus: GpuSample[];
  if (process.platform === 'darwin') {
    const { refresh, cached } = macMemoryQuery();
    const apple = shouldReadApple();
    const available = process.availableMemory();
    io[3] = available;
    io[6] = refresh ? 1 : 0;
    io[7] = cached;
    io[8] = apple ? 1 : 0;
    if (processes().cachedSystemSample(io)) {
      sample = io;
      memoryAt = HIT_LENGTH - 2;
      gpus = [];
    } else {
      const hardware = appleHardware();
      // Refresh on dequeue to avoid stale data after waiting for earlier commands.
      const data = await enqueue(() => processes().collectSystemSample(
        times(), previousIdle, previousTotal ?? -1, process.availableMemory(), memoryTotal, RESOURCE_DANGER_PERCENT,
        refresh, cached, apple, APPLE_ARGS, hardware.ids, COMMAND_TIMEOUT_MS, COMMAND_OUTPUT_MAX,
      ));
      if (!data) throw new Error('collectSystemSample failed');
      const columns = new ResourceColumns(data);
      sample = columns.extra;
      if (refresh) rememberMacMemory(sample[sample.length - 2], sample[sample.length - 1]);
      memoryAt = sample.length - 4;
      gpus = apple ? appleSamples(columns, hardware, sample) : [];
    }
  } else if (process.platform === 'win32' || process.platform === 'linux') {
    const windows = process.platform === 'win32';
    if (windows) {
      io[3] = freemem();
      io[6] = Date.now();
      const { rows } = devicesCache;
      io[7] = rows[0];
      io[8] = rows[1];
      // deviceSample stores display device IDs after six fields and ends with two memory fields.
      io[IO_END] = deviceSample.length > 8 ? rows[6 + deviceSample[6] * 7] : -1;
    }
    if (windows && processes().cachedWindowsSample(io)) {
      sample = io;
      memoryAt = HIT_LENGTH - 2;
    } else {
      // Refresh on dequeue to avoid stale data after waiting for earlier commands.
      const data = await enqueue(() => processes().collectPcSample(
        times(), previousIdle, previousTotal ?? -1, windows ? freemem() : process.availableMemory(),
        memoryTotal, RESOURCE_DANGER_PERCENT, Date.now(), devicesCache.rows, devicesCache.fields,
        windows ? systemPowerShellPath() : '', windows ? WINDOWS_GPU_SCRIPTS : noNames,
        COMMAND_TIMEOUT_MS, POWERSHELL_TIMEOUT_MS, COMMAND_OUTPUT_MAX,
      ));
      if (!data) throw new Error('collectPcSample failed');
      const result = deviceColumns(data);
      devicesCache = result.cache;
      sample = result.sample;
      deviceSample = sample;
      memoryAt = sample.length - 2;
    }
    gpus = deviceGpus(devicesCache, deviceSample, 6, deviceSample.length - 2);
  } else {
    memoryAt = intoSummary(out => processes().summarySampleRows(out, times(), previousIdle, previousTotal ?? -1,
      process.availableMemory(), memoryTotal, noNames, noValues, noInfo, RESOURCE_DANGER_PERCENT)) - 2;
    sample = summaryOut;
    gpus = [];
  }
  previousIdle = sample[1];
  previousTotal = sample[2];
  const cpu = sample[3];
  const platform = process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'other';
  const summary: SystemResourcesSummary = {
    at: Date.now(),
    platform,
    cpuPercent: cpu < 0 ? null : cpu,
    cpuCores: cores.length,
    memoryUsed: sample[memoryAt],
    memoryTotal,
    memoryPressure: sample[memoryAt + 1] ? 'critical' : null,
    gpus,
    gpuKnown: gpus.length > 0,
    diskFree: disk ? sample[4] : null,
    diskTotal: disk ? sample[5] : null,
  };
  rememberPhoneSample(summary, sample[0]);
  // Consume cache hit results in io before passing it to the next sample.
  spareTimes = io;
  return summary;
}

let sampler: ReturnType<typeof createSampler> | undefined;

function createSampler(directory: string) {
  let last: SystemResourcesSummary | undefined;
  let active: Promise<SystemResourcesSummary> | undefined;
  let refresh: Promise<void> | undefined;
  async function sample() {
    try {
      last = await collectSummary(directory);
      return last;
    } finally {
      active = undefined;
    }
  }
  const newRead = () => cacheForOneSecond(() => active = sample());
  let read = newRead();
  return {
    directory,
    read: (cached: boolean) => cached && last ? Promise.resolve(last) : refresh ? refresh.then(() => read()) : read(),
    refresh() {
      refresh ??= (async () => {
        await active?.catch(() => undefined);
        hardwareAt = 0;
        previousTotal = undefined;
        invalidateAppleHardware();
        invalidateAmdHardware();
        devicesCache = emptyDevices;
        deviceSample = noValues;
        read = newRead();
        await read();
      })().finally(() => { refresh = undefined; });
      return refresh;
    },
  };
}

function samplerFor(directory: string) {
  if (sampler?.directory !== directory) sampler = createSampler(directory);
  return sampler;
}

export function readSummary(directory: string, cached = false): Promise<SystemResourcesSummary> {
  return samplerFor(directory).read(cached);
}

/** Populate once at startup and on resume without delaying the first screen. */
export function warmResourceSummary(directory: string, resumed = false): void {
  const sampling = samplerFor(directory);
  void (resumed ? sampling.refresh() : sampling.read(false)).catch(() => undefined);
}
