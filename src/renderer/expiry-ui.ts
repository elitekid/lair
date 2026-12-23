// Shared memory expiry controls include presets, custom selection, remaining time, expired entries and a refresh timer.
// Trust only the backend's expired flag. Never infer expiry from timestamp strings here. Calculate only countdown text and timer deadlines.
import type { CommonMemory, CommonMemoryAction } from '../shared/contracts.js';
import { EXPIRY_TIMER_MAX_DELAY_MS } from '../shared/common-memory.js';
import { GUEST_FEATURE_MEMORY_EXPIRY } from '../remote/shared.js';
import { hostFeaturesKnown, hostSupports, onHostFeaturesChange } from './host-features.js';
import { node } from './util.js';
import { uiLocale } from '../shared/i18n/core.js';
import { t as commonText } from '../shared/i18n/common.js';
import { t as startText } from '../shared/i18n/start.js';

export type ExpiryAction = Extract<CommonMemoryAction, { kind: 'expire' | 'extend' }>;

export const isExpired = (item: CommonMemory): boolean => item.expired === true;
export const expiresAtOf = (item: CommonMemory): string | null => item.expiresAt ?? null;
/** Time-limited memory that has not expired. */
export const isTimed = (item: CommonMemory): boolean => !isExpired(item) && expiresAtOf(item) !== null;

/** Host clock offset in ms from this window, calibrated with now in list responses for host-based timers and countdowns. */
let skew = 0;
/** Send time and round trip in ms for the last sample accepted across this window. Avoid replacing better samples with stale or slow responses. */
let adopted: { sentAt: number; rtt: number } | undefined;
/** Within this round trip threshold (at most one second of error), prefer a newer request even with higher latency. */
const RTT_OK_MS = 2000;
/**
 * Calibrate against host time only for responses accepted for display. With sentAt, use the midpoint between sending and receiving.
 * Reject requests sent before the accepted sample and newer samples whose round trip exceeds both the accepted latency and two seconds.
 */
export const noteHostNow = (hostMs: number | undefined, sentAt?: number) => {
  if (typeof hostMs !== 'number' || !Number.isFinite(hostMs)) return;
  const now = Date.now();
  const started = sentAt ?? now;
  const rtt = now - started;
  if (adopted && (started < adopted.sentAt || (rtt > adopted.rtt && rtt > RTT_OK_MS))) return;
  adopted = { sentAt: started, rtt };
  skew = hostMs - (started + now) / 2;
};
/** Current host time in ms for relative duration starts and past-time checks. */
const nowMs = () => Date.now() + skew;

// Selection

/** Expiry fields awaiting capabilities and their callbacks. Share one subscription while fields wait and release everything on leaving memory. */
const featureWaits = new Map<HTMLElement, () => void>();
let featureOff: (() => void) | undefined;
function waitFeatures(box: HTMLElement, run: () => void) {
  featureWaits.set(box, run);
  if (featureOff) return;
  // Reevaluate all waiting fields on first receipt and unsubscribe.
  featureOff = onHostFeaturesChange(() => { const waiting = [...featureWaits]; dropFeatureWaits(); for (const [el, then] of waiting) if (el.isConnected) then(); });
}
function dropFeatureWaits() { featureWaits.clear(); if (featureOff) { featureOff(); featureOff = undefined; } }
/** Stop waiting for removed forms after cancel, save or redraw. Unsubscribe when none remain. */
export function sweepFeatureWatches() {
  for (const box of [...featureWaits.keys()]) if (!box.isConnected) featureWaits.delete(box);
  if (!featureWaits.size) dropFeatureWaits();
}

/** unset means no selection, initially used for extension and restoration. */
export type ExpiryKey = 'keep' | 'unset' | 'none' | 'hour' | 'today' | 'tomorrow' | 'week' | 'custom';
/** Retain form selection across renders. Use pickedAt, the duration selection time in ms, for both summary and save. */
export interface ExpiryState { key: ExpiryKey; date: string; time: string; pickedAt: number | null }
export const newExpiryState = (key: ExpiryKey = 'none'): ExpiryState => ({ key, date: '', time: '', pickedAt: null });

/** Always supported locally. Require advertised host support remotely since older hosts ignore expiry and save permanently. */
export const expirySupported = (): boolean => hostSupports(GUEST_FEATURE_MEMORY_EXPIRY);

const pad = (n: number) => String(n).padStart(2, '0');
const dateValue = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const endOfDay = (base: Date, plusDays: number) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + plusDays, 23, 59, 0, 0);

/** Return undefined for keep (omit), null for none (remove), otherwise a Date. Return 'invalid' for missing selections, nonexistent local times or past times. Base durations on pickedAt. */
export function resolveExpiry(state: ExpiryState, now = new Date(nowMs())): Date | null | undefined | 'invalid' {
  const base = state.pickedAt !== null ? new Date(state.pickedAt) : now;
  const future = (at: Date): Date | 'invalid' => Number.isNaN(at.getTime()) || at.getTime() <= now.getTime() ? 'invalid' : at;
  switch (state.key) {
    case 'keep': return undefined;
    case 'none': return null;
    case 'unset': return 'invalid';
    case 'hour': return future(new Date(base.getTime() + 3_600_000));
    case 'today': return future(endOfDay(base, 0));
    case 'tomorrow': return future(endOfDay(base, 1));
    case 'week': return future(new Date(base.getTime() + 7 * 86_400_000));
    case 'custom': {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(state.date);
      const clock = /^(\d{2}):(\d{2})$/.exec(state.time);
      if (!match || !clock) return 'invalid';
      const [year, month, day, hour, minute] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(clock[1]), Number(clock[2])];
      const at = new Date(year, month - 1, day, hour, minute, 0, 0);
      // Reject normalized times differing from input when daylight saving skips a local time.
      if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day || at.getHours() !== hour || at.getMinutes() !== minute) return 'invalid';
      return future(at);
    }
  }
}

/** Omit undefined, clear on null and send UTC ISO strings. Return 'invalid' for unusable selections and always undefined in unsupported windows. */
export function expiryRequestValue(state: ExpiryState, now = new Date(nowMs())): string | null | undefined | 'invalid' {
  if (!expirySupported()) return undefined;
  const at = resolveExpiry(state, now);
  return at instanceof Date ? at.toISOString() : at;
}

const clockText = (d: Date) => d.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false });
const fullText = (d: Date) => d.toLocaleString(uiLocale(), { dateStyle: 'medium', timeStyle: 'short' });
const KEY_LABEL: Record<ExpiryKey, string> = {
  keep: 'start.expiry.keep', unset: 'start.expiry.sumPick', none: 'start.expiry.none', hour: 'start.expiry.hour', today: 'start.expiry.today', tomorrow: 'start.expiry.tomorrow', week: 'start.expiry.week', custom: 'start.expiry.custom',
};

export interface ExpiryField { el: HTMLElement; /** Can this selection be saved? False for empty or past custom times. */ valid: () => boolean; /** Sync the field and summary after external state changes such as a reset. */ refresh: () => void }

/** Expiry dropdown with custom input and calculated time. The caller owns state and receives onChange. */
export function expiryField(state: ExpiryState, opts: { allowKeep: boolean; allowUnset?: boolean; onChange: () => void }): ExpiryField {
  const box = node('div', 'lair-cm-expiry-field');
  box.hidden = !expirySupported();
  // Reevaluate open fields when delayed capabilities arrive and unsubscribe after first receipt.
  if (box.hidden && !hostFeaturesKnown()) waitFeatures(box, () => { box.hidden = !expirySupported(); opts.onChange(); });
  const select = node('select', 'lair-cm-scope') as HTMLSelectElement;
  select.setAttribute('aria-label', startText('start.expiry.label'));
  const keys: ExpiryKey[] = [...(opts.allowUnset ? ['unset' as const] : []), ...(opts.allowKeep ? ['keep' as const] : []), 'none', 'hour', 'today', 'tomorrow', 'week', 'custom'];
  for (const key of keys) { const option = node('option', '', startText(KEY_LABEL[key] as 'start.expiry.none')) as HTMLOptionElement; option.value = key; option.disabled = key === 'unset'; select.append(option); }
  if (!keys.includes(state.key)) state.key = keys[0]!;
  select.value = state.key;
  const custom = node('div', 'lair-cm-expiry-custom');
  const date = node('input', 'lair-cm-scope') as HTMLInputElement;
  date.type = 'date';
  date.setAttribute('aria-label', startText('start.expiry.date'));
  const time = node('input', 'lair-cm-scope') as HTMLInputElement;
  time.type = 'time';
  time.setAttribute('aria-label', startText('start.expiry.time'));
  date.value = state.date;
  time.value = state.time;
  custom.append(date, time);
  const line = node('p', 'lair-rules-note');
  line.setAttribute('role', 'status');
  const paint = () => {
    custom.hidden = state.key !== 'custom';
    const at = resolveExpiry(state);
    line.classList.toggle('is-warn', at === 'invalid' && state.key === 'custom' && Boolean(state.date && state.time));
    line.textContent = state.key === 'unset' ? startText('start.expiry.sumPick') : at === undefined ? startText('start.expiry.sumKeep') : at === null ? startText('start.expiry.sumNone')
      : at === 'invalid' ? startText('start.expiry.sumPast') : startText('start.expiry.sumAt', { when: fullText(at), zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  };
  select.addEventListener('change', () => {
    state.key = select.value as ExpiryKey;
    state.pickedAt = nowMs();
    if (state.key === 'custom' && !state.date) {
      // Default the first custom selection to tomorrow at 18:00.
      const tomorrow = new Date(nowMs()); tomorrow.setDate(tomorrow.getDate() + 1);
      state.date = dateValue(tomorrow); state.time = '18:00';
      date.value = state.date; time.value = state.time;
    }
    paint(); opts.onChange();
  });
  date.addEventListener('input', () => { state.date = date.value; paint(); opts.onChange(); });
  time.addEventListener('input', () => { state.time = time.value; paint(); opts.onChange(); });
  paint();
  box.append(select, custom, line);
  const refresh = () => {
    if (!keys.includes(state.key)) state.key = keys[0]!;
    select.value = state.key; date.value = state.date; time.value = state.time;
    paint();
  };
  return { el: box, valid: () => !expirySupported() || resolveExpiry(state) !== 'invalid', refresh };
}

/**
 * Inline extension and restoration picker. Disable Apply until a selection is made, then pass the new time to run, with null removing expiry.
 * The caller maintains busy externally and calls sync on change so locking survives list redraws that recreate the picker.
 */
export function extendBox(opts: { labelKey: 'start.expiry.extend' | 'start.expiry.revive'; run: (expiresAt: string | null) => void; cancel: () => void; state: ExpiryState; busy: () => boolean }): { el: HTMLElement; sync: () => void } {
  const state = opts.state;
  const box = node('div', 'lair-cm-editbox pk-open lair-cm-extend');
  const bar = node('div', 'lair-rule-editbar');
  const cancel = node('button', 'btn btn-ghost', commonText('common.cancel')) as HTMLButtonElement;
  cancel.type = 'button';
  const apply = node('button', 'btn btn-primary', startText(opts.labelKey)) as HTMLButtonElement;
  apply.type = 'button';
  const sync = () => { apply.disabled = opts.busy() || !field.valid(); };
  const field = expiryField(state, { allowKeep: false, allowUnset: true, onChange: sync });
  cancel.addEventListener('click', opts.cancel);
  apply.addEventListener('click', () => {
    const value = expiryRequestValue(state);
    if (value === 'invalid' || value === undefined || opts.busy()) { sync(); return; }
    opts.run(value);
  });
  bar.append(cancel, apply);
  box.append(field.el, bar);
  sync();
  return { el: box, sync };
}

// Remaining time

/** Plain row suffix showing time remaining or a deadline for active entries and end time for expired entries. Return null for unlimited entries. */
export function expiryText(item: CommonMemory, now = new Date(nowMs())): string | null {
  const iso = expiresAtOf(item);
  if (iso === null) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  if (isExpired(item)) return startText('start.expiry.ended', { when: fullText(at) });
  const minutes = Math.max(1, Math.ceil((at.getTime() - now.getTime()) / 60_000));
  if (minutes < 60) return startText('start.expiry.left.min', { n: minutes });
  if (minutes < 180) return startText('start.expiry.left.hour', { n: Math.floor(minutes / 60) });
  const days = Math.round((new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000);
  if (days === 0) return startText('start.expiry.until.today', { time: clockText(at) });
  if (days === 1) return startText('start.expiry.until.tomorrow', { time: clockText(at) });
  return startText('start.expiry.until.date', { date: at.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' }), time: clockText(at) });
}

/** Show the recorded expiry of a historical revision in delivery or change logs, including year across calendar boundaries. Return null if unreadable. */
export function untilText(iso: string): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  // Include seconds and fractions when present to distinguish revisions and add the UTC offset for repeated local times during daylight saving transitions.
  const time = at.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'shortOffset',
    ...(at.getSeconds() || at.getMilliseconds() ? { second: '2-digit' as const } : {}), ...(at.getMilliseconds() ? { fractionalSecondDigits: 3 as const } : {}) });
  return startText('start.expiry.until.date', { date: at.toLocaleDateString(uiLocale(), { year: 'numeric', month: 'short', day: 'numeric' }), time });
}

/** Visible countdown fields for time-limited entries only. The timer updates just the text at display boundaries. */
const labels = new Map<HTMLElement, CommonMemory>();

/** Row title with memory text followed by a plain colored suffix without a badge. */
export function rowTitle(item: CommonMemory): HTMLElement {
  const wrap = node('span', 'lair-cm-titlewrap');
  wrap.append(node('span', 'pk-clamp lair-cm-text', item.text));
  const text = expiryText(item);
  if (text) {
    const label = node('span', `lair-cm-expiry${isExpired(item) ? ' is-past' : ''}`, text);
    if (isTimed(item)) labels.set(label, item);
    wrap.append(label);
  }
  return wrap;
}

// Expired entries

/** Insert only search matches or expanded rows into collapsed lists in original order. */
export interface MemoryGroup {
  el: HTMLElement;
  seg: CommonMemory['scope'];
  rows: Array<{ item: CommonMemory; el?: HTMLElement; text: string }>;
  /** Clear after creating every row. */
  list?: HTMLElement;
}

/** Add a collapsed expired count at the bottom with a heading and empty list per scope. Return groups for scope filtering and build rows on expansion or search. */
export function expiredFold(items: CommonMemory[], scopeOf: (item: CommonMemory) => { key: string; title: string }, searchKey: (text: string) => string, open: boolean): { el: HTMLDetailsElement; title: HTMLElement; groups: MemoryGroup[] } {
  const el = node('details', 'lair-cm-fold') as HTMLDetailsElement;
  el.open = open;
  const title = node('summary', 'lair-rules-heading', startText('start.expiry.past', { n: items.length }));
  el.append(title, node('p', 'lair-preview-notice', startText('start.expiry.pastNote')));
  const byKey = new Map<string, MemoryGroup>();
  for (const item of items) {
    const scope = scopeOf(item);
    let slot = byKey.get(scope.key);
    if (!slot) {
      const grp = node('div', 'pk-grp');
      const head = node('div', 'pk-group');
      head.append(node('span', '', scope.title));
      const list = node('ul', 'pk-rows');
      grp.append(head, list);
      slot = { el: grp, seg: item.scope, rows: [], list };
      byKey.set(scope.key, slot);
      el.append(grp);
    }
    slot.rows.push({ item, text: searchKey(item.text) });
  }
  return { el, title, groups: [...byKey.values()] };
}

// Refresh timer

/** Use one timer for the earliest panel expiry, countdown boundary or candidate card transition. Release panel events on exit and conversation events when all its cards disappear. Stop when idle. */
let timer: ReturnType<typeof setTimeout> | undefined;
/** Active time-limited panel entries watched by the timer. armedAt records when this list was registered. */
let armed: CommonMemory[] = [];
let armedAt = 0;
let panelShown: (() => boolean) | undefined;
let panelRefresh: (() => void) | undefined;
/** Call once on panel exit to release references to rendered DOM. */
let panelLeave: (() => void) | undefined;
/** Remove the file viewer exit hook installed only while panel events are armed. */
/** Track one next automatic candidate transition per conversation, updated on each candidate state response instead of per card row. */
const watches = new Map<string, { at: number; armedAt: number; refresh: () => void }>();
/** Wake slightly late so the backend also considers the deadline passed. */
const MARGIN_MS = 500;
const MINUTE = 60_000;
/** Delay the next fetch by this amount if freshly returned active entries are already past due on the client clock. */
const RESYNC_MS = 30_000;

const FORM_BOXES = '.lair-cm-extend, .lair-cm-add, .lair-cm-editbox';
const isFormInput = (target: EventTarget | null): boolean => target instanceof HTMLElement && /^(INPUT|SELECT|TEXTAREA)$/.test(target.tagName) && target.closest(FORM_BOXES) !== null;
/** Avoid replacing the list and stealing focus while a time or text field has focus. */
export const typingInForm = (): boolean => isFormInput(document.activeElement);

/** Keep one deferred refresh after editing and cancel on panel exit. Check once on the next tick after blur, treating window switching as continued input. */
let afterTyped: { run: () => void; off: () => void; tick?: ReturnType<typeof setTimeout> } | undefined;
export function afterTyping(run: () => void) {
  if (afterTyped) { afterTyped.run = run; return; }
  const check = () => {
    if (!afterTyped) return;
    afterTyped.tick = undefined;
    if (typingInForm()) return;
    const then = afterTyped.run;
    dropAfterTyping();
    then();
  };
  const onOut = () => { if (afterTyped && afterTyped.tick === undefined) afterTyped.tick = setTimeout(check, 0); };
  document.addEventListener('focusout', onOut, true);
  afterTyped = { run, off: () => document.removeEventListener('focusout', onOut, true) };
}
function dropAfterTyping() {
  if (!afterTyped) return;
  afterTyped.off();
  if (afterTyped.tick !== undefined) clearTimeout(afterTyped.tick);
  afterTyped = undefined;
}

/** Release panel lists, countdowns, hooks and capability and input waits without rescheduling. */
function dropPanel() {
  armed = [];
  panelShown = undefined;
  panelRefresh = undefined;
  const leave = panelLeave;
  panelLeave = undefined;
  leave?.();
  labels.clear();
  dropFeatureWaits();
  dropAfterTyping();
}

/** On leaving or reopening memory, release panel events and reschedule only candidates if the panel used the timer. Avoid touching it on unrelated file opens. */
export function clearExpiryTimer() {
  const had = armed.length > 0 || panelRefresh !== undefined;
  dropPanel();
  if (had) schedule();
}

/** Use the deadline if still ahead when armed, otherwise use the arming time plus RESYNC_MS. */
const due = (at: number, since: number) => at > since ? at : since + RESYNC_MS;
/** Wake only after the deadline and, if already past when armed, after RESYNC_MS has elapsed. */
const isDue = (at: number, since: number, woke: number) => at <= woke && (at > since || woke - since >= RESYNC_MS);

function schedule() {
  if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  if (!armed.length && !watches.size) return;
  const now = nowMs();
  let next = Infinity;
  for (const item of armed) {
    const at = Date.parse(expiresAtOf(item)!);
    next = Math.min(next, at > armedAt ? nextTextChange(at, now) : due(at, armedAt));
  }
  for (const watch of watches.values()) next = Math.min(next, due(watch.at, watch.armedAt));
  timer = setTimeout(wake, Math.min(EXPIRY_TIMER_MAX_DELAY_MS, Math.max(1000, next - now + MARGIN_MS)));
}

function wake() {
  timer = undefined;
  const woke = nowMs();
  if (armed.length && panelShown && !panelShown()) dropPanel();
  const dueWatches = [...watches].filter(([, watch]) => isDue(watch.at, watch.armedAt, woke));
  for (const [key] of dueWatches) watches.delete(key);
  // During input, the renderer defers list replacement and fetches once when editing ends.
  // Unwatch triggered deadlines to avoid refetching every 30 seconds during editing. Rearm from the single post-edit fetch.
  // Separate expired and remaining entries in one pass even for simultaneous expiries.
  const left = armed.filter(item => !isDue(Date.parse(expiresAtOf(item)!), armedAt, woke));
  if (left.length < armed.length) { armed = left; armedAt = woke; panelRefresh?.(); }
  else {
    for (const [label, item] of labels) {
      if (!label.isConnected) { labels.delete(label); continue; }
      const text = expiryText(item) ?? '';
      if (label.textContent !== text) label.textContent = text;
    }
  }
  for (const [, watch] of dueWatches) watch.refresh();
  schedule();
}

/** Replace the conversation group's single candidate deadline on the shared timer or remove it without iso. Call refresh once when due. */
export function watchExpiry(group: string, iso: string | undefined, refresh: () => void) {
  const at = iso === undefined ? Number.NaN : Date.parse(iso);
  if (Number.isNaN(at)) { dropWatchGroup(group); return; }
  const prev = watches.get(group);
  // For an unchanged deadline replace only the handler and leave the timer alone.
  if (prev && prev.at === at) { prev.refresh = refresh; return; }
  watches.set(group, { at, armedAt: nowMs(), refresh });
  schedule();
}

/** Remove this conversation group's candidate watch and stop the timer if no watches remain. */
export function dropWatchGroup(group: string) {
  if (watches.delete(group)) schedule();
}

/** Next expiryText change occurs by minute below one hour, by hour below three hours or at midnight for dates. Expiry is the final boundary. */
function nextTextChange(at: number, now: number): number {
  const minutes = Math.max(1, Math.ceil((at - now) / MINUTE));
  if (minutes < 60) return at - (minutes - 1) * MINUTE;
  if (minutes < 180) return at - (60 * Math.floor(minutes / 60) - 1) * MINUTE;
  const today = new Date(now);
  return Math.min(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime(), at - 179 * MINUTE);
}

/** Cancel the previous timer first. Call refresh once at the next active entry expiry. At earlier display boundaries update only changed text and rearm. */
export function armExpiryTimer(items: CommonMemory[], stillShown: () => boolean, refresh: () => void, leave?: () => void) {
  for (const label of [...labels.keys()]) if (!label.isConnected) labels.delete(label);
  armed = items.filter(item => isTimed(item) && !Number.isNaN(Date.parse(expiresAtOf(item)!)));
  armedAt = nowMs();
  panelShown = stillShown;
  panelRefresh = refresh;
  panelLeave = leave;
  schedule();
}
