// Resource percentages shared by the desktop status bar (renderer/resources-cell.ts) and mobile host.resources (remote/phone.ts).
// Pure functions import only shared types and omit UI text. Both clients use the same GPU selection, rounding and missing-value rules.
import type { GpuSample, SystemResourcesSummary } from '../shared/requests/system-resources';

export const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));

export const usedPercent = (used: number, total: number): number => (total > 0 ? clampPercent((used / total) * 100) : 0);

export const memoryPercent = (summary: SystemResourcesSummary): number => usedPercent(summary.memoryUsed, summary.memoryTotal);

/** Display the first device in the summary, ranked by highest VRAM or utilization when VRAM is unavailable. */
export const primaryGpu = (summary: SystemResourcesSummary): GpuSample | null => (summary.gpuKnown ? summary.gpus[0] ?? null : null);

/** Disk usage percentage, or null if unknown. */
export const diskUsedPercent = (summary: SystemResourcesSummary): number | null => {
  if (summary.diskFree === null || summary.diskTotal === null || summary.diskTotal <= 0) return null;
  return usedPercent(summary.diskTotal - summary.diskFree, summary.diskTotal);
};

/** Integer status bar percentages. Use null for the first CPU sample, absent GPU or unreadable utilization or disk data. Memory is always available. */
export interface ResourcePercents { cpuPercent: number | null; memoryPercent: number; gpuPercent: number | null; diskPercent: number | null }

export function resourcePercents(summary: SystemResourcesSummary): ResourcePercents {
  const gpu = primaryGpu(summary);
  const disk = diskUsedPercent(summary);
  return {
    cpuPercent: summary.cpuPercent === null ? null : Math.round(summary.cpuPercent),
    memoryPercent: Math.round(memoryPercent(summary)),
    gpuPercent: gpu && gpu.busyPercent !== null ? Math.round(gpu.busyPercent) : null,
    diskPercent: disk === null ? null : Math.round(disk),
  };
}
