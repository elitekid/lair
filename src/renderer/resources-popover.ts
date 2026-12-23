// Body of the status bar resource popover.
// Show one top row per computer and details only for the selected one, including CPU, memory, GPU, VRAM, disk rows, a table and leftover process cleanup.
// Resource rows share name, bar, utilization percentage and used/total columns. Give each connected local disk its own row.
// resources-poll.ts handles reads and scheduling. Render cached values here, creating elements once
// and updating only changed text, classes and widths to preserve focus and open menus without reading layout.
// On close call the disposer returned by mountResourcesPopover to release all subscriptions and registrations.
import type { ResourceRow, SystemResourcesResult } from '../shared/requests/system-resources.js';
import type { ComputerEntry } from '../shared/window-bridge.js';
import { t as panesText } from '../shared/i18n/panes.js';
import { closeContextMenuIn, registerContextMenu, type MenuGroup, type MenuItem } from './context-menu.js';
import { toast } from './modals.js';
import { computerLabel } from './resources-cell.js';
import {
  clampPercent, gbText, levelOf, memoryPercent, modelFit, percentText, primaryGpu, rowKeys, setLevel, setText, usedPercent, vramText, type Level,
} from './resources-format.js';
import {
  cleanupResultOf, computerEntries, canChangeOn, hereHostId, onResourcesChange, pokeResources, requestErrorText, requestOn, ResourceRequestError, sampleOf, selectedHost, selectHost, type ActionRequest, type Sample,
} from './resources-poll.js';
import { revealSession } from './state.js';
import { messageOf, node } from './util.js';
import { onInputOpenChange } from './view-only.js';

export interface ResourcesPopoverDeps {
  /** Close the popover when opening a chat. */
  close: () => void;
}

export interface ResourcesPopoverHandle {
  dispose(): void;
}

type TableView = 'auto' | 'cpu' | 'gpu';

/** Expanded external program row limit. Summarize remaining programs on one line. */
const EXTERNAL_SHOWN = 8;

// ---------------------------------------------------------------------------
// Skip redundant writes.
// ---------------------------------------------------------------------------
function show(element: HTMLElement | SVGElement, visible: boolean): void {
  if ((element as HTMLElement).hidden !== !visible) (element as HTMLElement).hidden = !visible;
}

function setAttr(element: Element, name: string, value: string): void {
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

function setBar(bar: HTMLElement, fill: HTMLElement, percent: number, level: Level): void {
  const className = `status-gauge-bar is-${level}`;
  if (bar.className !== className) bar.className = className;
  const width = `${Math.round(clampPercent(percent))}%`;
  if (fill.style.width !== width) fill.style.width = width;
}

/** Combined CPU usage across cores can exceed 100%. Leave table values uncapped. */
const plainPercent = (value: number | null): string => (value === null ? '-' : `${Math.round(value)}%`);

// ---------------------------------------------------------------------------
// Element groups
// ---------------------------------------------------------------------------
interface HostView {
  /** Use selection buttons for multiple computers or a plain div for one. */
  el: HTMLElement;
  plain: boolean;
  name: HTMLElement;
  mark: HTMLElement;
  memory: HTMLElement;
  gpu: HTMLElement;
  status: HTMLElement;
  connected: boolean;
}

/** Resource row with name, bar, percent and used/total. Row count varies with GPUs and disks. */
interface MeterView {
  el: HTMLElement;
  label: HTMLElement;
  bar: HTMLElement;
  fill: HTMLElement;
  value: HTMLElement;
  amount: HTMLElement;
}

/** Values for one resource row. A null percent shows '-' without a bar. */
interface MeterSpec { label: string; percent: number | null; amount: string; first?: boolean }

interface RowView {
  el: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  a: HTMLElement;
  b: HTMLElement;
  open: HTMLButtonElement | null;
  stop: HTMLButtonElement | null;
  unload: HTMLButtonElement | null;
}

function makeMeter(): MeterView {
  const el = node('div', 'status-res-meter');
  const label = node('span', 'status-res-meter-label');
  const bar = node('div', 'status-gauge-bar is-ok');
  const fill = node('i');
  bar.append(fill);
  const value = node('span', 'status-res-meter-value');
  const amount = node('span', 'status-res-meter-amount');
  el.append(label, bar, value, amount);
  return { el, label, bar, fill, value, amount };
}

function makeButton(act: string, className = 'se-opt'): HTMLButtonElement {
  const button = node('button', className);
  button.type = 'button';
  button.dataset.act = act;
  return button;
}

// ---------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------
export function mountResourcesPopover(root: HTMLElement, deps: ResourcesPopoverDeps): ResourcesPopoverHandle {
  let tableView: TableView = 'auto';
  let externalOpen = false;
  let note: { host: string; text: string } | null = null;
  const busy = new Set<string>();
  const hostViews = new Map<string, HostView>();
  const rowViews = new Map<string, RowView>();
  const rowData = new Map<string, ResourceRow>();
  const meterViews: MeterView[] = [];

  const title = node('p', 'status-pop-title');
  const hostList = node('div', 'status-res-computers');
  hostList.setAttribute('role', 'group');
  const detail = node('section', 'status-res-detail');
  const detailHead = node('p', 'status-res-detail-head');
  const detailNote = node('p', 'lair-model-note');
  const body = node('div', 'status-res-body');
  const meters = node('div', 'status-res-cards');
  const meterNote = node('p', 'status-res-card-sub');
  const cardsBox = node('div', 'status-res-cardsbox');
  cardsBox.append(meters, meterNote);

  // Show segmented table column controls (.ux-seg) only for computers reporting GPU data.
  const tableBar = node('div', 'status-res-tablebar');
  const seg = node('div', 'ux-seg');
  seg.setAttribute('role', 'group');
  const segCpu = makeButton('view-cpu');
  const segGpu = makeButton('view-gpu');
  seg.append(segCpu, segGpu);
  tableBar.append(seg);
  const table = node('div', 'status-res-table');
  table.setAttribute('role', 'table');
  const head = node('div', 'status-res-row status-res-head');
  head.setAttribute('role', 'row');
  const headName = node('span', 'status-res-name');
  const headA = node('span', 'status-res-num');
  const headB = node('span', 'status-res-num');
  const headAct = node('span', 'status-res-actions');
  for (const cell of [headName, headA, headB, headAct]) cell.setAttribute('role', 'columnheader');
  head.append(headName, headA, headB, headAct);
  const rowsEl = node('div', 'status-res-rows');
  const empty = node('p', 'lair-model-note status-res-empty');
  // Create the expandable external program summary and overflow count once and reposition them inside rowsEl.
  const extRow = makeButton('toggle-external', 'status-res-row status-res-extra');
  const extName = node('span', 'status-res-name');
  const extTitle = node('span', 'status-res-title');
  const extA = node('span', 'status-res-num');
  const extB = node('span', 'status-res-num');
  const extToggle = node('span', 'status-res-actions status-res-extra-toggle');
  extName.append(extTitle);
  extRow.append(extName, extA, extB, extToggle);
  const extMore = node('p', 'status-res-more');
  table.append(head, rowsEl);

  const foot = node('div', 'status-res-foot');
  const leftover = node('span', 'status-res-leftover');
  const cleanup = makeButton('cleanup');
  const cleaned = node('span', 'status-res-cleaned');
  foot.append(leftover, cleanup, cleaned);

  body.append(cardsBox, tableBar, table, empty, foot);
  detail.append(detailHead, detailNote, body);
  hostList.setAttribute('aria-label', panesText('panes.res.computersAria'));
  root.replaceChildren(title, hostList, detail);

  // Computer rows
  function makeHost(entry: ComputerEntry, plain: boolean): HostView {
    const el: HTMLElement = plain ? node('div', 'status-res-computer is-plain') : makeButton('host', 'status-res-computer');
    if (!plain) el.dataset.host = entry.targetId;
    const name = node('span', 'status-res-computer-name');
    const mark = node('span', 'status-res-computer-mark');
    const memoryText = node('span', 'status-res-computer-value');
    const gpuText = node('span', 'status-res-computer-value');
    const status = node('span', 'status-res-computer-status');
    const who = node('span', 'status-res-computer-who');
    who.append(name, mark);
    el.append(who, memoryText, gpuText, status);
    return { el, plain, name, mark, memory: memoryText, gpu: gpuText, status, connected: false };
  }

  function hostEntries(): readonly ComputerEntry[] {
    const list = computerEntries();
    if (list.length) return list;
    // Without a list (web or pending read), show only this window's computer.
    return [{ targetId: hereHostId(), name: '', detail: '', state: 'connected', waiting: null }];
  }

  function gpuLine(result: SystemResourcesResult): string {
    const gpuSample = primaryGpu(result);
    if (!gpuSample || gpuSample.busyPercent === null) return '';
    const vram = gpuSample.unified ? null : vramText(gpuSample);
    const base = `${panesText('panes.res.gpu')} ${percentText(gpuSample.busyPercent)}`;
    return vram ? `${base} · ${panesText('panes.res.vram')} ${vram}` : base;
  }

  /** Show read-only guidance for refused and a generic failure for other read errors. */
  function readFailedText(sample: Sample | undefined): string {
    return sample?.code === 'refused' ? panesText('panes.res.viewOnlyRead') : panesText('panes.res.readFailed');
  }

  /** Allow stop, cleanup and unload actions based on the last polled canChange and this window's input permissions. */
  const canChange = canChangeOn;

  function renderHost(view: HostView, entry: ComputerEntry, selected: boolean): void {
    const sample = sampleOf(entry.targetId);
    const result = sample?.result ?? null;
    view.connected = entry.state === 'connected';
    const label = computerLabel(entry) || computerLabel(undefined);
    setText(view.name, label);
    // Mark only the local row as this computer. Avoid duplicating that label when already used as the name on web or before name lookup.
    const here = entry.targetId === 'local' && label !== computerLabel(undefined);
    setText(view.mark, here ? panesText('panes.res.thisComputer') : '');
    show(view.mark, here);
    let statusText = '';
    if (!view.connected) statusText = panesText(`panes.res.state.${entry.state === 'connecting' ? 'connecting' : entry.state === 'idle' ? 'idle' : 'disconnected'}`);
    else if (!result) statusText = sample?.failed ? readFailedText(sample) : panesText('panes.res.reading');
    setText(view.status, statusText);
    show(view.status, statusText !== '');
    const memoryPct = result && view.connected ? memoryPercent(result) : null;
    setText(view.memory, memoryPct === null ? '' : `${panesText('panes.res.memory')} ${percentText(memoryPct)}`);
    show(view.memory, memoryPct !== null);
    setLevel(view.memory, levelOf(memoryPct));
    const gpuText = result && view.connected ? gpuLine(result) : '';
    setText(view.gpu, gpuText);
    show(view.gpu, gpuText !== '');
    setLevel(view.gpu, levelOf(result && view.connected ? primaryGpu(result)?.busyPercent ?? null : null));
    const off = !view.connected;
    if (view.el.classList.contains('is-off') !== off) view.el.classList.toggle('is-off', off);
    const stale = Boolean(sample?.failed && result);
    if (view.el.classList.contains('is-stale') !== stale) view.el.classList.toggle('is-stale', stale);
    if (!view.plain) {
      setAttr(view.el, 'aria-pressed', String(selected));
      setAttr(view.el, 'aria-disabled', String(off));
    }
  }

  function renderHosts(): void {
    const entries = hostEntries();
    const selected = selectedHost();
    // Render a single computer as plain text since there is no selection to make.
    const plain = entries.length === 1;
    const wanted = new Set(entries.map(entry => entry.targetId));
    for (const [id, view] of hostViews) {
      if (wanted.has(id) && view.plain === plain) continue;
      view.el.remove();
      hostViews.delete(id);
    }
    entries.forEach((entry, index) => {
      let view = hostViews.get(entry.targetId);
      if (!view) {
        view = makeHost(entry, plain);
        hostViews.set(entry.targetId, view);
      }
      renderHost(view, entry, entry.targetId === selected);
      if (hostList.children[index] !== view.el) hostList.insertBefore(view.el, hostList.children[index] ?? null);
    });
  }

  // Resource rows
  function usedCores(result: SystemResourcesResult): string {
    if (result.cpuPercent === null || result.cpuCores <= 0) return '';
    return panesText('panes.res.cpuCores', { used: ((result.cpuPercent / 100) * result.cpuCores).toFixed(1), total: String(result.cpuCores) });
  }

  function meterSpecs(result: SystemResourcesResult): MeterSpec[] {
    const specs: MeterSpec[] = [
      { label: panesText('panes.res.cpu'), percent: result.cpuPercent, amount: usedCores(result) },
      { label: panesText('panes.res.memory'), percent: memoryPercent(result), amount: panesText('panes.res.usedOfTotal', { used: gbText(result.memoryUsed), total: gbText(result.memoryTotal) }) },
    ];
    if (result.gpuKnown) {
      for (const gpu of result.gpus) {
        specs.push({ label: result.gpus.length > 1 ? `${panesText('panes.res.gpu')} · ${gpu.name}` : panesText('panes.res.gpu'), percent: gpu.busyPercent, amount: result.gpus.length > 1 ? '' : gpu.name });
        // Describe unified GPU memory below memory and omit its VRAM row. Keep rows for other GPUs even when VRAM is unknown, labeling it accordingly.
        if (!gpu.unified) {
          const known = gpu.memoryUsed !== null && gpu.memoryTotal !== null && gpu.memoryTotal > 0;
          specs.push({ label: panesText('panes.res.vram'), percent: known ? usedPercent(gpu.memoryUsed!, gpu.memoryTotal!) : null, amount: known ? panesText('panes.res.usedOfTotal', { used: gbText(gpu.memoryUsed!), total: gbText(gpu.memoryTotal!) }) : panesText('panes.res.unknown') });
        }
      }
    } else {
      specs.push({ label: panesText('panes.res.gpu'), percent: null, amount: panesText('panes.res.unknown') });
    }
    const disks = result.disks?.length ? result.disks : result.diskFree !== null && result.diskTotal !== null ? [{ name: panesText('panes.res.disk'), free: result.diskFree, total: result.diskTotal }] : [];
    disks.forEach((disk, index) => specs.push({
      label: disk.name,
      percent: usedPercent(disk.total - disk.free, disk.total),
      amount: panesText('panes.res.usedOfTotal', { used: gbText(disk.total - disk.free), total: gbText(disk.total) }),
      first: index === 0,
    }));
    return specs;
  }

  function renderMeters(result: SystemResourcesResult): void {
    const specs = meterSpecs(result);
    while (meterViews.length < specs.length) {
      const view = makeMeter();
      meters.append(view.el);
      meterViews.push(view);
    }
    while (meterViews.length > specs.length) meterViews.pop()?.el.remove();
    specs.forEach((spec, index) => {
      const view = meterViews[index];
      const level = levelOf(spec.percent);
      setText(view.label, spec.label);
      setAttr(view.label, 'title', spec.label);
      setText(view.value, percentText(spec.percent));
      setLevel(view.value, level);
      setBar(view.bar, view.fill, spec.percent ?? 0, level);
      setText(view.amount, spec.amount);
      const first = Boolean(spec.first);
      if (view.el.classList.contains('is-group-start') !== first) view.el.classList.toggle('is-group-start', first);
    });
    // Show memory pressure and unified GPU memory in a line below the row.
    const parts: string[] = [];
    if (result.memoryPressure) parts.push(panesText('panes.res.pressureLabel', { level: panesText(`panes.res.pressure.${result.memoryPressure}`) }));
    const unified = primaryGpu(result);
    if (unified?.unified && unified.memoryUsed !== null) parts.push(panesText('panes.res.gpuIncluded', { size: gbText(unified.memoryUsed) }));
    setText(meterNote, parts.join(' · '));
    show(meterNote, parts.length > 0);
    setLevel(meterNote, result.memoryPressure === 'critical' ? 'danger' : result.memoryPressure === 'warn' ? 'warn' : 'ok');
  }

  // Table
  function rowTitle(row: ResourceRow): string {
    if (row.kind === 'app') return panesText('panes.res.app');
    if (row.kind === 'session') return row.title || panesText('panes.run.untitled');
    if (row.kind === 'delegation') return row.title || panesText('panes.res.delegation');
    return row.title;
  }

  /** Local model names appearing on multiple rows this render. */
  let sharedModelNames = new Set<string>();
  const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };

  function rowSub(row: ResourceRow): string {
    const parts: string[] = [];
    if (row.kind === 'external') parts.push(panesText('panes.res.external'));
    if (row.kind === 'local-model') {
      const fit = modelFit(row);
      if (fit?.kind === 'full') parts.push(panesText('panes.res.modelFull'));
      else if (fit) parts.push(panesText('panes.res.modelPart', { pct: fit.percent }));
      // Disambiguate identically named models on different servers by host:port.
      if (sharedModelNames.has(row.title) && row.baseUrl) parts.push(hostOf(row.baseUrl));
    }
    if ((row.kind === 'session' || row.kind === 'delegation' || row.kind === 'local-model') && row.processCount > 0) parts.push(panesText('panes.res.procs', { n: row.processCount }));
    return parts.join(' · ');
  }

  function makeRow(key: string, row: ResourceRow): RowView {
    const el = node('div', 'status-res-row');
    el.setAttribute('role', 'row');
    el.dataset.key = key;
    const nameCell = node('div', 'status-res-name');
    nameCell.setAttribute('role', 'cell');
    const rowTitleEl = node('span', 'status-res-title');
    const sub = node('span', 'status-res-sub');
    nameCell.append(rowTitleEl, sub);
    const a = node('span', 'status-res-num');
    const b = node('span', 'status-res-num');
    a.setAttribute('role', 'cell');
    b.setAttribute('role', 'cell');
    const actions = node('span', 'status-res-actions');
    actions.setAttribute('role', 'cell');
    const withOpen = row.kind === 'session' || row.kind === 'delegation';
    const open = withOpen ? makeButton('open') : null;
    const stop = withOpen ? makeButton('stop') : null;
    const unload = row.kind === 'local-model' ? makeButton('unload') : null;
    for (const button of [open, stop, unload]) if (button) actions.append(button);
    el.append(nameCell, a, b, actions);
    return { el, title: rowTitleEl, sub, a, b, open, stop, unload };
  }

  const canOpenHere = (): boolean => selectedHost() === hereHostId();

  function renderRow(view: RowView, row: ResourceRow, columns: 'cpu' | 'gpu'): void {
    setText(view.title, rowTitle(row));
    const sub = rowSub(row);
    setText(view.sub, sub);
    show(view.sub, sub !== '');
    if (columns === 'cpu') {
      setText(view.a, plainPercent(row.cpuPercent));
      setText(view.b, row.memory === null ? '-' : gbText(row.memory));
    } else {
      setText(view.a, plainPercent(row.gpuPercent));
      setText(view.b, row.gpuMemory === null ? '-' : gbText(row.gpuMemory));
    }
    if (view.open) {
      setText(view.open, panesText('panes.res.open'));
      show(view.open, canOpenHere() && Boolean(row.sessionId));
    }
    if (view.stop) {
      setText(view.stop, panesText('panes.res.stop'));
      show(view.stop, row.running === true && canChange(selectedHost()));
    }
    if (view.unload) {
      setText(view.unload, panesText('panes.res.unload'));
      show(view.unload, canChange(selectedHost()));
    }
  }

  function renderTable(result: SystemResourcesResult): void {
    // While details are undefined show a loading line in place of an empty table.
    const allRows: readonly ResourceRow[] = result.rows ?? [];
    // Collapse external programs into a summary. Expand to EXTERNAL_SHOWN rows by descending GPU usage and summarize the remainder by count.
    const outside = allRows.filter(row => row.kind === 'external');
    const rows: readonly ResourceRow[] = [...allRows.filter(row => row.kind !== 'external'), ...(externalOpen ? [...outside].sort((a, b) => (b.gpuMemory ?? -1) - (a.gpuMemory ?? -1) || a.title.localeCompare(b.title)).slice(0, EXTERNAL_SHOWN) : [])];
    const hasOutside = outside.length > 0;
    const hasGpu = allRows.some(row => row.gpuPercent !== null || row.gpuMemory !== null);
    // Default to memory on unified systems because model VRAM shares system memory.
    const unified = primaryGpu(result)?.unified === true;
    const columns: 'cpu' | 'gpu' = !hasGpu ? 'cpu' : tableView === 'auto' ? (unified ? 'cpu' : 'gpu') : tableView;
    show(seg, hasGpu);
    setText(segCpu, panesText('panes.res.viewCpuMem'));
    setText(segGpu, panesText('panes.res.viewGpuVram'));
    setAttr(seg, 'aria-label', panesText('panes.res.viewAria'));
    for (const [button, active] of [[segCpu, columns === 'cpu'], [segGpu, columns === 'gpu']] as const) {
      setAttr(button, 'aria-pressed', String(active));
      if (button.classList.contains('active') !== active) button.classList.toggle('active', active);
    }
    setText(headName, panesText('panes.res.colName'));
    setText(headA, columns === 'cpu' ? panesText('panes.res.cpu') : panesText('panes.res.gpu'));
    setText(headB, columns === 'cpu' ? panesText('panes.res.memory') : panesText('panes.res.vram'));

    const keys = rowKeys(rows);
    const wanted = new Set(keys);
    const modelNames = rows.flatMap(row => row.kind === 'local-model' ? [row.title] : []);
    sharedModelNames = new Set(modelNames.filter((name, index) => modelNames.indexOf(name) !== index));
    // Close menus belonging to disappearing rows. Reuse elements on value-only updates to preserve focus and open menus.
    for (const [key, view] of rowViews) {
      if (wanted.has(key)) continue;
      closeContextMenuIn(view.el);
      view.el.remove();
      rowViews.delete(key);
      rowData.delete(key);
    }
    // Order chats, delegations, apps and local models before external summary, expanded rows and overflow count. Keep unchanged nodes in place for stable layout.
    const order: HTMLElement[] = [];
    let extAt = -1;
    rows.forEach((row, index) => {
      const key = keys[index];
      let view = rowViews.get(key);
      if (!view) {
        view = makeRow(key, row);
        rowViews.set(key, view);
      }
      rowData.set(key, row);
      renderRow(view, row, columns);
      if (row.kind === 'external' && extAt < 0) { extAt = order.length; order.push(extRow); }
      order.push(view.el);
    });
    if (hasOutside) {
      if (extAt < 0) order.push(extRow);
      const sum = (pick: (row: ResourceRow) => number | null): number | null => outside.reduce<number | null>((total, row) => { const value = pick(row); return value === null ? total : (total ?? 0) + value; }, null);
      setText(extTitle, panesText('panes.res.extSummary', { n: outside.length }));
            const memSum = sum(columns === 'cpu' ? row => row.memory : row => row.gpuMemory);
      setText(extA, columns === 'cpu' ? plainPercent(sum(row => row.cpuPercent)) : '-');
      setText(extB, memSum === null ? '-' : gbText(memSum));
      setText(extToggle, panesText(externalOpen ? 'panes.res.extHide' : 'panes.res.extShow'));
      setAttr(extRow, 'aria-expanded', String(externalOpen));
      const more = externalOpen ? outside.length - EXTERNAL_SHOWN : 0;
      setText(extMore, more > 0 ? panesText('panes.res.extMore', { n: more }) : '');
      if (more > 0) order.push(extMore);
    }
    for (const el of [extRow, extMore]) if (!order.includes(el) && el.parentElement) el.remove();
    order.forEach((el, index) => { if (rowsEl.children[index] !== el) rowsEl.insertBefore(el, rowsEl.children[index] ?? null); });
    while (rowsEl.children.length > order.length) rowsEl.lastElementChild?.remove();
    // If detail loading failed, show only the error above and suppress loading and empty-row messages.
    const failed = sampleOf(selectedHost())?.failed === true;
    setText(empty, allRows.length || failed ? '' : panesText(result.rows === undefined ? 'panes.res.readingDetail' : 'panes.res.noRows'));
    show(empty, allRows.length === 0 && !failed);
    show(table, allRows.length > 0);
  }

  function renderFoot(result: SystemResourcesResult, hostId: string): void {
    const left = result.leftovers;
    const count = left?.count ?? 0;
    setText(leftover, count > 0 && left ? panesText('panes.res.leftover', { n: count, size: gbText(left.memory) }) : '');
    show(leftover, count > 0);
    setText(cleanup, panesText('panes.res.cleanup'));
    show(cleanup, count > 0 && canChange(hostId));
    const text = note && note.host === hostId ? note.text : '';
    setText(cleaned, text);
    show(cleaned, text !== '');
    show(foot, count > 0 || text !== '');
  }

  function stateOf(entry: ComputerEntry | undefined, sample: Sample | undefined): string {
    if (entry && entry.state !== 'connected') return panesText(`panes.res.state.${entry.state === 'connecting' ? 'connecting' : entry.state === 'idle' ? 'idle' : 'disconnected'}`);
    return sample?.failed ? readFailedText(sample) : panesText('panes.res.reading');
  }

  function renderDetail(): void {
    const hostId = selectedHost();
    const entry = hostEntries().find(item => item.targetId === hostId);
    const sample = sampleOf(hostId);
    const result = sample?.result ?? null;
    const label = computerLabel(entry) || computerLabel(undefined);
    setText(detailHead, panesText('panes.res.detailAria', { name: label }));
    setAttr(detail, 'aria-label', panesText('panes.res.detailAria', { name: label }));
    // For disconnected computers show only the disconnect message, hiding stale values, table, stop and cleanup buttons.
    const connected = !entry || entry.state === 'connected';
    const noteText = !connected || !result ? stateOf(entry, sample) : sample?.failed ? panesText('panes.res.stale') : !canChange(hostId) ? panesText('panes.res.viewOnly') : '';
    setText(detailNote, noteText);
    show(detailNote, noteText !== '');
    show(body, connected && result !== null);
    if (!connected || !result) return;
    renderMeters(result);
    renderTable(result);
    renderFoot(result, hostId);
  }

  function render(): void {
    setText(title, panesText('panes.res.title'));
    renderHosts();
    renderDetail();
  }

  // Actions
  async function runAction(hostId: string, request: ActionRequest, button: HTMLButtonElement | null): Promise<unknown> {
    const token = `${hostId}|${request.kind}|${button?.closest<HTMLElement>('.status-res-row')?.dataset.key ?? ''}`;
    if (busy.has(token)) return undefined;
    busy.add(token);
    if (button) button.disabled = true;
    try {
      return await requestOn(hostId, request);
    } catch (reason) {
      // Select remote error messages by code without displaying raw codes or response text.
      // Timed-out changes may already have completed remotely. Report an unknown outcome and immediately refresh via pokeResources in finally.
      // Show read-only guidance on refused changes. Polling sets canChange false to hide actions until reassessed on the next read.
      const code = reason instanceof ResourceRequestError ? reason.code : '';
      const text = code === 'timeout' ? panesText('panes.res.err.unknownResult') : code === 'refused' ? panesText('panes.res.viewOnly') : requestErrorText(reason);
      toast(text ?? (messageOf(reason) || panesText('panes.res.actionFailed')), 6000);
      return undefined;
    } finally {
      busy.delete(token);
      if (button) button.disabled = false;
      pokeResources();
    }
  }

  function openRow(row: ResourceRow): void {
    if (!row.sessionId) return;
    deps.close();
    revealSession(row.sessionId);
  }

  function stopRequest(row: ResourceRow): ActionRequest | null {
    if (row.kind === 'session' && row.sessionId) return { kind: 'stop', sessionId: row.sessionId };
    if (row.kind === 'delegation' && row.sessionId && row.delegationId) return { kind: 'stop-delegation', sessionId: row.sessionId, delegationId: row.delegationId };
    return null;
  }

  function unloadRequest(row: ResourceRow): ActionRequest | null {
    if (row.kind !== 'local-model' || !row.provider) return null;
    return row.baseUrl ? { kind: 'local-model-unload', provider: row.provider, model: row.title, baseUrl: row.baseUrl } : { kind: 'local-model-unload', provider: row.provider, model: row.title };
  }

  async function runCleanup(button: HTMLButtonElement): Promise<void> {
    const hostId = selectedHost();
    const value = await runAction(hostId, { kind: 'system-resources-cleanup' }, button);
    const result = cleanupResultOf(value);
    if (!result) return;
    note = { host: hostId, text: result.skipped > 0 ? panesText('panes.res.cleanedSkipped', { n: result.stopped, skipped: result.skipped }) : panesText('panes.res.cleaned', { n: result.stopped }) };
    render();
  }

  async function runUnload(hostId: string, request: ActionRequest, button: HTMLButtonElement | null): Promise<void> {
    const value = await runAction(hostId, request, button);
    if (typeof value === 'object' && value !== null && (value as { ok?: unknown }).ok === false) toast(panesText('panes.res.actionFailed'), 6000);
  }

  root.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('button[data-act]');
    if (!button || !root.contains(button) || button.disabled) return;
    const act = button.dataset.act;
    if (act === 'host') {
      const id = button.dataset.host ?? '';
      if (hostViews.get(id)?.connected) selectHost(id);
      return;
    }
    if (act === 'view-cpu' || act === 'view-gpu') {
      tableView = act === 'view-cpu' ? 'cpu' : 'gpu';
      render();
      return;
    }
    if (act === 'toggle-external') { externalOpen = !externalOpen; render(); return; }
    if (act === 'cleanup') { void runCleanup(button); return; }
    const key = button.closest<HTMLElement>('.status-res-row')?.dataset.key;
    const row = key ? rowData.get(key) : undefined;
    if (!row) return;
    const hostId = selectedHost();
    if (act === 'open') openRow(row);
    else if (act === 'stop') {
      const request = stopRequest(row);
      if (request) void runAction(hostId, request, button);
    } else if (act === 'unload') {
      const request = unloadRequest(row);
      if (request) void runUnload(hostId, request, button);
    }
  });

  // Right-click or Shift+F10 offers only existing row actions (open, stop, unload). Read cached row values synchronously.
  function rowMenu(target: Element): MenuGroup[] | null {
    const key = target.closest<HTMLElement>('.status-res-row')?.dataset.key;
    const row = key ? rowData.get(key) : undefined;
    if (!row) return null;
    const hostId = selectedHost();
    // Never offer actions on stale rows from disconnected computers.
    const entry = hostEntries().find(item => item.targetId === hostId);
    if (entry && entry.state !== 'connected') return null;
    const items: MenuItem[] = [];
    if ((row.kind === 'session' || row.kind === 'delegation') && row.sessionId && canOpenHere()) items.push({ label: panesText('panes.res.open'), run: () => openRow(row) });
    const changeable = canChange(hostId);
    const stop = row.running === true && changeable ? stopRequest(row) : null;
    if (stop) items.push({ label: panesText('panes.res.stop'), run: () => { void runAction(hostId, stop, null); } });
    const unload = changeable ? unloadRequest(row) : null;
    if (unload) items.push({ label: panesText('panes.res.unload'), run: () => { void runUnload(hostId, unload, null); } });
    return items.length ? [items] : null;
  }
  const unregisterMenu = registerContextMenu({ selector: '.status-res-row[data-key]', longPress: true, build: rowMenu });

  const offChange = onResourcesChange(render);
  // Redraw buttons and guidance when remote window permissions change. Release this subscription on disposal too.
  const offInputOpen = onInputOpenChange(() => render());
  render();

  return {
    dispose(): void {
      offChange();
      offInputOpen();
      unregisterMenu();
      closeContextMenuIn(root);
      busy.clear();
      hostViews.clear();
      rowViews.clear();
      rowData.clear();
    },
  };
}
