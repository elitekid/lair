// Schedules and recurrence UI for the header button and right split panel.
// schedule-list.ts renders lists and details from snapshot schedules. Manage create and edit forms and panel visibility here.
// Use selectors instead of natural language or cron. Start a fresh conversation each run or continue the same one.
import type { EngineAccountView, EngineId, ScheduleGithubEvent, ScheduleInput, ScheduleRepeat, ScheduleView, SessionSummary } from '../shared/contracts.js';
import { shownAccounts, visibleEngineIds } from '../logic/engines.js';
import type { ModelTier } from '../shared/role-policy.js';
import { t as recoveryText } from '../shared/i18n/recovery.js';
import { engineDisplayName, engineIdOf } from './engine-label.js';
import { summaryIndex } from './sub-sessions.js';
import { scheduleLinkedIds, scheduleMenuEntries, type ScheduleMenuEntry } from './schedule-marks.js';
import { busyIds, buildScheduleList, dayName, folderName, githubEventLabel, leaveForm, listBack, loginLabel, loginRemoved, paintList, repeatLabel, resetScheduleListView, reveal, setListDetail, setScheduleListDeps, triggerText, whenText } from './schedule-list.js';
import { goTo } from './attention.js';
import { panelBack, panelSeg } from './panel-kit.js';
import { toast } from './modals.js';
import { modelChoiceBox, modelLabel, scheduleTierPicker, targetLabel, type ModelChoice } from './model-picker.js';
import { closePanels, setPanel } from './panels.js';
import { noteOpener } from './right-panels.js';
import { app, applyScheduleLocalStates, noFolderChatAt, refreshAllAndWait, scheduleRender } from './state.js';
import { reloadLocalLog } from './schedule-local-log.js';
import { remoteTempOpen, remoteWindow } from './remote-secrets.js';
import { inputOpen, } from './view-only.js';
import type { MenuItem } from './context-menu.js';
import { messageOf, node } from './util.js';
import { icon } from './icon-render.js';
import { importBlocked, importTasks } from './schedule-task-transfer.js';
import { COMMAND_CONTROL, LOCAL_TIMEOUT_DEFAULT, LOCAL_TIMEOUT_MAX, PRECHECK_COMMAND_MAX, SCHEDULE_EVERY_MAX, SCHEDULE_PROMPT_MAX, type ScheduleListResult, type ScheduleScript } from '../shared/schedules.js';
import type { TaskActionSettings } from '../shared/task-actions.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t } from '../shared/i18n/work-panels.js';
import { t as contextText } from '../shared/i18n/context-menu.js';

export { detailMenuGroups, scheduleMenuGroups } from './schedule-list.js';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** Schedules are absent from app.panel, so track visibility separately and close when another right panel opens. */
let open = false;
let built = false;
let formHost: HTMLElement;
let form: FormState | null = null;
/** Form visibility. Keep the form draft while hidden. */
let formShown = false;

interface FormState {
  /** Schedule being edited, absent for creation */
  id?: string;
  /** Generate one request ID on form open. Repeated submissions in the same form apply only once. */
  requestId: string;
  name: string;
  prompt: string;
  /** Create an AI schedule, shell command without AI or task script. */
  type: 'ai' | 'local' | 'script';
  /** Saved task type when editing. Keep scripts as scripts. */
  savedKind?: 'local' | 'script';
  /** Command and script frequency separate from AI schedule kind. */
  taskKind: Exclude<ScheduleRepeat['kind'], 'github'>;
  /** Script start URL text and saved target. Resubmit hidden profile and on unchanged. */
  url: string;
  script?: ScheduleScript;
  /** Saved script command. Include only when changed. */
  savedCommand?: string;
  /** For event-triggered tasks, show this text instead of frequency controls and resubmit the saved frequency unchanged. */
  woken?: { label: string; repeat: ScheduleRepeat };
  /** Command and script interval in seconds, command and timeout text in seconds plus saved value loading state. */
  every: string;
  command: string;
  timeout: string;
  commandState: 'ready' | 'loading' | 'failed';
  commandError: string;
  /** AI schedule frequency. Only commands and scripts support 'every'. */
  kind: Exclude<ScheduleRepeat['kind'], 'every'>;
  date: string;
  time: string;
  minute: number;
  day: number;
  event: ScheduleGithubEvent;
  branch: string;
  labels: string;
  authors: string;
  drafts: boolean;
  anyone: boolean;
  /** Null is unselected, '' selects engine login and other values identify additional accounts. */
  account: string | null;
  tier?: ModelTier;
  startFallback?: boolean;
  projectPath: string;
  isolate: boolean;
  /** Run conversation selector value, CHAT_NEW, CHAT_SAME, CHAT_MISSING or s:<conversationID>. */
  chat: string;
  /** Build options once per form opening and reuse across renders. */
  chatOptions: { value: string; label: string }[];
  /** Saved same-chat ID missing from the displayed list during editing. Submit it for CHAT_MISSING. */
  chatMissingId?: string;
  /** Checkbox for sending run results to the parent. Initialize from saved state on edit and clear on target change. */
  notifyParent: boolean;
  /** Saved continuation ID and notifyParent when editing starts. Preserve notifyParent for the same ID even when hidden. */
  savedNotify?: { sessionId: string; value: boolean };
  /** Refresh only parent notification checkbox visibility when renderSchedulePanel receives a conversation list update. */
  repaintNotify: () => void;
  /** New schedule defaults from the conversation context menu only when its settings loaded. */
  seed?: { engine: EngineId; model: string; effort: string | null; account: string; projectPath: string };
  /** Raw precheck command and output attachment. Read-only remote views (checkLocked) neither see nor submit saved values. */
  precheck: string;
  attach: boolean;
  /** Whether remote precheck editing is unavailable due to read-only access or older connections. False locally and for connections supporting temporary previews. */
  checkLocked: boolean;
  precheckState: 'ready' | 'loading' | 'failed';
  precheckError: string;
  /** Stop criteria include start count limit text, end date and time in scheduleZone and an AI condition. Omit stop when all are empty. */
  stopMax: string;
  stopDate: string;
  stopTime: string;
  stopWhen: string;
  /** Preserve saved until including seconds and zone if its initially populated date and time remain untouched during editing. */
  stopUntilSaved?: { iso: string; date: string; time: string };
  error: string;
  saving: boolean;
  pick: () => ModelChoice & { problem: string };
}

/** Unselected account placeholder distinct from additional account IDs (acc_...). */
const UNSET_ACCOUNT = 'unset';

const CHAT_NEW = 'new';
const CHAT_SAME = 'same';
const CHAT_MISSING = 'missing';
const CHAT_NONE = 'none';
const CHAT_PREFIX = 's:';

/**
 * Filter continuation candidates by summary fields only. Match backend rules with a separate UI predicate.
 * Exclude temporary, terminal and setup assistant conversations. Allow child conversations.
 */
export function chatPickable(summary: SessionSummary): boolean {
  return !summary.temporary && !summary.terminal && !summary.settingsAssistant;
}

const pad = (value: number) => String(value).padStart(2, '0');

function localDate(date: Date): string { return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; }

/** Return the hour boundary hours ahead in scheduleZone wall time as the creation default. */
function zoneWall(hours: number): { date: string; hour: number } {
  const later = new Date(Date.now() + hours * 3600_000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: app.snapshot?.scheduleZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(later);
    const get = (type: string) => parts.find(part => part.type === type)?.value ?? '';
    return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
  } catch { return { date: localDate(later), hour: later.getHours() }; }
}

/** Convert saved zoned ISO until to YYYY-MM-DD and HH:MM in scheduleZone. Leave blank on parse failure. */
function zoneFields(iso: string | undefined): { date: string; time: string } {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return { date: '', time: '' };
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: app.snapshot?.scheduleZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    const get = (type: string) => parts.find(part => part.type === type)?.value ?? '';
    return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${pad(Number(get('hour')) % 24)}:${get('minute')}` };
  } catch { return { date: localDate(date), time: `${pad(date.getHours())}:${pad(date.getMinutes())}` }; }
}

function isGit(path: string): boolean {
  const status = app.snapshot?.folderStatus[path];
  return Boolean(status?.branch || status?.commit);
}

/** Worktree label. Use generic wording if Git status is unknown. */
function isolationText(path: string, same = false): string {
  const status = app.snapshot?.folderStatus[path];
  if (!status) return t(same ? 'workPanels.schedule.isolation.sameGeneric' : 'workPanels.schedule.isolation.generic');
  if (isGit(path)) return t(same ? 'workPanels.schedule.isolation.sameWorktree' : 'workPanels.schedule.isolation.worktree');
  return t(same ? 'workPanels.schedule.isolation.sameCopy' : 'workPanels.schedule.isolation.copy');
}

/** Conversation folder label uses the registered project name, app working folder or final path component. */
function chatFolderName(path: string): string {
  const named = folderName(path);
  return named === path ? path.split(/[\\/]/).filter(Boolean).pop() ?? path : named;
}

/** Build eligible options once on open from local summaries by recent activity, current continuation first. No backend request. */
function chatChoices(current: string | undefined): SessionSummary[] {
  const list = (app.snapshot?.sessions ?? []).filter(chatPickable).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const at = current ? list.findIndex(item => item.id === current) : -1;
  if (at > 0) list.unshift(...list.splice(at, 1));
  return list;
}

/** Selected specific conversation ID, absent for new, same without ID, unlinked or missing conversations. */
function pickedChatId(draft: FormState): string | undefined {
  return draft.chat.startsWith(CHAT_PREFIX) ? draft.chat.slice(CHAT_PREFIX.length) : undefined;
}

/**
 * A run is folderless if its selected folder is the neutral folder for folderless chats or its continuation conversation has no folder.
 * The backend drops isolation for folderless runs. Disable selection and omit isolation. Scan conversations only once per render or save.
 */
function draftNoFolder(draft: FormState): boolean {
  const sessionId = pickedChatId(draft);
  const summary = sessionId ? app.snapshot?.sessions.find(item => item.id === sessionId) : undefined;
  return summary?.noFolder === true || noFolderChatAt(draft.projectPath);
}

/** Target ID from a specific selection or the retained ID of a missing saved conversation. */
function targetChatId(draft: FormState): string | undefined {
  return pickedChatId(draft) ?? (draft.chat === CHAT_MISSING ? draft.chatMissingId : undefined);
}

/** Show parent notifications only when the selected summary in the existing list has parentId. */
function notifyShown(draft: FormState): boolean {
  const sessionId = pickedChatId(draft);
  const sessions = app.snapshot?.sessions;
  if (!sessionId || !sessions) return false;
  return Boolean(summaryIndex(sessions).get(sessionId)?.parentId);
}

/** Change the run conversation. Reset the checkbox on target change or restore its saved value on returning to the saved target. */
function pickChat(draft: FormState, value: string): void {
  const before = targetChatId(draft);
  draft.chat = value;
  const after = targetChatId(draft);
  if (after === before) return;
  draft.notifyParent = after !== undefined && after === draft.savedNotify?.sessionId ? draft.savedNotify.value : false;
}

function chatDiffLines(draft: FormState): string[] {
  const sessionId = pickedChatId(draft);
  const summary = sessionId ? app.snapshot?.sessions.find(item => item.id === sessionId) : undefined;
  if (!summary || draft.projectPath === summary.projectPath) return [];
  return [t('workPanels.schedule.chat.diffFolder', { folder: summary.noFolder ? commonText('common.noWorkFolder') : chatFolderName(summary.projectPath) })];
}

function folderOptions(current: string): { path: string; label: string }[] {
  const snapshot = app.snapshot;
  const list: { path: string; label: string }[] = [];
  const workspace = snapshot?.workspace.path;
  if (workspace) list.push({ path: workspace, label: t('workPanels.schedule.appFolder') });
  for (const project of snapshot?.projects ?? []) if (!list.some(item => item.path === project.path)) list.push({ path: project.path, label: project.name });
  // For an unlisted neutral folder of a folderless conversation, show No working folder instead of its path. Scan once per form render.
  if (current && !list.some(item => item.path === current)) list.push({ path: current, label: noFolderChatAt(current) ? commonText('common.noWorkFolder') : current });
  return list;
}

/** Split comma-separated entries into distinct nonempty values. */
function listOf(text: string): string[] { return [...new Set(text.split(',').map(item => item.trim()).filter(Boolean))]; }

type TimedKind = 'once' | 'hourly' | 'daily' | 'weekdays' | 'weekly';

/** Scheduled time frequency values or a validation error message. */
function timedRepeatOf(draft: FormState, kind: TimedKind): ScheduleRepeat | string {
  if (kind === 'once') {
    if (!draft.date || !draft.time) return t('workPanels.schedule.err.dateTime');
    return { kind: 'once', at: `${draft.date}T${draft.time}` };
  }
  if (kind === 'hourly') {
    if (!Number.isInteger(draft.minute) || draft.minute < 0 || draft.minute > 59) return t('workPanels.schedule.err.minute');
    return { kind: 'hourly', minute: draft.minute };
  }
  if (!draft.time) return t('workPanels.schedule.err.time');
  return kind === 'weekly' ? { kind: 'weekly', day: draft.day, time: draft.time } : { kind, time: draft.time };
}

/** Date, time, minute and weekday controls shared by AI, command and script forms. */
function appendTimeFields(box: HTMLElement, draft: FormState, kind: TimedKind | 'until'): void {
  if (kind === 'hourly') {
    const minute = inputField('number', String(draft.minute), value => { draft.minute = value === '' ? NaN : Number(value); }, t('workPanels.schedule.minute'));
    minute.min = '0'; minute.max = '59'; minute.step = '1';
    box.append(minute, node('span', 'cron-preview-label', t('workPanels.schedule.minute')));
    return;
  }
  if (kind === 'once') box.append(inputField('date', draft.date, value => { draft.date = value; }, t('workPanels.schedule.date')));
  if (kind === 'weekly') box.append(selectOf([0, 1, 2, 3, 4, 5, 6].map(value => ({ value: String(value), label: dayName(value) })), String(draft.day), value => { draft.day = Number(value); }, t('workPanels.schedule.weekday')));
  // Native time inputs use browser locale AM/PM regardless of document language. Use a 24-hour selector matching storage.
  const key = kind === 'until' ? 'stopTime' : 'time';
  const clock = node('div', 'cron-clock');
  const parts = draft[key].split(':');
  for (const length of [24, 60]) {
    const hours = length === 24;
    const options = Array.from({ length }, (_, i) => ({ value: pad(i), label: pad(i) }));
    if (kind === 'until') options.unshift({ value: '', label: '--' });
    const label = kind === 'until'
      ? t(hours ? 'workPanels.schedule.stop.untilHour' : 'workPanels.schedule.stop.untilMinute')
      : t(hours ? 'workPanels.schedule.hour' : 'workPanels.schedule.minute');
    if (!hours) clock.append(':');
    clock.append(selectOf(options, parts[hours ? 0 : 1] ?? '', value => {
      const [hour, minute] = Array.from(clock.querySelectorAll('select'));
      if (!value) hour.value = minute.value = '';
      else {
        hour.value ||= '00';
        minute.value ||= '00';
      }
      draft[key] = value ? `${hour.value}:${minute.value}` : '';
    }, label));
  }
  box.append(clock);
}

/** Command and script save payload. Omit engine and model for backend assignment. */
function taskInputOf(draft: FormState, name: string): ScheduleInput | string {
  if (!draft.projectPath) return t('workPanels.schedule.err.folder');
  let repeat: ScheduleRepeat;
  if (draft.woken) repeat = draft.woken.repeat;
  else if (draft.taskKind === 'every') {
    const seconds = Number(draft.every.trim());
    if (!/^\d+$/.test(draft.every.trim()) || seconds < 1 || seconds > SCHEDULE_EVERY_MAX) return t('workPanels.schedule.local.err.interval');
    repeat = { kind: 'every', seconds };
  } else {
    const timed = timedRepeatOf(draft, draft.taskKind);
    if (typeof timed === 'string') return timed;
    repeat = timed;
  }
  const timeoutText = draft.timeout.trim() || String(LOCAL_TIMEOUT_DEFAULT);
  const timeoutSeconds = Number(timeoutText);
  if (draft.type === 'local' && (!/^\d+$/.test(timeoutText) || timeoutSeconds < 1 || timeoutSeconds > LOCAL_TIMEOUT_MAX)) return t('workPanels.schedule.local.err.timeout');
  if (draft.commandState === 'loading') return t(draft.savedKind === 'script' ? 'workPanels.schedule.script.loading' : 'workPanels.schedule.local.loading');
  if (draft.commandState === 'failed') return draft.commandError;
  const command = draft.command.trim();
  if (!command) return t('workPanels.schedule.local.err.command');
  // Reject the same characters as backend validation. Allow tabs.
  if (COMMAND_CONTROL.test(command)) return t('workPanels.schedule.local.err.oneLine');
  if (command.length > PRECHECK_COMMAND_MAX) return t('workPanels.schedule.local.err.tooLong');
  const project = app.snapshot?.projects.find(item => item.path === draft.projectPath);
  const url = draft.url.trim();
  const { profile, on } = draft.script ?? {};
  const target = draft.type === 'script'
    ? { script: { ...(url ? { url } : {}), ...(profile ? { profile } : {}), ...(on ? { on } : {}) } }
    : { local: { command, timeoutSeconds } };
  // This form leaves prompt (AI decision instructions) alone. New backends preserve it on taskForm saves. Send the listed value for older hosts unaware of taskForm.
  const prompt = draft.savedKind ? app.snapshot?.schedules.find(item => item.id === draft.id)?.prompt ?? '' : '';
  // The task editor does not own decision targets or start delegation. Omit to retain saved values for this task.
  const input: Omit<ScheduleInput, 'engine' | 'model'> = { name, prompt, repeat, ...target,
    projectPath: draft.projectPath, ...(project ? { projectId: project.id } : {}) };
  return input as ScheduleInput;
}

function inputOf(draft: FormState): ScheduleInput | string {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  if (!name) return commonText('common.prompt.nameRequired');
  if (draft.type !== 'ai') return taskInputOf(draft, name);
  if (!prompt) return t('workPanels.schedule.err.prompt');
  if (!draft.projectPath) return t('workPanels.schedule.err.folder');
  let repeat: ScheduleRepeat;
  if (draft.kind === 'github') {
    if (!isGit(draft.projectPath)) return t('workPanels.schedule.ghNoGit');
    const labels = listOf(draft.labels);
    if (draft.event === 'issue-labeled' && !labels.length) return t('workPanels.schedule.err.labels');
    const branch = draft.branch.trim();
    const authors = listOf(draft.authors).map(item => item.replace(/^@/, ''));
    repeat = { kind: 'github', event: draft.event,
      ...(draft.event !== 'issue-labeled' && branch ? { branch } : {}),
      ...(draft.event === 'issue-labeled' ? { labels } : {}),
      ...(authors.length ? { authors } : {}),
      ...(draft.event === 'pr-opened' && draft.drafts ? { drafts: true as const } : {}),
      ...(draft.anyone ? { anyone: true as const } : {}) };
  } else {
    const timed = timedRepeatOf(draft, draft.kind);
    if (typeof timed === 'string') return timed;
    repeat = timed;
  }
  const choice = draft.pick();
  if (choice.problem) return choice.problem;
  if (!draft.tier && draft.account === null) return t('workPanels.schedule.err.account');
  // Submit prechecks only for timed schedules. Read-only remote views omit them to preserve saved values.
  // Explicitly set precheckClear when clearing an edited field. Omission retains the saved value (ScheduleInput.precheckClear).
  let precheck: ScheduleInput['precheck'];
  let precheckClear = false;
  if (!draft.checkLocked && draft.kind !== 'github') {
    if (draft.precheckState === 'loading') return t('workPanels.schedule.precheck.loading');
    if (draft.precheckState === 'failed') return draft.precheckError;
    const command = draft.precheck.trim();
    if (/[\r\n]/.test(command)) return t('workPanels.schedule.precheck.err.oneLine');
    if (command.length > PRECHECK_COMMAND_MAX) return t('workPanels.schedule.precheck.err.tooLong');
    if (command) precheck = { command, ...(draft.attach ? { attachOutput: true as const } : {}) };
    else precheckClear = draft.id !== undefined;
  }
  // Stop criteria exclude one-time runs. Send unzoned YYYY-MM-DDTHH:MM for backend local interpretation.
  let stop: ScheduleInput['stop'];
  if (draft.kind !== 'once') {
    const next: NonNullable<ScheduleInput['stop']> = {};
    const maxText = draft.stopMax.trim();
    if (maxText) {
      const max = Number(maxText);
      if (!/^\d+$/.test(maxText) || max < 1 || max > 999) return t('workPanels.schedule.stop.errMaxRuns');
      next.maxRuns = max;
    }
    if (draft.stopDate || draft.stopTime) {
      if (!draft.stopDate || !draft.stopTime) return t('workPanels.schedule.stop.errUntil');
      const saved = draft.stopUntilSaved;
      next.until = saved && saved.date === draft.stopDate && saved.time === draft.stopTime ? saved.iso : `${draft.stopDate}T${draft.stopTime}`;
    }
    const when = draft.stopWhen.trim();
    if (when) {
      if (Array.from(when).length > 500) return t('workPanels.schedule.stop.errWhen');
      next.when = when;
    }
    if (Object.keys(next).length) stop = next;
  }
  const project = app.snapshot?.projects.find(item => item.path === draft.projectPath);
  // Always send chat explicitly. Return the saved ID unchanged for missing conversations.
  const chat: NonNullable<ScheduleInput['chat']> = draft.chat === CHAT_NEW ? { kind: 'new' }
    : draft.chat === CHAT_NONE ? { kind: 'none' }
    : draft.chat === CHAT_MISSING && draft.chatMissingId ? { kind: 'same', sessionId: draft.chatMissingId }
    : draft.chat.startsWith(CHAT_PREFIX) ? { kind: 'same', sessionId: draft.chat.slice(CHAT_PREFIX.length) }
    : { kind: 'same' };
  if (draft.tier && chat.kind === 'same') return t('workPanels.schedule.engineAnySameChat');
  const saved = draft.id ? app.snapshot?.schedules.find(item => item.id === draft.id) : undefined;
  return { name, prompt, repeat, chat, ...(chat.kind === 'same' ? { notifyParent: draft.notifyParent } : {}), engine: choice.engine, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}),
    ...(draft.tier ? { engineAny: { tier: draft.tier } } : saved?.engineAny ? { engineAny: null } : {}),
    // When continuing a selected conversation, use automatic or retain its account. In the latter case resubmit any saved fixed account ID.
    account: draft.tier ? 'auto' : pickedChatId(draft) ? (draft.account === 'auto' ? 'auto' : saved?.account && saved.account !== 'auto' ? saved.account : '') : draft.account ?? '',
    ...(draft.startFallback !== undefined ? { startFallback: draft.startFallback } : saved?.startFallback !== undefined ? { startFallback: null } : {}),
    projectPath: draft.projectPath, ...(project ? { projectId: project.id } : {}),
    // Omit isolation for folderless runs to match backend behavior.
    ...(draft.isolate && !draftNoFolder(draft) ? { isolation: isGit(draft.projectPath) ? { kind: 'worktree' as const } : { kind: 'copy' as const } } : {}),
    ...(precheck ? { precheck } : precheckClear ? { precheckClear: true as const } : {}), ...(stop ? { stop } : {}) };
}

async function save(draft: FormState) {
  if (draft.saving || app.backendUnavailable) return;
  // Never overwrite unread script settings if the schedule became a script in the meantime.
  if (draft.id && draft.savedKind !== 'script' && app.snapshot?.schedules.find(item => item.id === draft.id)?.script) { formBack(); return; }
  const input = inputOf(draft);
  if (typeof input === 'string') { draft.error = input; paintError(); return; }
  // Capture the current command for submission since editing remains possible while saving.
  const command = draft.command.trim();
  draft.saving = true; draft.error = ''; paintError();
  try {
    // Include script commands in the same request only on change. The backend merges only the command into the latest action settings and saves with the schedule.
    await window.lair.request({ kind: 'schedule-save', requestId: draft.requestId, ...(draft.id ? { id: draft.id } : {}), schedule: input, taskForm: true,
      ...(input.script && command !== draft.savedCommand ? { command } : {}) });
    await refreshAllAndWait();
    if (form === draft) {
      // If the user navigated back while saving, leave their new view alone.
      const shown = formShown;
      form = null; formShown = false;
      paintForm();
      if (shown) leaveForm(draft.id);
    }
  } catch (reason) {
    draft.error = t('workPanels.schedule.err.saveFailed', { reason: messageOf(reason) });
  } finally {
    draft.saving = false;
    if (form === draft) paintError();
    scheduleRender();
  }
}

function paintError() {
  const draft = form;
  if (!draft) return;
  const message = formHost.querySelector<HTMLElement>('[data-role="error"]');
  if (message) { message.textContent = draft.error; message.hidden = !draft.error; }
  formHost.querySelector('.cron-preview')?.classList.toggle('cron-preview-errstate', Boolean(draft.error));
  formHost.querySelectorAll<HTMLButtonElement>('[data-role="save"], [data-role="cancel"]').forEach(button => { button.disabled = draft.saving; });
  const saveButton = formHost.querySelector<HTMLButtonElement>('[data-role="save"]');
  if (saveButton) saveButton.textContent = draft.saving ? t('workPanels.schedule.saving') : draft.id ? commonText('common.save')
    : t('workPanels.schedule.create');
}

function row(label: string, control: HTMLElement, hint = ''): HTMLElement {
  const wrap = node('div', 'cron-preview-meta-row');
  const inner = node('div', 'cron-preview-session-wrap');
  inner.append(node('span', 'cron-preview-label', label), control);
  wrap.append(inner);
  if (hint) wrap.append(node('span', 'cron-preview-hint', hint));
  return wrap;
}

/** Automatic selection stays on one account while account switching is off, so the label must not promise another. */
function accountAutoLabel(): string {
  return t(app.snapshot?.recovery?.chatAccountSwitch === false ? 'workPanels.schedule.accountAutoNoSwitch' : 'workPanels.schedule.accountAuto');
}

function selectOf(options: { value: string; label: string }[], value: string, onChange: (value: string) => void, label: string): HTMLSelectElement {
  const select = node('select', 'cron-preview-session');
  select.setAttribute('aria-label', label);
  for (const item of options) {
    const option = node('option', '', item.label);
    option.value = item.value;
    option.selected = item.value === value;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function inputField(type: string, value: string, onInput: (value: string) => void, label: string): HTMLInputElement {
  const input = node('input', 'cron-preview-session');
  input.type = type; input.value = value;
  input.setAttribute('aria-label', label);
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

/** Run selector options and initial value. Preserve unavailable or ineligible saved same-chat targets as a selected missing conversation option. */
function chatFields(source: ScheduleView | undefined, pickId?: string): Pick<FormState, 'chat' | 'chatOptions' | 'chatMissingId'> {
  const saved = source?.chat?.kind === 'same' ? source.chat.sessionId : undefined;
  const choices = chatChoices(pickId ?? saved);
  const options = [
    { value: CHAT_NEW, label: t('workPanels.schedule.chat.new') },
    { value: CHAT_SAME, label: t('workPanels.schedule.chat.sameFresh') },
    ...choices.map(item => ({ value: `${CHAT_PREFIX}${item.id}`, label: t('workPanels.schedule.chat.option', { title: item.title, engine: engineDisplayName(engineIdOf(item.engine)), folder: item.noFolder ? commonText('common.noWorkFolder') : chatFolderName(item.projectPath) }) })),
    { value: CHAT_NONE, label: t('workPanels.schedule.chat.none') },
  ];
  if (pickId && choices.some(item => item.id === pickId)) return { chat: `${CHAT_PREFIX}${pickId}`, chatOptions: options };
  if (source?.chat?.kind === 'none') return { chat: CHAT_NONE, chatOptions: options };
  if (source?.chat?.kind !== 'same') return { chat: CHAT_NEW, chatOptions: options };
  if (!saved) return { chat: CHAT_SAME, chatOptions: options };
  if (choices.some(item => item.id === saved)) return { chat: `${CHAT_PREFIX}${saved}`, chatOptions: options };
  return { chat: CHAT_MISSING, chatOptions: [...options, { value: CHAT_MISSING, label: t('workPanels.schedule.chat.missing') }], chatMissingId: saved };
}

function buildForm(source?: ScheduleView, pickId?: string): FormState {
  const snapshot = app.snapshot!;
  // Centralize remote precheck editability here.
  const checkLocked = window.lair.remote.mode === 'remote' && !remoteTempOpen();
  const defaults = snapshot.newChatDefault;
  const scheduleDefault = snapshot.scheduleDefault;
  const engine: EngineId = source?.engine ?? scheduleDefault?.engine ?? defaults.engine;
  const wall = zoneWall(1);
  const at = source?.repeat.kind === 'once' ? source.repeat.at : '';
  const repeat = source?.repeat;
  const timeOf = repeat && 'time' in repeat ? repeat.time : '';
  const folders = folderOptions(source?.projectPath ?? '');
  const untilFields = zoneFields(source?.stop?.until);
  const draft: FormState = {
    ...(source ? { id: source.id } : {}),
    requestId: crypto.randomUUID(),
    name: source?.name ?? '',
    prompt: source?.prompt ?? '',
    type: source?.script ? 'script' : source?.local ? 'local' : 'ai',
    ...(source?.script ? { savedKind: 'script' as const } : source?.local ? { savedKind: 'local' as const } : {}),
    taskKind: (source?.local || source?.script) && repeat && repeat.kind !== 'github' ? repeat.kind : 'every',
    url: '',
    ...(source?.script?.on ? { woken: { label: triggerText(source) ?? '', repeat: source.repeat } } : {}),
    every: repeat?.kind === 'every' ? String(repeat.seconds) : '15',
    command: '',
    timeout: String(source?.local?.timeoutSeconds ?? LOCAL_TIMEOUT_DEFAULT),
    commandState: source?.local || source?.script ? 'loading' : 'ready',
    commandError: '',
    kind: repeat && repeat.kind !== 'every' ? repeat.kind : 'daily',
    date: at ? at.slice(0, 10) : wall.date,
    time: timeOf || (at ? at.slice(11, 16) : `${pad(wall.hour)}:00`),
    minute: repeat?.kind === 'hourly' ? repeat.minute : 0,
    day: repeat?.kind === 'weekly' ? repeat.day : 1,
    event: repeat?.kind === 'github' ? repeat.event : 'pr-opened',
    branch: repeat?.kind === 'github' ? repeat.branch ?? '' : '',
    labels: repeat?.kind === 'github' ? (repeat.labels ?? []).join(', ') : '',
    authors: repeat?.kind === 'github' ? (repeat.authors ?? []).join(', ') : '',
    drafts: repeat?.kind === 'github' ? Boolean(repeat.drafts) : false,
    anyone: repeat?.kind === 'github' ? Boolean(repeat.anyone) : false,
    account: source && !source.engineAny ? source.account ?? '' : 'auto',
    tier: source ? source.engineAny?.tier : pickId ? undefined : scheduleDefault?.any,
    startFallback: source?.startFallback,
    // Imported tasks have empty folder strings. Match the first visible folder option.
    projectPath: source?.projectPath || (folders[0]?.path ?? ''),
    isolate: Boolean(source?.isolation),
    ...chatFields(source, pickId),
    notifyParent: source?.chat?.kind === 'same' && source.notifyParent === true,
    ...(source?.chat?.kind === 'same' && source.chat.sessionId ? { savedNotify: { sessionId: source.chat.sessionId, value: source.notifyParent === true } } : {}),
    repaintNotify: () => {},
    precheck: '', attach: source?.precheck?.attachOutput === true, checkLocked,
    precheckState: source?.precheck && !checkLocked ? 'loading' : 'ready', precheckError: '',
    stopMax: source?.stop?.maxRuns ? String(source.stop.maxRuns) : '',
    stopDate: untilFields.date, stopTime: untilFields.time,
    stopWhen: source?.stop?.when ?? '',
    ...(source?.stop?.until && untilFields.date ? { stopUntilSaved: { iso: source.stop.until, date: untilFields.date, time: untilFields.time } } : {}),
    error: '', saving: false,
    pick: () => ({ engine, model: '', effort: null, problem: '' }),
  };
  return draft;
}

/** Top type selector. */
function typeRow(draft: FormState): HTMLElement {
  const seg = panelSeg({ label: t('workPanels.schedule.type.label'), value: draft.type,
    options: (['ai', 'local', 'script'] as const).map(value => ({ value, label: t(`workPanels.schedule.type.${value}`) })),
    onChange: value => {
      if (form !== draft || draft.type === value) return;
      draft.type = value as FormState['type'];
      draft.error = '';
      draft.repaintNotify = () => {};
      paintForm();
      formHost.querySelector<HTMLElement>('.cron-form-type .se-opt.active')?.focus();
    } });
  const wrap = row(t('workPanels.schedule.type.label'), seg.el);
  wrap.classList.add('cron-form-type');
  return wrap;
}

/** Error row and cancel/save row. */
function formFooter(draft: FormState, beforeSave: () => void): HTMLElement[] {
  const message = node('p', 'cron-preview-warn');
  message.dataset.role = 'error'; message.setAttribute('role', 'alert'); message.hidden = true;

  const actions = node('div', 'cron-preview-actions');
  const cancel = node('button', 'cron-preview-clear', commonText('common.cancel'));
  cancel.type = 'button'; cancel.dataset.role = 'cancel';
  cancel.addEventListener('click', () => { if (draft.saving) return; form = null; formShown = false; paintForm(); leaveForm(draft.id); });
  const submit = node('button', 'cron-preview-create');
  submit.type = 'button'; submit.dataset.role = 'save';
  submit.addEventListener('click', () => { beforeSave(); void save(draft); });
  actions.append(cancel, submit);
  return [message, actions];
}

/**
 * Load saved values once. Use schedule-precheck-get local.command for commands and its script (URL, profile, trigger) plus task-action-get settings for scripts.
 * Populate current controls after a redraw.
 */
function readTaskSource(draft: FormState): void {
  if (draft.commandState !== 'loading' || !draft.id) return;
  const scripted = draft.savedKind === 'script';
  const settle = () => {
    for (const [role, value] of [['command', draft.command], ['url', draft.url]] as const) {
      const input = formHost.querySelector<HTMLInputElement>(`[data-role="${role}"]`);
      if (input) { input.value = value; input.disabled = false; }
    }
  };
  const fail = (reason: string) => {
    draft.commandState = 'failed';
    draft.commandError = t(scripted ? 'workPanels.schedule.script.loadFail' : 'workPanels.schedule.local.loadFail', { reason });
    if (draft.type !== 'ai') { draft.error = draft.commandError; paintError(); }
    settle();
  };
  const id = draft.id;
  void Promise.all([window.lair.request({ kind: 'schedule-precheck-get', id }), scripted ? window.lair.request({ kind: 'task-action-get', id }) : null]).then(([saved, action]) => {
    if (form !== draft || draft.commandState !== 'loading') return;
    const found = saved as unknown as { local?: { command: string }; script?: ScheduleScript } | null;
    if (scripted) {
      if (!found?.script) { fail(t('workPanels.schedule.script.remoteHint')); return; }
      const settings = (action as unknown as { settings?: TaskActionSettings } | null)?.settings;
      draft.script = found.script;
      draft.url = found.script.url ?? '';
      if (settings) draft.savedCommand = settings.command;
      draft.command = settings?.command ?? '';
    } else {
      if (!found?.local) { fail(t('workPanels.schedule.local.remoteHint')); return; }
      draft.command = found.local.command;
    }
    draft.commandState = 'ready';
    settle();
  }).catch(reason => {
    if (form === draft && draft.commandState === 'loading') fail(messageOf(reason));
  });
}

/** Frequency row offers interval seconds, once, hourly, daily, weekdays or weekly plus fields. Event-triggered tasks show only their trigger type. */
function taskRepeatRow(draft: FormState): HTMLElement {
  if (draft.woken) return row(t('workPanels.schedule.trigger.label'), node('span', '', draft.woken.label));
  const box = node('div', 'cron-preview-session-wrap');
  const hint = node('span', 'cron-preview-hint');
  const paint = () => {
    box.replaceChildren();
    hint.textContent = draft.taskKind === 'once' ? t('workPanels.schedule.whenHintOnce').trim() : '';
    hint.hidden = !hint.textContent;
    if (draft.taskKind !== 'every') { appendTimeFields(box, draft, draft.taskKind); return; }
    const every = inputField('number', draft.every, value => { draft.every = value; }, t('workPanels.schedule.local.interval'));
    every.min = '1'; every.max = String(SCHEDULE_EVERY_MAX); every.step = '1';
    box.append(every, node('span', 'cron-preview-label', t('workPanels.schedule.local.intervalUnit')));
  };
  const select = selectOf((['every', 'once', 'hourly', 'daily', 'weekdays', 'weekly'] as const).map(value => ({ value, label: repeatLabel(value) })), draft.taskKind, value => {
    draft.taskKind = value as FormState['taskKind']; paint();
  }, t('workPanels.schedule.repeatLabel'));
  const line = node('div', 'cron-preview-session-wrap');
  line.append(select, box);
  const wrap = row(t('workPanels.schedule.local.interval'), line);
  wrap.append(hint);
  paint();
  return wrap;
}

/** Command and script fields cover type, name, frequency, command, script start URL, folder and command timeout. Omit AI-only fields. */
function paintTaskForm(draft: FormState): void {
  const scripted = draft.type === 'script';
  const card = node('div', 'cron-preview');
  card.tabIndex = -1;
  const header = node('div', 'cron-preview-header');
  header.append(node('span', 'cron-preview-human', draft.id ? t('workPanels.schedule.edit') : t('workPanels.schedule.new')), node('span', 'cron-tz-label', app.snapshot!.scheduleZone));

  const name = node('input', 'cron-preview-name');
  name.type = 'text'; name.placeholder = t('workPanels.schedule.namePlaceholder'); name.value = draft.name; name.maxLength = 80;
  name.setAttribute('aria-label', t('workPanels.schedule.nameAria'));
  name.addEventListener('input', () => { draft.name = name.value; });

  const commandLabel = t(scripted ? 'workPanels.schedule.script.command' : 'workPanels.schedule.local.command');
  const command = inputField('text', draft.command, value => { draft.command = value; }, commandLabel);
  command.dataset.role = 'command'; command.spellcheck = false; command.maxLength = PRECHECK_COMMAND_MAX;
  command.disabled = draft.commandState === 'loading';

  const url = inputField('url', draft.url, value => { draft.url = value; }, t('workPanels.schedule.script.url'));
  url.dataset.role = 'url'; url.spellcheck = false;
  url.disabled = draft.commandState === 'loading';

  const folders = folderOptions(draft.projectPath);
  const folderSelect = selectOf(folders.map(item => ({ value: item.path, label: item.label })), draft.projectPath, value => { draft.projectPath = value; }, t('workPanels.schedule.folder'));
  folderSelect.disabled = !folders.length;

  const timeout = inputField('number', draft.timeout, value => { draft.timeout = value; }, t('workPanels.schedule.local.timeout'));
  timeout.min = '1'; timeout.max = String(LOCAL_TIMEOUT_MAX); timeout.step = '1';

  card.append(header,
    // Prevent saved script type changes to preserve URL and integration settings.
    ...(draft.savedKind === 'script' ? [] : [typeRow(draft)]), name,
    taskRepeatRow(draft),
    row(commandLabel, command, scripted ? '' : t('workPanels.schedule.local.exitHint')),
    ...(scripted ? [row(t('workPanels.schedule.script.url'), url, t('workPanels.schedule.script.urlHint'))] : []),
    row(t('workPanels.schedule.folder'), folderSelect, folders.length ? '' : t('workPanels.schedule.noFolders')),
    ...(scripted ? [] : [row(t('workPanels.schedule.local.timeout'), timeout)]),
    ...formFooter(draft, () => {}));
  formHost.append(panelBack(t('workPanels.schedule.back'), () => { formBack(); }));
  formHost.append(card);
  if (draft.commandState === 'failed') draft.error = draft.commandError;
  paintError();
  readTaskSource(draft);
  name.focus();
}

function paintForm() {
  formHost.replaceChildren();
  const draft = form;
  if (!draft) return;
  if (draft.type !== 'ai') { paintTaskForm(draft); return; }
  const snapshot = app.snapshot!;
  const source = draft.id ? snapshot.schedules.find(item => item.id === draft.id) : undefined;
  const defaults = snapshot.newChatDefault;
  const seed = source ? undefined : draft.seed;
  const startEngine: EngineId = source?.engine ?? seed?.engine ?? snapshot.scheduleDefault?.engine ?? defaults.engine;
  const sameChat = () => draft.chat !== CHAT_NEW && draft.chat !== CHAT_NONE;
  const pickerHost = node('div');
  const chooseModel = (choice: ModelChoice, keepSaved = false) => modelChoiceBox(choice,
    t('workPanels.schedule.modelAria'), true, draft.account === 'auto', keepSaved);
  const account = draft.account && draft.account !== 'auto' ? draft.account : undefined;
  let picker = chooseModel({ engine: startEngine, model: source?.model ?? seed?.model ?? defaults.models[startEngine],
    effort: source?.effort ?? seed?.effort ?? null, account }, Boolean(source));
  draft.pick = () => {
    const choice = picker.get();
    return draft.tier || pickedChatId(draft) ? { ...choice, problem: '' } : choice;
  };

  const card = node('div', 'cron-preview');
  card.tabIndex = -1;
  const header = node('div', 'cron-preview-header');
  const title = node('span', 'cron-preview-human', draft.id ? t('workPanels.schedule.edit') : t('workPanels.schedule.new'));
  header.append(title, node('span', 'cron-tz-label', snapshot.scheduleZone));
  // Display only saved next run values. Hide without calculating for new schedules or missing nextAt.
  if (draft.id && source?.nextAt) header.append(node('span', 'cron-preview-next', t('workPanels.schedule.nextRun', { when: whenText(source.nextAt) })));
  card.append(header);

  const name = node('input', 'cron-preview-name');
  name.type = 'text'; name.placeholder = t('workPanels.schedule.namePlaceholder'); name.value = draft.name; name.maxLength = 80;
  name.setAttribute('aria-label', t('workPanels.schedule.nameAria'));
  name.addEventListener('input', () => { draft.name = name.value; });
  // Backend limits use UTF-16 units like maxLength.
  const prompt = node('textarea', 'cron-preview-prompt-edit cron-preview-prompt-big');
  prompt.placeholder = t('workPanels.schedule.promptPlaceholder'); prompt.value = draft.prompt; prompt.maxLength = SCHEDULE_PROMPT_MAX;
  prompt.setAttribute('aria-label', t('workPanels.schedule.promptAria'));
  const promptCountText = () => t('workPanels.schedule.promptCount', { n: prompt.value.length.toLocaleString(), max: SCHEDULE_PROMPT_MAX.toLocaleString() });
  const promptCount = node('span', 'cron-prompt-count', promptCountText());
  prompt.addEventListener('input', () => { draft.prompt = prompt.value; promptCount.textContent = promptCountText(); });
  const expandButton = node('button', 'cron-card-btn', t('workPanels.schedule.promptExpand'));
  expandButton.type = 'button'; expandButton.setAttribute('aria-pressed', 'false');
  expandButton.addEventListener('click', () => {
    const expanded = prompt.classList.toggle('is-expanded');
    prompt.style.height = '';
    expandButton.setAttribute('aria-pressed', String(expanded));
    expandButton.textContent = t(expanded ? 'workPanels.schedule.promptShrink' : 'workPanels.schedule.promptExpand');
  });
  const promptTools = node('div', 'cron-prompt-tools');
  promptTools.append(node('span', 'cron-prompt-hint', t('workPanels.schedule.promptResizeHint')), node('span', 'cron-prompt-fill'), promptCount, expandButton);

  const repeatSelect = selectOf((['once', 'hourly', 'daily', 'weekdays', 'weekly', 'github'] as FormState['kind'][]).map(value => ({ value, label: repeatLabel(value) })), draft.kind, value => {
    draft.kind = value as FormState['kind']; paintRepeat();
  }, t('workPanels.schedule.repeatLabel'));
  const repeatBox = node('div', 'cron-preview-session-wrap');
  // One frequency row with selector and repeatBox fields. The header badge shows the time zone. Show a hint only for one-time schedules.
  const repeatLine = node('div', 'cron-preview-session-wrap');
  repeatLine.append(repeatSelect, repeatBox);
  const whenRow = row(t('workPanels.schedule.when'), repeatLine);
  const whenHintEl = node('span', 'cron-preview-hint');
  whenRow.append(whenHintEl);
  const githubHost = node('div');
  const precheckHost = node('div', 'cron-preview-meta-row cron-more-section');
  const stopHost = node('div', 'cron-preview-meta-row cron-more-section');
  const moreHost = node('details', 'cron-more');
  const moreBadges = node('span', 'cron-more-badges');
  /** Recount advanced settings badges only on initial render and details toggle, never per input. */
  const paintBadges = () => {
    const badges: string[] = [];
    const hasCheck = draft.kind !== 'github' && !precheckHost.hidden
      && ((draft.checkLocked || draft.precheckState === 'loading')
        ? Boolean(app.snapshot?.schedules.find(item => item.id === draft.id)?.precheck)
        : draft.precheck.trim() !== '');
    if (hasCheck) badges.push(t('workPanels.schedule.badge.precheck'));
    if (draft.kind !== 'once' && (draft.stopMax || draft.stopDate || draft.stopTime || draft.stopWhen)) {
      badges.push(draft.stopMax ? t('workPanels.schedule.badge.stopRuns', { n: draft.stopMax }) : t('workPanels.schedule.badge.stop'));
    }
    if (draft.isolate && !draftNoFolder(draft)) badges.push(t('workPanels.schedule.badge.isolate'));
    moreBadges.replaceChildren(...badges.map(text => node('span', 'cron-more-badge', text)));
  };
  const paintGithub = () => {
    githubHost.replaceChildren();
    githubHost.hidden = draft.kind !== 'github';
    if (draft.kind !== 'github') return;
    const labelOf = (key: ScheduleGithubEvent) => ({ value: key, label: githubEventLabel(key) });
    githubHost.append(row(t('workPanels.schedule.gh.event'), selectOf((['pr-opened', 'checks-failed', 'issue-labeled'] as ScheduleGithubEvent[]).map(labelOf), draft.event, value => {
      draft.event = value as ScheduleGithubEvent; paintGithub();
    }, t('workPanels.schedule.gh.eventAria')), `${t('workPanels.schedule.ghNote')} ${t(`workPanels.schedule.ghRule.${draft.event}`)}`));
    if (draft.event === 'issue-labeled') {
      githubHost.append(row(t('workPanels.schedule.gh.labels'), inputField('text', draft.labels, value => { draft.labels = value; }, t('workPanels.schedule.gh.labels')), t('workPanels.schedule.gh.labelsHint')));
    } else {
      githubHost.append(row(t('workPanels.schedule.gh.branch'), inputField('text', draft.branch, value => { draft.branch = value; }, t('workPanels.schedule.gh.branch')), t('workPanels.schedule.gh.branchHint')));
    }
    githubHost.append(row(t('workPanels.schedule.gh.authors'), inputField('text', draft.authors, value => { draft.authors = value; }, t('workPanels.schedule.gh.authors')),
      t(draft.event === 'issue-labeled' ? 'workPanels.schedule.gh.authorsHintLabel' : 'workPanels.schedule.gh.authorsHintPr')));
    if (draft.event === 'pr-opened') {
      const drafts = node('label', 'cron-preview-recurring');
      const draftBox = node('input');
      draftBox.type = 'checkbox'; draftBox.checked = draft.drafts;
      draftBox.addEventListener('change', () => { draft.drafts = draftBox.checked; });
      drafts.append(draftBox, node('span', '', t('workPanels.schedule.gh.drafts')));
      githubHost.append(drafts);
    }
    const anyone = node('label', 'cron-preview-recurring');
    const anyoneBox = node('input');
    anyoneBox.type = 'checkbox'; anyoneBox.checked = draft.anyone;
    anyoneBox.addEventListener('change', () => { draft.anyone = anyoneBox.checked; paintGithubWarn(); });
    anyone.append(anyoneBox, node('span', '', t('workPanels.schedule.gh.anyone')));
    const warn = node('p', 'cron-preview-warn');
    warn.dataset.role = 'github-warn';
    githubHost.append(anyone, warn);
    paintGithubWarn();
  };
  const paintGithubWarn = () => {
    const warn = githubHost.querySelector<HTMLElement>('[data-role="github-warn"]');
    if (!warn) return;
    const lines = draft.anyone ? [t('workPanels.schedule.gh.warnPublic')] : [];
    warn.textContent = lines.join(' ');
    warn.hidden = !lines.length;
  };
  const paintRepeat = () => {
    repeatBox.replaceChildren();
    repeatBox.hidden = draft.kind === 'github';
    whenHintEl.textContent = draft.kind === 'once' ? t('workPanels.schedule.whenHintOnce').trim() : '';
    whenHintEl.hidden = !whenHintEl.textContent;
    stopHost.hidden = draft.kind === 'once';
    precheckHost.hidden = draft.kind === 'github' || (draft.checkLocked && !draft.id);
    paintGithub();
    paintBadges();
    if (draft.kind === 'github') return;
    appendTimeFields(repeatBox, draft, draft.kind);
  };
  paintRepeat();
  const repeatHint = node('span', 'cron-preview-hint');
  whenRow.append(repeatHint);
  /** Disable GitHub events outside Git folders. Revert existing GitHub selections to daily. */
  const syncGit = () => {
    const git = isGit(draft.projectPath);
    const option = Array.from(repeatSelect.options).find(item => item.value === 'github');
    if (option) option.disabled = !git;
    repeatHint.textContent = git ? '' : t('workPanels.schedule.ghNoGit');
    if (!git && draft.kind === 'github') { draft.kind = 'daily'; repeatSelect.value = 'daily'; paintRepeat(); }
  };
  // Set order once in card.append below, header, frequency row, GitHub fields, name, large content field, summary, advanced settings, error and save row.

  // Reuse draft.chatOptions from form opening. Selection updates only guidance, description and isolation wording.
  const chatHint = node('span', 'cron-preview-hint');
  const chatNote = node('span', 'cron-preview-hint');
  const chatDiff = node('div');
  const isChatSame = sameChat;
  const isolationLabel = node('span', '', isolationText(draft.projectPath, isChatSame()));
  // Sync isolation visibility. Populate the field upon creation below.
  let syncIsolation = () => {};
  const paintChat = () => {
    const same = isChatSame();
    chatHint.textContent = t(draft.chat === CHAT_NONE ? 'workPanels.schedule.chat.hintNone' : same ? 'workPanels.schedule.chat.hintSame' : 'workPanels.schedule.chat.hintNew');
    chatNote.textContent = same ? t('workPanels.schedule.chat.pinnedTarget') : '';
    chatNote.hidden = !same;
    // Show schedule differences only for a specific conversation. Recompare against current form engine, account and folder.
    chatDiff.replaceChildren(...chatDiffLines(draft).map(line => node('div', 'cron-preview-hint', line)));
    chatDiff.hidden = !chatDiff.childElementCount;
    isolationLabel.textContent = isolationText(draft.projectPath, same);
    syncIsolation();
  };
  const notifyRow = node('div');
  const notifyLabel = node('label', 'cron-preview-recurring');
  const notifyBox = node('input');
  notifyBox.type = 'checkbox'; notifyBox.checked = draft.notifyParent;
  notifyBox.addEventListener('change', () => { draft.notifyParent = notifyBox.checked; });
  notifyLabel.append(notifyBox, node('span', '', t('workPanels.schedule.chat.notifyParent')));
  notifyRow.append(notifyLabel, node('div', 'cron-preview-hint', t('workPanels.schedule.chat.notifyParentHint')));
  draft.repaintNotify = () => { notifyRow.hidden = !notifyShown(draft); notifyBox.checked = draft.notifyParent; };
  const chatSelect = selectOf(draft.chatOptions, draft.chat, value => {
    pickChat(draft, value);
    if (sameChat()) draft.tier = undefined;
    paintEngine(); paintChat(); draft.repaintNotify();
  }, t('workPanels.schedule.chat.label'));
  const chatRow = row(t('workPanels.schedule.chat.label'), chatSelect);
  chatRow.append(chatHint, chatNote, chatDiff);
  draft.repaintNotify();

  const accountBox = node('div', 'cron-preview-session-wrap');
  const paintAccount = () => {
    accountBox.replaceChildren();
    if (pickedChatId(draft) !== undefined) {
      // For a specific continuation, keep the conversation account or use automatic. Automatic switches only if that account is blocked.
      const chatSelectOptions = [{ value: 'auto', label: accountAutoLabel() }, { value: '', label: t('workPanels.schedule.accountChat') }];
      const chatAccount = selectOf(chatSelectOptions, draft.account === 'auto' ? 'auto' : '', value => { draft.account = value; paintSummary(); },
        t('workPanels.schedule.account'));
      accountBox.append(node('span', 'cron-preview-label', t('workPanels.schedule.account')), chatAccount);
      accountBox.hidden = false;
      return;
    }
    accountBox.hidden = false;
    const engine = picker.get().engine;
    const accounts: EngineAccountView[] = shownAccounts(snapshot.engines[engine]?.accounts ?? []);
    // Require reselection for deleted additional accounts without substituting engine login.
    if (draft.account && draft.account !== 'auto' && !accounts.some(item => item.id === draft.account)) draft.account = null;
    // Rebuild model selection using account readiness, available models and reasoning effort.
    picker.setAccount(draft.account === 'auto' ? undefined : draft.account || undefined, draft.account === 'auto');
    // Require selection even without extra accounts. Show a placeholder for null and block saving.
    const removed = loginRemoved(engine);
    const options = [
      { value: 'auto', label: accountAutoLabel() },
      ...(draft.account === null ? [{ value: UNSET_ACCOUNT, label: t('workPanels.schedule.accountUnset') }] : []),
      { value: '', label: removed ? t('workPanels.schedule.loginRemovedNamed', { name: loginLabel(engine) }) : loginLabel(engine) },
      ...accounts.map(item => ({ value: item.id, label: item.name })),
    ];
    const select = selectOf(draft.tier ? options.slice(0, 1) : options, draft.account ?? UNSET_ACCOUNT, value => { draft.account = value === UNSET_ACCOUNT ? null : value; picker.setAccount(draft.account === 'auto' ? undefined : draft.account || undefined, draft.account === 'auto'); paintSummary(); },
      t('workPanels.schedule.accountAria', { engine: engineDisplayName(engine) }));
    select.disabled = draft.tier !== undefined;
    // Prevent new selection of removed engine logins while still displaying values in saved schedules.
    const keepsLogin = Boolean(draft.id) && draft.account === '';
    Array.from(select.options).forEach(option => { if (option.value === '' && removed && !keepsLogin) option.disabled = true; });
    accountBox.append(node('span', 'cron-preview-label', t('workPanels.schedule.account')), select);
  };
  const engines = visibleEngineIds(snapshot.engines, startEngine, snapshot.engineEnabled);
  const engineSelect = selectOf([{ value: 'any', label: t('workPanels.schedule.engineAny') },
    ...engines.map(value => ({ value, label: engineDisplayName(value) }))], draft.tier ? 'any' : startEngine, value => {
    if (value === 'any') {
      draft.tier = snapshot.scheduleDefault?.any ?? 'mid';
      draft.account = 'auto';
    } else {
      draft.tier = undefined;
      const engine = value as EngineId;
      if (engine !== picker.get().engine) {
        draft.account = 'auto';
        picker = chooseModel({ engine, model: defaults.models[engine], effort: null });
      }
    }
    paintEngine();
  }, t('workPanels.schedule.modelAria'));
  const paintEngine = () => {
    const tier = draft.tier;
    engineSelect.options[0]!.disabled = sameChat();
    engineSelect.value = tier ? 'any' : picker.get().engine;
    pickerHost.replaceChildren(tier ? scheduleTierPicker(tier, value => { draft.tier = value; paintSummary(); }) : picker.el);
    paintAccount();
    syncWarning();
    paintSummary();
  };
  pickerHost.addEventListener('click', () => paintSummary());
  pickerHost.addEventListener('change', () => paintSummary());

  const fallbackLabel = recoveryText('recovery.schedule.startFallback');
  const fallbackWarning = node('div', 'cron-sum-row cron-preview-hint', recoveryText('recovery.settings.order.warn'));
  const syncWarning = () => { fallbackWarning.hidden = !draft.tier && !(draft.startFallback ?? snapshot.recovery.startFallback); };
  const fallback = selectOf([
    { value: '', label: recoveryText('recovery.schedule.startFallback.inherit') },
    { value: 'on', label: recoveryText('recovery.schedule.startFallback.on') },
    { value: 'off', label: recoveryText('recovery.schedule.startFallback.off') },
  ], draft.startFallback === undefined ? '' : draft.startFallback ? 'on' : 'off', value => {
    draft.startFallback = value === '' ? undefined : value === 'on';
    syncWarning();
  }, fallbackLabel);
  syncWarning();

  const folders = folderOptions(draft.projectPath);
  const folderSelect = selectOf(folders.map(item => ({ value: item.path, label: item.label })), draft.projectPath, value => {
    draft.projectPath = value; paintChat(); syncGit(); paintSummary();
  }, t('workPanels.schedule.folder'));
  if (!folders.length) folderSelect.disabled = true;

  // Three run summary rows with label, single-line value and Change. Expand existing fields below using only hidden and aria-expanded for state.
  const sumValues = { chat: node('span', 'cron-sum-val'), model: node('span', 'cron-sum-val'), folder: node('span', 'cron-sum-val') };
  const paintSummary = () => {
    const choice = picker.get();
    const accountText = accountBox.querySelector('select')?.selectedOptions[0]?.textContent ?? '';
    const values = {
      chat: draft.chatOptions.find(item => item.value === draft.chat)?.label ?? '',
      model: draft.tier ? [t('workPanels.schedule.engineAny'), t(`workPanels.schedule.tier.${draft.tier}`), accountAutoLabel()].join(' · ')
        : pickedChatId(draft) ? t('workPanels.schedule.chat.pinnedTarget')
        : [targetLabel(choice.engine, choice.model), ...(choice.effort ? [choice.effort] : []), ...(accountText ? [accountText] : [])].join(' · '),
      folder: folderSelect.selectedOptions[0]?.textContent || t('workPanels.schedule.noFolders'),
    };
    for (const key of ['chat', 'model', 'folder'] as const) { sumValues[key].textContent = values[key]; sumValues[key].title = values[key]; }
  };
  const summarize = (labelKey: 'workPanels.schedule.summary.chat' | 'workPanels.schedule.summary.model' | 'workPanels.schedule.summary.folder', value: HTMLElement, body: HTMLElement) => {
    const item = node('div', 'cron-sum-item');
    const line = node('div', 'cron-sum-row');
    const change = node('button', 'cron-card-btn cron-sum-change', t('workPanels.schedule.change'));
    change.type = 'button'; change.setAttribute('aria-expanded', 'false');
    body.hidden = true; body.classList.add('cron-sum-body');
    const setOpen = (openNow: boolean) => {
      body.hidden = !openNow;
      change.setAttribute('aria-expanded', String(openNow));
      change.textContent = t(openNow ? 'workPanels.schedule.changeDone' : 'workPanels.schedule.change');
    };
    change.addEventListener('click', () => setOpen(!!body.hidden));
    line.append(node('span', 'cron-sum-label', t(labelKey)), value, change);
    item.append(line, body);
    return { el: item, setOpen };
  };
  const chatBody = node('div'); chatBody.append(chatRow, notifyRow);
  const modelBody = node('div');
  modelBody.append(engineSelect, pickerHost, accountBox, row(fallbackLabel, fallback),
    node('div', 'cron-preview-hint', t('workPanels.schedule.engineFixedHint')));
  const folderBody = node('div'); folderBody.append(row(t('workPanels.schedule.folder'), folderSelect, folders.length ? '' : t('workPanels.schedule.noFolders')));
  const chatSum = summarize('workPanels.schedule.summary.chat', sumValues.chat, chatBody);
  const modelSum = summarize('workPanels.schedule.summary.model', sumValues.model, modelBody);
  modelSum.el.insertBefore(fallbackWarning, modelBody);
  const folderSum = summarize('workPanels.schedule.summary.folder', sumValues.folder, folderBody);
  const summary = node('div', 'cron-summary');
  summary.append(chatSum.el, modelSum.el, folderSum.el);
  /** Expand blocked rows on initial render and Save for missing accounts, model issues, missing folders or conversations and settings differences. */
  const openProblems = () => {
    if ((!draft.tier && !pickedChatId(draft) && draft.account === null) || draft.pick().problem) modelSum.setOpen(true);
    if (!folders.length || !draft.projectPath) folderSum.setOpen(true);
    if (draft.chat === CHAT_MISSING || chatDiffLines(draft).length) chatSum.setOpen(true);
  };

  paintEngine();
  syncGit();
  paintChat();
  paintSummary();

  // Show prechecks under advanced settings only for timed schedules. Read-only remote views (checkLocked) see only whether one exists.
  precheckHost.append(node('span', 'cron-preview-label', draft.checkLocked ? t('workPanels.schedule.precheck.remoteSet') : t('workPanels.schedule.precheck.summary')));
  if (draft.checkLocked) {
    precheckHost.append(node('span', 'cron-preview-hint', t('workPanels.schedule.precheck.remoteHint')));
  } else {
    const commandInput = inputField('text', draft.precheck, value => { draft.precheck = value; }, t('workPanels.schedule.precheck.command'));
    commandInput.placeholder = t('workPanels.schedule.precheck.placeholder');
    commandInput.disabled = draft.precheckState === 'loading';
    precheckHost.append(row(t('workPanels.schedule.precheck.command'), commandInput));
    const attachLabel = node('label', 'cron-preview-recurring');
    const attachBox = node('input');
    attachBox.type = 'checkbox'; attachBox.checked = draft.attach;
    attachBox.addEventListener('change', () => { draft.attach = attachBox.checked; });
    attachLabel.append(attachBox, t('workPanels.schedule.precheck.attach'));
    precheckHost.append(attachLabel, node('div', 'cron-preview-hint', t('workPanels.schedule.precheck.hint')), node('div', 'cron-preview-hint', t('workPanels.schedule.precheck.hintFail')));
    // Offer the example only on Mac and Linux for POSIX syntax. Convert query failures to 2 to avoid hiding them as no work (1).
    if (window.lair.platform !== 'win32') {
      const examples: Array<[string, string]> = [
        [t('workPanels.schedule.precheck.exampleIssue'), `out=$(gh issue list --label ready --state open --json number -q '.[].number') || exit 2; [ -n "$out" ]`],
        [t('workPanels.schedule.precheck.examplePr'), `out=$(gh pr list --search 'review-requested:@me' --json number -q '.[].number') || exit 2; [ -n "$out" ]`],
      ];
      const exampleRow = node('div', 'cron-preview-session-wrap');
      for (const [label, command] of examples) {
        const button = node('button', 'cron-card-btn', label);
        button.type = 'button';
        button.addEventListener('click', () => {
          if (draft.precheckState !== 'ready') return;
          draft.precheck = command; commandInput.value = command; moreHost.open = true;
        });
        exampleRow.append(button);
      }
      precheckHost.append(exampleRow);
    }
    // Fetch saved command text via schedule-precheck-get only locally or remotely with temporary preview support.
    if (draft.precheckState === 'loading' && draft.id) {
      void window.lair.request({ kind: 'schedule-precheck-get', id: draft.id }).then(result => {
        if (form !== draft) return;
        const found = (result as { precheck?: { command: string; attachOutput?: true } } | null)?.precheck;
        draft.precheck = found?.command ?? ''; draft.attach = found?.attachOutput === true; draft.precheckState = 'ready';
        commandInput.value = draft.precheck; commandInput.disabled = false; attachBox.checked = draft.attach;
        paintBadges();
      }).catch(reason => {
        if (form !== draft) return;
        draft.precheckState = 'failed'; draft.precheckError = t('workPanels.schedule.precheck.loadFail', { reason: messageOf(reason) });
        if (draft.type === 'ai') { draft.error = draft.precheckError; paintError(); }
      });
    }
  }
  precheckHost.hidden = draft.kind === 'github' || (draft.checkLocked && !draft.id);

  // Stop settings under advanced options. Enter end time in scheduleZone as for prechecks and one-time runs.
  stopHost.append(node('span', 'cron-preview-label', t('workPanels.schedule.stop.summary')));
  const maxInput = inputField('number', draft.stopMax, value => { draft.stopMax = value; }, t('workPanels.schedule.stop.maxRuns'));
  maxInput.min = '1'; maxInput.max = '999'; maxInput.step = '1';
  stopHost.append(row(t('workPanels.schedule.stop.maxRuns'), maxInput, t('workPanels.schedule.stop.maxRunsHint')));
  const untilBox = node('div', 'cron-preview-session-wrap');
  untilBox.append(inputField('date', draft.stopDate, value => { draft.stopDate = value; }, t('workPanels.schedule.stop.untilDate')));
  appendTimeFields(untilBox, draft, 'until');
  stopHost.append(row(t('workPanels.schedule.stop.until'), untilBox, t('workPanels.schedule.stop.untilHint', { zone: snapshot.scheduleZone })));
  const whenInput = node('textarea', 'cron-preview-prompt-edit');
  whenInput.placeholder = t('workPanels.schedule.stop.whenPlaceholder'); whenInput.value = draft.stopWhen; whenInput.rows = 2; whenInput.maxLength = 500;
  whenInput.setAttribute('aria-label', t('workPanels.schedule.stop.when'));
  whenInput.addEventListener('input', () => { draft.stopWhen = whenInput.value; });
  stopHost.append(row(t('workPanels.schedule.stop.when'), whenInput, t('workPanels.schedule.stop.whenHint')));
  stopHost.hidden = draft.kind === 'once';

  const check = node('label', 'cron-preview-recurring');
  const box = node('input');
  box.type = 'checkbox'; box.checked = draft.isolate;
  box.addEventListener('change', () => { draft.isolate = box.checked; });
  check.append(box, isolationLabel);
  // Hide worktree and copy isolation for folderless runs without a source folder. Omit on save too (inputOf).
  syncIsolation = () => {
    const hidden = draftNoFolder(draft);
    check.hidden = hidden;
    box.disabled = hidden;
    paintBadges();
  };
  syncIsolation();

  // Collapsed advanced details contain isolation, precheck and stop in order. Indicate values by badge without auto-expanding.
  const moreSummary = node('summary', 'cron-more-summary');
  moreSummary.append(node('span', 'cron-preview-label', t('workPanels.schedule.more')), moreBadges);
  moreHost.append(moreSummary, check, precheckHost, stopHost);
  moreHost.addEventListener('toggle', paintBadges);
  paintBadges();

  // Order the header, type, frequency with GitHub controls, name, large content field and toolbar, run summary, advanced settings, error and sticky save row.
  // Recheck and expand blocked rows before saving without changing save itself.
  card.append(typeRow(draft), whenRow, githubHost, name, prompt, promptTools, summary, moreHost, ...formFooter(draft, openProblems));
  openProblems();
  formHost.append(panelBack(t('workPanels.schedule.back'), () => { formBack(); }));
  formHost.append(card);
  paintError();
  name.focus();
}

/** Shared by Edit in the row overflow and context menus. */
export function editSchedule(schedule: ScheduleView): void {
  // Prevent remote editing because unavailable script source would be overwritten.
  const current = app.snapshot?.schedules.find(item => item.id === schedule.id) ?? schedule;
  if (remoteWindow() && current.script) return;
  form = buildForm(current);
  formShown = true;
  setListDetail(schedule.id);
  paintList();
  paintForm();
  scheduleRender();
}

/** New schedule buttons in the header and empty list reveal existing drafts without recreating them. */
function openNewSchedule(): void {
  if (!app.snapshot || app.backendUnavailable || !inputOpen()) return;
  if (form) {
    formShown = true;
    paintList();
    formHost.querySelector<HTMLElement>('.cron-preview-name')?.focus();
    return;
  }
  form = buildForm();
  formShown = true;
  paintList();
  paintForm();
}

/** Back hides only the form and retains the draft. */
function formBack(): void { formShown = false; leaveForm(form?.id); }

/** Esc first leaves a text field while keeping the form and draft, then hides the form. Outside the form, return from details to list. Return true if handled. */
export function scheduleBack(): boolean {
  if (!formShown) return listBack();
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches('input, textarea, select') && formHost.contains(active)) {
    formHost.querySelector<HTMLElement>('.cron-preview')?.focus({ preventScroll: true });
    return true;
  }
  formBack();
  return true;
}

/**
 * Sidebar conversation context action opens the schedule panel and selects this conversation for continuation in a new schedule.
 * Use the same sessionState read as opening a conversation once for engine, model, effort, account and folder. On failure select only the conversation without app defaults.
 */
export function startScheduleFromChat(sessionId: string): void {
  if (!app.snapshot || app.backendUnavailable || form?.saving) return;
  openSchedulePanel();
  const draft = buildForm(undefined, sessionId);
  form = draft;
  formShown = true;
  paintList();
  paintForm();
  scheduleRender();
  void window.lair.sessionState(sessionId, 1).then(value => {
    const session = value.session;
    if (form !== draft) return;
    if (session?.id !== sessionId || pickedChatId(draft) !== sessionId) return;
    draft.seed = { engine: engineIdOf(session.engine), model: session.model, effort: session.effort ?? null, account: session.account ?? '', projectPath: session.projectPath };
    draft.projectPath = draft.seed.projectPath;
    paintForm();
  }).catch(() => { /* On read failure, leave only the conversation selected. */ });
}

/** Attach or detach via schedule-link changing only chat. Show success inline or the existing failure notice. Refresh the snapshot as after saving. */
async function linkScheduleToChat(entry: ScheduleMenuEntry, sessionId: string, attach: boolean): Promise<void> {
  if (app.backendUnavailable || busyIds.has(entry.id)) return;
  busyIds.add(entry.id); scheduleRender();
  try {
    await window.lair.request({ kind: 'schedule-link', id: entry.id, chat: attach ? { kind: 'same', sessionId } : { kind: 'none' } });
    toast(t(attach ? 'workPanels.schedule.chat.linkedToast' : 'workPanels.schedule.chat.unlinkedToast', { name: entry.name }), 3500);
  } catch (reason) {
    toast(t('workPanels.schedule.toast.changeFailed', { reason: messageOf(reason) }), 6000);
  } finally {
    busyIds.delete(entry.id);
    try { await refreshAllAndWait(); } catch { /* Reconcile on the next update. */ }
    scheduleRender();
  }
}

/**
 * Schedule submenu items for conversation rows.
 * Show attached schedules checked for detachment, others for attachment and creation for this conversation last. Keep the provider synchronous and lightweight.
 * Use only prebuilt items and linked IDs from schedule-marks.ts. Avoid schedule scans, IPC and disk. Apply disabled to all items.
 */
export function scheduleLinkMenu(summary: SessionSummary, disabled: string | undefined): MenuItem[] {
  const linked = scheduleLinkedIds(summary.id);
  const entries = scheduleMenuEntries();
  const items: MenuItem[] = [];
  const pick = (entry: ScheduleMenuEntry, attach: boolean): MenuItem => ({
    label: entry.name,
    checked: !attach,
    hint: attach ? t('workPanels.schedule.chat.menuLinkHint')
      + (entry.projectPath !== summary.projectPath ? t('workPanels.schedule.chat.menuLinkHintFolder') : '')
      + (entry.done ? t('workPanels.schedule.chat.menuLinkHintDone') : '')
      : t('workPanels.schedule.chat.menuLinkedHint'),
    disabled: disabled ?? (busyIds.has(entry.id) ? contextText('contextMenu.blocked.busy') : undefined),
    run: () => { void linkScheduleToChat(entry, summary.id, attach); },
  });
  for (const entry of entries) if (linked.has(entry.id)) items.push(pick(entry, false));
  for (const entry of entries) if (!linked.has(entry.id)) items.push(pick(entry, true));
  items.push({ label: t('workPanels.schedule.chat.fromChat'), icon: 'clock', disabled, run: () => startScheduleFromChat(summary.id) });
  return items;
}

function build() {
  if (built) return;
  built = true;
  formHost = buildScheduleList(el('schedule-body')).formHost;
  paintForm();
}

function setSplit(on: boolean) {
  document.getElementById('workspace')?.classList.toggle('split', on);
  document.getElementById('app')?.classList.toggle('panel-open', on);
}

/** Open schedules and expand scheduleId if supplied by pending items or an OS notification. */
export function openSchedulePanel(scheduleId?: string, quiet = false) {

  // Capture the opener before state changes for focus restoration on close.
  noteOpener();
  build();
  if (!open) {
    // Close other right panels first to keep only one open.
    if (app.panel !== null) setPanel(null);
    open = true;
    setSplit(true);
  }
  // Show before focusing details or form controls.
  el('schedule-panel').classList.remove('hidden');
  if (scheduleId) reveal(scheduleId, quiet);
  else scheduleRender();
}

export function closeSchedulePanel() {
  if (!open) return;
  open = false;
  resetScheduleListView();
  if (app.panel === null) setSplit(false);
  scheduleRender();
  // Restore the suspended file view after rendering as on browser close. Keep it suspended when switching to the board or notepad.
  if (app.panel === null) closePanels(false);
}

export function schedulePanelOpen(): boolean { return open; }

/** Mark local task summaries stale on schedules notifications while closed or hidden. Reload once on visible render. */
let localStale = false;
/** Track a pending list read and whether notifications require one follow-up read. */
let localReading = false;
let localAgain = false;

/**
 * For local run history changes scoped to schedules, refresh summaries via schedule-list alone. Reload open detail history if its task summary changed.
 * While closed or hidden, only mark stale. Coalesce notifications during reads into one subsequent read. No timers or subscriptions.
 */
export function schedulesChanged(): void {
  if (!open || document.hidden || app.backendUnavailable) { localStale = true; return; }
  if (localReading) { localAgain = true; return; }
  localStale = false;
  localReading = true;
  // Retry failed reads on the next notification. Clear stale state to avoid retrying every render.
  void window.lair.request({ kind: 'schedule-list' }).then(result => {
    const views = (result as unknown as ScheduleListResult | null)?.schedules;
    if (!Array.isArray(views)) return;
    applyScheduleLocalStates(views);
    if (open) reloadLocalLog(views);
  }, () => undefined).finally(() => {
    localReading = false;
    if (localAgain) { localAgain = false; schedulesChanged(); }
  });
}

export function renderSchedulePanel() {
  const button = el('schedule-btn');
  // Close when another right panel opens and let that panel control the split indicator.
  if (open && app.panel !== null) { open = false; resetScheduleListView(); }
  // Refresh local task notifications received while closed or hidden once visible.
  if (open && localStale && !localReading && !document.hidden) schedulesChanged();
  const failing = (app.snapshot?.schedules ?? []).filter(item => (item.failSeq ?? 0) > (item.seenFailSeq ?? 0)).length;
  button.classList.toggle('active', open);
  button.title = failing ? shellText('shell.scheduleBtn.failing', { n: failing }) : shellText('shell.scheduleBtn.title');
  button.setAttribute('aria-label', button.title);
  const panel = el('schedule-panel');
  panel.classList.toggle('hidden', !open);
  if (!open) return;
  build();
  // Keep the split active while open even if disabled elsewhere.
  if (!document.getElementById('workspace')?.classList.contains('split')) setSplit(true);
  // Conversation list updates may change parent relationships. Refresh only parent notification checkbox visibility in the open form.
  form?.repaintNotify();
  el<HTMLButtonElement>('schedule-new').disabled = app.backendUnavailable || !inputOpen();
  paintImportButton();
  paintList();
}

/** Create the header Import button beside New task once at initial binding without changing the HTML template. */
let importButton: HTMLButtonElement | null = null;

function paintImportButton(): void {
  if (!importButton) return;
  const label = t('workPanels.schedule.transfer.import');
  if (importButton.title !== label) { importButton.title = label; importButton.setAttribute('aria-label', label); }
  importButton.disabled = importBlocked();
}

function buildImportButton(): void {
  const create = document.getElementById('schedule-new');
  if (!create || importButton) return;
  importButton = node('button', 'icon-btn');
  importButton.type = 'button';
  importButton.id = 'schedule-import';
  importButton.innerHTML = icon('upload-simple', 16);
  importButton.addEventListener('click', importTasks);
  create.before(importButton);
  paintImportButton();
}

export function wireSchedulePanel() {
  setScheduleListDeps({ edit: editSchedule, goTo: target => goTo(target, 'schedule'), modelLabel, formOpen: () => formShown, hideForm: () => { formShown = false; }, create: openNewSchedule });
  el('schedule-new').addEventListener('click', openNewSchedule);
  buildImportButton();
  el('schedule-btn').addEventListener('click', () => { if (open) closeSchedulePanel(); else openSchedulePanel(); });
  el('schedule-panel-close').addEventListener('click', closeSchedulePanel);
}
