// Summaries and detail logs for commands and scripts running without AI, including runs, gaps and effects.
// schedule-list.ts owns list and detail layout. Read and display schedule-local-log and list-effects here including script traces. Decide only by kind, result, cause and action.
import type { AutoGapView, AutoRunResult, AutoRunView, ScheduleLocalLog, ScheduleView } from '../shared/schedules.js';
import type { EffectRow, ListEffectsResult } from '../shared/requests/history-actions.js';
import { panelSeg } from './panel-kit.js';
import { app } from './state.js';
import { messageOf, node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t } from '../shared/i18n/work-panels.js';
import type { TaskRunTrace } from '../shared/task-actions.js';

/** Change text color only without border or background. */
export type LocalTone = '' | 'ok' | 'bad' | 'gap' | 'wait';
export interface LocalPart { text: string; tone: LocalTone }

const resultTone = (result: AutoRunResult): LocalTone => result === 'ok' ? 'ok' : result === 'empty' ? '' : 'bad';
export const localResultText = (result: AutoRunResult) => t(`workPanels.schedule.local.result.${result}`);

const formatters = new Map<string, { time: Intl.DateTimeFormat; day: Intl.DateTimeFormat }>();

/** Cache scheduleZone formatters per language and zone. Retry without a zone if invalid. */
function zoneFormats(): { time: Intl.DateTimeFormat; day: Intl.DateTimeFormat } {
  const zone = app.snapshot?.scheduleZone;
  const key = `${uiLocale()}|${zone ?? ''}`;
  let found = formatters.get(key);
  if (!found) {
    const make = (options: Intl.DateTimeFormatOptions) => {
      try { return new Intl.DateTimeFormat(uiLocale(), zone ? { ...options, timeZone: zone } : options); }
      catch { return new Intl.DateTimeFormat(uiLocale(), options); }
    };
    found = { time: make({ hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }), day: make({ month: 'numeric', day: 'numeric' }) };
    formatters.set(key, found);
  }
  return found;
}

/** Show seconds and prefix month/day when outside base day (today by default). */
export function secondsText(iso: string, base: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const { time, day } = zoneFormats();
  const dayText = day.format(date);
  return dayText === day.format(base) ? time.format(date) : `${dayText} ${time.format(date)}`;
}

export function rangeText(from: string, to: string): string {
  return `${secondsText(from)} ~ ${secondsText(to, new Date(from))}`;
}

/**
 * List and detail summary parts include type, interval, last result, gap count, disabled state and pending human input.
 * Put human input first in narrow truncated rows and last with a reason in detail.
 */
export function localSummaryParts(schedule: ScheduleView, head: string, detail?: { reason: string }): LocalPart[] {
  const state = schedule.localState;
  const parts: LocalPart[] = [{ text: head, tone: '' }];
  const waiting = schedule.script?.waiting === true;
  if (waiting && !detail) parts.push({ text: ' · ', tone: '' }, { text: t('workPanels.schedule.waiting'), tone: 'wait' });
  if (state?.lastAt) {
    parts.push({ text: ' · ', tone: '' }, { text: t('workPanels.schedule.local.sum.last', { time: secondsText(state.lastAt) }), tone: '' });
    if (state.lastResult) parts.push({ text: ' ', tone: '' }, { text: localResultText(state.lastResult), tone: resultTone(state.lastResult) });
  }
  if (state?.gapCount) parts.push({ text: ' · ', tone: '' }, { text: t('workPanels.schedule.local.sum.gaps', { n: state.gapCount }), tone: 'gap' });
  if (schedule.paused || schedule.done) parts.push({ text: ' · ', tone: '' }, { text: t('workPanels.schedule.off'), tone: '' });
  if (waiting && detail) parts.push({ text: ' · ', tone: '' },
    { text: detail.reason ? t('workPanels.schedule.waitingReason', { reason: detail.reason }) : t('workPanels.schedule.waiting'), tone: 'wait' });
  return parts;
}

/** Skip identical summary text to avoid rebuilding frequent task rows. */
export function paintLocalSummary(target: HTMLElement, parts: readonly LocalPart[]): void {
  const sig = JSON.stringify(parts);
  if (target.dataset.sig === sig) return;
  target.dataset.sig = sig;
  target.title = parts.map(part => part.text).join('');
  target.replaceChildren(...parts.map(part => node('span', part.tone ? `cron-local-${part.tone}` : '', part.text)));
}

type LogItem = AutoRunView | AutoGapView;
type LogFilter = 'all' | 'effects';

/** One independently paginated stream for runs and gaps or effects. */
interface Stream<T> {
  items: T[];
  nextOffset: number | undefined;
  loaded: boolean;
  error: string;
}

interface LogState {
  id: string;
  /** Latest run time from the list. Reload page one only when it changes. */
  lastAt: string;
  /** Task summary at last read start. Skip rereading after notifications if unchanged. */
  seen: string;
  runs: Stream<LogItem>;
  effects: Stream<EffectRow>;
  filter: LogFilter;
  loading: boolean;
  /** A schedules event during loading triggers one more first-page fetch after completion. */
  again: boolean;
  /** Run rows with expanded output. */
  open: Set<string>;
  /** Repaint cached rows on language or time zone changes. */
  painted: string;
  /** Last rendered content to avoid identical rebuilds. */
  sig: string;
  /** Script run records start with a TaskRunTrace JSON trace. */
  script: boolean;
  /** Cache up to SHOT_KEEP screenshots in insertion order by name and URL, using '' for deleted images. Skip errors. */
  shots: Map<string, string>;
  /** Pending screenshots by name resolve to URLs, '' for deletion or null for errors. Remove on completion. */
  asking: Map<string, Promise<string | null>>;
  /** Map row keys to content keys and DOM. Reuse unchanged rows including parsed JSON and expanded images. */
  rows: Map<string, { sig: string; row: HTMLElement }>;
  /** Preserve list and Load More containers across renders. */
  list: HTMLUListElement;
  more: HTMLButtonElement;
}

/** Per-task trace screenshot cache limit. */
const SHOT_KEEP = 12;

/** One row merging both streams. */
type Row = { at: number } & ({ source: 'run'; item: LogItem } | { source: 'effect'; item: EffectRow; group?: EffectRow[] });

/** Maximum consecutive fetches per Load More while waiting for additional visible rows. */
const MORE_STEPS = 5;
const TARGET_MAX = 40;

const displayKey = (): string => `${uiLocale()}|${app.snapshot?.scheduleZone ?? ''}`;

let log: LogState | null = null;
let host: HTMLElement | null = null;
/** Log row container. Preserve header title and filters to maintain focus. */
let body: HTMLElement | null = null;

const keyOf = (item: LogItem): string => item.kind === 'run' ? `run-${item.startedAt}` : `gap-${item.fromAt}`;
const effectKeyOf = (item: EffectRow): string => item.id;
/** Backend ordering time uses the end of each run or gap. */
const timeOfLog = (item: LogItem): string => item.kind === 'run' ? item.endedAt : item.toAt;

const emptyStream = <T>(): Stream<T> => ({ items: [], nextOffset: undefined, loaded: false, error: '' });

/** Append older loaded rows after refreshed page one only with overlap to avoid gaps. */
function mergeFirst<T>(stream: Stream<T>, items: T[], nextOffset: number | undefined, key: (item: T) => string): void {
  const keys = new Set(items.map(key));
  let overlap = -1;
  stream.items.forEach((item, index) => { if (keys.has(key(item))) overlap = index; });
  const older = overlap < 0 ? [] : stream.items.slice(overlap + 1);
  stream.items = [...items, ...older];
  stream.nextOffset = older.length ? stream.nextOffset : nextOffset;
}

function mergeMore<T>(stream: Stream<T>, items: T[], nextOffset: number | undefined, key: (item: T) => string): void {
  const keys = new Set(stream.items.map(key));
  stream.items = [...stream.items, ...items.filter(item => !keys.has(key(item)))];
  stream.nextOffset = nextOffset;
}

async function readRuns(current: LogState, offset?: number): Promise<void> {
  try {
    const result = await window.lair.request({ kind: 'schedule-local-log', id: current.id, ...(offset !== undefined ? { offset } : {}) }) as unknown as ScheduleLocalLog;
    if (offset === undefined) mergeFirst(current.runs, result.items, result.nextOffset, keyOf);
    else mergeMore(current.runs, result.items, result.nextOffset, keyOf);
    current.runs.loaded = true;
    current.runs.error = '';
  } catch (reason) {
    current.runs.error = t('workPanels.schedule.local.log.fail', { reason: messageOf(reason) });
  }
}

/** Remote permissions may deny effect logs. Isolate failures to this stream. */
async function readEffects(current: LogState, offset?: number): Promise<void> {
  try {
    const result = await window.lair.request({ kind: 'list-effects', scheduleId: current.id, ...(offset !== undefined ? { offset } : {}) }) as unknown as ListEffectsResult;
    if (offset === undefined) mergeFirst(current.effects, result.items, result.nextOffset, effectKeyOf);
    else mergeMore(current.effects, result.items, result.nextOffset, effectKeyOf);
    current.effects.loaded = true;
    current.effects.error = '';
  } catch (reason) {
    current.effects.error = t('workPanels.schedule.local.log.effectsFail', { reason: messageOf(reason) });
  }
}

/** Oldest fetched timestamp for a stream with more pages. Undefined if exhausted or empty. */
function heldFrom<T>(stream: Stream<T>, time: (item: T) => string): number | undefined {
  const last = stream.items.at(-1);
  return stream.nextOffset === undefined || !last ? undefined : Date.parse(time(last));
}

/** Hold older rows that could interleave with unseen rows. Failed streams never block others. */
function floorOf(current: LogState): number | undefined {
  const marks = [current.runs.error ? undefined : heldFrom(current.runs, timeOfLog), current.effects.error ? undefined : heldFrom(current.effects, item => item.at)]
    .filter((mark): mark is number => mark !== undefined);
  return marks.length ? Math.max(...marks) : undefined;
}

function visibleRows(current: LogState): Row[] {
  const effects = current.effects.items.map((item): Row => ({ source: 'effect', at: Date.parse(item.at), item }));
  if (current.filter === 'effects') return groupEffects(effects);
  const floor = floorOf(current);
  // In the combined view omit done and failed local command effects already represented by run rows.
  // Always show unknown outcomes from interruption or timeout. Timeouts may produce both run and effect rows.
  return groupEffects([...current.runs.items.map((item): Row => ({ source: 'run', at: Date.parse(timeOfLog(item)), item })),
    ...effects.filter(row => (row.item as EffectRow).action !== 'local-command' || (row.item as EffectRow).result === 'unknown')]
    .filter(row => floor === undefined || row.at >= floor)
    .sort((a, b) => b.at - a.at));
}

/** Group consecutive effects with identical action and outcome into the newest row plus full group. Stop at intervening rows. */
/** Visible label of the clicked element recorded in detail.label by the backend, empty if missing. */
const labelOf = (item: EffectRow): string => {
  const detail = item.detail as { label?: unknown } | null;
  return typeof detail?.label === 'string' ? detail.label : '';
};

function groupEffects(rows: readonly Row[]): Row[] {
  const out: Row[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (row.source === 'effect' && last?.source === 'effect' && last.item.action === row.item.action && last.item.result === row.item.result && labelOf(last.item) === labelOf(row.item) && last.item.action !== 'local-command') {
      if (last.group) last.group.push(row.item); else last.group = [last.item, row.item];
    } else out.push(row.source === 'effect' ? { ...row } : row);
  }
  return out;
}

/** Load More fetches effects in effects-only mode or blocking and previously failed streams in combined mode. */
function moreReads(current: LogState): Array<{ stream: Stream<unknown>; read: () => Promise<void> }> {
  const floor = floorOf(current);
  const reads: Array<{ stream: Stream<unknown>; read: () => Promise<void> }> = [];
  const add = <T>(stream: Stream<T>, time: (item: T) => string, read: (offset: number) => Promise<void>) => {
    const offset = stream.nextOffset;
    if (offset === undefined) return;
    const mark = heldFrom(stream, time);
    if (current.filter === 'all' && !stream.error && floor !== undefined && mark !== undefined && mark < floor) return;
    reads.push({ stream, read: () => read(offset) });
  };
  if (current.filter === 'all') add(current.runs, timeOfLog, offset => readRuns(current, offset));
  add(current.effects, item => item.at, offset => readEffects(current, offset));
  return reads;
}

async function readMore(current: LogState): Promise<void> {
  const before = visibleRows(current).length;
  for (let step = 0; step < MORE_STEPS && log === current; step++) {
    const reads = moreReads(current);
    if (!reads.length) return;
    await Promise.all(reads.map(item => item.read()));
    if (visibleRows(current).length > before || reads.some(item => item.stream.error)) return;
  }
}

async function load(current: LogState, more = false): Promise<void> {
  if (current.loading) return;
  current.loading = true;
  if (!more) current.again = false;
  const asked = current.lastAt;
  if (!current.runs.loaded && !current.effects.loaded) paintLog();
  try {
    if (more) await readMore(current);
    else await Promise.all([readRuns(current), readEffects(current)]);
  } finally {
    current.loading = false;
    if (log === current) {
      paintLog();
      // Refresh page one just once more if a run or change notification arrived during loading.
      if (current.lastAt !== asked || current.again) void load(current);
    }
  }
}

const KNOWN_EFFECTS = ['task-done', 'task-resume', 'task-handoff', 'task-action-set', 'task-wait-answer', 'task-deliver', 'local-command',
  'schedule-save', 'schedule-action', 'chain-stopped', 'task-import', 'task-export',
  'task-click', 'task-fill', 'task-press', 'task-goto', 'task-fetch', 'task-wait', 'task-evaluate', 'task-clear-site-data'] as const;

/** Label known action codes and preserve unknown ones such as script tab operations. Treat request. prefixes equivalently. */
function effectName(action: string): string {
  const code = action.startsWith('request.') ? action.slice('request.'.length) : action;
  const known = KNOWN_EFFECTS.find(item => item === code);
  return known ? t(`workPanels.schedule.effect.${known}`) : action;
}

/** Omit the task itself as target and abbreviate others. */
function shortTarget(target: string, self: string): string {
  if (!target || target === self) return '';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(target)) return target.slice(0, 8);
  const chars = Array.from(target);
  return chars.length > TARGET_MAX ? `${chars.slice(0, TARGET_MAX).join('')}…` : target;
}

const effectTone = (result: EffectRow['result']): LocalTone => result === 'done' ? 'ok' : result === 'failed' ? 'bad' : 'gap';

/** Time, type, content and right-aligned colored status. */
function lineParts(at: string, kind: string, text: string, status: string, tone: LocalTone, title = ''): HTMLElement {
  const line = node('div', 'cron-log-row');
  const content = node('span', 'cron-log-text', text);
  if (title) content.title = title;
  line.append(node('span', 'cron-log-time', secondsText(at)), node('span', 'cron-log-kind', kind), content,
    node('span', `cron-log-status${tone ? ` cron-local-${tone}` : ''}`, status));
  return line;
}

function readTrace(head: string): TaskRunTrace | undefined {
  try {
    const value = JSON.parse(head) as TaskRunTrace;
    return value?.v === 1 && Array.isArray(value.steps) ? value : undefined;
  } catch { return undefined; }
}

/**
 * Fetch one trace screenshot URL, returning '' for missing images (deleted) or null on request error.
 * Cache up to SHOT_KEEP successes including deletions, oldest evicted first. Retry uncached failures on reopening.
 */
function readShot(current: LogState, name: string): Promise<string | null> {
  const kept = current.shots.get(name);
  if (kept !== undefined) {
    current.shots.delete(name);
    current.shots.set(name, kept);
    return Promise.resolve(kept);
  }
  let asking = current.asking.get(name);
  if (!asking) {
    asking = window.lair.request({ kind: 'task-shot-get', id: current.id, name }).then(result => {
      const url = (result as { dataUrl?: string } | null)?.dataUrl ?? '';
      current.shots.set(name, url);
      for (const oldest of current.shots.keys()) {
        if (current.shots.size <= SHOT_KEEP) break;
        current.shots.delete(oldest);
      }
      return url;
    }, () => null).finally(() => { current.asking.delete(name); });
    current.asking.set(name, asking);
  }
  return asking;
}

/** Populate figure using data-shot for name and data-state for loading, done or error. */
function showShot(current: LogState, box: HTMLElement): void {
  const name = box.dataset.shot;
  if (!name || box.dataset.state === 'loading') return;
  box.dataset.state = 'loading';
  const label = box.querySelector('figcaption')?.textContent ?? '';
  void readShot(current, name).then(url => {
    if (log !== current) return;
    box.dataset.state = url === null ? 'error' : 'done';
    let content: HTMLElement;
    if (url) { const image = node('img'); image.src = url; image.alt = label; content = image; }
    else content = url === null ? node('div', 'cron-hist-empty cron-local-bad', t('workPanels.schedule.local.trace.shotFail'))
      : node('div', 'cron-hist-empty', t('workPanels.schedule.local.trace.noShot'));
    box.querySelector(':scope > :not(figcaption)')?.remove();
    box.append(content);
  });
}

/** Fetch a trace screenshot on first expansion and insert it in the same container. */
function shotView(current: LogState, name: string | undefined, label: string): HTMLElement {
  const box = node('figure', 'cron-local-shot');
  box.append(node('figcaption', '', label));
  if (!name) return box;
  box.dataset.shot = name;
  showShot(current, box);
  return box;
}

/** Determine script termination only from run and trace.result codes. Label judge as requiring judgment since AI receipt is unknown. */
function traceEnd(item: AutoRunView, trace: TaskRunTrace): LocalPart {
  if (item.result === 'timeout') return { text: localResultText('timeout'), tone: 'bad' };
  if (trace.result === 'judge' || trace.result === 'human') return { text: t(`workPanels.schedule.local.trace.end.${trace.result}`), tone: 'gap' };
  if (trace.crashed) return { text: localResultText(item.result), tone: resultTone(item.result) };
  if (trace.result === 'retry') return { text: t('workPanels.schedule.local.trace.end.retry'), tone: 'bad' };
  return { text: localResultText(item.result), tone: resultTone(item.result) };
}

/** Stopped script rows show reason and optional stop step. Expand for steps and screenshots at start and stop. */
function traceLine(current: LogState, item: AutoRunView, trace: TaskRunTrace, row: HTMLElement): HTMLElement {
  const end = traceEnd(item, trace);
  const content = [rangeText(item.startedAt, item.endedAt), t('workPanels.schedule.local.log.count', { n: item.count })].join(' · ');
  const line = lineParts(item.endedAt, t('workPanels.schedule.local.log.kind.run'), content, end.text, end.tone);
  const text = line.querySelector('.cron-log-text') as HTMLElement;
  if (trace.failed) text.append(node('span', '', ' · '), node('span', 'cron-local-bad', t('workPanels.schedule.local.trace.stopped', { n: trace.failed.n, op: trace.failed.op })));
  text.append(node('span', 'cron-local-view', t('workPanels.schedule.local.trace.view')));
  const key = keyOf(item);
  const details = node('details');
  const summary = node('summary');
  summary.dataset.act = `log-${key}`;
  summary.append(line);
  const body = node('div', 'cron-local-trace');
  const fillBody = (): void => {
    if (body.childElementCount) return;
    const steps = node('ol', 'cron-local-steps');
    steps.append(...trace.steps.map(step => {
      const line = node('li', step.ok ? '' : 'cron-local-step-bad');
      line.append(node('span', 'cron-local-step-n', String(step.n)), node('span', 'cron-local-step-op', step.op), node('span', step.ok ? 'cron-local-ok' : 'cron-local-bad', step.detail));
      return line;
    }));
    const shots = node('div', 'cron-local-shots');
    if (trace.firstShot) shots.append(shotView(current, trace.firstShot, t('workPanels.schedule.local.trace.first')));
    if (trace.shot) shots.append(shotView(current, trace.shot, t('workPanels.schedule.local.trace.last')));
    const note = trace.note ? [node('div', 'cron-local-bad', t('workPanels.schedule.local.trace.note', { note: trace.note }))] : [];
    body.append(...note, steps, ...(shots.childElementCount ? [shots] : []));
  };
  details.addEventListener('toggle', () => {
    if (!details.open) { current.open.delete(key); return; }
    current.open.add(key);
    if (!body.childElementCount) { fillBody(); return; }
    // On reopening retry only failed images.
    body.querySelectorAll<HTMLElement>('figure[data-state="error"]').forEach(box => showShot(current, box));
  });
  details.append(summary, body);
  if (current.open.has(key)) { details.open = true; fillBody(); }
  row.append(details);
  return row;
}

/** Expand grouped effects and long targets to show full targets by time. Render solely from action codes and result values. */
function effectLine(current: LogState, row: Row & { source: 'effect' }, line: HTMLElement): HTMLElement {
  const effect = row.item;
  const group = row.group;
  const label = labelOf(effect);
  const base = label ? t('workPanels.schedule.effect.labeled', { label, name: effectName(effect.action) }) : effectName(effect.action);
  const name = group ? t('workPanels.schedule.effect.times', { name: base, n: group.length }) : base;
  // Show only the name when present and reveal the full target on expansion.
  const target = group || label ? '' : shortTarget(effect.target, current.id);
  const text = [name, target, effect.actor.kind === 'task' ? '' : t(`workPanels.schedule.actor.${effect.actor.kind}`)].filter(Boolean).join(' · ');
  const full = group ?? (label || (Array.from(effect.target).length > TARGET_MAX && effect.target !== current.id) ? [effect] : undefined);
  const head = lineParts(effect.at, t('workPanels.schedule.local.log.kind.effect'), text, t(`workPanels.schedule.effectResult.${effect.result}`), effectTone(effect.result), target || label ? effect.target : '');
  if (!full) { line.append(head); return line; }
  const key = `effect-${effect.id}`;
  const details = node('details');
  const summary = node('summary');
  summary.dataset.act = `log-${key}`;
  summary.append(head);
  const fill = (): void => {
    if (details.querySelector('.cron-effect-list')) return;
    const list = node('ul', 'cron-effect-list');
    list.append(...full.map(item => {
      const li = node('li');
      const named = labelOf(item);
      li.append(node('span', 'cron-log-time', secondsText(item.at)), ...(named ? [node('span', 'cron-effect-label', named)] : []), node('span', 'cron-effect-target', item.target || '—'));
      return li;
    }));
    details.append(list);
  };
  details.addEventListener('toggle', () => { if (details.open) { current.open.add(key); fill(); } else current.open.delete(key); });
  details.append(summary);
  if (current.open.has(key)) { details.open = true; fill(); }
  line.append(details);
  return line;
}

function logLine(current: LogState, row: Row): HTMLElement {
  const line = node('li', 'cron-local-line');
  if (row.source === 'effect') return effectLine(current, row, line);
  const item = row.item;
  if (item.kind === 'gap') {
    line.append(lineParts(item.toAt, t('workPanels.schedule.local.log.kind.gap'),
      `${rangeText(item.fromAt, item.toAt)} · ${t(`workPanels.schedule.local.cause.${item.cause}`)}`,
      t('workPanels.schedule.local.log.missed', { n: item.missed }), 'gap'));
    return line;
  }
  const trace = current.script && item.outputHead ? readTrace(item.outputHead) : undefined;
  if (trace) return traceLine(current, item, trace, line);
  const tone = resultTone(item.result);
  line.append(lineParts(item.endedAt, t('workPanels.schedule.local.log.kind.run'),
    `${rangeText(item.startedAt, item.endedAt)} · ${t('workPanels.schedule.local.log.count', { n: item.count })}`, localResultText(item.result), tone));
  if (tone !== 'bad' || !item.outputHead) return line;
  const key = keyOf(item);
  const details = node('details');
  details.open = current.open.has(key);
  const summary = node('summary', '', t('workPanels.schedule.local.log.output'));
  summary.dataset.act = `log-${key}`;
  details.addEventListener('toggle', () => { if (details.open) current.open.add(key); else current.open.delete(key); });
  details.append(summary, node('pre', 'cron-local-output', item.outputHead));
  line.append(details);
  return line;
}

/** load ignores repeat clicks while pending. Leave enabled to retain keyboard focus. */
function logButton(label: string, act: string, run: () => void): HTMLButtonElement {
  const button = node('button', 'cron-card-btn', label);
  button.type = 'button';
  button.dataset.act = act;
  button.addEventListener('click', run);
  return button;
}

function logHead(current: LogState): HTMLElement {
  const head = node('div', 'cron-log-head');
  const seg = panelSeg({ label: t('workPanels.schedule.local.log.filterAria'), value: current.filter,
    options: (['all', 'effects'] as const).map(value => ({ value, label: t(`workPanels.schedule.local.log.filter.${value}`) })),
    onChange: value => {
      if (log !== current || current.filter === value) return;
      current.filter = value as LogFilter;
      paintLog();
    } });
  head.append(node('div', 'cron-hist-label', t('workPanels.schedule.local.log.title')), seg.el);
  return head;
}

const rowKey = (row: Row): string => row.source === 'effect' ? `effect-${row.item.id}` : keyOf(row.item);

/** Reuse row DOM by content key including expanded steps and images. Leave the list untouched when order also matches. */
function paintRows(current: LogState, items: readonly Row[], display: string): void {
  const rows = new Map<string, { sig: string; row: HTMLElement }>();
  const elements = items.map(item => {
    const key = rowKey(item);
    const sig = `${display}|${JSON.stringify(item.source === 'effect' ? [item.item, item.group] : item.item)}`;
    const known = current.rows.get(key);
    const row = known?.sig === sig ? known.row : logLine(current, item);
    rows.set(key, { sig, row });
    return row;
  });
  current.rows = rows;
  const list = current.list;
  // Keep existing rows in place and insert only new ones to avoid losing focus on detachment.
  elements.forEach((row, index) => { if (list.children[index] !== row) list.insertBefore(row, list.children[index] ?? null); });
  while (list.children.length > elements.length) list.lastElementChild?.remove();
}

function paintLog(): void {
  const current = log;
  if (!current || !host || !body) return;
  const display = displayKey();
  if (current.painted !== display) host.replaceChildren(logHead(current), body);
  current.painted = display;
  const rows = visibleRows(current);
  const { runs, effects, filter } = current;
  const errors = (filter === 'all' ? [runs.error, effects.error] : [effects.error]).filter(Boolean);
  const loaded = filter === 'all' ? runs.loaded || effects.loaded : effects.loaded;
  const more = moreReads(current).length > 0;
  // Rebuild at date rollover since timestamps outside today include month/day.
  const day = `${display}|${zoneFormats().day.format(new Date())}`;
  const sig = JSON.stringify([day, filter, errors, loaded, more, rows.map(row => [row.item, row.source === 'effect' ? row.group : null])]);
  if (current.sig === sig) return;
  current.sig = sig;
  const active = document.activeElement;
  const focusAct = active instanceof HTMLElement && body.contains(active) ? active.dataset.act : undefined;
  const nodes: HTMLElement[] = errors.map(error => node('div', 'cron-hist-empty cron-local-bad', error));
  if (errors.length) nodes.push(logButton(t('workPanels.schedule.local.log.retry'), 'log-retry', () => { void load(current); }));
  paintRows(current, rows, day);
  if (rows.length) nodes.push(current.list);
  else if (!errors.length && !more) {
    nodes.push(node('div', 'cron-hist-empty', t(loaded ? 'workPanels.schedule.local.log.empty' : 'workPanels.schedule.local.log.loading')));
  }
  if (more) {
    current.more.textContent = t('workPanels.schedule.local.log.more');
    nodes.push(current.more);
  }
  // Preserve focus and expanded rows by leaving unchanged lists and Load More controls untouched.
  if (body.children.length !== nodes.length || !nodes.every((item, index) => body?.children[index] === item)) body.replaceChildren(...nodes);
  if (focusAct && active !== document.activeElement) body.querySelector<HTMLElement>(`[data-act="${focusAct}"]`)?.focus({ preventScroll: true });
}

/** List summary values indicating task log changes. */
function summaryKey(view: ScheduleView | undefined): string {
  return view ? JSON.stringify([view.updatedAt, view.running, view.done ?? false, view.script?.waiting ?? false, view.script?.actionRev ?? null, view.localState ?? null]) : '';
}

const snapshotKey = (id: string): string => summaryKey(app.snapshot?.schedules.find(item => item.id === id));

/**
 * Reuse the detail log container for the same task. Fetch only for a different task or changed lastAt.
 * Calling on every detail render adds no requests.
 */
export function localLogView(id: string, lastAt: string, script = false): HTMLElement {
  if (!host || !log || log.id !== id) {
    host = node('div', 'cron-hist cron-local-log');
    body = node('div', 'cron-log-body');
    const current: LogState = { id, lastAt, seen: snapshotKey(id), runs: emptyStream(), effects: emptyStream(), filter: 'all', loading: false, again: false, open: new Set(), painted: '', sig: '',
      script, shots: new Map(), asking: new Map(), rows: new Map(), list: node('ul', 'cron-local-list'),
      more: logButton('', 'log-more', () => { void load(current, true); }) };
    log = current;
    void load(current);
  } else if (log.lastAt !== lastAt) {
    log.lastAt = lastAt;
    log.seen = snapshotKey(id);
    void load(log);
  } else if (log.painted !== displayKey()) paintLog();
  return host;
}

/**
 * After schedules events reload both first pages only if the open task summary changed. Ignore other tasks' events.
 * Sync lastAt from refreshed views first to prevent duplicate reads on render. During loading schedule only one follow-up.
 */
export function reloadLocalLog(views: readonly ScheduleView[]): void {
  const current = log;
  if (!current || !host?.isConnected) return;
  const view = views.find(item => item.id === current.id);
  if (!view) return;
  const key = summaryKey(view);
  if (key === current.seen) return;
  current.seen = key;
  current.lastAt = view.localState?.lastAt ?? '';
  if (current.loading) { current.again = true; return; }
  void load(current);
}

/** Refresh the open task log once after actions leaving the summary unchanged such as viewing a waiting tab. */
export function rereadLocalLog(id: string): void {
  const current = log;
  if (!current || current.id !== id || !host?.isConnected) return;
  if (current.loading) { current.again = true; return; }
  void load(current);
}

/** Discard when task details are hidden and ignore late replies. */
export function resetLocalLog(): void {
  log = null;
  host = null;
  body = null;
}
