// Schedule list and details.
// Creation and editing forms live in schedule-panel.ts.
import type { EngineId, ScheduleEventInfo, ScheduleGithubError, ScheduleGithubEvent, ScheduleRepeat, ScheduleRun, ScheduleSkipReason, ScheduleView } from '../shared/contracts.js';
import { engineDisplayName, engineIdOf } from './engine-label.js';
import { summaryIndex } from './sub-sessions.js';
import { wire, wireLocal } from '../shared/i18n/wire.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { icon } from './icon-render.js';
import { confirmDialog, toast } from './modals.js';
import { app, noFolderChatAt, refreshAllAndWait, scheduleRender } from './state.js';
import { remoteWindow } from './remote-secrets.js';
import { inputBlockReason, inputOpen } from './view-only.js';
import { closeContextMenuIn, openContextMenuFor, type MenuGroup, type MenuItem } from './context-menu.js';
import { panelBack, panelNav, panelRow, panelState, syncRows, type PanelNav, type SyncItem } from './panel-kit.js';
import { escapeHtml, messageOf, node } from './util.js';
import { commandCard } from './schedule-command-card.js';
import { localLogView, localResultText, localSummaryParts, paintLocalSummary, rereadLocalLog, resetLocalLog, type LocalPart } from './schedule-local-log.js';
import { scheduleFailureUnseen, scheduleRunEvent } from '../logic/schedule-details.js';
import type { TaskStateDetail } from '../shared/task-actions.js';
import { pruneTaskWaits, taskTransferItems, taskWaitForm, taskWaitOf, type TaskWait } from './schedule-task-transfer.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t } from '../shared/i18n/work-panels.js';
import { t as contextText } from '../shared/i18n/context-menu.js';
import { t as listsText } from '../shared/i18n/context-menu-lists.js';

export const repeatLabel = (kind: ScheduleRepeat['kind']) => t(`workPanels.schedule.repeat.${kind}`);
export const githubEventLabel = (event: ScheduleGithubEvent) => t(`workPanels.schedule.ghEvent.${event}`);
const githubErrorText = (code: ScheduleGithubError) => t(`workPanels.schedule.ghError.${code}`);
export const dayName = (day: number) => t(`workPanels.schedule.day.${(day >= 0 && day <= 6 ? day : 0) as 0 | 1 | 2 | 3 | 4 | 5 | 6}`);
const triggerLabel = (trigger: ScheduleRun['trigger']) => t(`workPanels.schedule.trigger.${trigger}`);
const phaseLabel = (phase: ScheduleRun['phase']) => t(`workPanels.schedule.phase.${phase}`);
const skipText = (trigger: ScheduleRun['trigger'], reason: ScheduleSkipReason) =>
  reason === 'changed' && trigger !== 'event' ? t('workPanels.schedule.precheck.changed') : t(`workPanels.schedule.skip.${reason}`);

/** List filters persist across panel reopening. */
type ScheduleFilter = 'all' | 'on' | 'off' | 'fail';

/** Viewed schedule ID or list if absent. */
let detailId = '';
/** Previously displayed detail ID for detecting return to list. */
let shownDetail = '';
let detailSig = '';
/** Scroll before details or forms obscure the list in narrow panes. */
let listScroll = 0;
let query = '';
let filter: ScheduleFilter = 'all';
export const busyIds = new Set<string>();
const seenSent = new Map<string, number>();
/** Retry time after failed read acknowledgments to prevent immediate rerender loops. */
const seenRetryAt = new Map<string, number>();
/** The panel injects form opening, chat navigation, model names and form visibility to avoid circular imports. */
export interface ScheduleListDeps {
  edit(schedule: ScheduleView): void;
  goTo(target: { sessionId: string; kind: 'result'; turnId?: string }): void;
  modelLabel(engine: EngineId, model: string): string;
  /** Is the form visible? */
  formOpen(): boolean;
  /** Hide only the form and keep the draft. */
  hideForm(): void;
  /** Open a new schedule form. */
  create(): void;
}
let deps: ScheduleListDeps;

export function setScheduleListDeps(next: ScheduleListDeps): void { deps = next; }

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Cache formatters by type, language and zone. Retry without a zone if invalid. */
function zoneFormat(kind: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const zone = app.snapshot?.scheduleZone;
  const key = `${kind}|${uiLocale()}|${zone ?? ''}`;
  let format = formatters.get(key);
  if (!format) {
    try { format = new Intl.DateTimeFormat(uiLocale(), zone ? { ...options, timeZone: zone } : options); }
    catch { format = new Intl.DateTimeFormat(uiLocale(), options); }
    formatters.set(key, format);
  }
  return format;
}

/** Display ISO nextAt and history at in the backend's Snapshot.scheduleZone regardless of browser zone. */
export function whenText(iso: string | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '—';
  return zoneFormat('when', { month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(date);
}

function repeatText(repeat: ScheduleRepeat): string {
  switch (repeat.kind) {
    case 'once': return `${repeatLabel('once')} · ${repeat.at.replace('T', ' ')}`;
    case 'hourly': return t(`workPanels.schedule.repeatText.hourly`, { minute: repeat.minute });
    case 'daily': return t(`workPanels.schedule.repeatText.daily`, { time: repeat.time });
    case 'weekdays': return t(`workPanels.schedule.repeatText.weekdays`, { time: repeat.time });
    case 'weekly': return t(`workPanels.schedule.repeatText.weekly`, { day: dayName(repeat.day), time: repeat.time });
    case 'github': return ['GitHub', githubEventLabel(repeat.event),
      repeat.event === 'issue-labeled' ? (repeat.labels ?? []).join(', ') : repeat.event === 'pr-opened' || repeat.event === 'checks-failed' ? repeat.branch || '' : '']
      .filter(Boolean).join(' · ');
    case 'every': return t('workPanels.schedule.repeatText.every', { n: repeat.seconds });
  }
}

/** For triggered script tasks show trigger type instead of interval. Return undefined without a trigger. */
export function triggerText(schedule: ScheduleView): string | undefined {
  switch (schedule.script?.on) {
    case 'delegation': return t('workPanels.schedule.trigger.delegation');
    case 'task': return t('workPanels.schedule.trigger.task');
    case 'webhook': return t('workPanels.schedule.trigger.webhook');
    case 'connector': return t('workPanels.schedule.trigger.connector');
    default: return undefined;
  }
}

/** Show HH:MM in scheduleZone following whenText rules. */
function clockText(iso: string | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '—';
  return zoneFormat('clock', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

/** Short month/day and hour:minute for list summaries in scheduleZone. */
function shortWhen(iso: string | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '—';
  return zoneFormat('short', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

/** One-line end condition or empty if absent. */
function stopSummary(schedule: ScheduleView): string {
  const stop = schedule.stop;
  if (!stop) return '';
  const parts: string[] = [];
  if (stop.maxRuns) parts.push(t('workPanels.schedule.stop.sumCount', { max: stop.maxRuns, n: schedule.startedRuns ?? 0 }));
  if (stop.until) parts.push(t('workPanels.schedule.stop.sumUntil', { when: shortWhen(stop.until) }));
  if (stop.when) parts.push(t('workPanels.schedule.stop.sumWhen', { text: clip(stop.when, 60) }));
  return parts.join(' · ');
}

/** Consumed one-shots cannot resume. Tasks ending by condition can resume even on one-shot intervals, as can current repeats with lingering one-shot endings. */
function isResumableDone(schedule: ScheduleView): boolean {
  const reason = schedule.doneReason;
  if (!schedule.done) return false;
  if (isTask(schedule)) return reason === 'condition' || (reason === 'once' && schedule.repeat.kind !== 'once');
  return schedule.repeat.kind !== 'once' && (reason === 'count' || reason === 'until' || reason === 'condition');
}

/** Determine expiration from until and current time independently of backend wording. */
function untilPassed(schedule: ScheduleView): boolean {
  const until = schedule.stop?.until ? Date.parse(schedule.stop.until) : NaN;
  return Number.isFinite(until) && until <= Date.now();
}

function doneText(schedule: ScheduleView): string {
  switch (schedule.doneReason) {
    // Prefer actual start count so later limit edits cannot change the recorded end reason.
    case 'count': return t('workPanels.schedule.doneText.count', { n: schedule.startedRuns ?? schedule.stop?.maxRuns ?? 0 });
    case 'until': return t('workPanels.schedule.doneText.until');
    case 'condition': return schedule.doneNote ? t('workPanels.schedule.doneText.conditionNote', { note: schedule.doneNote }) : t('workPanels.schedule.doneText.condition');
    default: return '';
  }
}

/** For ended repeats show reason, end time and chat link under the row. Otherwise summarize end conditions or return null. */
function stopView(schedule: ScheduleView): RowView['stop'] {
  if (isResumableDone(schedule)) {
    return { text: [doneText(schedule), schedule.doneAt ? t('workPanels.schedule.doneText.at', { when: whenText(schedule.doneAt) }) : ''].filter(Boolean).join(' · '), run: schedule.doneRun ?? null };
  }
  const summary = schedule.done ? '' : stopSummary(schedule);
  return summary ? { text: summary, run: null } : null;
}

/** Shared row and detail end condition line. */
function stopLine(stop: NonNullable<RowView['stop']>): HTMLElement {
  const line = node('div', 'cron-mgmt-status', stop.text);
  const run = stop.run;
  if (run) {
    const button = node('button', 'cron-card-btn', t('workPanels.schedule.read.openChat'));
    button.type = 'button';
    button.addEventListener('click', event => { event.stopPropagation(); deps.goTo({ sessionId: run.sessionId, kind: 'result', turnId: run.turnId }); });
    line.append(' ', button);
  }
  return line;
}

/** Shared row and detail GitHub status line. */
function githubLine(github: NonNullable<RowView['github']>): HTMLElement {
  return node('div', `cron-mgmt-status${github.isError ? ' is-error' : ''}`, github.text);
}

const clip = (text: string, max: number) => { const chars = Array.from(text); return chars.length > max ? `${chars.slice(0, max).join('')}…` : text; };

/** Event schedule status below management row. Set isError on errors. */
function githubStatus(schedule: ScheduleView): { text: string; isError: boolean } | null {
  const state = schedule.github;
  if (schedule.repeat.kind !== 'github' || !state || schedule.done) return null;
  // While paused show only errors such as unreadable saved state.
  const errorText = state.error ? wireLocal(state.errorI18n, state.error) : '';
  if (schedule.paused) return state.error ? { text: errorText, isError: true } : null;
  const parts: string[] = [];
  if (state.repo) parts.push(state.fromFork ? t('workPanels.schedule.status.fork', { repo: state.repo }) : state.repo);
  parts.push(state.primed ? (state.checkedAt ? t('workPanels.schedule.status.watchingChecked', { time: clockText(state.checkedAt) }) : t('workPanels.schedule.status.watching')) : t('workPanels.schedule.status.preparing'));
  if (state.error) parts.push(errorText);
  if (state.partial) parts.push(t('workPanels.schedule.status.partial'));
  if (state.pending.length) parts.push(t('workPanels.schedule.status.pending', { n: state.pending.length }));
  return { text: parts.join(' · '), isError: Boolean(state.error || state.errorCode) };
}

function eventText(event: ScheduleEventInfo): string {
  return [`#${event.number} ${clip(event.title, 80)}`, event.ready ? t('workPanels.schedule.event.ready') : '', event.kind === 'issue-labeled' && event.label ? t('workPanels.schedule.event.label', { label: event.label }) : ''].filter(Boolean).join(' · ');
}

/** Group non-AI local commands and scripts running at second resolution. */
const isTask = (schedule: ScheduleView): boolean => Boolean(schedule.local || schedule.script);

/** History area for the task open in details. */
const flowView = (schedule: ScheduleView): HTMLElement => localLogView(schedule.id, schedule.localState?.lastAt ?? '', !!schedule.script);

/** Start task summaries with command or script and interval or trigger label. */
const taskHead = (schedule: ScheduleView): string =>
  `${t(schedule.script ? 'workPanels.schedule.type.script' : 'workPanels.schedule.type.local')} · ${triggerText(schedule) ?? repeatText(schedule.repeat)}`;

function dotOf(schedule: ScheduleView): 'ok' | 'error' | 'skipped' | 'off' | 'unlinked' | 'waiting' | 'queued' | 'quiet' {
  if (schedule.chat?.kind === 'none') return 'unlinked';
  if (isTask(schedule)) {
    if (schedule.script?.waiting) return 'waiting';
    // Never resubmit pending decisions while paused. Submit remaining decisions for completed one-shots.
    if (schedule.paused) return 'off';
    if (schedule.script?.judgeWait === 'chat') return 'queued';
    if (schedule.script?.judgeWait === 'limit') return 'skipped';
    if (schedule.done) return 'off';
    const result = schedule.localState?.lastResult;
    if (!result) return 'off';
    return result === 'fail' || result === 'timeout' ? 'error' : result === 'empty' ? 'quiet' : 'ok';
  }
  const last = schedule.runs[0];
  // Prioritize the pending dot because manual holds run once the target frees even on paused or ended schedules. Automatic holds cannot run while paused.
  if (schedule.deferred?.trigger === 'manual') return 'queued';
  if (schedule.paused || schedule.done) return 'off';
  if (schedule.deferred) return 'queued';
  return last ? runDot(last) : 'off';
}

function dotTitle(dot: ReturnType<typeof dotOf>, schedule: ScheduleView): string {
  if (dot === 'skipped' && schedule.script?.judgeWait === 'limit') return t('workPanels.schedule.dot.judgeLimit');
  if (dot === 'off' && schedule.done && !schedule.paused) return t('workPanels.schedule.finished');
  const title = t(`workPanels.schedule.dot.${dot}`);
  const run = schedule.runs[0];
  return dot === 'skipped' && run?.skip ? `${title} · ${skipText(run.trigger, run.skip)}` : title;
}

export function folderName(path: string): string {
  const snapshot = app.snapshot;
  const project = snapshot?.projects.find(item => item.path === path);
  if (project) return project.name;
  return snapshot?.workspace.path === path ? t('workPanels.schedule.appFolder') : path;
}

function runLine(run: ScheduleRun): string {
  const parts = [whenText(run.at), triggerLabel(run.trigger), phaseLabel(run.phase)];
  if (run.phase === 'skipped' && run.skip) {
    const text = skipText(run.trigger, run.skip);
    if (run.skip === 'precheck-empty') parts.push(run.count && run.count > 1 ? t('workPanels.schedule.precheck.emptyCount', { n: run.count }) : text);
    else if (run.skip === 'changed' && run.trigger !== 'event') parts.push(text);
    else parts.push(run.count && run.count > 0 ? t('workPanels.schedule.skipCount', { text, n: run.count }) : text);
  }
  if (run.start) {
    const { engine, model, account, choice, remedies } = run.start;
    const name = choice?.toAccount?.id === account ? choice?.toAccount?.name : undefined;
    const accountLabel = account ? app.snapshot?.engines[engine]?.accounts?.find(item => item.id === account)?.name ?? account : loginLabel(engine);
    const engineLabel = choice?.toEngine ? `${engineDisplayName(choice.engine)} → ${engineDisplayName(engine)}` : engineDisplayName(engine);
    parts.push(engineLabel, deps.modelLabel(engine, model), name ?? accountLabel);
    for (const code of new Set(remedies?.map(remedy => remedy.code))) parts.push(t(`workPanels.schedule.remedy.${code}`));
  }
  if (run.event) parts.push(eventText(run.event));
  if (run.errorCode) parts.push(githubErrorText(run.errorCode));
  if (run.phase === 'failed' && run.precheckFail) parts.push(t('workPanels.schedule.precheck.failedLine', { reason: run.errorI18n ? [wireLocal(run.errorI18n, run.error ?? ''), run.errorTail ? wireLocal(wire('wireWork.schedule.precheckTail', { tail: run.errorTail }), '') : ''].filter(Boolean).join(' ') : run.error ?? '' }));
  else if (run.phase === 'failed') {
    const text = (run.errorI18n ? wireLocal(run.errorI18n, run.error ?? '') : run.error) || (run.errorCode ? '' : t('workPanels.schedule.runFailedFallback'));
    // Merge consecutive limit-stopped runs into the previous row's count. Show counts only on merged rows.
    parts.push(text && run.count && run.count > 1 ? t('workPanels.schedule.skipCount', { text, n: run.count }) : text);
  }
  return parts.filter(Boolean).join(' · ');
}

function runDot(run: ScheduleRun): 'ok' | 'error' | 'skipped' | 'quiet' {
  if (run.phase === 'failed') return 'error';
  if (run.phase === 'skipped') return run.skip === 'precheck-empty' ? 'quiet' : 'skipped';
  return 'ok';
}

export async function act(id: string, action: 'pause' | 'resume' | 'run' | 'delete' | 'seen', quiet = false, eventKey?: string, chats?: 'delete'): Promise<boolean> {
  if (app.backendUnavailable || busyIds.has(id)) return false;
  let ok = false;
  busyIds.add(id); scheduleRender();
  try {
    await window.lair.request({
      kind: 'schedule-action', id, action,
      ...(action === 'run' ? { requestId: crypto.randomUUID(), ...(eventKey ? { eventKey } : {}) } : {}),
      ...(action === 'delete' && chats ? { chats } : {}),
    });
    ok = true;
    if (action === 'run') toast(t('workPanels.schedule.toast.runAccepted'), 3500);
  } catch (reason) {
    if (!quiet) toast(t(action === 'run' ? 'workPanels.schedule.toast.runFailed' : action === 'delete' ? 'workPanels.schedule.toast.deleteFailed' : 'workPanels.schedule.toast.changeFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    busyIds.delete(id);
    try { await refreshAllAndWait(); } catch { /* The next refresh reconciles this. */ }
    scheduleRender();
  }
  return ok;
}

export async function removeSchedule(schedule: ScheduleView) {
  const n = app.snapshot?.sessions.filter(session => session.scheduled?.scheduleId === schedule.id && session.scheduled.onlyScheduled === true).length ?? 0;
  let checkbox: HTMLInputElement | undefined;
  let content: HTMLElement | undefined;
  if (n > 0) {
    checkbox = node('input');
    checkbox.type = 'checkbox';
    const label = node('label', 'cron-delete-chats-label');
    label.append(checkbox, t('workPanels.schedule.delete.chats', { n }));
    const hint = node('div', 'cron-delete-chats-hint', t('workPanels.schedule.delete.chatsHint'));
    hint.id = 'cron-delete-chats-hint';
    checkbox.setAttribute('aria-describedby', hint.id);
    content = node('div', 'cron-delete-chats');
    content.append(label, hint);
  }
  const ok = await confirmDialog({
    title: t('workPanels.schedule.delete.title'),
    body: t(content ? 'workPanels.schedule.delete.bodyChats' : 'workPanels.schedule.delete.body', { name: schedule.name }),
    content,
    confirmLabel: commonText('common.delete'), danger: true, defaultCancel: true,
  });
  if (!ok) return;
  if (detailId === schedule.id) detailId = '';
  await act(schedule.id, 'delete', false, undefined, checkbox?.checked ? 'delete' : undefined);
}

/** Removed engine logins cannot be selected for new schedules. */
export function loginRemoved(engine: EngineId): boolean { return app.snapshot?.engineLogins?.[engine]?.removed === true; }

/** Use the login alias if present, otherwise identify the computer (host in remote windows). */
export function loginLabel(engine: EngineId): string {
  const alias = app.snapshot?.engineLogins?.[engine]?.name;
  if (alias) return alias;
  return t(remoteWindow() ? 'workPanels.schedule.loginRemote' : 'workPanels.schedule.loginLocal', { engine: engineDisplayName(engine) });
}

function linkedChat(schedule: ScheduleView) {
  const sessions = app.snapshot?.sessions;
  if (schedule.chat?.kind === 'same' && schedule.chat.sessionId && sessions) {
    return summaryIndex(sessions).get(schedule.chat.sessionId);
  }
  return undefined;
}

/** Show chat details only for same-chat or disconnected states. Return empty to omit the field otherwise. */
function chatText(schedule: ScheduleView): string {
  if (schedule.chat?.kind === 'same') {
    const target = schedule.chat.sessionId;
    return !target ? t('workPanels.schedule.read.chatNextNew')
      : linkedChat(schedule)?.title ?? t('workPanels.schedule.chat.missing');
  }
  if (schedule.chat?.kind === 'none') return t('workPanels.schedule.read.chatNone');
  return '';
}

/** Automatic selection stays on one account while account switching is off, so the wording must not promise another. */
const switchingOff = () => app.snapshot?.recovery?.chatAccountSwitch === false;
export const accountAutoLabel = (): string => t(switchingOff() ? 'workPanels.schedule.accountAutoNoSwitch' : 'workPanels.schedule.accountAuto');
export const pinnedTargetNote = (): string => t(switchingOff() ? 'workPanels.schedule.chat.pinnedTargetNoSwitch' : 'workPanels.schedule.chat.pinnedTarget');

/** Account detail text. */
function accountText(schedule: ScheduleView): string {
  if (schedule.engineAny || schedule.account === 'auto') return accountAutoLabel();
  return schedule.account ? (app.snapshot?.engines[schedule.engine]?.accounts ?? []).find(item => item.id === schedule.account)?.name ?? t('workPanels.schedule.deletedAccount')
    : loginRemoved(schedule.engine) ? t('workPanels.schedule.loginRemovedNamed', { name: loginLabel(schedule.engine) }) : loginLabel(schedule.engine);
}

function readCard(schedule: ScheduleView, locked: boolean): HTMLElement {
  const card = node('div', 'cron-card cron-card-read');
  card.append(node('div', 'cron-read-prompt', schedule.prompt));
  const grid = node('div', 'cron-read-grid');
  const cell = (label: string, html: string) => {
    const wrap = node('div', 'cron-read-cell');
    const value = node('div', 'cron-read-vl');
    value.innerHTML = html;
    wrap.append(node('div', 'cron-read-kl', label), value);
    grid.append(wrap);
  };
  const same = schedule.chat?.kind === 'same';
  if (schedule.chat?.kind === 'same' || schedule.chat?.kind === 'none') cell(t('workPanels.schedule.read.chat'), escapeHtml(chatText(schedule)));
  const linked = schedule.chat?.kind === 'same' && Boolean(schedule.chat.sessionId);
  if (linked) {
    cell(t('workPanels.schedule.read.engineModel'), escapeHtml(pinnedTargetNote()));
    cell(t('workPanels.schedule.account'), escapeHtml(schedule.account === 'auto' ? accountAutoLabel() : t('workPanels.schedule.accountChat')));
  } else {
    cell(t('workPanels.schedule.read.engineModel'), schedule.engineAny
      ? escapeHtml(`${t('workPanels.schedule.engineAny')} · ${t(`workPanels.schedule.tier.${schedule.engineAny.tier}`)}`)
      : `<span class="cron-em" style="--ec: ${engineMarkColor(schedule.engine)}">${engineBrand(schedule.engine, 12)}</span>${escapeHtml(`${engineDisplayName(schedule.engine)} · ${deps.modelLabel(schedule.engine, schedule.model)}`)}`);
    cell(t('workPanels.schedule.account'), escapeHtml(accountText(schedule)));
  }
  // Show no working folder instead of a neutral path for folderless chats. Scan once per detail card.
  const noFolderTarget = noFolderChatAt(schedule.projectPath);
  if (noFolderTarget) cell(t(same ? 'workPanels.schedule.read.baseFolder' : 'workPanels.schedule.folder'), escapeHtml(commonText('common.noWorkFolder')));
  else cell(t(same ? 'workPanels.schedule.read.baseFolder' : 'workPanels.schedule.folder'), `<span title="${escapeHtml(schedule.projectPath)}">${escapeHtml(folderName(schedule.projectPath))}</span>`);
  // Hide isolation for folderless targets because execution discards even legacy saved isolation.
  cell(t('workPanels.schedule.read.worktree'), escapeHtml(schedule.isolation && !noFolderTarget ? (schedule.isolation.kind === 'worktree' ? t('workPanels.schedule.isolation.worktree') : t('workPanels.schedule.isolation.copy')) : t('workPanels.schedule.read.notUsed')));
  if (!linked && schedule.effort) cell(t('workPanels.schedule.read.effort'), escapeHtml(schedule.effort));
  if (schedule.precheck) cell(t('workPanels.schedule.precheck.badge'), escapeHtml(schedule.precheck.attachOutput ? t('workPanels.schedule.precheck.onAttach') : t('workPanels.schedule.precheck.on')));
  const stopCell = stopSummary(schedule);
  if (stopCell) cell(t('workPanels.schedule.stop.summary'), escapeHtml(stopCell));
  card.append(grid);

  const hist = node('div', 'cron-hist');
  hist.append(node('div', 'cron-hist-label', t('workPanels.schedule.read.history', { n: schedule.runs.length })));
  if (!schedule.runs.length) hist.append(node('div', 'cron-hist-empty', t('workPanels.schedule.read.noHistory')));
  else {
    const list = node('ul', 'cron-hist-list');
    for (const run of schedule.runs.slice(0, 30)) {
      const item = node('li', 'cron-hist-item');
      item.append(node('span', `cron-sdot ${runDot(run)}`));
      const text = node('span', 'cron-hist-text', runLine(run));
      item.append(text);
      if (run.sessionId) {
        const sessionId = run.sessionId;
        const openButton = node('button', 'cron-card-btn', t('workPanels.schedule.read.openChat'));
        openButton.type = 'button';
        openButton.addEventListener('click', event => { event.stopPropagation(); deps.goTo({ sessionId, kind: 'result', ...(run.turnId ? { turnId: run.turnId } : {}) }); });
        text.append(' ', openButton);
      }
      list.append(item);
    }
    hist.append(list);
  }
  card.append(hist);
  if (locked) card.append(node('div', 'cron-hist-empty', t('workPanels.schedule.read.locked')));
  return card;
}

/** Run event schedules with pending event, last event or none in order. Share logic/schedule-details.ts with mobile projections. */
const runEvent = scheduleRunEvent;

function runEventKey(schedule: ScheduleView): string | undefined { return runEvent(schedule)?.event.key; }

/** Shared by Run now in overflow and context menus. */
export function runScheduleNow(schedule: ScheduleView): void {
  void act(schedule.id, 'run', false, runEventKey(schedule));
}

export function runLabel(schedule: ScheduleView): string {
  if (schedule.repeat.kind !== 'github') return t('workPanels.schedule.run.now');
  const picked = runEvent(schedule);
  if (!picked) return t('workPanels.schedule.run.noEvent');
  const head = `#${picked.event.number} ${clip(picked.event.title, 30)}`;
  return picked.pending ? t('workPanels.schedule.run.pending', { head }) : t('workPanels.schedule.run.latest', { head, when: whenText(picked.event.at) });
}

/** Resume or view the waiting tab for scripts awaiting user input. */
async function waitingStep(id: string, kind: 'task-resume' | 'task-handoff-show'): Promise<void> {
  if (app.backendUnavailable || busyIds.has(id)) return;
  busyIds.add(id); scheduleRender();
  try {
    await window.lair.request({ kind, id });
  } catch (reason) {
    toast(t(kind === 'task-resume' ? 'workPanels.schedule.toast.resumeTaskFailed' : 'workPanels.schedule.toast.showTabFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    busyIds.delete(id);
    try { await refreshAllAndWait(); } catch { /* The next refresh reconciles this. */ }
    rereadLocalLog(id);
    scheduleRender();
  }
}

/** Share items between menus and detail buttons. Omit unavailable actions. */
function scheduleItems(schedule: ScheduleView): { show?: MenuItem; resume?: MenuItem; run: MenuItem; edit?: MenuItem; toggle: MenuItem; transfer: MenuItem[]; remove: MenuItem } {
  const locked = app.backendUnavailable || !inputOpen();
  const lockedWhy = locked ? (app.backendUnavailable ? contextText('contextMenu.blocked.busy') : inputBlockReason() || contextText('contextMenu.blocked.busy')) : undefined;
  const busyWhy = busyIds.has(schedule.id) ? contextText('contextMenu.blocked.busy') : undefined;
  const unlinkedWhy = schedule.chat?.kind === 'none' ? t('workPanels.schedule.unlinkedWhy') : undefined;
  const run: MenuItem = { label: runLabel(schedule), icon: 'play', disabled: unlinkedWhy ?? lockedWhy ?? busyWhy ?? (schedule.running ? listsText('contextMenu.lists.schedule.running') : undefined),
    run: () => runScheduleNow(schedule) };
  const edit: MenuItem = { label: `${commonText('common.edit')}…`, icon: 'pencil-simple', disabled: lockedWhy, run: () => deps.edit(app.snapshot?.schedules.find(item => item.id === schedule.id) ?? schedule) };
  // Match the enable switch. Completed one-shots cannot change and repeats ended by condition resume.
  const resumable = isResumableDone(schedule);
  const toggle: MenuItem = {
    label: resumable ? t('workPanels.schedule.resume') : t(schedule.paused ? 'workPanels.schedule.toggle.resume' : 'workPanels.schedule.toggle.pause'),
    icon: schedule.paused || resumable ? 'play' : 'pause',
    disabled: unlinkedWhy ?? (resumable ? lockedWhy ?? busyWhy ?? (untilPassed(schedule) ? t('workPanels.schedule.resumeUntilPast') : undefined)
      : schedule.done ? t('workPanels.schedule.toggle.done') : lockedWhy ?? busyWhy),
    run: () => { void act(schedule.id, schedule.paused || resumable ? 'resume' : 'pause'); },
  };
  const remove: MenuItem = { label: `${commonText('common.delete')}…`, icon: 'trash', danger: true, disabled: lockedWhy ?? busyWhy, run: () => { void removeSchedule(schedule); } };
  // Script tasks only. Request export to another computer or webhook URL copying only on click.
  const transfer = taskTransferItems(schedule, lockedWhy);
  const waiting = schedule.script?.waiting === true;
  // Remote windows lack a tab display and script source. Disable editing to avoid overwrites.
  const show: MenuItem | undefined = waiting && !remoteWindow()
    ? { label: t('workPanels.schedule.action.showTab'), disabled: lockedWhy ?? busyWhy, run: () => { void waitingStep(schedule.id, 'task-handoff-show'); } } : undefined;
  const resume: MenuItem | undefined = waiting
    ? { label: t('workPanels.schedule.action.resumeTask'), icon: 'play', disabled: lockedWhy ?? busyWhy, run: () => { void waitingStep(schedule.id, 'task-resume'); } } : undefined;
  return { ...(show ? { show } : {}), ...(resume ? { resume } : {}), run, ...(schedule.script && remoteWindow() ? {} : { edit }), toggle, transfer, remove };
}

/** Schedule overflow and context actions include both waiting actions, run now, edit, toggle, export and delete. Preserve overflow and switch restrictions. */
export function scheduleMenuGroups(schedule: ScheduleView): MenuGroup[] {
  const { show, resume, run, edit, toggle, transfer, remove } = scheduleItems(schedule);
  return [[...(show ? [show] : []), ...(resume ? [resume] : []), run, ...(edit ? [edit] : []), toggle], ...(transfer.length ? [transfer] : []), [remove]];
}

/** Only displayed values feed sig and rendering. Exclude runs except the dot derived from runs[0]. */
interface RowView {
  id: string;
  name: string;
  off: boolean;
  dot: ReturnType<typeof dotOf>;
  dotTitle: string;
  engine: EngineId;
  engineAny: boolean;
  sentence: string;
  badges: Array<[string, string]>;
  toggle: { title: string; checked: boolean; disabled: boolean; action: 'pause' | 'resume' };
  github: { text: string; isError: boolean } | null;
  stop: { text: string; run: ScheduleView['doneRun'] | null } | null;
  soon: boolean;
  selected: boolean;
  /** Menu restrictions, labels and user wait data. Replace the row on change to close open menus. */
  menu: [boolean, boolean, string, boolean];
  /** Local summary fragments or null for AI schedules. */
  local: LocalPart[] | null;
  /** Event and requested fields for scripts waiting on user values, otherwise null. */
  wait: TaskWait | null;
}

/** Treat paused, ended and disconnected schedules as off. */
const isOff = (schedule: ScheduleView): boolean => Boolean(schedule.paused || schedule.done || schedule.chat?.kind === 'none');

function rowView(schedule: ScheduleView, locked: boolean, soon: boolean): RowView {
  const unlinked = schedule.chat?.kind === 'none';
  const linked = linkedChat(schedule);
  const resumable = isResumableDone(schedule);
  const passed = resumable && untilPassed(schedule);
  const dot = dotOf(schedule);
  const local = isTask(schedule) ? localSummaryParts(schedule, taskHead(schedule)) : null;
  const badges: Array<[string, string]> = [];
  if (schedule.chat?.kind === 'same') badges.push(['cron-micro', t('workPanels.schedule.chat.badge')]);
  if (unlinked) badges.push(['cron-micro off', t('workPanels.schedule.chat.noneBadge')]);
  if (schedule.running) badges.push(['cron-micro busy', t('workPanels.schedule.running')]);
  if (schedule.done) badges.push(['cron-micro off', t('workPanels.schedule.finished')]);
  else if (schedule.paused) badges.push(['cron-micro off', t('workPanels.schedule.off')]);
  if (schedule.repeat.kind === 'once' && !schedule.done) badges.push(['cron-micro once', t('workPanels.schedule.once')]);
  if (schedule.precheck) badges.push(['cron-micro', t('workPanels.schedule.precheck.badge')]);
  const title = unlinked ? t('workPanels.schedule.unlinkedWhy')
    : resumable ? (passed ? t('workPanels.schedule.resumeUntilPast') : t('workPanels.schedule.resume'))
    : schedule.done ? t('workPanels.schedule.toggle.done') : schedule.paused ? t('workPanels.schedule.toggle.resume') : t('workPanels.schedule.toggle.pause');
  return {
    id: schedule.id,
    name: schedule.name || t('workPanels.schedule.untitled'),
    off: isOff(schedule),
    dot,
    dotTitle: local && dot !== 'off' && dot !== 'waiting' && dot !== 'queued' && dot !== 'skipped' && schedule.localState?.lastResult
      ? localResultText(schedule.localState.lastResult)
      : dotTitle(dot, schedule),
    engine: linked ? engineIdOf(linked.engine) : schedule.engine,
    engineAny: !linked && Boolean(schedule.engineAny),
    sentence: local ? local.map(part => part.text).join('') : [
      `${repeatText(schedule.repeat)}${schedule.nextAt ? t('workPanels.schedule.next', { when: whenText(schedule.nextAt) }) : ''}`,
      ...(schedule.engineAny || schedule.account === 'auto' ? [accountAutoLabel()] : []),
    ].join(' · '),
    // Local summaries already show disabled status. Omit the badge.
    badges: local ? [] : badges,
    toggle: {
      title,
      checked: !unlinked && !schedule.paused && !schedule.done,
      disabled: locked || busyIds.has(schedule.id) || unlinked || (Boolean(schedule.done) && (!resumable || passed)),
      action: schedule.paused || resumable ? 'resume' : 'pause',
    },
    github: githubStatus(schedule),
    stop: stopView(schedule),
    soon,
    selected: detailId === schedule.id,
    menu: [locked, busyIds.has(schedule.id), runLabel(schedule), schedule.script?.waiting === true],
    local,
    wait: taskWaitOf(schedule),
  };
}

function engineMark(engine: EngineId): HTMLElement {
  const brand = node('span', 'cron-em');
  brand.style.setProperty('--ec', engineMarkColor(engine));
  brand.innerHTML = engineBrand(engine, 13);
  return brand;
}

function dotMark(view: Pick<RowView, 'dot' | 'dotTitle'>): HTMLElement {
  const dotEl = node('span', `cron-sdot ${view.dot === 'unlinked' ? 'off unlinked' : view.dot}`);
  dotEl.title = view.dotTitle;
  return dotEl;
}

function toggleSwitch(view: RowView): HTMLElement {
  const wrap = node('label', 'cron-card-toggle-wrap');
  wrap.title = view.toggle.title;
  const input = node('input', 'cron-card-toggle');
  input.type = 'checkbox';
  input.checked = view.toggle.checked;
  input.disabled = view.toggle.disabled;
  input.dataset.act = 'toggle';
  input.setAttribute('aria-label', t('workPanels.schedule.toggle.aria', { name: view.name }));
  input.addEventListener('click', event => event.stopPropagation());
  const { id } = view;
  const { action } = view.toggle;
  input.addEventListener('change', () => { void act(id, action); });
  wrap.append(input, node('span', 'cron-card-toggle-slider'));
  wrap.addEventListener('click', event => event.stopPropagation());
  return wrap;
}

/** One .cron-mgmt-block contains row, GitHub status and end condition. Use only view data. */
function rowBlock(view: RowView): HTMLElement {
  const block = node('div', 'cron-mgmt-block');
  block.id = `schedule-${view.id}`;
  block.dataset.id = view.id;
  const name = node('span', 'pk-name-line');
  name.append(node('span', 'pk-name', view.name));
  if (!view.local) name.append(view.engineAny ? node('span', '', t('workPanels.schedule.engineAny')) : engineMark(view.engine));
  if (view.soon) name.append(node('span', 'pk-soon', t('workPanels.schedule.soon')));
  for (const [cls, text] of view.badges) name.append(node('span', cls, text));
  const sentence = node('span', view.local ? 'cron-local-sum' : '', view.local ? undefined : view.sentence);
  if (view.local) paintLocalSummary(sentence, view.local);
  else sentence.title = view.sentence;
  const { id } = view;
  block.append(panelRow({
    cls: `cron-mgmt-row${view.off ? ' is-off' : ''}${view.soon ? ' is-soon' : ''}${view.selected ? ' is-selected' : ''}`,
    key: id,
    mark: dotMark(view),
    title: name,
    sub: sentence,
    expanded: view.selected,
    control: toggleSwitch(view),
    onOpen: () => openDetail(id),
    more: { label: commonText('common.more') },
  }));
  if (view.github) block.append(githubLine(view.github));
  if (view.stop) block.append(stopLine(view.stop));
  if (view.wait) block.append(taskWaitForm(view.id, view.wait, view.menu[0]));
  return block;
}

/** Acknowledge unseen failures when opening details. Avoid repeating the same sequence. */
function markSeen(id: string) {
  const schedule = app.snapshot?.schedules.find(item => item.id === id);
  if (!schedule || detailId !== id) return;
  const fail = schedule.failSeq ?? 0;
  if (fail <= (schedule.seenFailSeq ?? 0) || seenSent.get(id) === fail) return;
  if ((seenRetryAt.get(id) ?? 0) > Date.now()) return;
  // Remember only success. After failure or omission retry on reopening after 15 seconds, never from waiting while expanded.
  void act(id, 'seen', true).then(ok => {
    if (ok) { seenSent.set(id, fail); seenRetryAt.delete(id); }
    else seenRetryAt.set(id, Date.now() + 15_000);
  });
}

// Container elements created once by buildScheduleList.
let nav: PanelNav;
let factPart: HTMLElement;
let split: HTMLElement;
let pkList: HTMLElement;
let rows: HTMLElement;
let pkDetail: HTMLElement;
let detailHost: HTMLElement;
let formHost: HTMLElement;

const isLocked = (): boolean => app.backendUnavailable || !inputOpen();

/** Match current status and search filters against name, prompt and folder name. */
function passes(schedule: ScheduleView): boolean {
  if (filter === 'on' && isOff(schedule)) return false;
  if (filter === 'off' && !isOff(schedule)) return false;
  // Use latest local result independently of read sequence via logic/schedule-details.ts shared with mobile.
  if (filter === 'fail' && !scheduleFailureUnseen(schedule)) return false;
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [schedule.name, schedule.prompt, folderName(schedule.projectPath)].some(text => text.toLowerCase().includes(needle));
}

/** Previous listItems local rows. patchLocalRows updates summaries and dots without replacing rows. */
let localViews = new Map<string, RowView>();

function legendItem(hasWaiting: boolean): SyncItem {
  const dots = ['ok', 'quiet', 'queued', 'skipped', 'error', 'off', 'waiting'] as const;
  const entries = (hasWaiting ? dots : dots.slice(0, -1)).map(dot => ({
    dot, label: t(`workPanels.schedule.legend.${dot}`),
  }));
  return {
    key: 'legend',
    sig: JSON.stringify(entries),
    build: () => {
      const legend = node('div', 'cron-legend');
      for (const { dot, label } of entries) {
        const item = node('span', 'cron-legend-item');
        item.append(node('span', `cron-sdot ${dot}`), label);
        legend.append(item);
      }
      return legend;
    },
  };
}

/** Patch frequently changing local summaries and dots in place to preserve menus and focus. */
function patchLocalRows(): void {
  if (!localViews.size) return;
  for (const block of Array.from(rows.children) as HTMLElement[]) {
    const view = localViews.get(block.dataset.id ?? '');
    if (!view?.local) continue;
    const sum = block.querySelector<HTMLElement>('.cron-local-sum');
    if (sum) paintLocalSummary(sum, view.local);
    block.querySelector('.pk-mark .cron-sdot')?.replaceWith(dotMark(view));
  }
}

/**
 * List group headers and rows for upcoming runs, untimed waits and disabled or ended schedules. Show one state for empty or unmatched lists.
 * With local tasks separate AI schedules and local tasks under two headings.
 */
function listItems(): SyncItem[] {
  localViews = new Map();
  const schedules = app.snapshot?.schedules ?? [];
  if (!schedules.length) {
    const title = t('workPanels.schedule.emptyTitle');
    const body = t('workPanels.schedule.emptySub');
    const label = t('workPanels.schedule.new');
    return [{ key: 'state:empty', sig: `empty|${title}|${body}|${label}`,
      build: () => panelState({ kind: 'empty', title, body, action: { label, run: () => deps.create() } }) }];
  }
  const lock = isLocked();
  const locals = schedules.filter(isTask)
    .sort((a, b) => Number(isOff(a)) - Number(isOff(b)) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const entries = schedules.filter(schedule => !isTask(schedule)).map(schedule => {
    const created = Date.parse(schedule.createdAt);
    return { schedule, on: !isOff(schedule), created, next: schedule.nextAt ? Date.parse(schedule.nextAt) : NaN, time: Date.parse(schedule.nextAt ?? schedule.createdAt) };
  });
  const upcoming = entries.filter(entry => entry.on && entry.schedule.nextAt).sort((a, b) => a.next - b.next);
  // Keep emphasis on the first unfiltered item even if hidden. Never transfer it.
  const soonId = upcoming[0]?.schedule.id;
  const waiting = entries.filter(entry => entry.on && !entry.schedule.nextAt).sort((a, b) => a.created - b.created);
  const rest = entries.filter(entry => !entry.on).sort((a, b) => a.time - b.time);
  const items: SyncItem[] = [];
  const addGroup = (key: string, label: string, group: typeof entries) => {
    const shown = group.filter(entry => passes(entry.schedule));
    if (!shown.length) return;
    items.push({ key: `group:${key}`, sig: label, build: () => node('div', 'pk-group', label) });
    for (const entry of shown) {
      const view = rowView(entry.schedule, lock, entry.schedule.id === soonId);
      items.push({ key: view.id, sig: JSON.stringify(view), build: () => rowBlock(view) });
    }
  };
  addGroup('next', t('workPanels.schedule.upcoming'), upcoming);
  addGroup('waiting', t('workPanels.schedule.group.waiting'), waiting);
  addGroup('off', t('workPanels.schedule.group.off'), rest);
  const section = (key: string, label: string): SyncItem => ({ key: `section:${key}`, sig: label, build: () => node('div', 'pk-group cron-section', label) });
  if (locals.length && items.length) items.unshift(section('ai', t('workPanels.schedule.section.ai')));
  // Discard user wait lookups and inputs for disappeared tasks using already filtered locals.
  pruneTaskWaits(new Set(locals.map(schedule => schedule.id)));
  const shownLocals = locals.filter(passes);
  if (shownLocals.length) items.push(section('local', t('workPanels.schedule.section.local')));
  let hasWaiting = false;
  for (const schedule of shownLocals) {
    const view = rowView(schedule, lock, false);
    if (view.dot === 'waiting') hasWaiting = true;
    localViews.set(view.id, view);
    items.push({ key: view.id, sig: JSON.stringify({ ...view, dot: '', dotTitle: '', sentence: '', local: true }), build: () => rowBlock(view) });
  }
  if (!items.length) {
    const title = t('workPanels.schedule.noMatch');
    const label = commonText('common.clearFilter');
    return [{ key: 'state:no-match', sig: `no-match|${title}|${label}`,
      build: () => panelState({ kind: 'no-match', title, action: { label, run: clearFilters } }) }];
  }
  items.push(legendItem(hasWaiting));
  return items;
}

/** Reset filters, search and fields without moving focus. */
function resetFilters(): void {
  query = ''; filter = 'all';
  nav.setQuery('');
  nav.setSeg('all');
}

function clearFilters(): void {
  resetFilters();
  paintList();
  nav.el.querySelector<HTMLInputElement>('input')?.focus();
}

/** Focus the schedule opener, then search, then list as available. */
function focusList(id: string): void {
  const open = id ? rows.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"] [data-act="open"]`) : null;
  if (open) { open.focus({ preventScroll: true }); return; }
  const input = nav.el.hidden ? null : nav.el.querySelector<HTMLInputElement>('input');
  if (input) { input.focus({ preventScroll: true }); return; }
  rows.focus({ preventScroll: true });
}

function focusHead(): void {
  detailHost.querySelector<HTMLElement>('.pk-detail-head')?.focus({ preventScroll: true });
}

/** Build the schedule body once with context, list navigation and rows, details and a panel-populated form area. */
export function buildScheduleList(body: HTMLElement): { formHost: HTMLElement } {
  const bar = node('div', 'file-pathbar');
  const crumbs = node('span', 'file-path-crumbs is-static is-facts');
  factPart = node('span', 'file-path-part last');
  crumbs.append(factPart);
  bar.append(crumbs);

  nav = panelNav({
    search: { placeholder: t('workPanels.schedule.search'), label: t('workPanels.schedule.search'), value: query, onInput: value => { query = value; paintList(); } },
    seg: { label: t('workPanels.schedule.filterAria'), value: filter,
      options: (['all', 'on', 'off', 'fail'] as const).map(value => ({ value, label: t(`workPanels.schedule.filter.${value}`) })),
      onChange: value => { filter = value as ScheduleFilter; paintList(); } },
  });
  rows = node('div', 'pk-list-rows');
  rows.tabIndex = -1;
  pkList = node('div', 'pk-list');
  pkList.append(nav.el, rows);

  detailHost = node('div', 'pk-detail-host');
  formHost = node('div', 'pk-form-host');
  pkDetail = node('div', 'pk-detail');
  pkDetail.append(detailHost, formHost);
  split = node('div', 'pk-split');
  split.append(pkList, pkDetail);
  body.replaceChildren(bar, split);
  return { formHost };
}

let detailSchedule: ScheduleView | undefined;

/** Build detail header menus from the schedule resolved by paintList without scanning. */
export function detailMenuGroups(id: string): MenuGroup[] | null { return detailSchedule?.id === id ? scheduleMenuGroups(detailSchedule) : null; }

export function paintList(): void {
  if (!rows) return;
  const snapshot = app.snapshot;
  const schedules = snapshot?.schedules ?? [];
  const lock = isLocked();
  const schedule = detailId ? schedules.find(item => item.id === detailId) : undefined;
  detailSchedule = schedule;
  if (!schedule) detailId = '';
  const count = t('workPanels.schedule.count', { n: schedules.length });
  const fact = snapshot?.scheduleZone ? `${count} · ${snapshot.scheduleZone}` : count;
  if (factPart.textContent !== fact) factPart.textContent = fact;
  nav.el.hidden = !schedules.length;
  const formOn = deps.formOpen();
  const detailOn = !formOn && Boolean(detailId);
  const covered = formOn || detailOn;
  const wasCovered = split.hasAttribute('data-detail');
  // Wide panes keep the list visible so skip scroll restoration. Read once per pane change.
  if (covered && !wasCovered) listScroll = pkList.scrollTop;
  const listWasHidden = !covered && wasCovered && pkList.clientWidth === 0;
  syncRows(rows, listItems());
  patchLocalRows();
  // Discard cached history when local details disappear. Fetch afresh on reopening.
  if (!detailOn || !schedule || !isTask(schedule)) resetLocalLog();
  syncWaitReason(detailOn ? schedule : undefined);
  split.toggleAttribute('data-detail', covered);
  detailHost.hidden = formOn;
  formHost.hidden = !formOn;
  if (detailOn && schedule) paintDetail(schedule, lock);
  if (listWasHidden) pkList.scrollTop = listScroll;
  // On return restore lost focus to the previously viewed schedule opener.
  if (wasCovered && !covered) {
    const active = document.activeElement;
    if (active === document.body || (active instanceof Node && pkDetail.contains(active))) focusList(shownDetail);
  }
  shownDetail = detailOn ? detailId : '';
}

/** Fetch the wait reason once on entering wait or opening another task. Skip remote windows. */
let waitReason: { id: string; text: string } | null = null;

function syncWaitReason(schedule: ScheduleView | undefined): void {
  if (!schedule?.script?.waiting || remoteWindow()) { waitReason = null; return; }
  if (waitReason?.id === schedule.id) return;
  const entry = { id: schedule.id, text: '' };
  waitReason = entry;
  void window.lair.request({ kind: 'task-state-detail-get', id: entry.id }).then(result => {
    const note = (result as unknown as TaskStateDetail | null)?.event?.note;
    if (waitReason !== entry || !note) return;
    entry.text = note;
    scheduleRender();
  }, () => undefined);
}

/** Status fragments below the detail header. */
const detailParts = (schedule: ScheduleView): LocalPart[] =>
  localSummaryParts(schedule, taskHead(schedule), { reason: waitReason?.id === schedule.id ? waitReason.text : '' });

/** Local task details show copyable command, settings summary, interval, folder, timeout and history. */
function localCard(schedule: ScheduleView, locked: boolean): HTMLElement {
  const card = node('div', 'cron-card cron-card-read');
  const grid = node('div', 'cron-read-grid');
  const cell = (label: string, text: string, title = '') => {
    const wrap = node('div', 'cron-read-cell');
    const value = node('div', 'cron-read-vl', text);
    if (title) value.title = title;
    wrap.append(node('div', 'cron-read-kl', label), value);
    grid.append(wrap);
  };
  const noFolderTarget = noFolderChatAt(schedule.projectPath);
  const trigger = triggerText(schedule);
  if (trigger) cell(t('workPanels.schedule.trigger.label'), trigger);
  else cell(t('workPanels.schedule.local.interval'), repeatText(schedule.repeat));
  cell(t('workPanels.schedule.folder'), noFolderTarget ? commonText('common.noWorkFolder') : folderName(schedule.projectPath), noFolderTarget ? '' : schedule.projectPath);
  if (schedule.local) cell(t('workPanels.schedule.local.timeout'), String(schedule.local.timeoutSeconds));
  card.append(commandCard(schedule), grid, localLogView(schedule.id, schedule.localState?.lastAt ?? '', !!schedule.script));
  if (locked) card.append(node('div', 'cron-hist-empty', t('workPanels.schedule.read.locked')));
  return card;
}

/** Patch only frequently changing dots, summary and history in open local details. Refetch history only on lastAt changes. */
function refreshLocalDetail(schedule: ScheduleView, lock: boolean): void {
  const view = rowView(schedule, lock, false);
  detailHost.querySelector('.pk-detail-head .cron-sdot')?.replaceWith(dotMark(view));
  const sum = detailHost.querySelector<HTMLElement>('.cron-local-sum');
  if (sum && view.local) paintLocalSummary(sum, detailParts(schedule));
  flowView(schedule);
}

/** Rebuild only changed details including back, header dot, name, engine, status, run/edit/more controls and information cards. */
function paintDetail(schedule: ScheduleView, lock: boolean): void {
  const linked = linkedChat(schedule);
  // Exclude frequently changing localState for local tasks.
  const sig = JSON.stringify(isTask(schedule)
    ? [schedule.id, schedule.name, schedule.paused, schedule.done, schedule.repeat, schedule.local,
      schedule.script && [schedule.script.set, schedule.script.on, schedule.script.waiting, schedule.script.actionRev], schedule.projectPath, folderName(schedule.projectPath),
      busyIds.has(schedule.id), lock, app.snapshot?.scheduleZone, uiLocale()]
    : [schedule, linked && engineIdOf(linked.engine), chatText(schedule), accountText(schedule), folderName(schedule.projectPath), deps.modelLabel(schedule.engine, schedule.model),
      busyIds.has(schedule.id), lock, app.snapshot?.scheduleZone, uiLocale()]);
  // After history disposal recreate reopened local details with a fresh history area.
  if (sig === detailSig && (!isTask(schedule) || detailHost.contains(flowView(schedule)))) {
    if (isTask(schedule)) refreshLocalDetail(schedule, lock);
    return;
  }
  detailSig = sig;
  closeContextMenuIn(detailHost);
  const active = document.activeElement;
  const hadFocus = active instanceof HTMLElement && detailHost.contains(active);
  const focusAct = hadFocus ? (active as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act ?? '' : '';
  // Preserve scroll only for the same schedule. Start others at the top.
  const scrollTop = detailHost.querySelector<HTMLElement>('.pk-detail-head')?.dataset.id === schedule.id ? pkDetail.scrollTop : 0;

  const view = rowView(schedule, lock, false);
  const back = panelBack(t('workPanels.schedule.back'), () => { listBack(); });
  back.dataset.act = 'back';
  const head = node('div', 'pk-detail-head');
  head.dataset.id = schedule.id;
  head.tabIndex = -1;
  head.append(dotMark(view), node('span', 'pk-name', view.name));
  if (!view.local) head.append(engineMark(view.engine));

  const actions = node('div', 'pk-detail-actions');
  const { show, resume, run, edit } = scheduleItems(schedule);
  const itemButton = (item: MenuItem, label: string, act: string, cls = ''): HTMLButtonElement => {
    const button = node('button', `lair-handoff-open${cls}`, label);
    button.type = 'button';
    button.dataset.act = act;
    button.disabled = Boolean(item.disabled);
    if (typeof item.disabled === 'string') button.title = item.disabled;
    button.addEventListener('click', event => {
      item.run?.({ target: button, x: event.clientX, y: event.clientY, source: event.detail === 0 ? 'keyboard' : 'mouse', selectionText: '' });
    });
    return button;
  };
  const more = node('button', 'pk-act pk-more');
  more.type = 'button';
  more.innerHTML = icon('dots-three', 16);
  more.title = commonText('common.more');
  more.setAttribute('aria-label', commonText('common.more'));
  more.setAttribute('aria-haspopup', 'menu');
  more.dataset.act = 'more';
  more.addEventListener('click', event => { event.stopPropagation(); openContextMenuFor(head, more); });
  if (show) actions.append(itemButton(show, show.label, 'show-tab', ' primary'));
  if (resume) actions.append(itemButton(resume, resume.label, 'resume-task'));
  actions.append(itemButton(run, run.label, 'run'));
  if (edit) actions.append(itemButton(edit, commonText('common.edit'), 'edit'));
  actions.append(more);

  const section = node('div', 'pk-section');
  section.append(isTask(schedule) ? localCard(schedule, lock) : readCard(schedule, lock));
  detailHost.replaceChildren(back, head);
  if (view.local) {
    const sum = node('div', 'cron-mgmt-status cron-local-sum');
    paintLocalSummary(sum, detailParts(schedule));
    detailHost.append(sum);
  }
  if (view.github) detailHost.append(githubLine(view.github));
  if (view.stop) detailHost.append(stopLine(view.stop));
  detailHost.append(actions, section);
  pkDetail.scrollTop = scrollTop;
  if (!hadFocus) return;
  const target = focusAct ? detailHost.querySelector<HTMLElement>(`[data-act="${focusAct}"]`) : null;
  if (target && !target.matches(':disabled')) target.focus({ preventScroll: true });
  else focusHead();
}

function openDetail(id: string): void {
  // Clicking the selected row again in wide panes closes details.
  if (!deps.formOpen() && detailId === id) { listBack(); return; }
  detailId = id;
  deps.hideForm();
  markSeen(id);
  paintList();
  focusHead();
}

/** Return to list via paintList for focus and scroll. Return false without details. */
export function listBack(): boolean {
  if (!detailId) return false;
  detailId = '';
  paintList();
  return true;
}

/** Action items and notifications open details directly without toggling closed. Clear filters if hiding the target. */
export function reveal(id: string, quiet = false): void {
  const schedule = app.snapshot?.schedules.find(item => item.id === id);
  if (!schedule) { paintList(); return; }
  if (!passes(schedule)) resetFilters();
  detailId = id;
  deps.hideForm();
  markSeen(id);
  paintList();
  rows.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  if (!quiet) focusHead();
}

/** After forms return to details if the schedule exists, otherwise list. */
export function leaveForm(id?: string): void {
  if (id && app.snapshot?.schedules.some(item => item.id === id)) {
    detailId = id;
    markSeen(id);
    paintList();
    focusHead();
    return;
  }
  detailId = '';
  paintList();
  focusList('');
}

/** Select only the detail schedule when editing opens. Caller renders. */
export function setListDetail(id: string): void { detailId = id; }

/** Preserve search and filters on panel close. */
export function resetScheduleListView(): void {
  detailId = '';
  shownDetail = '';
  waitReason = null;
  resetLocalLog();
}
