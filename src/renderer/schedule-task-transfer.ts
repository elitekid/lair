// Task panel monitoring controls for importing and exporting script tasks, copying webhook URLs and completing fields awaiting human input.
// Use only existing window.lair.request calls (task-import, task-export, task-webhook-info, task-state-get and task-wait-answer).
// schedule-list.ts and schedule-panel.ts import this module. Avoid reverse imports to prevent cycles.
import type { ScheduleView } from '../shared/schedules.js';
import type { TaskExportBundle, TaskImportResult, TaskNeed, TaskStateView, TaskWebhookInfo } from '../shared/task-actions.js';
import type { MenuItem } from './context-menu.js';
import { toast } from './modals.js';
import { app, refreshAllAndWait, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { inputOpen } from './view-only.js';
import { t } from '../shared/i18n/work-panels.js';
import { wireLocal } from '../shared/i18n/wire.js';

/** Localize field names and preserve script-provided text without keys. */
const needLabel = (need: TaskNeed): string => wireLocal(need.labelI18n, need.label || need.name);

type Request = Parameters<typeof window.lair.request>[0];
const ask = <T>(request: unknown): Promise<T> => window.lair.request(request as Request) as unknown as Promise<T>;

// Import

/** Check JSON export shape only (format marker, version and task array). Backend validates contents. */
function bundleOf(raw: unknown): TaskExportBundle | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Partial<TaskExportBundle>;
  return value.format === 'lair-task-export' && value.version === 1 && Array.isArray(value.tasks) ? value as TaskExportBundle : null;
}

let importing = false;

/** Disable import while importing, disconnected or view-only. */
export function importBlocked(): boolean { return importing || app.backendUnavailable || !inputOpen(); }

/** Pick a file with a disposable input, parse JSON, call task-import and show results in the notification bar. */
export function importTasks(): void {
  if (importing || app.backendUnavailable || !inputOpen()) return;
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = '.json,application/json';
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    if (file) void importFile(file);
  }, { once: true });
  picker.click();
}

async function importFile(file: File): Promise<void> {
  let bundle: TaskExportBundle | null = null;
  try { bundle = bundleOf(JSON.parse(await file.text())); } catch { bundle = null; }
  if (!bundle) { toast(t('workPanels.schedule.transfer.badFile'), 6000); return; }
  importing = true;
  try {
    const result = await ask<TaskImportResult>({ kind: 'task-import', bundle });
    const created = Array.isArray(result?.created) ? result.created : [];
    const names = [...new Set(created.flatMap(item => (item.needs ?? []).map(needLabel)))];
    const lines = [t('workPanels.schedule.transfer.imported', { count: created.length })];
    if (names.length) lines.push(t('workPanels.schedule.transfer.needs', { names: names.join(', ') }));
    toast(lines.join(' '), names.length ? 8000 : 4000);
    try { await refreshAllAndWait(); } catch { /* Next refresh reconciles state. */ }
  } catch (reason) {
    toast(t('workPanels.schedule.transfer.importFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    importing = false;
    scheduleRender();
  }
}

// Export and webhook URL

/** Derive filename from task name, removing path and control characters and truncating. Fall back to task. */
function fileNameOf(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = Array.from(name.replace(/[\u0000-\u001f\u007f\u2028\u2029<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, ''))
    .slice(0, 60).join('').trim();
  return `${base || 'task'}.json`;
}

async function exportTask(id: string, name: string): Promise<void> {
  try {
    const bundle = await ask<TaskExportBundle>({ kind: 'task-export', ids: [id] });
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = fileNameOf(name);
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    // Release URL after download takes hold.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (reason) {
    toast(t('workPanels.schedule.transfer.exportFailed', { reason: messageOf(reason) }), 6000);
  }
}

async function copyWebhook(id: string): Promise<void> {
  try {
    const info = await ask<TaskWebhookInfo>({ kind: 'task-webhook-info', id });
    if (!info?.url) throw new Error('');
    await navigator.clipboard.writeText(info.url);
    toast(t('workPanels.schedule.transfer.webhookCopied'), 3000);
  } catch (reason) {
    toast(t('workPanels.schedule.transfer.webhookFailed', { reason: messageOf(reason) }), 6000);
  }
}

/** Build lightweight script task menu items synchronously. Request only on click. Return an empty list for other tasks. */
export function taskTransferItems(schedule: ScheduleView, lockedWhy: string | undefined): MenuItem[] {
  if (!schedule.script) return [];
  const { id } = schedule;
  const name = schedule.name;
  const items: MenuItem[] = [{ label: t('workPanels.schedule.transfer.export'), icon: 'download-simple', disabled: app.backendUnavailable ? lockedWhy : undefined,
    run: () => { void exportTask(id, name); } }];
  if (schedule.script.on === 'webhook') {
    items.push({ label: t('workPanels.schedule.transfer.copyWebhook'), icon: 'copy', disabled: app.backendUnavailable ? lockedWhy : undefined,
      run: () => { void copyWebhook(id); } });
  }
  return items;
}

// Complete fields awaiting human input

/** Pending event and requested fields. */
export interface TaskWait { eventId: string; needs: TaskNeed[] }

interface Probe {
  /** Row state triggering this query (last run time and pause status). Skip repeats while unchanged. */
  key: string;
  loading: boolean;
  wait: TaskWait | null;
}

/** Last query by task ID. Repeat task-state-get once only on row state changes. */
const probes = new Map<string, Probe>();
/** Map task ID | event ID to field names and entered text, preserving input across row rebuilds. */
const drafts = new Map<string, Map<string, string>>();
/** Task ID | event ID currently submitting. */
const sending = new Set<string>();

const waitKey = (id: string, eventId: string) => `${id}|${eventId}`;

/**
 * Visible script task wait details. Lists lack wait indicators, so call task-state-get once per row state (ID, last run and pause status)
 * and redraw on response. Avoid per-render requests. Return null for other tasks.
 */
export function taskWaitOf(schedule: ScheduleView): TaskWait | null {
  if (!schedule.script) return null;
  const key = `${schedule.localState?.lastAt ?? ''}|${schedule.paused ? 1 : 0}|${schedule.done ? 1 : 0}`;
  const known = probes.get(schedule.id);
  if (known && (known.key === key || known.loading)) return known.wait;
  if (app.backendUnavailable) return known?.wait ?? null;
  const probe: Probe = { key, loading: true, wait: known?.wait ?? null };
  probes.set(schedule.id, probe);
  const { id } = schedule;
  void ask<TaskStateView>({ kind: 'task-state-get', id }).then(view => {
    const event = view?.event;
    const next = event && event.state === 'waiting' && Array.isArray(event.needs) && event.needs.length ? { eventId: event.id, needs: event.needs } : null;
    const before = probe.wait;
    probe.wait = next;
    // Discard previous input when the event changes.
    if (before && before.eventId !== next?.eventId) drafts.delete(waitKey(id, before.eventId));
    if (JSON.stringify(before) !== JSON.stringify(next)) scheduleRender();
  }, () => { /* Retry failed reads on row state change. */ }).finally(() => {
    probe.loading = false;
    // Read once more next render if row state changed during the read.
    if (probes.get(id) === probe && probe.key !== key) scheduleRender();
  });
  return probe.wait;
}

/** Discard queries and input for removed tasks. Call once per list render with visible IDs. */
export function pruneTaskWaits(keep: ReadonlySet<string>): void {
  for (const id of probes.keys()) if (!keep.has(id)) probes.delete(id);
  for (const key of drafts.keys()) if (!keep.has(key.slice(0, key.indexOf('|')))) drafts.delete(key);
}

async function answer(id: string, wait: TaskWait, form: HTMLElement): Promise<void> {
  const key = waitKey(id, wait.eventId);
  const draft = drafts.get(key);
  const values: Record<string, string> = {};
  for (const need of wait.needs) {
    const value = draft?.get(need.name)?.trim() ?? '';
    if (!value) return;
    values[need.name] = value;
  }
  if (sending.has(key) || app.backendUnavailable || !inputOpen()) return;
  sending.add(key);
  paintSend(form, id, wait);
  try {
    await ask<{ id: string; eventId?: string }>({ kind: 'task-wait-answer', id, eventId: wait.eventId, values });
    drafts.delete(key);
    form.querySelectorAll<HTMLInputElement>('input').forEach(input => { input.value = ''; });
    toast(t('workPanels.schedule.wait.sent'), 3000);
    // Reread wait state next render since the same event runs again.
    const probe = probes.get(id);
    if (probe) probe.key = '';
    try { await refreshAllAndWait(); } catch { /* Next refresh reconciles state. */ }
  } catch (reason) {
    toast(t('workPanels.schedule.wait.failed', { reason: messageOf(reason) }), 6000);
  } finally {
    sending.delete(key);
    paintSend(form, id, wait);
    scheduleRender();
  }
}

/** Disable submission for any empty field or pending submission. */
function paintSend(form: HTMLElement, id: string, wait: TaskWait): void {
  const button = form.querySelector<HTMLButtonElement>('[data-act="wait-send"]');
  if (!button) return;
  const key = waitKey(id, wait.eventId);
  const draft = drafts.get(key);
  const filled = wait.needs.every(need => Boolean(draft?.get(need.name)?.trim()));
  button.disabled = !filled || sending.has(key) || app.backendUnavailable;
}

/** Below the waiting row show one single-line input per requested field and a button to fill and rerun. */
export function taskWaitForm(id: string, wait: TaskWait, locked: boolean): HTMLElement {
  const form = node('div', 'cron-mgmt-status cron-wait-fill');
  form.dataset.event = wait.eventId;
  form.append(node('div', '', t('workPanels.schedule.wait.title')));
  const key = waitKey(id, wait.eventId);
  for (const need of wait.needs) {
    const label = node('label', 'cron-preview-session-wrap');
    const input = node('input', 'cron-preview-session');
    input.type = 'text';
    input.value = drafts.get(key)?.get(need.name) ?? '';
    input.disabled = locked;
    input.setAttribute('aria-label', needLabel(need));
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('keydown', event => event.stopPropagation());
    input.addEventListener('input', () => {
      let draft = drafts.get(key);
      if (!draft) { draft = new Map(); drafts.set(key, draft); }
      draft.set(need.name, input.value);
      paintSend(form, id, wait);
    });
    label.append(node('span', 'cron-preview-label', needLabel(need)), input);
    form.append(label);
  }
  const send = node('button', 'cron-card-btn', t('workPanels.schedule.wait.send'));
  send.type = 'button';
  send.dataset.act = 'wait-send';
  send.addEventListener('click', event => { event.stopPropagation(); if (!locked) void answer(id, wait, form); });
  form.append(send);
  paintSend(form, id, wait);
  if (locked) send.disabled = true;
  return form;
}
