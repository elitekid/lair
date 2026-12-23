// Local models in the Add Connection form (running servers and model checklist) and server status for local accounts in Claude, Codex and Grok settings.
// accounts-view.ts calls this module and supplies buttons and input templates via LocalUi so we need no reverse import.
// The app never starts, stops or installs servers. It only sends read-only local-model-scan requests to the machine running Lair, which is what “this computer” means.
import type { EngineAccountView, EngineId } from '../shared/contracts.js';
import { LOCAL_LOOPBACK_HOSTS, LOCAL_PORT_PRODUCTS, LOCAL_SCAN_MAX_URLS } from '../shared/local-model-ports.js';
import type { LocalModelScanResult, LocalProduct } from '../shared/requests/account-credits.js';
import { t } from '../shared/i18n/engines.js';
import { app, scheduleRender } from './state.js';
import { escapeHtml } from './util.js';

/** Button actions included in Action in accounts-view. */
export type LocalAction = 'local-rescan' | 'local-load' | 'row-local-recheck';

/** Input templates from accounts-view reuse the screen's constants and button and field HTML. */
export interface LocalUi {
  max: number;
  disabled: boolean;
  field(label: string, control: string, hint?: string): string;
  button(label: string, action: LocalAction, id: string, disabled: boolean): string;
}

type ScanEngine = 'claude' | 'codex' | 'grok';
interface Server { baseUrl: string; product?: LocalProduct; models: string[] }
/** Manual entry sentinel in the server list. It cannot collide with an address. */
const MANUAL = '__manual';

// The default window.lair.request overload promises a Snapshot. Cast through an intermediate type for LocalModelScanResult without adding another overload to contracts.ts.
export const scan = (engine: EngineId, baseUrls?: string[], exact?: true): Promise<LocalModelScanResult> =>
  window.lair.request({ kind: 'local-model-scan', engine: engine as ScanEngine, ...(baseUrls ? { baseUrls } : {}), ...(exact ? { exact } : {}) }) as unknown as Promise<LocalModelScanResult>;

/** Is this a local address? Used to display addresses in readable form. */
export function thisComputer(url: URL): boolean { return LOCAL_LOOPBACK_HOSTS.includes(url.hostname.toLowerCase()); }
/** Return the product for a known local port or undefined. The sole lookup table lives in shared/local-model-ports.ts. */
export function productOf(baseUrl: string): LocalProduct | undefined {
  try { const url = new URL(baseUrl); return thisComputer(url) ? LOCAL_PORT_PRODUCTS.find(([port]) => String(port) === url.port)?.[1] : undefined; } catch { return undefined; }
}
export const productName = (product: LocalProduct | undefined): string => product ? t(`engines.acct.local.product.${product}`) : t('engines.acct.local.unknownServer');

/** Use the product name or an unknown-server label and number duplicates. */
function serverNames(servers: Server[]): string[] {
  const names = servers.map(server => productName(server.product));
  const seen = new Map<string, number>();
  return names.map(name => {
    if (names.filter(item => item === name).length < 2) return name;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return `${name} ${n}`;
  });
}

function parseNames(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) { const name = line.trim(); if (name && !out.includes(name)) out.push(name); }
  return out;
}

/** Add or remove one name in the row's newline-separated model field. */
export function toggleModelText(text: string, name: string, on: boolean): string {
  const names = parseNames(text).filter(item => item !== name);
  return (on ? [...names, name] : names).join('\n');
}

function checkList(names: string[], isChecked: (name: string) => boolean, attr: 'data-local-model' | 'data-local-edit-model', label: string, disabled: boolean): string {
  const items = names.map(name => `<div><label class="sp-ap-check"><input type="checkbox" ${attr}="${escapeHtml(name)}"${isChecked(name) ? ' checked' : ''}${disabled ? ' disabled' : ''}> ${escapeHtml(name)}</label></div>`);
  return `<div class="sp-ap-field" role="group" aria-label="${escapeHtml(label)}"><span class="sp-ap-field-label">${escapeHtml(label)}</span>${items.join('')}</div>`;
}

// Add Connection form

interface Form {
  phase: 'scanning' | 'ready';
  servers: Server[];
  pick: string;
  picked: Set<string>;
  /** Server returned for manual entry, with the address normalized by the backend. typed holds the original field text. */
  manual: { typed: string; server?: Server; loading: boolean; error: string };
  /** Scan sequence number. Discard late responses after a rescan or close. */
  run: number;
}
const forms = new Map<EngineId, Form>();

/** Initialize the form and scan once for running servers when switching to local models. */
export function localOpen(engine: EngineId): void {
  forms.set(engine, { phase: 'scanning', servers: [], pick: '', picked: new Set(), manual: { typed: '', loading: false, error: '' }, run: 0 });
  localRescan(engine);
}
/** Drop form state on save, cancellation or a switch to another kind. */
export function localClose(engine: EngineId): void {
  const form = forms.get(engine);
  if (!form) return;
  form.run++;
  forms.delete(engine);
}

export function localRescan(engine: EngineId): void {
  const form = forms.get(engine);
  if (!form || (form.phase === 'scanning' && form.run > 0)) return;
  const run = ++form.run;
  form.phase = 'scanning'; form.servers = []; form.pick = ''; form.picked.clear();
  // Rescanning increments run and discards pending model responses, so clear the loading indicator too.
  form.manual = { ...form.manual, loading: false };
  scheduleRender();
  const done = (servers: Server[]): void => {
    if (forms.get(engine) !== form || form.run !== run) return;
    // If no servers were found, select the only remaining option, manual entry, to reveal the address field.
    form.servers = servers; form.phase = 'ready'; form.pick = servers[0]?.baseUrl ?? MANUAL;
    scheduleRender();
  };
  // Show the same empty result for no matches and request failures such as older peers. Manual entry remains available.
  scan(engine).then(result => done(Array.isArray(result?.servers) ? result.servers : []), () => done([]));
}

/** Load models from the manually entered address into the same checklist. */
export function localLoadManual(engine: EngineId, typed: string): void {
  const form = forms.get(engine);
  if (!form || form.manual.loading) return;
  const run = ++form.run;
  form.manual = { typed: typed.trim(), loading: true, error: '' };
  form.picked.clear();
  scheduleRender();
  const finish = (server: Server | undefined, error: string): void => {
    if (forms.get(engine) !== form || form.run !== run) return;
    form.manual = { typed: form.manual.typed, loading: false, error, ...(server ? { server } : {}) };
    scheduleRender();
  };
  scan(engine, [typed.trim()]).then(result => {
    const server = result?.servers?.[0];
    finish(server, server ? (server.models.length ? '' : t('engines.acct.local.noModels')) : t('engines.acct.local.err.noAnswer'));
  }, () => finish(undefined, t('engines.acct.local.err.noAnswer')));
}

export function localPickServer(engine: EngineId, pick: string): void {
  const form = forms.get(engine);
  if (!form || form.pick === pick) return;
  form.pick = pick; form.picked.clear();
  scheduleRender();
}
/** The UI already toggled the checkbox. Sync state without rendering again. */
export function localToggle(engine: EngineId, name: string, on: boolean): void {
  const form = forms.get(engine);
  if (form) { if (on) form.picked.add(name); else form.picked.delete(name); }
}

function formServer(form: Form): Server | undefined {
  return form.pick === MANUAL ? form.manual.server : form.servers.find(server => server.baseUrl === form.pick);
}

/** Render key fragment. Omit address edits and checkbox state so input alone never triggers a render. */
export function localFormKey(engine: EngineId): unknown {
  const form = forms.get(engine);
  return form ? [form.phase, form.servers.map(server => [server.baseUrl, server.product, server.models]), form.pick, form.manual.loading, form.manual.error, form.manual.server ?? null] : null;
}

/** Find an existing local account for the same engine and selected server by kind and address. */
export function localExisting(engine: EngineId): EngineAccountView | undefined {
  const form = forms.get(engine);
  const server = form ? formServer(form) : undefined;
  return server ? app.snapshot?.engines?.[engine]?.accounts?.find(item => item.provider?.kind === 'local' && item.provider.baseUrl === server.baseUrl) : undefined;
}

export type LocalChoice = { error: string } | { baseUrl: string; product?: LocalProduct; models: string[] };
/** Selection to save, or an explanation if no server or no models were selected. */
export function localChoice(engine: EngineId, typedUrl: string): LocalChoice {
  const form = forms.get(engine);
  if (!form || form.phase !== 'ready' || !form.pick) return { error: t('engines.acct.local.err.pickServer') };
  const server = formServer(form);
  if (!server) return { error: t(form.pick === MANUAL ? 'engines.acct.local.err.loadFirst' : 'engines.acct.local.err.pickServer') };
  if (form.pick === MANUAL && form.manual.typed !== typedUrl.trim()) return { error: t('engines.acct.local.err.loadFirst') };
  const models = server.models.filter(name => form.picked.has(name));
  if (!models.length) return { error: t('engines.acct.local.err.pickModel') };
  return { baseUrl: server.baseUrl, ...(server.product ? { product: server.product } : {}), models };
}

/** Default for an empty name field. Use the product name or a local model label and number duplicates. */
export function localDefaultName(product: LocalProduct | undefined, taken: ReadonlySet<string>): string {
  const base = product ? productName(product) : t('engines.acct.link.local');
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/** Server and model fields follow kind and name in Add Connection. Hide localhost and port numbers. */
export function localFields(engine: EngineId, typedUrl: string, ui: LocalUi): string[] {
  const form = forms.get(engine);
  if (!form) return [];
  if (form.phase === 'scanning') return [`<div class="sp-ap-auth-code-hint" role="status">${escapeHtml(t('engines.acct.local.scanning'))}</div>`];
  const names = serverNames(form.servers);
  const radio = (value: string, text: string): string => `<div><label class="sp-ap-check"><input type="radio" name="local-server-${escapeHtml(engine)}" data-local-server="${escapeHtml(value)}"${form.pick === value ? ' checked' : ''}${ui.disabled ? ' disabled' : ''}> ${escapeHtml(text)}</label></div>`;
  const rows = form.servers.map((server, index) => radio(server.baseUrl, `${names[index]} · ${t('engines.acct.local.modelCount', { n: server.models.length })}`));
  const fields = [
    ...(form.servers.length ? [] : [`<div class="sp-ap-auth-code-hint" role="status">${escapeHtml(t('engines.acct.local.none'))}</div>`]),
    `<div class="sp-ap-field" role="radiogroup" aria-label="${escapeHtml(t('engines.acct.local.fieldServer'))}"><span class="sp-ap-field-label">${escapeHtml(t('engines.acct.local.fieldServer'))}</span>${rows.join('')}${radio(MANUAL, t('engines.acct.local.manual'))}`
      + `<div class="sp-ap-actions">${ui.button(t('engines.acct.local.rescan'), 'local-rescan', engine, ui.disabled)}</div></div>`,
  ];
  if (form.pick === MANUAL) {
    fields.push(ui.field(t('engines.acct.link.fieldUrl'), `<input type="text" class="sp-ap-auth-code" data-link-field="url" autocomplete="off" spellcheck="false" value="${escapeHtml(typedUrl)}">`, t('engines.acct.local.urlHint')));
    fields.push(`<div class="sp-ap-actions">${ui.button(form.manual.loading ? t('engines.acct.link.fetching') : t('engines.acct.local.loadModels'), 'local-load', engine, ui.disabled || form.manual.loading)}</div>`);
    if (form.manual.error) fields.push(`<div class="sp-ap-auth-code-hint lair-setup-error" role="alert">${escapeHtml(form.manual.error)}</div>`);
  }
  const server = formServer(form);
  if (server?.models.length) {
    // Show all server models and explain the selection limit. Account validation enforces it on save.
    fields.push(checkList(server.models, name => form.picked.has(name), 'data-local-model', t('engines.acct.local.fieldModels'), ui.disabled));
    if (server.models.length > ui.max) fields.push(`<div class="sp-ap-auth-code-hint">${escapeHtml(t('engines.acct.local.pickLimit', { max: ui.max }))}</div>`);
  } else if (server && form.pick !== MANUAL) {
    // Running server with no models. Manual entry already reports this as a loading error.
    fields.push(`<div class="sp-ap-auth-code-hint" role="status">${escapeHtml(t('engines.acct.local.noModels'))}</div>`);
  }
  return fields;
}

// Check local account rows once when opening the engine screen.

/**
 * asked tracks queried addresses, on maps addresses to returned models and err tracks reachable servers with no list. Do not infer on/off status from err.
 * pending tracks outstanding requests and failed tracks request failures by address so rechecking one row preserves other results.
 */
interface RowScan { asked: Set<string>; on: Map<string, string[]>; err: Set<string>; pending: Set<string>; failed: Set<string> }
const rowScans = new Map<EngineId, RowScan>();
/** Current engine screen. Skip checks on rerender and recheck after switching engines or returning to settings. */
let openedEngine: EngineId | null = null;
/** Called on every render. Reset previous checks only upon entering from another engine or outside settings. */
export function localRowsSync(engine: EngineId | null): void {
  if (engine === openedEngine) return;
  if (openedEngine) rowScans.delete(openedEngine);
  openedEngine = engine;
  if (engine) rowScans.delete(engine);
}

/** Unique local model account addresses for this engine. */
export function localAccountUrls(accounts: readonly EngineAccountView[]): string[] {
  const urls: string[] = [];
  for (const item of accounts) if (item.provider?.kind === 'local' && item.provider.baseUrl && !urls.includes(item.provider.baseUrl)) urls.push(item.provider.baseUrl);
  return urls;
}

function startRows(engine: EngineId, state: RowScan, urls: string[]): void {
  const batch = urls.filter(url => !state.asked.has(url)).slice(0, LOCAL_SCAN_MAX_URLS);
  if (!batch.length) return;
  batch.forEach(url => { state.asked.add(url); state.pending.add(url); });
  const finish = (): void => {
    batch.forEach(url => state.pending.delete(url));
    if (rowScans.get(engine) === state) scheduleRender();
  };
  // Query the exact saved address. Stripping /v1 as in discovery would prevent matching the returned address to its row.
  scan(engine, batch, true).then(result => {
    if (rowScans.get(engine) !== state) return;
    const servers = Array.isArray(result?.servers) ? result.servers : [];
    const failed = Array.isArray(result?.failed) ? result.failed : [];
    for (const url of batch) {
      state.failed.delete(url);
      const found = servers.find(server => server.baseUrl === url);
      if (found) state.on.set(url, found.models); else state.on.delete(url);
      if (failed.includes(url)) state.err.add(url); else state.err.delete(url);
    }
  }, () => { batch.forEach(url => state.failed.add(url)); }).finally(finish);
}

/** Cheap per-render check. Send one request only for addresses we have never queried. */
export function localRowsEnsure(engine: EngineId, urls: string[]): void {
  if (!urls.length) return;
  let state = rowScans.get(engine);
  if (!state) { state = { asked: new Set(), on: new Map(), err: new Set(), pending: new Set(), failed: new Set() }; rowScans.set(engine, state); }
  startRows(engine, state, urls);
}

/** On recheck or opening the model editor, query just this address unless already pending. Preserve other results. */
export function localRowsRecheck(engine: EngineId, url: string): void {
  const state = rowScans.get(engine);
  if (!state || state.pending.has(url)) return;
  state.asked.delete(url); state.on.delete(url); state.err.delete(url); state.failed.delete(url);
  startRows(engine, state, [url]);
  scheduleRender();
}

/** Is this address being checked? Controls the recheck button label and disabled state. */
export const localRowsBusy = (engine: EngineId, url: string): boolean => Boolean(rowScans.get(engine)?.pending.has(url));
export function localRowsKey(engine: EngineId): unknown {
  const state = rowScans.get(engine);
  return state ? [[...state.pending], [...state.failed], [...state.on].map(([url, models]) => [url, models.length]), [...state.err]] : null;
}

type RowStatus = 'checking' | 'on' | 'off' | undefined;
function rowStatus(engine: EngineId, url: string): RowStatus {
  const state = rowScans.get(engine);
  if (!state || state.pending.has(url) || !state.asked.has(url)) return 'checking';
  if (state.failed.has(url) || state.err.has(url)) return undefined;
  return state.on.has(url) ? 'on' : 'off';
}

/** Row status in the existing eng-acct-state text color without a badge. Empty if no result was available. */
export function localStatusHtml(engine: EngineId, url: string): string {
  const status = rowStatus(engine, url);
  if (!status) return '';
  const tone = status === 'on' ? 'ok' : 'muted';
  return `<span class="eng-acct-state is-${tone}">${escapeHtml(t(`engines.acct.local.state.${status}`))}</span>`;
}

/** Row subtitle shows local model, product name or remote host, and model count. Hide local addresses and port numbers. */
export function localSubText(account: EngineAccountView): string {
  const url = account.provider?.baseUrl ?? '';
  let where = t('engines.acct.local.unknownServer');
  try { const parsed = new URL(url); where = thisComputer(parsed) ? productName(productOf(url)) : parsed.host; } catch { /* Saved addresses have already been validated. */ }
  return t('engines.acct.local.rowSub', { kind: t('engines.acct.link.local'), where, n: account.provider?.models.length ?? 0 });
}

/** Show the latest server models in the local row editor with existing models checked. Keep the current list if the server is offline. */
export function localRowEditHtml(account: EngineAccountView, edit: { models: string; notice: string }, ui: LocalUi & { save: string; cancel: string; id: string }): string {
  const url = account.provider?.baseUrl ?? '';
  const status = rowStatus(account.engine, url);
  const own = account.provider?.models ?? [];
  const served = rowScans.get(account.engine)?.on.get(url) ?? [];
  const names = [...new Set([...served, ...own])];
  const checked = new Set(parseNames(edit.models));
  const hint = status === 'checking' ? t('engines.acct.local.state.checking') : status === 'off' ? t('engines.acct.local.serverOff') : '';
  const notice = edit.notice ? `<div class="sp-ap-auth-code-hint lair-setup-error" role="alert">${escapeHtml(edit.notice)}</div>` : '';
  return `<div class="sp-ap-link-form" data-edit-form="${escapeHtml(ui.id)}">`
    + (names.length ? checkList(names, name => checked.has(name), 'data-local-edit-model', t('engines.acct.local.fieldModels'), ui.disabled) : '')
    + (hint ? `<div class="sp-ap-auth-code-hint" role="status">${escapeHtml(hint)}</div>` : '')
    + `${notice}<div class="sp-ap-actions">${ui.button(localRowsBusy(account.engine, url) ? t('engines.acct.local.rechecking') : t('engines.acct.local.recheck'), 'row-local-recheck', ui.id, false)}${ui.save}${ui.cancel}</div></div>`;
}
