// Space status bar items without separators, matching the usage cell on the left. Each abbreviation has one utilization percentage including disk, as in "<computer>  CPU 8%  MEM [bar] 78%  GPU 92%  DISK 85%".
// Allow disabling CPU, memory, GPU and disk individually via the context menu (ResourcesCellParts).
// Follow the computer shown in this window. Use only the latest summary cached by resources-poll.ts without requesting data here.
// Use warning colors from 70% and danger colors from 90% (is-warn and is-danger). Render plain colored text without pills.
import type { SystemResourcesResult } from '../shared/requests/system-resources.js';
import type { ComputerEntry } from '../shared/window-bridge.js';
import { uiLanguage } from '../shared/i18n/core.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { clampPercent, gbText, levelOf, percentText } from './resources-format.js';
import { resourcePercents } from '../logic/resource-percents.js';
import { computerEntries, hereComputerName, hereHostId, sampleOf, type Sample } from './resources-poll.js';
import { escapeHtml } from './util.js';

/** Use the device name locally and registered names elsewhere. Fall back to the local computer label if the list is unknown (web or loading). */
export const computerLabel = (entry: ComputerEntry | undefined): string => {
  if (!entry) return hereComputerName() || panesText('panes.res.thisComputer');
  return entry.targetId === 'local' ? entry.detail || entry.name : entry.name;
};

/** Omit disabled items from the cell, tooltip and accessible text. */
export interface ResourcesCellParts { cpu: boolean; memory: boolean; gpu: boolean; disk: boolean }

export interface ResourcesCellView {
  /** Key visible values so the status bar can skip DOM updates when unchanged. */
  key: string;
  /** Width key changes only with text length or display stage and determines whether to refit the status bar. */
  fitKey: string;
  html: (level: number) => string;
  title: string;
  aria: string;
}

/** Reuse data for unchanged sample, list and language since the status bar recalculates on every snapshot. */
let memo: { sample: Sample; entries: readonly ComputerEntry[]; language: string; parts: string; hereName: string; view: ResourcesCellView } | null = null;

/** Return null before the first reading to omit the cell. */
export function resourcesCellView(parts: ResourcesCellParts = { cpu: true, memory: true, gpu: true, disk: true }): ResourcesCellView | null {
  const sample = sampleOf(hereHostId());
  if (!sample || !sample.result) return null;
  const entries = computerEntries();
  const language = uiLanguage();
  const hereName = hereComputerName();
  const partsKey = `${+parts.cpu}${+parts.memory}${+parts.gpu}${+parts.disk}`;
  if (memo && memo.sample === sample && memo.entries === entries && memo.language === language && memo.parts === partsKey && memo.hereName === hereName) return memo.view;
  const view = buildView(sample, sample.result, entries, parts);
  memo = { sample, entries, language, parts: partsKey, hereName, view };
  return view;
}

function buildView(sample: Sample, result: SystemResourcesResult, entries: readonly ComputerEntry[], parts: ResourcesCellParts): ResourcesCellView {
  const here = hereHostId();
  const name = computerLabel(entries.find(entry => entry.targetId === here));
  // Share primary GPU, rounding and missing data rules with mobile host.resources via logic/resource-percents.ts. Filter disabled items here.
  const percents = resourcePercents(result);
  const memory = percents.memoryPercent;
  const memoryLevel = levelOf(memory);
  const gpuPercent = parts.gpu ? percents.gpuPercent : null;
  const gpuLevel = levelOf(gpuPercent);
  const cpuPercent = parts.cpu ? percents.cpuPercent : null;
  const cpuLevel = levelOf(cpuPercent);
  const diskPercent = parts.disk ? percents.diskPercent : null;
  const diskLevel = levelOf(diskPercent);
  const stale = sample.failed;
  const memoryLabel = panesText('panes.res.cellMem');
  const gpuLabel = panesText('panes.res.cellGpu');
  const cpuLabel = panesText('panes.res.cellCpu');
  const diskLabel = panesText('panes.res.cellDisk');
  const used = panesText('panes.res.usedOfTotal', { used: gbText(result.memoryUsed), total: gbText(result.memoryTotal) });
  // Include byte-derived usage text in the key to refresh tooltips even when percentages stay equal.
  const key = JSON.stringify([uiLanguage(), name, cpuPercent, parts.memory ? memory : -1, gpuPercent, diskPercent, stale, parts.memory ? used : '']);
  // Key width only by visible lengths (percentage digits, name and disk text). Same-length numbers keep the key.
  const fitKey = JSON.stringify([uiLanguage(), name, cpuPercent === null ? -1 : percentText(cpuPercent).length, (parts.memory ? percentText(memory).length : -1), gpuPercent === null ? -1 : percentText(gpuPercent).length, diskPercent === null ? -1 : percentText(diskPercent).length]);
  const title = [
    name,
    cpuPercent !== null ? `${cpuLabel} ${percentText(cpuPercent)}` : '',
    parts.memory ? `${memoryLabel} ${percentText(memory)} (${used})` : '',
    gpuPercent !== null ? `${gpuLabel} ${percentText(gpuPercent)}` : '',
    diskPercent !== null ? `${diskLabel} ${percentText(diskPercent)}` : '',
    stale ? panesText('panes.res.stale') : '',
    panesText('panes.res.cellHint'),
  ].filter(Boolean).join('\n');
  const word = (level: 'ok' | 'warn' | 'danger') => (level === 'ok' ? '' : ` ${panesText(`panes.res.level.${level}`)}`);
  const aria = [
    `${panesText('panes.res.title')}, ${name}`,
    cpuPercent !== null ? `${cpuLabel} ${percentText(cpuPercent)}${word(cpuLevel)}` : '',
    parts.memory ? `${memoryLabel} ${percentText(memory)}${word(memoryLevel)}` : '',
    gpuPercent !== null ? `${gpuLabel} ${percentText(gpuPercent)}${word(gpuLevel)}` : '',
    diskPercent !== null ? `${diskLabel} ${percentText(diskPercent)}${word(diskLevel)}` : '',
    stale ? panesText('panes.res.stale') : '',
    panesText('panes.res.cellHint'),
  ].filter(Boolean).join(', ');

  const html = (level: number): string => {
    // Hide disk at stage 1, CPU and GPU at 2, name and bar at 3. Preserve items if a stage would hide everything.
    const nameHtml = level >= 3 ? '' : `<span class="status-text status-res-host">${escapeHtml(name)}</span>`;
    const meter = level >= 3 ? '' : `<span class="status-meter is-${memoryLevel}" aria-hidden="true"><i style="width:${clampPercent(memory)}%"></i></span>`;
    // Keep one metric visible. Hide disk only with another metric and CPU and GPU only if memory or disk remains.
    const hasCpuGpu = cpuPercent !== null || gpuPercent !== null;
    const diskHide = level >= 1 && (parts.memory || hasCpuGpu);
    const cpuGpuHide = level >= 2 && (parts.memory || (diskPercent !== null && !diskHide));
    const item = (label: string, percent: number, itemLevel: 'ok' | 'warn' | 'danger', bar = ''): string =>
      `<span class="status-win is-res${stale ? ' is-stale' : ''}"><span class="status-name">${escapeHtml(label)}</span>${bar}<span class="status-pct is-${itemLevel}">${percentText(percent)}</span></span>`;
    const memoryHtml = !parts.memory ? '' : item(memoryLabel, memory, memoryLevel, meter);
    const cpuHtml = cpuPercent !== null && !cpuGpuHide ? item(cpuLabel, cpuPercent, cpuLevel) : '';
    const gpuHtml = gpuPercent !== null && !cpuGpuHide ? item(gpuLabel, gpuPercent, gpuLevel) : '';
    const diskHtml = diskPercent !== null && !diskHide ? item(diskLabel, diskPercent, diskLevel) : '';
    return `${nameHtml}${cpuHtml}${memoryHtml}${gpuHtml}${diskHtml}`;
  };
  return { key, fitKey, html, title, aria };
}
