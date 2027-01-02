// The app's own local models in the Local tab: list, download, turn on and off, delete, and add from Hugging Face (with search) or a file.
// State is read while the picker is open and polled only while something is in progress. model-picker-local.ts places it.
import type { EngineAccountView } from '../shared/contracts.js';
import type { LocalRepository, LocalRepositoryFile, LocalServerAction, LocalServerFound, LocalServerModel, LocalServerState } from '../shared/requests/local-server.js';
import { LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data.js';
import { OWN_LOCAL_ACCOUNT_NAME } from '../shared/local-model-ports.js';
import { t } from '../shared/i18n/models.js';
import { registerContextMenu } from './context-menu.js';
import { confirmDialog, toast } from './modals.js';
import { app, scheduleRender } from './state.js';
import { remoteGuestWindow } from './view-only.js';
import { isWebClient } from './web-notify.js';
import { escapeHtml, messageOf } from './util.js';

const POLL_MS = 1_000;
/** The helper's limit on a search text. */
const MAX_QUERY_BYTES = 100;
let state: LocalServerState | undefined;
let open = false;
let timer: number | undefined;
let menuOff: (() => void) | undefined;
/** Typed in the add form, kept across redraws. */
const draft = { query: '' };
/** What the last search and file listing returned. version makes the picker redraw when they change. */
const found: { pending: boolean; repositories?: LocalRepository[]; listing?: { repository: string; files: LocalRepositoryFile[] }; error?: string; version: number } = { pending: false, version: 0 };

/** The last failure shown before a newer search, which would otherwise look like that search failing. */
let seenError: LocalServerState['error'];

/** Is this the account of the server the app turns on itself? */
export const isOwnAccount = (account: EngineAccountView): boolean => account.provider?.kind === 'local'
  && (account.name === OWN_LOCAL_ACCOUNT_NAME || account.name.startsWith(`${OWN_LOCAL_ACCOUNT_NAME} `));

export const ownAvailable = (): boolean => Boolean(state?.available);

type RunArgs = { model?: string; repository?: string; file?: string; path?: string };

const request = (action?: LocalServerAction, more: RunArgs = {}): Promise<LocalServerState> =>
  window.lair.request(action ? { kind: 'local-server-run', action, ...more } : { kind: 'local-server-state' }) as unknown as Promise<LocalServerState>;

/** Progress changes alone do not redraw, so that a redraw does not take the focus each second. */
const drawKey = (value: LocalServerState | undefined): string => JSON.stringify(value && { ...value, busy: value.busy && [value.busy.action, value.busy.model] });

function take(next: LocalServerState): void {
  const changed = drawKey(next) !== drawKey(state);
  // A model added from the open file list now has its own row, so the search results step aside.
  const adding = state?.busy?.action === 'add' && !next.busy ? state.busy.model : undefined;
  if (adding && !found.pending && found.listing?.files.some(item => item.file === adding)
    && next.models.some(model => !state!.models.some(old => old.id === model.id))) showFound({});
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

function showFound(next: { pending?: boolean; repositories?: LocalRepository[] | undefined; listing?: typeof found.listing; error?: string | undefined }): void {
  Object.assign(found, { pending: false, repositories: undefined, listing: undefined, error: undefined, ...next, version: found.version + 1 });
  scheduleRender();
}

/** Search repositories, or list the files of one when the text is owner/name. The text goes to huggingface.co. */
async function find(text: string): Promise<void> {
  const value = text.trim();
  if (!value || found.pending) return;
  const repository = /^[\w.-]+\/[\w.-]+$/.test(value) ? value : undefined;
  const repositories = repository ? found.repositories : undefined;
  seenError = state?.error;
  if (!repository && new TextEncoder().encode(value).length > MAX_QUERY_BYTES) { showFound({ error: 'query_long' }); return; }
  showFound({ pending: true, repositories });
  try {
    const result = await window.lair.request({ kind: 'local-server-find', ...(repository ? { repository } : { query: value }) }) as unknown as LocalServerFound;
    if (result.error) showFound({ repositories, error: result.error });
    else if (result.files) showFound({ repositories, listing: { repository: result.repository ?? value, files: result.files } });
    else showFound({ repositories: result.repositories ?? [] });
  } catch (reason) { showFound({ repositories }); toast(messageOf(reason), 5000); }
}

/** A native dialog of this computer, so not offered where another computer runs the models. */
const canPickFile = (): boolean => !isWebClient() && !remoteGuestWindow();

async function addFile(): Promise<void> {
  const path = await window.lair.chooseEngineBinary('model-file');
  if (path) await send('add', { path });
}

export function ownOpen(): void {
  if (!LOCAL_MODELS_PUBLIC) return;
  open = true;
  menuOff ??= registerContextMenu({ selector: '.lair-own-row[data-own-model], .lair-own-row[data-own-found]', longPress: true, build: element => {
    // A search result has one action, the button on its row.
    const single = element.matches('[data-own-found]') ? element.querySelector<HTMLButtonElement>('.lair-own-btn:not([disabled])') : null;
    // A menu closes the picker, so the file list a repository row opens would not be seen.
    if (single?.dataset.ownRepo !== undefined) return null;
    if (single) return [[{ label: single.textContent ?? '', run: () => single.click() }]];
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

export const ownKey = (): string => `${drawKey(state)}:${found.version}`;

async function send(action: LocalServerAction, more: RunArgs): Promise<void> {
  seenError = undefined;
  try { take(await request(action, more)); poll(); }
  catch (reason) { toast(messageOf(reason), 5000); }
}

async function act(action: LocalServerAction, model: LocalServerModel): Promise<void> {
  const keeps = onlyUnlists(model);
  if (action === 'remove' && !await confirmDialog({ title: t(keeps ? 'models.local.own.unlistTitle' : 'models.local.own.removeTitle'),
    body: keeps ? t('models.local.own.unlistBody', { name: model.name }) : t('models.local.own.removeBody', { name: model.name, size: size(model.bytes) }),
    confirmLabel: t(keeps ? 'models.local.own.unlist' : 'models.local.own.remove'), danger: true })) return;
  await send(action, { model: model.id });
}

/** Removing it deletes no download: the user's own file, or an added model not downloaded yet. */
const onlyUnlists = (model: LocalServerModel): boolean => model.source === 'file' || (model.source === 'huggingface' && !model.installed);

const size = (bytes: number): string => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
const percent = (busy: NonNullable<LocalServerState['busy']>): number => busy.total ? Math.min(100, Math.round((busy.done ?? 0) / busy.total * 100)) : 0;
function busyText(busy: NonNullable<LocalServerState['busy']>): string {
  if (busy.action === 'start') return t('models.local.own.starting');
  if (busy.action === 'remove') {
    const model = state?.models.find(item => item.id === busy.model);
    return t(model && onlyUnlists(model) ? 'models.local.own.unlisting' : 'models.local.own.removing');
  }
  if (busy.action === 'add') return t('models.local.own.adding');
  return busy.total ? t('models.local.own.progress', { done: size(busy.done ?? 0), total: size(busy.total) }) : t('models.local.own.downloading');
}

function errorText(code: string, source?: LocalServerModel['source']): string {
  switch (code) {
    case 'connect': case 'bad_reply': case 'incomplete': case 'wrong_file': return t('models.local.own.error.download');
    case 'disk': case 'unpack': return t('models.local.own.error.disk');
    case 'no_memory': return t('models.local.own.error.memory');
    case 'server_exited': case 'not_ready': case 'start': case 'broken_build': return t('models.local.own.error.start');
    case 'not_found': return t('models.local.own.error.notFound');
    case 'gated': return t('models.local.own.error.gated');
    case 'split': case 'unsupported_file': case 'no_checksum': case 'not_gguf': return t('models.local.own.error.file');
    // Only the user's own file is added again. A download is fetched again.
    case 'damaged': return t(source === 'file' ? 'models.local.own.error.damaged' : 'models.local.own.error.damagedDownload');
    case 'query_long': return t('models.local.own.error.queryLong');
    case 'too_many': return t('models.local.own.error.tooMany');
    case 'cancelled': return t('models.local.own.error.download');
    case 'already_added': case 'id_taken': return t('models.local.own.error.duplicate');
    default: return t('models.local.own.error.other', { code });
  }
}

interface RowAction { action: LocalServerAction; label: string; disabled?: boolean }

/** What can be done with a model now. The row buttons and its context menu share this. */
function rowActions(model: LocalServerModel): RowAction[] {
  const busy = state?.busy;
  const waiting = Boolean(busy);
  const item = (action: LocalServerAction, key: 'download' | 'start' | 'stop' | 'remove' | 'unlist' | 'cancel', disabled = waiting): RowAction => ({ action, label: t(`models.local.own.${key}`), disabled });
  const remove = item('remove', onlyUnlists(model) ? 'unlist' : 'remove');
  if (busy?.model === model.id) return busy.action === 'remove' ? [] : [item('stop', 'cancel', false)];
  if (state?.running?.model === model.id) return [item('stop', 'stop')];
  if (model.installed) return [item('start', 'start'), remove];
  // A model the user added can be dropped before its download, and its memory need is only a guess, so it does not block the download.
  // For the user's own file the download fetches only the server, when no model has brought it yet.
  return [...(model.listed || model.source !== 'list' ? [item('install', 'download', waiting || (model.status === 'not_enough_memory' && model.source === 'list'))] : []),
    ...(model.source === 'list' ? [] : [remove])];
}

type Badge = 'recommended' | 'untested' | 'noMemory' | 'added' | 'myFile' | 'previous' | 'on' | 'toolsYes' | 'toolsNo' | 'toolsUnknown' | 'gated';
const badge = (key: Badge, tone = ''): string => `<span class="lair-own-badge${tone}">${escapeHtml(t(`models.local.own.${key}`))}</span>`;

function badges(model: LocalServerModel): string {
  return (model.status === 'recommended' ? badge('recommended', ' is-accent') : model.status === 'untested' ? badge('untested') : model.status === 'not_enough_memory' ? badge('noMemory') : '')
    + (model.source === 'file' ? badge('myFile') : model.source === 'huggingface' ? badge('added') : model.listed ? '' : badge('previous'))
    + (model.source === 'list' ? '' : badge(model.tools === 'yes' ? 'toolsYes' : model.tools === 'no' ? 'toolsNo' : 'toolsUnknown'))
    + (state?.running?.model === model.id ? badge('on', ' is-ok') : '');
}

/** use is the id of the model name the running account offers this chat, and inUse whether the chat is on it. */
export interface OwnPanelArgs { use?: { account: string; name: string; inUse: boolean; blocked: string }; disabled: boolean }

const button = (attrs: string, label: string, disabled: boolean, primary = false): string =>
  `<button type="button" class="btn ${primary ? 'btn-primary' : 'btn-ghost'} lair-own-btn" ${attrs}${disabled ? ' disabled' : ''}>${escapeHtml(label)}</button>`;

const note = (text: string): string => `<p class="lair-model-note">${escapeHtml(text)}</p>`;

const resultRow = (name: string, sub: string, marks: string, action: string): string =>
  `<div class="lair-own-row" data-own-found><div class="lair-own-main"><div class="lair-own-name">${escapeHtml(name)}${marks}</div><div class="lair-own-sub">${escapeHtml(sub)}</div></div>`
  + `<div class="lair-own-actions">${action}</div></div>`;

/** The repositories a search found, or the files of the one opened. */
function foundHtml(busy: boolean): string {
  if (found.pending) return note(t('models.local.own.searching'));
  const error = found.error ? `<div class="lair-own-error">${escapeHtml(errorText(found.error))}</div>` : '';
  if (found.listing) {
    const { repository, files } = found.listing;
    const usable = files.filter(item => item.usable);
    const back = found.repositories ? button('data-own-back', t('models.local.own.back'), false) : '';
    return `${error}<div class="lair-own-found-head">${back}<span>${escapeHtml(repository)}</span></div>`
      + usable.map(item => resultRow(item.file,
        [size(item.bytes), item.memoryGb ? t('models.local.own.memoryAbout', { memory: item.memoryGb }) : ''].filter(Boolean).join(' · '),
        item.status === 'not_enough_memory' ? badge('noMemory') : '',
        button(`data-own-add="${escapeHtml(item.file)}"`, t('models.local.own.add'), busy))).join('')
      + (usable.length ? '' : note(t('models.local.own.noFiles')))
      + (files.length > usable.length && usable.length ? note(t('models.local.own.skipped', { count: files.length - usable.length })) : '');
  }
  if (!found.repositories) return error;
  return error + (found.repositories.length ? '' : note(t('models.local.own.noResults')))
    + found.repositories.map(item => resultRow(item.repository,
      t('models.local.own.repositoryMeta', { downloads: item.downloads.toLocaleString(), likes: item.likes.toLocaleString() }) + (item.licence ? ` · ${item.licence}` : ''),
      item.gated ? badge('gated') : '',
      item.gated ? '' : button(`data-own-repo="${escapeHtml(item.repository)}"`, t('models.local.own.showFiles'), false))).join('');
}

export function ownHtml(args: OwnPanelArgs): string {
  if (!state?.available) return '';
  const busy = state.busy;
  const rows = state.models.map(model => {
    const own = busy?.model === model.id;
    const use = state!.running?.model === model.id && args.use
      ? button(`data-own-use data-own-account="${escapeHtml(args.use.account)}" data-own-name="${escapeHtml(args.use.name)}"${args.use.blocked ? ` title="${escapeHtml(args.use.blocked)}"` : ''}`,
        t(args.use.inUse ? 'models.local.own.inUse' : 'models.local.own.use'), args.disabled || args.use.inUse || args.use.blocked !== '', true) : '';
    const actions = rowActions(model).map(item => button(`data-own-action="${item.action}" data-own-id="${escapeHtml(model.id)}"`, item.label, Boolean(item.disabled))).join('');
    const sub = own ? `<span data-own-progress>${escapeHtml(busyText(busy!))}</span>`
      : escapeHtml([t(model.source === 'list' ? 'models.local.own.meta' : 'models.local.own.metaAbout', { size: size(model.bytes), memory: model.memoryGb }), model.repository ?? model.path ?? model.licence].join(' · '));
    const failed = state!.error?.model === model.id ? `<div class="lair-own-error">${escapeHtml(errorText(state!.error.code, model.source))}</div>` : '';
    return `<div class="lair-own-row${model.status === 'recommended' ? ' is-recommended' : ''}${model.status === 'not_enough_memory' && !model.installed && model.source === 'list' ? ' is-off' : ''}" data-own-model="${escapeHtml(model.id)}" title="${escapeHtml(model.licence)}">`
      + `<div class="lair-own-main"><div class="lair-own-name">${escapeHtml(model.name)}${badges(model)}</div><div class="lair-own-sub">${sub}</div>`
      + `${own && busy!.action === 'install' ? `<div class="lair-own-track"><div class="lair-own-fill" data-own-bar style="width:${percent(busy!)}%"></div></div>` : ''}${failed}</div>`
      + `<div class="lair-own-actions">${use}${actions}</div></div>`;
  }).join('');
  const adding = busy?.action === 'add';
  // A failure of no listed row belongs to the form: add reports the file name.
  const other = state.error && `${state.error.code}:${state.error.model}` !== `${seenError?.code}:${seenError?.model}` && !state.models.some(model => model.id === state!.error!.model) ? `<div class="lair-own-error">${escapeHtml(errorText(state.error.code))}</div>` : '';
  const label = escapeHtml(t('models.local.own.searchHint'));
  const progress = adding ? `<div class="lair-own-add-row"><span class="lair-own-sub">${escapeHtml(`${busyText(busy!)} · ${busy!.model}`)}</span>${button('data-own-cancel', t('models.local.own.cancel'), false)}</div>` : '';
  return `<div class="lair-own"><div class="lair-own-title">${escapeHtml(t('models.local.own.title'))}</div>${rows}`
    + `<details class="lair-fold lair-own-add" data-fold="localAdd"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(t('models.local.own.addTitle'))}</span></summary>`
    + note(t('models.local.own.sentNote'))
    + `<div class="lair-own-add-row"><input type="text" class="lair-own-input" data-own-input="query" spellcheck="false" autocomplete="off" placeholder="${label}" aria-label="${label}" value="${escapeHtml(draft.query)}">`
    + `${button('data-own-search', t('models.local.own.search'), found.pending)}</div>`
    + progress + other + foundHtml(Boolean(busy))
    + (canPickFile() ? `<div class="lair-own-add-row">${button('data-own-file', t('models.local.own.addFile'), Boolean(busy))}</div>` : '')
    + `${note(t('models.local.own.addNote'))}</details></div>`;
}

/** Handle clicks on the section. use switches the chat to the running model. Return true when the click was one of ours. */
export function ownClick(target: HTMLElement, use: (account: string, name: string) => void): boolean {
  const button = target.closest<HTMLButtonElement>('.lair-own-btn');
  if (!button) return false;
  if (button.disabled) return true;
  if (button.dataset.ownUse !== undefined) use(button.dataset.ownAccount ?? '', button.dataset.ownName ?? '');
  else if (button.dataset.ownSearch !== undefined) void find(draft.query);
  else if (button.dataset.ownRepo !== undefined) void find(button.dataset.ownRepo);
  else if (button.dataset.ownBack !== undefined) showFound({ repositories: found.repositories });
  else if (button.dataset.ownFile !== undefined) void addFile().catch(reason => toast(messageOf(reason), 5000));
  else if (button.dataset.ownCancel !== undefined) { if (state?.busy?.action === 'add') void send('stop', { model: state.busy.model }); }
  else if (button.dataset.ownAdd !== undefined) {
    if (found.listing) void send('add', { repository: found.listing.repository, file: button.dataset.ownAdd });
  } else {
    const model = state?.models.find(item => item.id === button.dataset.ownId);
    if (model) void act(button.dataset.ownAction as LocalServerAction, model);
  }
  return true;
}

export function ownInput(target: HTMLElement): boolean {
  const input = target.closest<HTMLInputElement>('[data-own-input]');
  if (input) draft.query = input.value;
  return Boolean(input);
}

/** Enter in the search field searches. */
export function ownKeydown(event: KeyboardEvent): boolean {
  if (!(event.target as HTMLElement).closest('[data-own-input]')) return false;
  if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void find(draft.query); }
  return true;
}

/** Call before the picker's content is replaced, and run the result after, so that typing in the add form is not cut off. */
export function ownKeepFocus(host: HTMLElement): () => void {
  const active = document.activeElement;
  // A button of the add form is gone after a redraw, so the focus goes back to the search field.
  if (active instanceof HTMLButtonElement && host.contains(active) && active.closest('.lair-own-add')) return () => host.querySelector<HTMLInputElement>('[data-own-input]')?.focus();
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
