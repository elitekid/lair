// The app's own local models in the Local tab: list, download, turn on and off, delete and add from Hugging Face.
// State is read while the picker is open and polled only while something is in progress. model-picker-local.ts places it.
import type { EngineAccountView } from '../shared/contracts.js';
import type { LocalServerAction, LocalServerModel, LocalServerState } from '../shared/requests/local-server.js';
import { LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data.js';
import { OWN_LOCAL_ACCOUNT_NAME } from '../shared/local-model-ports.js';
import { t } from '../shared/i18n/models.js';
import { registerContextMenu } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { app, scheduleRender } from './state.js';
import { escapeHtml, messageOf } from './util.js';

const POLL_MS = 1_000;
let state: LocalServerState | undefined;
let open = false;
let timer: number | undefined;
let menuOff: (() => void) | undefined;
/** Typed in the add form, kept across redraws. */
const draft = { repository: '', file: '' };

/** Is this the account of the server the app turns on itself? */
export const isOwnAccount = (account: EngineAccountView): boolean => account.provider?.kind === 'local'
  && (account.name === OWN_LOCAL_ACCOUNT_NAME || account.name.startsWith(`${OWN_LOCAL_ACCOUNT_NAME} `));

export const ownAvailable = (): boolean => Boolean(state?.available);

const request = (action?: LocalServerAction, more: { model?: string; repository?: string; file?: string } = {}): Promise<LocalServerState> =>
  window.lair.request(action ? { kind: 'local-server-run', action, ...more } : { kind: 'local-server-state' }) as unknown as Promise<LocalServerState>;

/** Progress changes alone do not redraw, so that a redraw does not take the focus each second. */
const drawKey = (value: LocalServerState | undefined): string => JSON.stringify(value && { ...value, busy: value.busy && [value.busy.action, value.busy.model] });

function take(next: LocalServerState): void {
  const changed = drawKey(next) !== drawKey(state);
  if (state?.busy?.action === 'add' && !next.busy && !next.error) draft.repository = draft.file = '';
  state = next;
  if (changed) scheduleRender();
  else if (next.busy) {
    const text = document.querySelector('[data-own-progress]');
    if (text) text.textContent = busyText(next.busy);
    const bar = document.querySelector<HTMLElement>('[data-own-bar]');
    if (bar) bar.style.width = `${percent(next.busy)}%`;
  }
}

function poll(): void {
  window.clearTimeout(timer);
  // Also while a server runs, so that one ending on its own does not stay shown as on.
  timer = open && (state?.busy || state?.running) ? window.setTimeout(() => { void request().then(next => { take(next); poll(); }, poll); }, POLL_MS) : undefined;
}

export function ownOpen(): void {
  if (!LOCAL_MODELS_PUBLIC) return;
  open = true;
  menuOff ??= registerContextMenu({ selector: '.lair-own-row[data-own-model]', longPress: true, build: element => {
    const model = state?.models.find(item => item.id === (element as HTMLElement).dataset.ownModel);
    const actions = model ? rowActions(model).filter(item => !item.disabled) : [];
    return actions.length ? [actions.map(item => ({ label: item.label, danger: item.action === 'remove', run: () => { void act(item.action, model!); } }))] : null;
  } });
  // An older host or a build without the helper answers with an error, and the section stays hidden.
  void request().then(next => { take(next); poll(); }, () => {});
}

export function ownClose(): void {
  open = false;
  window.clearTimeout(timer);
  timer = undefined;
  menuOff?.();
  menuOff = undefined;
}

export const ownKey = (): string => drawKey(state);

async function send(action: LocalServerAction, more: { model?: string; repository?: string; file?: string }): Promise<void> {
  try { take(await request(action, more)); poll(); }
  catch (reason) { toast(messageOf(reason), 5000); }
}

async function act(action: LocalServerAction, model: LocalServerModel): Promise<void> {
  if (action === 'remove' && !await confirmDialog({ title: t('models.local.own.removeTitle'), body: t('models.local.own.removeBody', { name: model.name, size: size(model.bytes) }),
    confirmLabel: t('models.local.own.remove'), danger: true })) return;
  await send(action, { model: model.id });
}

const size = (bytes: number): string => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
const percent = (busy: NonNullable<LocalServerState['busy']>): number => busy.total ? Math.min(100, Math.round((busy.done ?? 0) / busy.total * 100)) : 0;
function busyText(busy: NonNullable<LocalServerState['busy']>): string {
  if (busy.action === 'start') return t('models.local.own.starting');
  if (busy.action === 'remove') return t('models.local.own.removing');
  if (busy.action === 'add') return t('models.local.own.adding');
  return busy.total ? t('models.local.own.progress', { done: size(busy.done ?? 0), total: size(busy.total) }) : t('models.local.own.downloading');
}

function errorText(code: string): string {
  switch (code) {
    case 'connect': case 'bad_reply': case 'incomplete': case 'wrong_file': return t('models.local.own.error.download');
    case 'disk': case 'unpack': return t('models.local.own.error.disk');
    case 'no_memory': return t('models.local.own.error.memory');
    case 'server_exited': case 'not_ready': case 'start': case 'broken_build': return t('models.local.own.error.start');
    case 'not_found': return t('models.local.own.error.notFound');
    case 'gated': return t('models.local.own.error.gated');
    case 'split': case 'unsupported_file': case 'no_checksum': return t('models.local.own.error.file');
    case 'already_added': case 'id_taken': return t('models.local.own.error.duplicate');
    default: return t('models.local.own.error.other', { code });
  }
}

interface RowAction { action: LocalServerAction; label: string; disabled?: boolean }

/** What can be done with a model now. The row buttons and its context menu share this. */
function rowActions(model: LocalServerModel): RowAction[] {
  const busy = state?.busy;
  const waiting = Boolean(busy);
  const item = (action: LocalServerAction, key: 'download' | 'start' | 'stop' | 'remove' | 'cancel', disabled = waiting): RowAction => ({ action, label: t(`models.local.own.${key}`), disabled });
  if (busy?.model === model.id) return busy.action === 'remove' ? [] : [item('stop', 'cancel', false)];
  if (state?.running?.model === model.id) return [item('stop', 'stop')];
  if (model.installed) return [item('start', 'start'), item('remove', 'remove')];
  // A model added from Hugging Face can be dropped before its download.
  return [...(model.listed || model.repository ? [item('install', 'download', waiting || model.status === 'not_enough_memory')] : []), ...(model.repository ? [item('remove', 'remove')] : [])];
}

function badges(model: LocalServerModel): string {
  const badge = (key: 'recommended' | 'untested' | 'noMemory' | 'added' | 'previous' | 'on', tone = ''): string => `<span class="lair-own-badge${tone}">${escapeHtml(t(`models.local.own.${key}`))}</span>`;
  return (model.status === 'recommended' ? badge('recommended', ' is-accent') : model.status === 'untested' ? badge('untested') : model.status === 'not_enough_memory' ? badge('noMemory') : '')
    + (model.repository ? badge('added') : model.listed ? '' : badge('previous'))
    + (state?.running?.model === model.id ? badge('on', ' is-ok') : '');
}

/** use is the id of the model name the running account offers this chat, and inUse whether the chat is on it. */
export interface OwnPanelArgs { use?: { account: string; name: string; inUse: boolean; blocked: string }; disabled: boolean }

export function ownHtml(args: OwnPanelArgs): string {
  if (!state?.available) return '';
  const busy = state.busy;
  const button = (attrs: string, label: string, disabled: boolean, primary = false): string =>
    `<button type="button" class="btn ${primary ? 'btn-primary' : 'btn-ghost'} lair-own-btn" ${attrs}${disabled ? ' disabled' : ''}>${escapeHtml(label)}</button>`;
  const rows = state.models.map(model => {
    const own = busy?.model === model.id;
    const use = state!.running?.model === model.id && args.use
      ? button(`data-own-use data-own-account="${escapeHtml(args.use.account)}" data-own-name="${escapeHtml(args.use.name)}"${args.use.blocked ? ` title="${escapeHtml(args.use.blocked)}"` : ''}`,
        t(args.use.inUse ? 'models.local.own.inUse' : 'models.local.own.use'), args.disabled || args.use.inUse || args.use.blocked !== '', true) : '';
    const actions = rowActions(model).map(item => button(`data-own-action="${item.action}" data-own-id="${escapeHtml(model.id)}"`, item.label, Boolean(item.disabled))).join('');
    const sub = own ? `<span data-own-progress>${escapeHtml(busyText(busy!))}</span>`
      : escapeHtml([t('models.local.own.meta', { size: size(model.bytes), memory: model.memoryGb }), model.repository ?? model.licence].join(' · '));
    const failed = state!.error?.model === model.id ? `<div class="lair-own-error">${escapeHtml(errorText(state!.error.code))}</div>` : '';
    return `<div class="lair-own-row${model.status === 'recommended' ? ' is-recommended' : ''}${model.status === 'not_enough_memory' && !model.installed ? ' is-off' : ''}" data-own-model="${escapeHtml(model.id)}" title="${escapeHtml(model.licence)}">`
      + `<div class="lair-own-main"><div class="lair-own-name">${escapeHtml(model.name)}${badges(model)}</div><div class="lair-own-sub">${sub}</div>`
      + `${own && busy!.action === 'install' ? `<div class="lair-own-track"><div class="lair-own-fill" data-own-bar style="width:${percent(busy!)}%"></div></div>` : ''}${failed}</div>`
      + `<div class="lair-own-actions">${use}${actions}</div></div>`;
  }).join('');
  const adding = busy?.action === 'add';
  // A failure of no listed row belongs to the form: add reports the file name.
  const other = state.error && !state.models.some(model => model.id === state!.error!.model) ? `<div class="lair-own-error">${escapeHtml(errorText(state.error.code))}</div>` : '';
  const field = (name: 'repository' | 'file'): string => `<input type="text" class="lair-own-input" data-own-input="${name}" spellcheck="false" autocomplete="off" placeholder="${escapeHtml(t(`models.local.own.${name}`))}" aria-label="${escapeHtml(t(`models.local.own.${name}`))}" value="${escapeHtml(draft[name])}"${busy ? ' disabled' : ''}>`;
  return `<div class="lair-own"><div class="lair-own-title">${escapeHtml(t('models.local.own.title'))}</div>${rows}`
    + `<details class="lair-fold lair-own-add" data-fold="localAdd"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(t('models.local.own.addTitle'))}</span></summary>`
    + `${field('repository')}<div class="lair-own-add-row">${field('file')}${button('data-own-add', adding ? t('models.local.own.cancel') : t('models.local.own.add'), Boolean(busy) && !adding)}</div>`
    + `<p class="lair-model-note">${escapeHtml(t('models.local.own.addNote'))}</p></details>${other}</div>`;
}

/** Handle clicks on the section. use switches the chat to the running model. Return true when the click was one of ours. */
export function ownClick(target: HTMLElement, use: (account: string, name: string) => void): boolean {
  const button = target.closest<HTMLButtonElement>('.lair-own-btn');
  if (!button) return false;
  if (button.disabled) return true;
  if (button.dataset.ownUse !== undefined) use(button.dataset.ownAccount ?? '', button.dataset.ownName ?? '');
  else if (button.dataset.ownAdd !== undefined) {
    if (state?.busy?.action === 'add') void send('stop', { model: state.busy.model });
    else if (draft.repository.trim() && draft.file.trim()) void send('add', { repository: draft.repository.trim(), file: draft.file.trim() });
  } else {
    const model = state?.models.find(item => item.id === button.dataset.ownId);
    if (model) void act(button.dataset.ownAction as LocalServerAction, model);
  }
  return true;
}

export function ownInput(target: HTMLElement): boolean {
  const input = target.closest<HTMLInputElement>('[data-own-input]');
  if (input) draft[input.dataset.ownInput as 'repository' | 'file'] = input.value;
  return Boolean(input);
}

/** Call before the picker's content is replaced, and run the result after, so that typing in the add form is not cut off. */
export function ownKeepFocus(host: HTMLElement): () => void {
  const active = document.activeElement;
  if (!(active instanceof HTMLInputElement) || !active.dataset.ownInput || !host.contains(active)) return () => {};
  const { selectionStart, selectionEnd } = active, name = active.dataset.ownInput;
  return () => {
    const input = host.querySelector<HTMLInputElement>(`[data-own-input="${name}"]`);
    input?.focus();
    input?.setSelectionRange(selectionStart, selectionEnd);
  };
}

/** The model name the running server's account offers, which the local model switch takes. */
export function ownRunning(): { account: string; name: string } | undefined {
  const id = state?.running?.account;
  const account = id ? app.snapshot?.engines?.codex?.accounts?.find(item => item.id === id) : undefined;
  const name = account?.provider?.models[0];
  return account && name ? { account: account.id, name } : undefined;
}
