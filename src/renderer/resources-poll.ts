// Centralize resource polling routes and intervals.
// Modes include off (no reads), cell (this window's computer summary every 15 seconds) and popover (selected details and other summaries every two seconds while open).
// Wait for each poll to finish before starting another. Pause while document.hidden and clear all timers and subscriptions when off.
import type { ComputerEntry } from '../shared/window-bridge.js';
import { t as panesText } from '../shared/i18n/panes.js';
import type { SystemResourcesCleanupResult, SystemResourcesRequest, SystemResourcesResult, SystemResourcesUpdate } from '../shared/requests/system-resources.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { orderedGpuHardware, type GpuHardware } from '../logic/resource-hardware.js';
import { screenCodeOf } from '../shared/i18n/wire.js';

export type PollMode = 'off' | 'cell' | 'popover';

/** Popover table buttons use existing stop, unload and cleanup request shapes. */
export type ActionRequest =
  | { kind: 'stop'; sessionId: string }
  | { kind: 'stop-delegation'; sessionId: string; delegationId: string }
  | { kind: 'local-model-unload'; provider: 'ollama'; model: string; baseUrl?: string }
  | { kind: 'system-resources-cleanup' };

type BridgeReply = { ok: true; value: unknown; canChange?: boolean } | { ok: false; code?: string; message: string };

/** Bridge subset used here. Desktop computerResources and computers may be absent on web. */
interface LairChannel {
  request(request: unknown): Promise<unknown>;
  computers?(): Promise<ComputerEntry[]>;
  onComputersChanged?(listener: () => void): () => void;
  computerResources?(hostId: string, request: unknown): Promise<BridgeReply>;
}

const channel = (): LairChannel => window.lair as unknown as LairChannel;

const CELL_MS = 15_000;
const POPOVER_MS = 2_000;

/** Per-computer reading. result holds the last success and failed flags a failed latest attempt. */
export interface Sample {
  result: SystemResourcesResult | null; failed: boolean;
  hardware?: { tag: string; devices: GpuHardware[] };
  /** Latest failure reason code for other computers only. */
  code?: string;
  /** Other computers use the last successful change permission or false after rejection until the next read. Treat missing as allowed. */
  canChange?: boolean;
}

const samples = new Map<string, Sample>();
const listeners = new Set<() => void>();
let computers: ComputerEntry[] = [];
let mode: PollMode = 'off';
let selected = '';
let timer: number | undefined;
let running = false;
let rerun = false;
let offComputers: (() => void) | null = null;
let attached = false;

/** Computer shown in this window (local or registered host ID). */
export const hereHostId = (): string => window.lair?.remote?.hostId ?? 'local';
/** For windows without a list (web), read the connection name once without retaining a subscription. Empty if unavailable. */
export const hereComputerName = (): string => {
  // Desktop uses the list entry name and avoids subscription overhead. Only web without a list uses this path.
  if (window.lair?.computers) return '';
  let name = '';
  const off = window.lair?.remote?.onConnection?.(state => { name = state.hostName; });
  off?.();
  return name;
};
export const computerEntries = (): readonly ComputerEntry[] => computers;
export const sampleOf = (hostId: string): Sample | undefined => samples.get(hostId);
/** Show changes (stop, clean up or unload) based on input availability here or the latest read or rejection elsewhere. */
export const canChangeOn = (hostId: string): boolean => (hostId === hereHostId() ? inputOpen() : samples.get(hostId)?.canChange !== false);
export const selectedHost = (): string => selected || hereHostId();

/** Notify on value or list changes. Return an unsubscribe function. */
export function onResourcesChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function isResult(value: unknown): value is SystemResourcesResult {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Partial<SystemResourcesResult>;
  return typeof item.memoryUsed === 'number' && typeof item.memoryTotal === 'number' && Array.isArray(item.gpus);
}

function resultOf(value: unknown, before: SystemResourcesResult | null, hardware: Sample['hardware']): SystemResourcesResult | null {
  if (isResult(value)) return value;
  const update = value as Partial<SystemResourcesUpdate> | null;
  if (!before || !hardware || update?.hardwareTag !== hardware.tag || typeof update.memoryUsed !== 'number'
    || !Array.isArray(update.gpus) || update.gpus.length !== hardware.devices.length) return null;
  const gpus: SystemResourcesResult['gpus'] = [];
  for (const gpu of update.gpus) {
    const device = hardware.devices[gpu?.slot];
    if (!device) return null;
    gpus.push({ ...device, busyPercent: gpu.busyPercent, memoryUsed: gpu.memoryUsed });
  }
  return { ...(update as SystemResourcesUpdate), platform: before.platform, cpuCores: before.cpuCores, memoryTotal: before.memoryTotal, gpus };
}

/** For requests to other computers, requestErrorText selects user text by code and ignores message. */
export class ResourceRequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ResourceRequestError';
    this.code = code;
  }
}

/** Map known IPC errors to text keys using only code. Never read message. */
const ERROR_TEXT: Readonly<Record<string, Parameters<typeof panesText>[0]>> = {
  unavailable: 'panes.res.err.unavailable',
  timeout: 'panes.res.err.timeout',
  'not-connected': 'panes.res.err.notConnected',
  'bad-request': 'panes.res.err.badRequest',
  refused: 'panes.res.err.refused',
};

/** Translate coded failures with a generic fallback for unknown codes. Return null for other errors so the caller decides. */
export function requestErrorText(reason: unknown): string | null {
  if (!(reason instanceof ResourceRequestError)) return null;
  return panesText(ERROR_TEXT[reason.code] ?? 'panes.res.err.generic');
}

/** Route this window's requests normally and others through the desktop bridge. Throw failures, using ResourceRequestError with code for other computers. */
export async function requestOn(hostId: string, request: SystemResourcesRequest | ActionRequest): Promise<unknown> {
  return (await sendOn(hostId, request)).value;
}

/** Implement requestOn and include canChange from other computers' read responses. */
async function sendOn(hostId: string, request: SystemResourcesRequest | ActionRequest): Promise<{ value: unknown; canChange?: boolean }> {
  const lair = channel();
  const mutating = request.kind !== 'system-resources';
  if (hostId === hereHostId()) {
    // Check change permissions before sending in a remote window. Return refused for read-only access.
    if (mutating && !inputOpen()) throw new ResourceRequestError('refused', inputBlockReason());
    try { return { value: await lair.request(request) }; } catch (reason) {
      // A timeout or unknown result for changes from remote or web windows may mean the host already acted. Normalize to timeout as for other computers to report an uncertain outcome.
      // Remote windows prefix text with LAIR_CODE. Web connection errors without a translation key carry only error.code.
      const code = mutating ? screenCodeOf(reason) ?? (reason as { code?: unknown } | null)?.code : undefined;
      if (code === 'timeout' || code === 'unknown') throw new ResourceRequestError('timeout', reason instanceof Error ? reason.message : String(reason));
      throw reason;
    }
  }
  if (!lair.computerResources) throw new ResourceRequestError('unavailable', 'computerResources is not available');
  const reply = await lair.computerResources(hostId, request);
  if (!reply.ok) {
    // On refused, mark the computer's last reading as unable to change until the next read. Check the code only.
    const sample = samples.get(hostId);
    if (mutating && reply.code === 'refused' && sample && sample.canChange !== false) { samples.set(hostId, { ...sample, canChange: false }); notify(); }
    throw new ResourceRequestError(reply.code ?? '', reply.message);
  }
  return typeof reply.canChange === 'boolean' ? { value: reply.value, canChange: reply.canChange } : { value: reply.value };
}

/** Parse cleanup responses or return null for unexpected shapes. */
export function cleanupResultOf(value: unknown): SystemResourcesCleanupResult | null {
  if (typeof value !== 'object' || value === null) return null;
  const item = value as Partial<SystemResourcesCleanupResult>;
  return typeof item.stopped === 'number' && typeof item.skipped === 'number' ? { stopped: item.stopped, skipped: item.skipped } : null;
}

async function readOne(hostId: string, detail: boolean, cached = false): Promise<void> {
  const previous = samples.get(hostId);
  const before = previous?.result ?? null;
  let hardware = previous?.hardware;
  const remote = hostId !== 'local' || window.lair?.remote?.mode === 'remote';
  const request: SystemResourcesRequest = {
    kind: 'system-resources',
    ...(detail ? { detail: true as const } : {}),
    ...(cached ? { cached: true as const } : {}),
    ...(remote ? { hardwareTag: hardware?.tag ?? '' } : {}),
  };
  let result: SystemResourcesResult | null = null;
  let code: string | undefined;
  let canChange: boolean | undefined;
  try {
    const reply = await sendOn(hostId, request);
    result = resultOf(reply.value, before, hardware);
    if (result?.hardwareTag !== hardware?.tag) {
      hardware = result?.hardwareTag ? { tag: result.hardwareTag, devices: orderedGpuHardware(result.gpus).map(device => device.hardware) } : undefined;
    }
    canChange = reply.canChange;
  } catch (reason) {
    result = null;
    if (reason instanceof ResourceRequestError) code = reason.code;
  }
  if (result) {
    // Preserve previous details during summary reads to show immediately on reopening.
    const memoryPressure = !detail && result.platform === 'darwin' ? result.memoryPressure ?? before?.memoryPressure ?? null : result.memoryPressure;
    samples.set(hostId, { result: { ...result, memoryPressure, rows: result.rows ?? before?.rows, leftovers: result.leftovers ?? before?.leftovers, disks: result.disks ?? before?.disks }, hardware, failed: false, ...(canChange === undefined ? {} : { canChange }) });
  } else {
    // Keep the previous summary on failure but clear stale rows and remaining processes to avoid presenting them as current.
    const summary = before ? { ...before, rows: undefined, leftovers: undefined, disks: undefined } : null;
    samples.set(hostId, { result: summary, hardware, failed: true, ...(code ? { code } : {}) });
  }
  notify();
}

/** Poll connected computers in the popover. Always include this window's computer and use it alone without a list. */
function connectedHosts(): string[] {
  const here = hereHostId();
  const ids = computers.filter(entry => entry.state === 'connected').map(entry => entry.targetId);
  return ids.includes(here) ? ids : [here, ...ids];
}

/** Stop between reads when outside popover mode or hidden. */
const stopped = (): boolean => mode !== 'popover' || document.hidden;

async function readPopover(): Promise<void> {
  const hosts = connectedHosts();
  const target = hosts.includes(selectedHost()) ? selectedHost() : hereHostId();
  // Fetch selected details first, then other summaries concurrently so one slow computer cannot block the rest.
  if (!sampleOf(target)?.result) await readOne(target, false, true);
  if (stopped()) return;
  await readOne(target, true);
  if (stopped()) return;
  await Promise.all(hosts.filter(hostId => hostId !== target).map(hostId => (stopped() ? undefined : readOne(hostId, false))));
}

function clearTimer(): void {
  if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; }
}

function schedule(delay: number): void {
  clearTimer();
  if (mode === 'off' || document.hidden) return;
  timer = window.setTimeout(() => { timer = undefined; void tick(); }, delay);
}

async function tick(): Promise<void> {
  if (running || mode === 'off' || document.hidden) return;
  running = true;
  rerun = false;
  try {
    if (mode === 'popover') await readPopover();
    else await readOne(hereHostId(), false);
  } finally { running = false; }
  // schedule skips the next poll if switched off while waiting.
  schedule(rerun ? 0 : mode === 'popover' ? POPOVER_MS : CELL_MS);
}

/** Refresh once now or immediately after the pending request. */
export function pokeResources(): void {
  if (mode === 'off') return;
  if (running) { rerun = true; return; }
  schedule(0);
}

function onVisibility(): void {
  if (document.hidden) { clearTimer(); return; }
  pokeResources();
}

function refreshComputers(): void {
  const list = channel().computers?.();
  if (!list) return;
  void list.then(next => {
    if (mode === 'off') return;
    computers = next;
    // Discard readings for removed computers except this window's computer.
    const keep = new Set([hereHostId(), ...next.map(entry => entry.targetId)]);
    for (const hostId of [...samples.keys()]) if (!keep.has(hostId)) samples.delete(hostId);
    // Return to this window's computer if the selected one was removed.
    if (selected && !keep.has(selected)) selected = hereHostId();
    notify();
    if (mode === 'popover') pokeResources();
  }, () => undefined);
}

/** Subscribe to the list only in popover mode. Cell mode reads only this window's computer. */
function subscribeComputers(): void {
  if (offComputers) return;
  const lair = channel();
  offComputers = lair.onComputersChanged ? lair.onComputersChanged(() => refreshComputers()) : null;
}

function unsubscribeComputers(): void {
  offComputers?.();
  offComputers = null;
}

function attach(): void {
  if (attached) return;
  attached = true;
  document.addEventListener('visibilitychange', onVisibility);
  // Read the list once without subscribing for the cell's computer name.
  refreshComputers();
}

function detach(): void {
  if (!attached) return;
  attached = false;
  document.removeEventListener('visibilitychange', onVisibility);
  unsubscribeComputers();
}

/** Switch polling modes. Turning off releases timers and subscriptions. Keep pending results without scheduling another read. */
export function setPollMode(next: PollMode): void {
  if (next === mode) return;
  const previous = mode;
  mode = next;
  clearTimer();
  if (next === 'off') { detach(); return; }
  attach();
  if (next === 'popover') {
    selected = hereHostId();
    subscribeComputers();
    // Refresh the list once when opening from unsubscribed cell mode. From off, attach already reads it.
    if (previous === 'cell') refreshComputers();
  } else unsubscribeComputers();
  // Skip one interval when returning to cell mode since the popover just refreshed.
  if (running) { rerun = previous !== 'popover' || next === 'popover'; return; }
  schedule(previous === 'popover' ? CELL_MS : 0);
}

/** Select a computer in the popover and read its details immediately. */
export function selectHost(hostId: string): void {
  if (selected === hostId) return;
  selected = hostId;
  notify();
  pokeResources();
}
