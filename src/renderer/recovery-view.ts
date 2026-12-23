// Recovery UI for scheduling, reasons and account buttons on result cards and interruption options in conversation settings.
import { ENGINE_IDS, ENGINE_LABELS, type EngineAccountView, type EngineId, type EngineInfo, type EngineModel, type EngineState, type RecoveryEnd, type RecoverySettings, type RecoveryStep, type Session, type Turn } from '../shared/contracts.js';
import { shownAccounts, visibleEngineIds } from '../logic/engines.js';
import { copiedTurn } from '../logic/records.js';
import { nextLimitChangeAt } from '../logic/limit-now.js';
import { meteredAuth } from '../logic/start-pick.js';
import { browserStartLimit } from './start-limit-browser.js';
import { uiLocale } from '../shared/i18n/core.js';
import { AUTO_CONTINUE_MAX } from '../shared/request-budget.js';
import { t } from '../shared/i18n/recovery.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { engineIdOf } from './engine-label.js';
import { confirmDialog, toast } from './modals.js';
import { accountLabel, targetLabel } from './model-picker.js';
import { paintRowSaves, runRowSave } from './inline-save.js';
import { app, refreshAllAndWait, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { inputBlockReason, inputOpen, onInputOpenChange } from './view-only.js';
import { recoveryRejectText } from './backend-text.js';

const MAX_ORDER = 3;
const busy = new Set<string>();

/** Show hours and minutes, prefixing the date outside today. */
function formatAt(value: string): string {
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return '';
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(uiLocale(), today ? { hour: '2-digit', minute: '2-digit' } : { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function accountsOf(engine: EngineId): EngineAccountView[] { return app.snapshot?.engines?.[engine]?.accounts ?? []; }

/** Consider only accounts with confirmed login. */
function unusable(state: EngineState, login: EngineInfo['login']): boolean {
  return (state !== 'ready' && state !== 'usage-limit') || (!!login && login.state !== 'failed');
}

/** Whether the default engine account uses metered authentication (API key or Bedrock) instead of a subscription. */
function defaultIsMetered(engine: EngineId): boolean {
  const kind = app.snapshot?.engines?.[engine]?.account?.kind;
  return kind === 'api-key' || kind === 'bedrock';
}

interface AccountChoice {
  id: string | null;
  name: string;
  limited: boolean;
  recheckAt?: number;
}

/** Suggest another signed-in account only if conversation engine and account remain unchanged since the last limit failure. */
export function otherAccounts(session: Session, turn: Turn, engine: EngineId): AccountChoice[] {
  if (turn.status !== 'failed' || turn.failure !== 'usage-limit' || session.turns.at(-1)?.id !== turn.id
    || session.temporary || turn.persistenceError || copiedTurn(turn) || !inputOpen()
    || engineIdOf(session.engine) !== engine || session.account !== turn.execution?.account?.id) return [];
  const info = app.snapshot?.engines?.[engine];
  if (!info) return [];
  const choices: AccountChoice[] = [];
  const now = Date.now();
  const add = (id: string | null, name: string, candidate: EngineInfo | EngineAccountView) => {
    const limit = browserStartLimit(engine, candidate, session.model, now);
    choices.push({ id, name, limited: !!limit, recheckAt: limit?.resetAt ?? nextLimitChangeAt(candidate, now) });
  };
  const login = app.snapshot?.engineLogins?.[engine];
  const kind = info.account?.kind;
  if (session.account && !login?.removed && kind !== 'none' && !meteredAuth(engine, kind)
    && !unusable(info.state, info.login)) {
    add(null, accountLabel(engine, undefined), info);
  }
  for (const account of info.accounts ?? []) {
    if (account.engine !== engine || account.id === session.account || account.provider || account.providerInvalid
      || account.authBusy || unusable(account.state, account.login)) continue;
    add(account.id, account.name, account);
  }
  return choices;
}

/** Redraw only affected result cards on account changes or limit resets. */
export function accountKeyOf(session: Session, turn: Turn, engine: EngineId): unknown {
  return otherAccounts(session, turn, engine).map(choice => [choice.id, choice.name, choice.limited, choice.recheckAt]);
}

const TIMER_MAX = 2 ** 31 - 1;
let repaintTimer: ReturnType<typeof setTimeout> | undefined;
let repaintAt: number | undefined;
/** Keep future decision times even when cached cards bypass recoveryCard. */
const repaintTimes = new Set<number>();
const REPAINT_TIMES_MAX = 64;

/** Schedule only the earliest time and preserve the timer if unchanged. */
function armLimitRepaint(now: number): void {
  const earliest = repaintTimes.size === 0 ? undefined : Math.min(...repaintTimes);
  if (earliest === undefined) return;
  if (earliest === repaintAt && repaintTimer !== undefined) return;
  if (repaintTimer !== undefined) clearTimeout(repaintTimer);
  repaintAt = earliest;
  // Allow 1 ms past the boundary to redraw after the decision changes. Clamp to the setTimeout maximum.
  repaintTimer = setTimeout(() => {
    repaintTimer = undefined;
    repaintAt = undefined;
    const fired = Date.now();
    // Remove elapsed times to bound the set.
    for (const at of [...repaintTimes]) if (at <= fired) repaintTimes.delete(at);
    scheduleRender();
    // Reschedule for the earliest remaining time if any.
    armLimitRepaint(fired);
  }, Math.min(TIMER_MAX, Math.max(0, earliest - now) + 1));
}

/**
 * Collect upcoming decision changes for considered accounts currently at their limit. Use one module timer for the earliest.
 * Replace the timer only when the earliest time changes. On firing remove elapsed times, redraw and reschedule for remaining times.
 * Keep only the earliest REPAINT_TIMES_MAX times on overflow.
 */
function scheduleLimitRepaint(choices: AccountChoice[]): void {
  const now = Date.now();
  for (const at of [...repaintTimes]) if (at <= now) repaintTimes.delete(at);
  for (const choice of choices) {
    if (!choice.limited) continue;
    const at = choice.recheckAt;
    if (at !== undefined && at > now) repaintTimes.add(at);
  }
  if (repaintTimes.size > REPAINT_TIMES_MAX) {
    const kept = [...repaintTimes].sort((a, b) => a - b).slice(0, REPAINT_TIMES_MAX);
    repaintTimes.clear();
    for (const at of kept) repaintTimes.add(at);
  }
  armLimitRepaint(now);
}

export interface RecoveryCard { notes: HTMLElement[]; actions: HTMLElement[]; accounts: AccountChoice[] }

async function ask(key: string, request: Parameters<typeof window.lair.request>[0], failure: 'recovery.error.now' | 'recovery.error.cancel') {
  if (busy.has(key)) return;
  busy.add(key); scheduleRender();
  try { await window.lair.request(request); await refreshAllAndWait(); }
  catch (reason) { toast(t(failure, { reason: recoveryRejectText(messageOf(reason)) }), 5000); }
  finally { busy.delete(key); scheduleRender(); }
}

/** Limit reset time for the additional account used by the request or otherwise the engine default. Return undefined for other failures. */
export function turnLimitResetsAt(turn: Turn): string | undefined {
  if (turn.failure !== 'usage-limit') return undefined;
  const info = app.snapshot?.engines?.[engineIdOf(turn.execution?.engine)];
  const accountId = turn.execution?.account?.id;
  return accountId ? info?.accounts?.find(item => item.id === accountId)?.limitResetsAt : info?.limitResetsAt;
}

export function recoveryKey(session: Session, turn: Turn): unknown {
  const limited = turn.status === 'failed' && turn.failure === 'usage-limit';
  const isLast = session.turns[session.turns.length - 1]?.id === turn.id;
  if (!limited && !isLast) return null;
  const engine = engineIdOf(turn.execution?.engine);
  return [limited ? turnLimitResetsAt(turn) ?? null : null, isLast ? session.recovery ?? null : null,
    isLast && limited ? accountKeyOf(session, turn, engine) : null];
}

/** Recovery rows and controls for failed cards. Return an empty group without a schedule, reason or alternative account. */
export function recoveryCard(session: Session, turn: Turn, engine: EngineId, blocked: boolean): RecoveryCard {
  const notes: HTMLElement[] = [];
  const actions: HTMLElement[] = [];
  // The backend accepts only the conversation's last request.
  const isLast = session.turns[session.turns.length - 1]?.id === turn.id;
  const pending = isLast && session.recovery?.turnId === turn.id ? session.recovery : undefined;
  if (pending) {
    const time = formatAt(pending.dueAt);
    const target = pending.target ?? pending.next.to;
    const line = pending.kind === 'resume' ? t('recovery.card.resume', { time, n: pending.next.resumes })
      : pending.kind === 'limit-wait' ? t('recovery.card.limitWait', { time })
      : t('recovery.card.handoff', { target: target ? targetLabel(target.engine, target.model) : '' });
    notes.push(node('p', 'rc-note rc-recovery', line));
    const now = node('button', 'btn btn-ghost', t('recovery.action.now'));
    now.type = 'button';
    now.disabled = blocked || busy.has(`now:${turn.id}`);
    now.addEventListener('click', () => { void ask(`now:${turn.id}`, { kind: 'recovery-now', sessionId: session.id, turnId: turn.id }, 'recovery.error.now'); });
    const cancel = node('button', 'btn btn-ghost', t('recovery.action.cancel'));
    cancel.type = 'button';
    cancel.disabled = blocked || busy.has(`cancel:${turn.id}`);
    cancel.addEventListener('click', () => { void ask(`cancel:${turn.id}`, { kind: 'recovery-cancel', sessionId: session.id, turnId: turn.id }, 'recovery.error.cancel'); });
    actions.push(now, cancel);
  } else if (turn.recoveryEnd) {
    notes.push(node('p', 'rc-note rc-recovery', t(`recovery.end.${turn.recoveryEnd satisfies RecoveryEnd}`)));
  }
  const choices = otherAccounts(session, turn, engine);
  if (!choices.length || session.turns.some(item => item.status === 'running' || item.status === 'waiting-approval' || item.status === 'stopping')) {
    return { notes, actions, accounts: [] };
  }
  scheduleLimitRepaint(choices);
  return { notes, actions, accounts: choices.filter(choice => !choice.limited) };
}

/** One line for a recovery request bubble or null for other requests. */
export function recoveryBubbleText(turn: Turn): string | null {
  if (turn.autoContinue) return t('recovery.bubble.autoContinue', { n: turn.autoContinue.round, max: AUTO_CONTINUE_MAX });
  const recovery = turn.recovery;
  if (!recovery) return null;
  switch (recovery.kind) {
    case 'resume': return t('recovery.bubble.resume', { n: recovery.resumes });
    case 'limit-wait': return t('recovery.bubble.limitWait');
    case 'fallback':
      if (recovery.from && recovery.to && recovery.from.engine === recovery.to.engine
        && recovery.from.model === recovery.to.model && recovery.from.account !== recovery.to.account) {
        return t('recovery.bubble.account', { name: accountLabel(recovery.to.engine, recovery.to.account) });
      }
      return t('recovery.bubble.fallback', { from: recovery.from ? targetLabel(recovery.from.engine, recovery.from.model) : '', to: recovery.to ? targetLabel(recovery.to.engine, recovery.to.model) : '' });
    case 'overload': return t('recovery.bubble.overload', { to: recovery.to ? targetLabel(recovery.to.engine, recovery.to.model) : '' });
    case 'account': return t('recovery.bubble.account', { name: recovery.to ? accountLabel(recovery.to.engine, recovery.to.account) : '' });
  }
}

export function recoveryOriginalLabel(): string { return t('recovery.bubble.original'); }

// ---------------------------------------------------------------------------
// Interruption options in conversation settings
// ---------------------------------------------------------------------------

let saving = false;
let paintedKey = '';
let inputWired = false;

function modelsOf(engine: EngineId, account: string | undefined): EngineModel[] {
  const info = app.snapshot?.engines?.[engine];
  const own = account ? accountsOf(engine).find(item => item.id === account)?.models : undefined;
  return own?.length ? own : info?.models ?? [];
}

/**
 * Save with an inline indicator on rowId. Keep failures beneath that row and redraw with returned saved values after saving.
 * Apply change only to this row atop app.snapshot.recovery at send time. Retry reapplies change through the same path
 * to preserve intervening saves from other rows.
 */
async function save(rowId: string, change: (current: RecoverySettings) => RecoverySettings) {
  const current = app.snapshot?.recovery;
  if (saving || app.backendUnavailable || !inputOpen() || !current) return;
  const { startFallback, chatAccountSwitch, startFallbackNote: _note, ...next } = change(current); // Codes are read-only display values. Exclude them from saves.
  const recovery = rowId === 'row-recovery-start-fallback' ? { ...next, startFallback }
    : rowId === 'row-recovery-chat-switch' ? { chatAccountSwitch } : next; // Send only this row's field.
  saving = true; paintedKey = ''; renderRecoverySettings();
  await runRowSave(rowId, () => window.lair.request({ kind: 'set-recovery', recovery }), async () => {
    saving = false; paintedKey = ''; await refreshAllAndWait(); scheduleRender();
  }, () => save(rowId, change));
}

/** Preserve expanded explanations by row ID across redraws. */
const openMore = new Set<string>();

/** Show the first sentence through the space following the first period. Collapse the remainder only if present. */
function descOf(rowId: string, text: string): HTMLElement {
  const host = node('span', 'cv-desc');
  const match = /^(.+?[.!?。])\s+(\S[\s\S]*)$/.exec(text);
  host.append(node('span', 'sp-desc', match ? match[1]! : text));
  if (!match) return host;
  const details = node('details', 'cv-more');
  details.open = openMore.has(rowId);
  details.addEventListener('toggle', () => { if (details.open) openMore.add(rowId); else openMore.delete(rowId); });
  details.append(node('summary', '', t('recovery.settings.descMore')), node('span', 'sp-desc', match[2]!));
  host.append(details);
  return host;
}

function settingRow(id: string, label: string, desc: string, control: HTMLElement, stack = false): HTMLElement {
  const row = node('div', stack ? 'sp-row sp-stack' : 'sp-row');
  row.id = id;
  const text = node('div', 'sp-label');
  const name = node('span', 'cv-name');
  name.append(node('span', '', label));
  text.append(name, descOf(id, desc));
  row.append(text, control);
  return row;
}

function toggle(checked: boolean, label: string, disabled: boolean, change: (on: boolean, input: HTMLInputElement) => void): HTMLElement {
  const wrap = node('label', 'toggle');
  const input = node('input');
  input.type = 'checkbox'; input.checked = checked; input.disabled = disabled;
  input.setAttribute('aria-label', label);
  input.addEventListener('change', () => change(input.checked, input));
  wrap.append(input, node('span', 'toggle-slider'));
  return wrap;
}

function choice<T extends string>(label: string, entries: Array<[T, string]>, value: T, disabled: boolean, pick: (value: T) => void): HTMLElement {
  const seg = node('div', 'sp-seg ux-seg');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', label);
  for (const [id, text] of entries) {
    const button = node('button', `se-opt${id === value ? ' active' : ''}`, text);
    button.type = 'button'; button.disabled = disabled;
    button.setAttribute('aria-pressed', String(id === value));
    button.addEventListener('click', () => { if (id !== value) pick(id); });
    seg.append(button);
  }
  return seg;
}

function selectOf(label: string, options: Array<[string, string]>, value: string, disabled: boolean, change: (value: string) => void, groups?: Array<[string, Array<[string, string]>]>): HTMLSelectElement {
  const select = node('select', 'lair-input rec-select');
  select.setAttribute('aria-label', label);
  const fill = (parent: HTMLElement, list: Array<[string, string]>) => {
    for (const [id, text] of list) { const option = node('option', '', text); option.value = id; parent.append(option); }
  };
  fill(select, options);
  for (const [name, list] of groups ?? []) { const group = node('optgroup'); group.label = name; fill(group, list); select.append(group); }
  select.value = value; select.disabled = disabled;
  select.addEventListener('change', () => change(select.value));
  return select;
}

function orderEditor(recovery: RecoverySettings, disabled: boolean): HTMLElement {
  const box = node('div', 'rec-order');
  const edit = (order: RecoveryStep[]) => { void save('row-recovery-order', current => ({ ...current, order })); };
  const startLabel = t('recovery.settings.order.startFallback');
  box.append(settingRow('row-recovery-start-fallback', startLabel, '',
    toggle(recovery.startFallback === true, startLabel, disabled, on => {
      void save('row-recovery-start-fallback', current => ({ ...current, startFallback: on }));
    })));
  if (!recovery.order.length) box.append(node('p', 'sp-note', t('recovery.settings.order.empty')));
  if (recovery.startFallbackNote) box.append(node('p', 'sp-note', t(recovery.startFallbackNote === 'no-target' ? 'recovery.settings.order.noTarget' : 'recovery.settings.order.singleEngine')));
  recovery.order.forEach((step, index) => {
    const line = node('div', 'rec-order-row');
    const models = modelsOf(step.engine, step.account);
    const modelOptions: Array<[string, string]> = models.map(item => [item.id, wireLocal(item.labelI18n, item.label)]);
    if (!modelOptions.some(([id]) => id === step.model)) modelOptions.unshift([step.model, step.model || t('recovery.settings.order.noModels')]);
    const accounts = shownAccounts(accountsOf(step.engine));
    const subscription = accounts.filter(item => !item.provider).map((item): [string, string] => [item.id, item.name]);
    const metered = accounts.filter(item => item.provider).map((item): [string, string] => [item.id, item.name]);
    // Group metered default logins under metered accounts and identify them in the name.
    const defaultMetered = defaultIsMetered(step.engine);
    const loginLabel = recovery.startFallback ? t('recovery.settings.order.startAuto')
      : t(defaultMetered ? 'recovery.menu.defaultMetered' : 'recovery.menu.default');
    if (defaultMetered) metered.unshift(['', loginLabel]);
    const replace = (patch: Partial<RecoveryStep>, drop?: 'account') => {
      const next = { ...step, ...patch };
      if (drop) delete next.account;
      edit(recovery.order.map((entry, at) => at === index ? next : entry));
    };
    const engine = selectOf(t('recovery.settings.order.engine'), visibleEngineIds(app.snapshot?.engines, step.engine, app.snapshot?.engineEnabled).map((id): [string, string] => [id, ENGINE_LABELS[id]]), step.engine, disabled, value => {
      const id = value as EngineId;
      replace({ engine: id, model: modelsOf(id, undefined)[0]?.id ?? step.model }, 'account');
    });
    const model = selectOf(t('recovery.settings.order.model'), modelOptions, step.model, disabled, value => replace({ model: value }));
    const account = selectOf(t('recovery.settings.order.account'), defaultMetered ? subscription : [['', loginLabel], ...subscription], step.account ?? '', disabled,
      value => value ? replace({ account: value }) : replace({}, 'account'), metered.length ? [[t('recovery.menu.metered'), metered]] : undefined);
    const remove = node('button', 'btn btn-ghost rec-order-remove', t('recovery.settings.order.remove'));
    remove.type = 'button'; remove.title = t('recovery.settings.order.removeTitle'); remove.disabled = disabled;
    remove.addEventListener('click', () => edit(recovery.order.filter((_, at) => at !== index)));
    line.append(engine, model, account, remove);
    box.append(line);
  });
  if (recovery.order.length < MAX_ORDER) {
    const engine = visibleEngineIds(app.snapshot?.engines, undefined, app.snapshot?.engineEnabled).find(id => modelsOf(id, undefined).length);
    const add = node('button', 'btn btn-ghost rec-order-add', t('recovery.settings.order.add'));
    add.type = 'button'; add.disabled = disabled || !engine;
    add.addEventListener('click', () => { if (engine) edit([...recovery.order, { engine, model: modelsOf(engine, undefined)[0]!.id }]); });
    box.append(add);
  }
  box.append(node('p', 'sp-note rec-order-note', t('recovery.settings.order.warn')), node('p', 'sp-note rec-order-note', t('recovery.settings.order.sameCompany')));
  return box;
}

/** Render #recovery-settings in conversation settings. Skip unchanged values to preserve open selectors. */
export function renderRecoverySettings() {
  const host = document.getElementById('recovery-settings');
  if (!host) return;
  const recovery = app.snapshot?.recovery;
  if (!recovery) { host.replaceChildren(); host.hidden = true; paintedKey = ''; return; }
  if (!inputWired) { inputWired = true; onInputOpenChange(() => { paintedKey = ''; scheduleRender(); }); }
  // Disable editing on read-only remote connections because saves would be rejected.
  const locked = !inputOpen();
  const lockTitle = locked ? inputBlockReason() : '';
  const disabled = app.backendUnavailable || saving || locked;
  const key = JSON.stringify([recovery, disabled, lockTitle, visibleEngineIds(app.snapshot?.engines, undefined, app.snapshot?.engineEnabled),ENGINE_IDS.map(id => [app.snapshot?.engines?.[id]?.account?.kind, app.snapshot?.engines?.[id]?.models?.map(item => item.id), accountsOf(id).map(item => [item.id, item.name, item.provider ? 1 : 0, item.models?.map(model => model.id)])]), uiLocale()]);
  if (key === paintedKey) return;
  paintedKey = key;
  host.hidden = false;
  const rows = [
    settingRow('row-recovery-resume', t('recovery.settings.resume.label'), t('recovery.settings.resume.desc'),
      toggle(recovery.autoResume, t('recovery.settings.resume.label'), disabled, on => { void save('row-recovery-resume', current => ({ ...current, autoResume: on })); })),
    settingRow('row-recovery-limit', t('recovery.settings.limit.label'), t('recovery.settings.limit.desc'),
      choice(t('recovery.settings.limit.label'), [['stop', t('recovery.settings.limit.stop')], ['wait', t('recovery.settings.limit.wait')], ['fallback', t('recovery.settings.limit.fallback')]], recovery.onLimit, disabled,
        value => { void save('row-recovery-limit', current => ({ ...current, onLimit: value })); })),
    // Hide the row on older connected computers that would ignore the field on save.
    ...(recovery.chatAccountSwitch === undefined ? [] : [settingRow('row-recovery-chat-switch', t('recovery.settings.chatSwitch.label'), t('recovery.settings.chatSwitch.desc'),
      toggle(recovery.chatAccountSwitch, t('recovery.settings.chatSwitch.label'), disabled, async (on, input) => {
        // Display the original value until post-save redraw to match storage even on canceled confirmation or save failure.
        input.checked = !on;
        if (on && !await confirmDialog({
          title: t('recovery.settings.chatSwitch.confirmTitle'),
          body: t('recovery.settings.chatSwitch.warning'),
          confirmLabel: t('recovery.settings.chatSwitch.enable'),
          defaultCancel: true,
        })) return;
        await save('row-recovery-chat-switch', current => ({ ...current, chatAccountSwitch: on }));
      }))]),
    settingRow('row-recovery-overload', t('recovery.settings.overload.label'), t('recovery.settings.overload.desc'),
      toggle(recovery.overloadFallback, t('recovery.settings.overload.label'), disabled, on => { void save('row-recovery-overload', current => ({ ...current, overloadFallback: on })); })),
    settingRow('row-recovery-order', t('recovery.settings.order.label'), t('recovery.settings.order.desc'), orderEditor(recovery, disabled), true),
  ];
  if (locked) rows.forEach(row => row.querySelectorAll<HTMLElement>('input, button, select, label.toggle').forEach(control => { control.title = lockTitle; }));
  host.replaceChildren(...rows);
  paintRowSaves();
}
