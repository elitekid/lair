// Pure resource calculations and formatting without DOM, requests or state.
// Shared by the status bar cell (resources-cell.ts) and popover (resources-popover.ts).
import { RESOURCE_DANGER_PERCENT, type GpuSample, type ResourceRow } from '../shared/requests/system-resources.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { clampPercent } from '../logic/resource-percents.js';
// Percentage calculations live in logic/resource-percents.ts, shared with mobile host.resources.
export { clampPercent, diskUsedPercent, memoryPercent, primaryGpu, usedPercent } from '../logic/resource-percents.js';

export type Level = 'ok' | 'warn' | 'danger';

/** Inclusive thresholds for the standard --warn and --danger colors. */
const WARN_PERCENT = 70;
const GIB = 1024 ** 3;

export const levelOf = (percent: number | null): Level => {
  if (percent === null) return 'ok';
  if (percent >= RESOURCE_DANGER_PERCENT) return 'danger';
  return percent >= WARN_PERCENT ? 'warn' : 'ok';
};

/** Format bytes divided by 1024³ as GiB with one decimal and a space before the unit in both status bar and popover. */
export const gbText = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

export const percentText = (percent: number | null): string => (percent === null ? '-' : `${Math.round(clampPercent(percent))}%`);

/** Device VRAM text, a unified memory label where applicable or null if unknown. */
export const vramText = (gpu: GpuSample): string | null => {
  if (gpu.unified) return panesText('panes.res.unified');
  if (gpu.memoryUsed === null) return null;
  return gpu.memoryTotal === null ? gbText(gpu.memoryUsed) : panesText('panes.res.usedOfTotal', { used: gbText(gpu.memoryUsed), total: gbText(gpu.memoryTotal) });
};

export type ModelFit = { kind: 'full' } | { kind: 'partial'; percent: number } | null;

/** Calculate local model usage from total size and amount in VRAM. Return null if either is unknown. */
export const modelFit = (row: ResourceRow): ModelFit => {
  if (row.gpuMemory === null || row.modelSize === undefined || row.modelSize <= 0) return null;
  if (row.gpuMemory >= row.modelSize) return { kind: 'full' };
  return { kind: 'partial', percent: Math.round((row.gpuMemory / row.modelSize) * 100) };
};

/** Stable row name for updating only changed rows. Number duplicates. */
export const rowKeys = (rows: readonly ResourceRow[]): string[] => {
  const seen = new Map<string, number>();
  return rows.map(row => {
    const base = row.kind === 'session' ? `session:${row.sessionId ?? ''}`
      : row.kind === 'delegation' ? `delegation:${row.sessionId ?? ''}:${row.delegationId ?? ''}`
      : row.kind === 'local-model' ? `local-model:${row.provider ?? ''}:${row.baseUrl ?? ''}:${row.title}`
      : row.kind === 'app' ? 'app'
      : `external:${row.title}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count ? `${base}#${count}` : base;
  });
};

/** Write text only on change since redundant writes interrupt selection and read-aloud. */
export const setText = (element: Element, text: string): void => {
  if (element.textContent !== text) element.textContent = text;
};

/** Keep only the required level class (is-warn or is-danger) and skip unchanged writes. */
export const setLevel = (element: Element, level: Level): void => {
  const warn = level === 'warn';
  const danger = level === 'danger';
  if (element.classList.contains('is-warn') !== warn) element.classList.toggle('is-warn', warn);
  if (element.classList.contains('is-danger') !== danger) element.classList.toggle('is-danger', danger);
};
