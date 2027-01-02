// The main chat's Local tab lists registered local servers such as Ollama as radio options and offers models reported by running servers.
// Group local models separately from engine tabs because Claude, Codex and Grok store them as additional accounts (provider.kind === 'local').
// Accept arguments to avoid importing model-picker.ts cyclically. Other servers are only read with local-model-scan; the app's own server is in model-picker-local-server.ts.
import type { EngineAccountView, EngineId, Session } from '../shared/contracts.js';
import { ENGINE_IDS } from '../shared/contracts.js';
import { LOCAL_SCAN_MAX_URLS } from '../shared/local-model-ports.js';
import { LOCAL_MODELS_PUBLIC } from '../shared/engine-release-data.js';
import { t as modelsText } from '../shared/i18n/models.js';
import { t as acpText } from '../shared/i18n/acp-engines.js';
import { productName, productOf, scan, thisComputer } from './accounts-local.js';
import { engineDisplayName } from './engine-label.js';
import { isOwnAccount, ownAvailable, ownClose, ownHtml, ownKey, ownOpen, ownRunning } from './model-picker-local-server.js';
import { app, refreshAllAndWait, scheduleRender } from './state.js';
import { escapeHtml } from './util.js';

/** One row per local account, with separate rows per engine sharing an address. */
export interface LocalRow { engine: EngineId; account: EngineAccountView; baseUrl: string }
type RowStatus = 'checking' | 'on' | 'off' | 'failed';

/** Per engine, track queried addresses, running servers' models, listing failures, pending addresses and failed requests. Discard on close. */
interface ScanState { asked: Set<string>; on: Map<string, string[]>; err: Set<string>; pending: Set<string>; failed: Set<string> }
const scans = new Map<EngineId, ScanState>();
/** True only while the popover is open. Discard late responses after closing. */
let opened = false;
/** Whether the separate Local tab is visible */
let viewing = false;
/** Selected server row (engine and account ID). Null falls back to the chat account, then the first running server. */
let picked: { engine: EngineId; id: string } | null = null;

export function localRows(): LocalRow[] {
  const rows: LocalRow[] = [];
  // Skip Local when release builds hide local connections. No rows means no tab.
  if (!LOCAL_MODELS_PUBLIC) return rows;
  for (const engine of ENGINE_IDS) {
    for (const account of app.snapshot?.engines?.[engine]?.accounts ?? []) {
      if (account.provider?.kind === 'local' && account.provider.baseUrl) rows.push({ engine, account, baseUrl: account.provider.baseUrl });
    }
  }
  return rows;
}

/** Inspect only this engine's accounts. */
export function isLocalAccount(engine: EngineId, id: string | undefined): boolean {
  if (!id) return false;
  const provider = app.snapshot?.engines?.[engine]?.accounts?.find(account => account.id === id)?.provider;
  return provider?.kind === 'local' && Boolean(provider.baseUrl);
}

/** Reuse rows from the renderer or build them if absent. Skip building when Local is hidden. */
export function localViewing(rows?: LocalRow[]): boolean { return viewing && localTabShown(rows ?? localRows()); }
/** The tab holds registered servers and the app's own models. */
export const localTabShown = (rows: LocalRow[]): boolean => rows.length > 0 || ownAvailable();
export function setLocalView(on: boolean): void { viewing = on; }

/** On opening, discard previous results and rescan. Show Local first for chats using local accounts. */
export function localOpen(engine: EngineId, account: string | undefined): void {
  scans.clear();
  opened = true;
  picked = null;
  viewing = isLocalAccount(engine, account);
  ownOpen();
  localEnsure();
}

/** On closing, discard results and view state to rescan next time. */
export function localClose(): void {
  opened = false;
  viewing = false;
  picked = null;
  scans.clear();
  ownClose();
}

/** Cheap enough for every render. Send one request per engine only for unqueried addresses. */
export function localEnsure(rows: LocalRow[] = localRows()): void {
  if (!opened) return;
  const byEngine = new Map<EngineId, string[]>();
  for (const row of rows) {
    const urls = byEngine.get(row.engine) ?? [];
    if (!urls.includes(row.baseUrl)) urls.push(row.baseUrl);
    byEngine.set(row.engine, urls);
  }
  for (const [engine, urls] of byEngine) {
    let state = scans.get(engine);
    if (!state) { state = { asked: new Set(), on: new Map(), err: new Set(), pending: new Set(), failed: new Set() }; scans.set(engine, state); }
    ask(engine, state, urls);
  }
}

function ask(engine: EngineId, state: ScanState, urls: string[]): void {
  const batch = urls.filter(url => !state.asked.has(url)).slice(0, LOCAL_SCAN_MAX_URLS);
  if (!batch.length) return;
  batch.forEach(url => { state.asked.add(url); state.pending.add(url); });
  const finish = (): void => {
    batch.forEach(url => state.pending.delete(url));
    if (scans.get(engine) === state) scheduleRender();
  };
  // Query exact stored addresses. Returned addresses must match to locate rows.
  scan(engine, batch, true).then(result => {
    if (scans.get(engine) !== state) return;
    const servers = Array.isArray(result?.servers) ? result.servers : [];
    const failed = Array.isArray(result?.failed) ? result.failed : [];
    for (const url of batch) {
      state.failed.delete(url);
      const found = servers.find(server => server.baseUrl === url);
      if (found) state.on.set(url, found.models); else state.on.delete(url);
      if (failed.includes(url)) state.err.add(url); else state.err.delete(url);
    }
  }, () => { if (scans.get(engine) === state) batch.forEach(url => state.failed.add(url)); }).finally(finish);
}

/** Recheck all servers. */
export function localRecheck(): void {
  if (!opened) return;
  scans.clear();
  localEnsure();
  scheduleRender();
}

function statusOf(row: LocalRow): RowStatus {
  const state = scans.get(row.engine);
  if (!state || !state.asked.has(row.baseUrl) || state.pending.has(row.baseUrl)) return 'checking';
  if (state.failed.has(row.baseUrl) || state.err.has(row.baseUrl)) return 'failed';
  return state.on.has(row.baseUrl) ? 'on' : 'off';
}

/** Name known local ports by product, unknown local ports as unknown servers and remote computers by host. */
function serverName(baseUrl: string): { name: string; host: string } {
  try {
    const url = new URL(baseUrl);
    return { name: thisComputer(url) ? productName(productOf(baseUrl)) : url.hostname, host: url.host };
  } catch { return { name: productName(undefined), host: baseUrl }; }
}

/** The port of the app's own server changes at each start, so name it after the app. */
const rowServer = (row: LocalRow): string => isOwnAccount(row.account) ? modelsText('models.local.own.server') : serverName(row.baseUrl).name;

/** If the selected local row disappears, prefer the chat account, then the first running server, then the first row. */
function selectedRow(rows: LocalRow[], engine: EngineId, account: string | undefined): LocalRow | undefined {
  const own = (row: LocalRow): boolean => row.engine === engine && row.account.id === account;
  return rows.find(row => picked && row.engine === picked.engine && row.account.id === picked.id)
    ?? rows.find(own) ?? rows.find(row => statusOf(row) === 'on') ?? rows[0];
}

export function localPick(engine: EngineId, id: string): void { picked = { engine, id }; }

/**
 * Resolve registered model names to IDs in one account list pass. Match Grok by display name because its IDs are numeric.
 * Return undefined for unlisted models. Never assume the name is the ID.
 */
function idResolver(row: LocalRow): (name: string) => string | undefined {
  const byLabel = new Map<string, string>();
  const ids = new Set<string>();
  for (const item of row.account.models ?? []) { if (!byLabel.has(item.label)) byLabel.set(item.label, item.id); ids.add(item.id); }
  return name => byLabel.get(name) ?? (ids.has(name) ? name : undefined);
}

/** For running servers, list only models from this scan in server order without merging registered models. Return none while offline, checking or unable to list. */
function modelNames(row: LocalRow, status: RowStatus): string[] {
  return status === 'on' ? scans.get(row.engine)?.on.get(row.baseUrl) ?? [] : [];
}

/** Append Local using the engine tab component with data-local replacing data-engine. */
export function localTabHtml(active: boolean): string {
  const label = escapeHtml(modelsText('models.local.tab'));
  return `<button type="button" class="skills-engine-tab${active ? ' active' : ''}" data-local="1" data-label="${label}" role="tab" aria-selected="${active}" tabindex="${active ? 0 : -1}" title="${label}">${label}</button>`;
}

/** For local chats show "Local · server name · model" in the header, otherwise null. modelLabel is the display name. */
export function localCurrentLabel(engine: EngineId, account: string | undefined, modelLabel: string): string | null {
  const row = localRows().find(item => item.engine === engine && item.account.id === account);
  return row ? modelsText('models.local.current', { server: rowServer(row), model: modelLabel }) : null;
}

/** For local chats show Local and the server name in the composer chip's engine and account slots, otherwise null. */
export function localSummary(engine: EngineId, account: string | undefined): { engine: string; account: string } | null {
  const row = localRows().find(item => item.engine === engine && item.account.id === account);
  return row ? { engine: modelsText('models.local.tab'), account: rowServer(row) } : null;
}

/** Redraw key fragment tracking view, selected row, row list and row status. */
export function localKey(rows: LocalRow[]): unknown {
  return [localViewing(rows), ownKey(), picked, rows.map(row => [row.engine, row.account.id, row.account.name, row.baseUrl, row.account.provider?.models ?? [], row.account.models?.map(item => item.id) ?? [], statusOf(row), scans.get(row.engine)?.on.get(row.baseUrl) ?? []])];
}

/**
 * The renderer builds rows once per render. The caller supplies blocked using the regular picker's engine activation and chat eligibility checks.
 * It returns the blocking reason or an empty string, avoiding an import of model-picker.ts here.
 */
export interface LocalPanelArgs { session: Session | null; engine: EngineId; account: string | undefined; model: string; disabled: boolean; rows: LocalRow[]; blocked: (engine: EngineId, accountId: string) => string }

/** Local tab body with server radios, selected server models, runner help and a retry when all servers are offline or listing failed. */
export function localPanelHtml(args: LocalPanelArgs): string {
  // The app's own server has its own section, whose account changes address at each start.
  const rows = ownAvailable() ? args.rows.filter(row => !isOwnAccount(row.account)) : args.rows;
  const running = ownRunning();
  const own = ownHtml({ disabled: args.disabled, ...(running ? { use: { ...running, blocked: args.blocked('codex', running.account), inUse: args.engine === 'codex' && args.account === running.account && args.model === running.name } } : {}) });
  if (!rows.length) return `<div class="lair-local">${own}</div>`;
  const selected = selectedRow(rows, args.engine, args.account);
  const statuses = rows.map(statusOf);
  // Append plain runner names only to duplicate rows where multiple runners register the same server.
  const labels = rows.map(row => { const { name, host } = serverName(row.baseUrl); return `${name} · ${host}`; });
  const radios = rows.map((row, index) => {
    const status = statuses[index];
    const label = labels.filter(item => item === labels[index]).length > 1 ? `${labels[index]} · ${engineDisplayName(row.engine)}` : labels[index];
    const checked = row === selected;
    const text = status === 'on' ? modelsText('models.local.onCount', { n: modelNames(row, status).length }) : status === 'off' ? modelsText('models.local.off')
      : status === 'checking' ? modelsText('models.local.checking') : modelsText('models.local.listFailed');
    return `<label class="lair-local-row${status === 'off' ? ' is-off' : ''}"><input type="radio" name="lair-local-server" data-local-engine="${escapeHtml(row.engine)}" data-local-id="${escapeHtml(row.account.id)}"`
      + `${checked ? ' checked' : ''}${status === 'off' ? ' disabled' : ''}><span class="lair-local-name">${escapeHtml(label)}</span>`
      + `<span class="lair-local-state is-${status === 'on' ? 'ok' : 'muted'}">${escapeHtml(text)}</span></label>`;
  }).join('');
  const parts = [own, `<div class="lair-local-rows" role="radiogroup" aria-label="${escapeHtml(modelsText('models.local.servers'))}">${radios}</div>`];
  const status = selected ? statuses[rows.indexOf(selected)] : undefined;
  if (selected && status !== 'off') parts.push(modelsHtml(selected, status ?? 'checking', args));
  if (selected) {
    // After rendering, model-picker.ts restores expansion via data-fold to keep sections open across redraws.
    parts.push(`<details class="lair-fold lair-local-runner" data-fold="localRunner"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(modelsText('models.local.runner', { engine: engineDisplayName(selected.engine) }))}</span></summary>`
      + `<p class="lair-model-note">${escapeHtml(modelsText('models.local.runnerHelp', { engine: engineDisplayName(selected.engine) }))}</p></details>`);
  }
  const allOff = rows.length > 0 && statuses.every(item => item === 'off');
  // Initially expand startup instructions once via model-picker.ts defaults. Respect subsequent user collapse.
  if (allOff) {
    parts.push(`<details class="lair-fold lair-local-guide" data-fold="localGuide"><summary class="lair-fold-sum"><span class="lair-fold-text">${escapeHtml(modelsText('models.local.startGuide'))}</span></summary>`
      + `<p class="lair-model-note">${escapeHtml(modelsText('models.local.startHelp'))}</p></details>`);
  }
  // When listing fails, direct users to retry and disable model selection.
  if (allOff || status === 'failed') {
    parts.push(`<button type="button" class="btn btn-ghost lair-local-recheck" data-local-recheck>${escapeHtml(modelsText('models.local.recheck'))}</button>`);
  }
  return `<div class="lair-local">${parts.join('')}</div>`;
}

/** Use se-opt buttons for the selected server's models and the existing selector above eight models. */
function modelsHtml(row: LocalRow, status: RowStatus, args: LocalPanelArgs): string {
  const names = modelNames(row, status);
  if (!names.length) return '';
  const label = modelsText('models.aria.model', { engine: engineDisplayName(row.engine) });
  const current = args.engine === row.engine && args.account === row.account.id ? args.model : '';
  // Dim and disable blocked rows like the regular picker (disabled engine or unavailable in temporary chats). Show the reason below and in a tooltip.
  const reason = args.blocked(row.engine, row.account.id);
  const off = args.disabled || reason !== '';
  const idOf = idResolver(row);
  const activeOf = (name: string): boolean => (idOf(name) ?? name) === current;
  // Show the selected model's context warning exactly as supplied in the backend account model list.
  const warn = (row.account.models ?? []).find(item => item.id === current)?.local?.warn;
  const warnKey = warn === 'context-tight' ? 'local.warn.tightShort' : warn === 'context-small' ? 'local.warn.smallShort' : warn ? 'local.warn.unknownShort' : undefined;
  const note = (reason ? `<p class="lair-model-note">${escapeHtml(reason)}</p>` : '') + (warnKey ? `<p class="lair-model-note">${escapeHtml(acpText(warnKey))}</p>` : '');
  const attrs = (name: string) => `data-local-engine="${escapeHtml(row.engine)}" data-local-id="${escapeHtml(row.account.id)}" data-local-m="${escapeHtml(name)}"`;
  if (names.length > 8) {
    const options = names.map(name => `<option value="${escapeHtml(name)}"${activeOf(name) ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('');
    return `<div class="skills-model-select-wrap"><select class="skills-model-select" data-local-select data-local-engine="${escapeHtml(row.engine)}" data-local-id="${escapeHtml(row.account.id)}" aria-label="${escapeHtml(label)}"${off ? ' disabled' : ''}${reason ? ` title="${escapeHtml(reason)}"` : ''}>`
      + `<option value=""${names.some(activeOf) ? '' : ' selected'} disabled>${escapeHtml(modelsText('models.choose'))}</option>${options}</select>`
      + `<span class="skills-model-count">${escapeHtml(modelsText('models.count', { n: names.length }))}</span></div>${note}`;
  }
  const buttons = names.map(name => {
    const active = activeOf(name);
    return `<button type="button" class="se-opt${active ? ' active' : ''}" ${attrs(name)} title="${escapeHtml(reason || name)}" aria-pressed="${active}"${off ? ' disabled' : ''}>${escapeHtml(name)}</button>`;
  }).join('');
  return `<div class="skills-model-options" role="group" aria-label="${escapeHtml(label)}">${buttons}</div>${note}`;
}

/** model is the picker model ID. For existing chats the backend switches models, so unlisted models may have undefined IDs. */
export interface LocalChoice { engine: EngineId; account: string; name: string; model: string | undefined; refreshed: boolean }

/**
 * For existing chats (sessionId), local-model-connect adds missing models to account and switches the chat model.
 * For new chats, return the confirmed ID without a request if registered. Otherwise add to the account without sessionId first.
 * Refresh here only for new chats to read the confirmed ID. The caller refreshes existing chats once.
 */
export async function localConnect(engine: EngineId, accountId: string, name: string, sessionId: string | undefined): Promise<LocalChoice> {
  const row = localRows().find(item => item.engine === engine && item.account.id === accountId);
  if (!row) throw new Error(modelsText('models.problem.accountMissing', { engine: engineDisplayName(engine) }));
  const registered = row.account.provider?.models.includes(name) ?? false;
  const refreshed = sessionId === undefined && !registered;
  if (sessionId !== undefined || !registered) {
    // Pass the account ID so the backend uses the selected account even at shared addresses and checks the exact stored address.
    await window.lair.request({ kind: 'local-model-connect', engine: engine as 'claude' | 'codex' | 'grok', model: name, account: accountId, ...(sessionId !== undefined ? { sessionId } : {}) });
    if (sessionId === undefined) await refreshAllAndWait();
  }
  // Read the confirmed ID from refreshed accounts (numeric for Grok). If missing for a new Grok chat, notify without assuming the name is the ID.
  const live = localRows().find(item => item.engine === engine && item.account.id === accountId) ?? row;
  const model = idResolver(live)(name);
  if (sessionId === undefined && model === undefined && engine === 'grok') throw new Error(modelsText('models.local.idMissing'));
  return { engine, account: accountId, name, model: model ?? (sessionId === undefined ? name : undefined), refreshed };
}
