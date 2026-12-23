import { ACP_ENGINE_IDS, ENGINE_IDS, ENGINE_LABELS, LOCAL_PROVIDER_KINDS, type AppRequest, type EngineId, type EngineInfo, type EngineUpdateBatchView, type LocalProviderKind, type LocalProviderSetting } from '../shared/contracts.js';
import { ENGINE_COMMANDS } from '../shared/engine-command-data.js';
import { LOCAL_LOOPBACK_HOSTS } from '../shared/local-model-ports.js';
import { t } from '../shared/i18n/acp-engines.js';
import { uiLocale } from '../shared/i18n/core.js';
import { wireLocal } from '../shared/i18n/wire.js';
import { t as hubText } from '../shared/i18n/engines.js';
import { t as shellText } from '../shared/i18n/shell.js';
import { t as panelText } from '../shared/i18n/settings-panels.js';
import { accountSummary, accountsV2, watchLoginRecheck } from './accounts-view.js';
import { engineBrand, engineMarkColor } from './brand.js';
import { isEngineOn, isPublicEngine, managedDefaultAccount } from '../logic/engines.js';
import { ENGINE_SWITCH_REFUSALS } from '../shared/engine-switch.js';
import { screenCodeOf } from '../shared/i18n/wire.js';
import { closeContextMenuIn } from './context-menu.js';
import { engineDisplayDetail, engineStateBadgeFor } from './first-run.js';
import {
  engineCommandRow, engineGuideBox, engineInstallBlock, engineInstallHasLog, engineInstallStartKey, engineInstallStep, enginePathOutside, engineUpdateButton,
  engineUpdateResult, engineVersionTitle, manualInstallCommand, refreshEngineLog, remoteToolsOpen, startEngineUpdate,
} from './engine-install-view.js';
import { dropEngineUpdatePopover, engineUpdatePopover, engineUpdatePopoverKey, engineUpdatePopoverOpen, toggleEngineUpdatePopover } from './engine-update-popover.js';
import { hostSupports } from './host-features.js';
import { capabilityText } from './model-picker.js';
import { toast } from './modals.js';
import { afterLeavingSettings, openEngineDetail } from './settings-view.js';
import { icon as iconSvg } from './icon-render.js';
import { runEngineLogin } from './engine-login.js';
import { acceptSnapshot, app, approvalUnchosen, openShellTerminal, scheduleRender } from './state.js';
import { inputOpen } from './view-only.js';
import { messageOf, node } from './util.js';
import { createBusyGroup, SLOW_CHECK_DELAY, type BusyStep } from './busy.js';

/** List released ACP engines below the divider, including disabled ones. Hide rows, login links and local providers outside PUBLIC_ENGINE_IDS. Settings must let users re-enable engines and restore expired logins. */
function rowEngineIds(): EngineId[] {
  return ACP_ENGINE_IDS.filter(id => isPublicEngine(id));
}
let providersKey = '';
let moreKey = '';
let busy = false;
/** Track individual rechecks only to prevent duplicates. Rows have no recheck button. Show progress in the version text or at the end of the provider section. */
const checkBusy = createBusyGroup({
  delay: SLOW_CHECK_DELAY,
  status: from => from.closest<HTMLElement>('.lpv-providers') ?? from.closest<HTMLElement>('.eng-entry'),
});
let draftKind: LocalProviderKind = 'ollama';
let draftAddress = '';
/** Preserve expansion across renders for local providers, each provider's models, other engine rows (row:<id>) and update failures (fail:<id>). */
const expanded = new Set<string>();
/** Preserve expansion of the disabled ACP group (N other engines) across renders. */
let othersOpen = false;
const remoteWindow = () => window.lair.remote.mode === 'remote';
/** Allow controls locally or when the remote host advertises 'remote-tools' and input is enabled. */
const toolsOpen = () => remoteToolsOpen();
/** Allow starting or canceling updates when tools are enabled and any remote host advertises 'engine-update'. */
const updateOpen = () => toolsOpen() && (!remoteWindow() || hostSupports('engine-update'));

/** Local provider buttons and small inline row buttons. */
function button(label: string, action: () => void, busyKey?: string): HTMLButtonElement {
  const result = node('button', 'btn btn-ghost lair-engine-recheck', label);
  result.type = 'button';
  result.disabled = busy || app.backendUnavailable;
  result.addEventListener('click', action);
  if (busyKey) checkBusy.paint(busyKey, 'check', result);
  return result;
}

type AcpSettingsRequest = Extract<AppRequest, { kind: 'check-engine' | 'set-local-providers' | 'check-local-providers' }>;

/** Apply the response snapshot immediately without refetching everything. Clear progress before unlocking and rendering. */
async function request(request: AcpSettingsRequest, busyKey?: string): Promise<void> {
  if (!toolsOpen() || busy || app.backendUnavailable) return;
  busy = true;
  const send = async (step?: BusyStep): Promise<void> => {
    renderAcpEngines();
    try {
      const pending = window.lair.request(request).then(snapshot => { acceptSnapshot(snapshot); });
      await (step ? step(hubText('engines.progress.checking'), pending) : pending);
    } catch (reason) {
      toast(t('acp.error', { reason: messageOf(reason) }));
    }
  };
  try {
    if (busyKey) await checkBusy.run(busyKey, 'check', send, { manual: true });
    else await send();
  } finally {
    busy = false;
    renderAcpEngines();
    scheduleRender();
  }
}

export async function checkLocalProviders(): Promise<void> {
  await request({ kind: 'check-local-providers' }, 'providers');
}

function settings(): LocalProviderSetting[] {
  return (app.snapshot?.localProviders?.providers ?? []).map(({ id, kind, baseUrl, enabled }) => ({ id, kind, baseUrl, enabled }));
}

function save(providers: LocalProviderSetting[] | null): void {
  void request({ kind: 'set-local-providers', providers });
}

function otherComputer(address: string): boolean {
  try { return !LOCAL_LOOPBACK_HOSTS.includes(new URL(address).hostname.toLowerCase()); }
  catch { return false; }
}

/** Show just the product locally and product plus host elsewhere. Hide address and port only for this computer. */
function providerLabel(provider: { kind: LocalProviderKind; baseUrl: string }): string {
  const name = t(`local.kind.${provider.kind}`);
  if (!otherComputer(provider.baseUrl)) return name;
  try { return `${name} · ${new URL(provider.baseUrl).host}`; } catch { return `${name} · ${provider.baseUrl}`; }
}

/** Independent local provider disclosure below the card. Store its state in expanded across renders. */
const PROVIDERS_OPEN = '__providers';
function renderProviders(): HTMLElement {
  const wrap = node('details', 'sv2-collapse eng-providers');
  wrap.open = expanded.has(PROVIDERS_OPEN);
  wrap.addEventListener('toggle', () => { if (wrap.open) expanded.add(PROVIDERS_OPEN); else expanded.delete(PROVIDERS_OPEN); });
  wrap.append(node('summary', '', t('local.title')));
  const box = node('div', 'sp-row sp-stack lpv-providers');
  wrap.append(box);
  box.append(node('p', 'sp-desc', t('local.intro')));
  if (remoteWindow()) box.append(node('p', 'sp-desc', t('local.addressNote')));
  for (const provider of app.snapshot?.localProviders?.providers ?? []) {
    const entry = node('div', 'lpv-provider');
    const head = node('div', 'lpv-head');
    const details = node('details', 'lpv-models');
    details.open = expanded.has(provider.id);
    details.addEventListener('toggle', () => { if (details.open) expanded.add(provider.id); else expanded.delete(provider.id); });
    const summary = node('summary', '', `${providerLabel(provider)} · ${t(`local.state.${provider.state}`)} · ${t('local.count', { n: provider.models.length })}`);
    details.append(summary);
    if (provider.detail) details.append(node('p', 'sp-desc', wireLocal(provider.detailI18n, provider.detail)));
    for (const model of provider.models) {
      const item = node('div', 'lpv-model');
      item.append(node('div', '', model.name));
      const context = model.context !== undefined ? t('local.context', { n: model.context.toLocaleString(uiLocale()) })
        : model.observedContext !== undefined ? t('local.observed', { n: model.observedContext.toLocaleString(uiLocale()) }) : '';
      if (context) item.append(node('div', 'sp-desc', context));
      if (model.warn) item.append(node('p', 'lpv-warning', t(model.warn === 'context-tight' ? 'local.warn.tight' : model.warn === 'context-small' ? 'local.warn.small' : 'local.warn.unknown')));
      item.append(node('div', 'sp-desc', t(model.tools === true ? 'local.tools.yes' : model.tools === false ? 'local.tools.no' : 'local.tools.unknown')));
      details.append(item);
    }
    head.append(details);
    if (toolsOpen()) {
      const controls = node('div', 'lpv-controls');
      const toggle = node('label', 'toggle');
      const input = node('input');
      input.type = 'checkbox'; input.checked = provider.enabled; input.disabled = busy || app.backendUnavailable;
      input.setAttribute('aria-label', `${t('local.enabled')} · ${providerLabel(provider)}`);
      input.addEventListener('change', () => save(settings().map(value => value.id === provider.id ? { ...value, enabled: input.checked } : value)));
      toggle.append(input, node('span', 'toggle-slider'));
      controls.append(toggle, button(t('local.remove'), () => save(settings().filter(value => value.id !== provider.id))));
      head.append(controls);
    }
    entry.append(head);
    if (otherComputer(provider.baseUrl)) entry.append(node('p', 'sp-desc', t('local.remote')));
    box.append(entry);
  }
  if (remoteWindow() && !hostSupports('remote-tools')) box.append(node('p', 'sp-desc', t('local.noMark')));
  else if (toolsOpen()) {
    const form = node('form', 'lpv-add');
    const kind = node('select'); kind.setAttribute('aria-label', t('local.kind')); kind.disabled = busy || app.backendUnavailable;
    for (const value of LOCAL_PROVIDER_KINDS) { const option = node('option', '', t(`local.kind.${value}`)); option.value = value; kind.append(option); }
    kind.value = draftKind;
    kind.addEventListener('change', () => { draftKind = kind.value as LocalProviderKind; });
    const address = node('input'); address.type = 'url'; address.required = true; address.value = draftAddress;
    address.disabled = busy || app.backendUnavailable; address.setAttribute('aria-label', t('local.address'));
    const remoteHint = node('p', 'sp-desc', t('local.remote')); remoteHint.hidden = !otherComputer(draftAddress);
    address.addEventListener('input', () => { draftAddress = address.value; remoteHint.hidden = !otherComputer(address.value); });
    const add = button(t('local.add'), () => {}); add.type = 'submit';
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (busy || app.backendUnavailable) return;
      let url: URL;
      try {
        url = new URL(address.value.trim());
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
      } catch { toast(t('local.invalidAddress')); return; }
      const providers = settings();
      let number = 1;
      while (providers.some(value => value.id === `${kind.value}-${number}`)) number++;
      save([...providers, { id: `${kind.value}-${number}`, kind: kind.value as LocalProviderKind, baseUrl: url.origin, enabled: true }]);
    });
    form.append(kind, address, add);
    const actions = node('div', 'lpv-controls');
    actions.append(button(t('local.reset'), () => save(null)), button(t('acp.recheck'), () => { void checkLocalProviders(); }, 'providers'));
    box.append(form, node('p', 'sp-desc', t('local.addressHint')), remoteHint, actions);
  }
  return wrap;
}

/** Use the engine's own color for its mark. Engines have marks and names, models have text alone. */
function engineMark(engine: EngineId, size: number): HTMLElement {
  const mark = node('span', 'sp-engine-mark');
  mark.style.color = engineMarkColor(engine);
  mark.innerHTML = engineBrand(engine, size);
  return mark;
}

function icon(name: string, className = 'eng-ico'): HTMLElement {
  const holder = node('span', className);
  holder.setAttribute('aria-hidden', 'true');
  holder.innerHTML = iconSvg(name, 17);
  return holder;
}

/** Spinner before progress text. CSS stops it for reduced motion. */
function spinner(): HTMLElement {
  const spin = node('span', 'eng-spin');
  spin.setAttribute('aria-hidden', 'true');
  return spin;
}

/** New version indicator. */
function dot(): HTMLElement {
  const mark = node('span', 'eng-dot');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

/** The top four are primary engines with detail views. */
const MAIN_ENGINE_IDS = ['codex', 'claude', 'agy', 'grok'] as const;
export const isMain = (id: EngineId): boolean => (MAIN_ENGINE_IDS as readonly EngineId[]).includes(id);
const infoOf = (id: EngineId): EngineInfo | undefined => id === 'codex' ? app.snapshot?.engines?.codex ?? app.snapshot?.engine : app.snapshot?.engines?.[id];

let cardKey = '';
let headKey = '';
/** Update-all or cancel-all request in flight. */
let headBusy = false;
let cardWired: HTMLElement | null = null;

/** Unfinished batch. */
function openBatch(): EngineUpdateBatchView | undefined {
  const batch = app.snapshot?.engineUpdates?.batch;
  return batch && !batch.finished ? batch : undefined;
}

function batchItem(id: EngineId): EngineUpdateBatchView['items'][number] | undefined {
  return openBatch()?.items.find(item => item.engine === id);
}

/** Failed entry for this engine, including completed batches. Use it to report startup failures missing from engine status. */
function failedBatchItem(id: EngineId): EngineUpdateBatchView['items'][number] | undefined {
  const item = app.snapshot?.engineUpdates?.batch?.items.find(value => value.engine === id);
  return item?.state === 'failed' ? item : undefined;
}

/** Compare installed and latest versions. For older connections without compare, trust only newer and treat the rest as unknown. */
function compareOf(info: EngineInfo): 'newer' | 'same' | 'older' | 'unknown' {
  const latest = info.latest;
  if (!latest) return 'unknown';
  return latest.compare ?? (latest.newer ? 'newer' : 'unknown');
}

/** Keep status labels stable across renders and apply only sv2-status styling. */
const STATUS_CHIP: Record<string, string> = { connected: '', pending: ' is-neutral', disconnected: ' is-neutral', expired: ' is-warn', error: ' is-danger' };
function stateBadge(id: EngineId, info: EngineInfo | undefined): HTMLElement {
  // Even without engine login, show the default new-chat account's status if signed into Lair to avoid a false login prompt.
  const managed = managedDefaultAccount(info, app.snapshot?.newChatDefault.accounts?.[id]);
  const badge: [string, string] = app.backendUnavailable ? ['error', shellText('shell.engineBackendDown')] : !info ? ['pending', shellText('shell.engineState')] : engineStateBadgeFor(managed ? { ...info, state: managed.state } : info);
  return node('span', `sv2-status${STATUS_CHIP[badge[0]] ?? ' is-neutral'}`, badge[1]);
}

/** Manual update chip opens a tooltip for installations the app does not update. */
function updateChip(id: EngineId): HTMLButtonElement {
  const open = engineUpdatePopoverOpen(id);
  const chip = node('button', `eng-chip${open ? ' is-open' : ''}`, hubText('engines.row.chip'));
  chip.type = 'button';
  chip.dataset.engChip = id;
  chip.dataset.engFocus = `chip-${id}`;
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.setAttribute('aria-expanded', String(open));
  chip.addEventListener('click', event => {
    event.stopPropagation();
    toggleEngineUpdatePopover(id, renderAcpEngines);
  });
  return chip;
}

/**
 * Right-side version text follows data in this order, without comparing backend messages.
 * Checking, queued in batch, installing/updating, manual update chip, failed, updated, new version, current, unknown.
 */
function versionCell(id: EngineId, info: EngineInfo | undefined): HTMLElement {
  const cell = versionBase(id, info);
  const busyShown = !info || info.state === 'checking' || info.state === 'missing' || Boolean(info.install) || checkBusy.running(`check:${id}`) || batchItem(id) !== undefined;
  if (app.backendUnavailable || busyShown) return cell;
  const sub = autoUpdateLine(id);
  if (sub) cell.append(sub);
  return cell;
}

/** Show hours and minutes for today's automatic updates. Include the date otherwise. */
function autoClock(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString(uiLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Automatic update line below the version, based only on state and code. Return null if absent. */
function autoUpdateLine(id: EngineId): HTMLElement | null {
  const auto = app.snapshot?.engineUpdates?.auto;
  if (!auto) return null;
  const line = (text: string, tone = ''): HTMLElement => node('div', `eng-ver-sub${tone}`, text);
  if (auto.on && auto.engines[id] === false) return line(hubText('engines.auto.excluded'));
  const item = auto.items[id];
  if (!item) return null;
  if (item.state === 'waiting') {
    if (item.waitReason === 'other-update') return line(hubText('engines.auto.waitingOther'));
    // Use the active count for older hosts without waitReason.
    const inUse = item.waitReason === 'in-use' || (!item.waitReason && (item.busyCount ?? 0) > 0);
    return line(inUse ? hubText('engines.auto.waitingBusy') : hubText('engines.auto.waitingSoon'));
  }
  if (item.state === 'held') return line(hubText('engines.auto.held'));
  if (item.state === 'failed') {
    const reason = item.note ? wireLocal(item.note.textI18n, item.note.text) : '';
    return line(reason ? `${hubText('engines.auto.failed')} · ${reason}` : hubText('engines.auto.failed'), ' is-fail');
  }
  if (item.state === 'done') return line(hubText('engines.auto.done', { time: item.at ? autoClock(item.at) : '' }), ' is-ok');
  return null;
}

function versionBase(id: EngineId, info: EngineInfo | undefined): HTMLElement {
  const cell = node('div', 'eng-ver');
  if (app.backendUnavailable) return cell;
  const line = node('div', 'eng-ver-line');
  cell.append(line);
  const say = (value: string, tone = ''): void => { line.append(node('span', `eng-ver-text${tone}`, value)); };
  if (!info || info.state === 'checking' || checkBusy.running(`check:${id}`)) {
    line.append(spinner());
    say(t('acp.checking'));
    return cell;
  }
  const item = batchItem(id);
  if (item?.state === 'queued') { say(hubText('engines.row.queued')); return cell; }
  if (info.install) {
    const step = engineInstallStep(info.install);
    say(step.text);
    for (const sub of step.lines) cell.append(node('div', 'eng-ver-sub', sub));
    return cell;
  }
  if (item?.state === 'running') { say(hubText('engines.row.updating')); return cell; }
  if (info.state === 'missing') return cell;
  const title = engineVersionTitle(info);
  if (title) cell.title = title;
  const shown = info.version ?? info.versionFull ?? hubText('engines.hub.verUnknown');
  const update = info.source?.update;
  if (update?.by === 'guide') {
    say(shown);
    line.append(updateChip(id));
    return cell;
  }
  const compare = compareOf(info);
  // Avoid repeating completed automatic update results already shown in autoUpdateLine below.
  const autoState = app.snapshot?.engineUpdates?.auto?.items[id]?.state;
  const autoResult = autoState === 'done' || autoState === 'failed';
  if (!autoResult && (info.update?.code === 'failed' || failedBatchItem(id))) { say(hubText('engines.row.updateFailed'), ' is-fail'); return cell; }
  if (!autoResult && info.update?.code === 'updated' && compare !== 'newer') { say(hubText('engines.row.updated', { version: info.update.to ?? shown }), ' is-ok'); return cell; }
  if (update?.by === 'app') {
    const latest = info.latest?.version;
    if (compare === 'newer' && latest) { line.append(dot()); say(hubText('engines.row.newer', { current: shown, version: latest })); }
    else if (compare === 'same') say(hubText('engines.hub.verCurrent', { version: shown }));
    else if (compare === 'older' || compare === 'newer') say(shown);
    else say(hubText('engines.row.unknownLatest', { version: shown }));
    return cell;
  }
  say(shown);
  return cell;
}

function setExpanded(id: EngineId, open: boolean): void {
  if (open) expanded.add(`row:${id}`); else expanded.delete(`row:${id}`);
  const row = rowElement(id);
  row?.setAttribute('aria-expanded', String(open));
  const fold = row?.closest('.eng-entry')?.querySelector<HTMLElement>(':scope > .eng-fold');
  if (fold) fold.hidden = !open;
}

function rowElement(id: EngineId): HTMLElement | null {
  return document.querySelector<HTMLElement>(`#eng-main [data-engine-row="${id}"]`);
}

/** One row button or null while busy or unavailable. Priority is login, recheck unreadable status, installation help, update unsupported or outdated version, retry. */
function rowAction(id: EngineId, info: EngineInfo): HTMLButtonElement | null {
  const turn = batchItem(id)?.state;
  if (app.backendUnavailable || info.install || info.state === 'checking' || turn === 'queued' || turn === 'running' || checkBusy.running(`check:${id}`)) return null;
  const small = (label: string, run: () => void): HTMLButtonElement => {
    const action = node('button', 'btn btn-ghost lair-engine-recheck', label);
    action.type = 'button';
    action.disabled = busy;
    action.dataset.engFocus = `act-${id}`;
    action.addEventListener('click', event => { event.stopPropagation(); run(); });
    return action;
  };
  // When a signed-in Lair account defaults for new chats, its status badge replaces the login button. Engine login lives in account details.
  if (info.state === 'login-required' && !managedDefaultAccount(info, app.snapshot?.newChatDefault.accounts?.[id])) {
    if (!inputOpen()) return null;
    // For in-app login (agy, grok), open details after the same engine-login start. Never restart an active login.
    return small(hubText('engines.acct.btn.login'), () => {
      if (isMain(id)) {
        if (info.appLogin && !info.login) void runEngineLogin(id, 'start');
        openEngineDetail(id);
      } else setExpanded(id, true);
    });
  }
  // Allow rechecking unreadable engine status even when input is blocked because this is read-only.
  if (info.state === 'unknown') return small(hubText('engines.acct2.cli.recheck'), () => recheckEngine(id));
  if (info.state === 'missing') return small(hubText('engines.row.btn.install'), () => { if (isMain(id)) openEngineDetail(id); else setExpanded(id, true); });
  const byApp = info.source?.update?.by === 'app';
  if (!byApp || openBatch() || !updateOpen()) return null;
  const failed = info.update?.code === 'failed' || Boolean(failedBatchItem(id));
  if (!failed && info.state !== 'unsupported-version' && compareOf(info) !== 'newer') return null;
  const label = failed ? hubText('engines.row.btn.retry') : remoteWindow() ? hubText('engines.install.update.remote') : hubText('engines.install.update.button');
  return engineUpdateButton(id, label, 'btn btn-ghost lair-engine-recheck');
}

/** Primary engine subtitle retains the default account and account count summary. */
function mainSub(id: EngineId): HTMLElement {
  const summary = accountSummary(id);
  const sub = node('span', 'eng-sub');
  sub.append(node('span', 'eng-default', summary.name === null ? hubText('engines.hub.defaultNone') : hubText('engines.hub.default', { name: summary.name })),
    node('span', 'eng-count', hubText('engines.hub.accountCount', { n: summary.count })));
  return sub;
}

/** Other engines show a subtitle only when a short explanation of unreadiness exists. */
function otherSub(info: EngineInfo | undefined): HTMLElement | null {
  if (!info || info.install || info.state === 'ready' || info.state === 'checking') return null;
  const detail = engineDisplayDetail(info);
  if (!detail) return null;
  const sub = node('span', 'eng-sub eng-sub-short', detail);
  sub.title = detail;
  return sub;
}

/** Expand failed updates to show the original result or batch startup error and a copyable manual command. Avoid guessing the cause. */
function failDetails(id: EngineId, info: EngineInfo): HTMLElement | null {
  const update = info.update;
  const item = failedBatchItem(id);
  if ((update?.code !== 'failed' && !item) || info.install) return null;
  // Prefer this batch's startup failure (errorI18n) over a stale result line.
  const reason = item?.errorI18n ? wireLocal(item.errorI18n, '') : '';
  if (!reason && update?.code !== 'failed') return null;
  const key = `fail:${id}`;
  const details = node('details', 'eng-fail');
  details.open = expanded.has(key);
  details.addEventListener('toggle', () => { if (details.open) expanded.add(key); else expanded.delete(key); });
  const failSum = node('summary', '', hubText('engines.row.details'));
  failSum.insertAdjacentHTML('beforeend', iconSvg('caret-right', 12, 'eng-sum-caret'));
  details.append(failSum);
  if (reason) details.append(node('p', 'sp-desc', reason));
  else if (update?.code === 'failed') {
    details.append(engineUpdateResult(update));
    if (update.command) details.append(engineCommandRow(update.command));
  }
  return details;
}

/** Keep terminal access even when ready for OpenCode and engines without a login check command (Gemini, Copilot, etc.). The latter stay ready even after authentication fails. */
function entryOnReady(id: EngineId, info: EngineInfo): boolean {
  return info.state === 'ready' && (id === 'opencode' || info.loginConfirmed === false);
}

/** Type the login command into a new shell pane and leave Enter to the user. Recheck after closing settings and reuse the current pane if full. */
function openLoginTerminal(id: EngineId, command: string): void {
  if (busy || app.backendUnavailable || !inputOpen()) return;
  afterLeavingSettings(() => {
    const info = app.snapshot?.engines?.[id];
    if (app.backendUnavailable || !inputOpen() || !info || info.install || !info.loginCommand || info.loginCommand !== command) return;
    if (info.state !== 'login-required' && !entryOnReady(id, info)) return;
    openShellTerminal(undefined, { command, typeOnly: true, inPlaceWhenFull: true });
    watchLoginRecheck(id);
  });
}

/** Other engine disclosures include instructions, login command, copy and terminal actions, and Qwen guidance. entryOnReady retains access when ready without changing auth checks. */
function loginBlock(id: EngineId, info: EngineInfo): HTMLElement | null {
  if (info.state !== 'login-required' && !(entryOnReady(id, info) && info.loginCommand)) return null;
  const login = node('div', 'eng-login');
  if (info.state === 'login-required') login.append(node('p', 'sp-desc', t('acp.login')));
  if (info.loginCommand) {
    const command = info.loginCommand;
    const cmd = node('div', 'lair-setup-cmd'); cmd.append(node('code', '', command));
    cmd.append(button(t('acp.copy'), () => {
      void window.lair.copyText(command).then(() => toast(t('acp.copied')), reason => toast(t('acp.error', { reason: messageOf(reason) })));
    }));
    const terminal = button(hubText('engines.loginTerminal.open'), () => openLoginTerminal(id, command));
    if (!inputOpen() || info.install) terminal.disabled = true;
    cmd.append(terminal);
    login.append(cmd);
    login.append(node('p', 'sp-desc', hubText('engines.loginTerminal.hint') + (remoteWindow() ? ` ${hubText('engines.loginTerminal.remoteHint')}` : '')));
    if (id === 'qwen') login.append(node('p', 'sp-desc', t('acp.login.qwenHint')));
  }
  return login;
}

/** Show the executable line below the row if missing or if the specified path failed. */
function pathNeeded(info: EngineInfo): boolean {
  return info.state === 'missing' || (info.binaryPath?.from === 'setting' && Boolean(info.locate?.explicitUnusable));
}

function pathBox(parts: HTMLElement[]): HTMLElement | null {
  if (!parts.length) return null;
  const box = node('div', 'lair-engine-install-block eng-below-block');
  box.append(...parts);
  return box;
}

/** Below primary rows show installation/update progress with logs and cancellation, quarantine guidance and installation controls. Show the executable only if missing or the chosen path failed. Return null if empty. */
function mainBelow(id: EngineId, info: EngineInfo): HTMLElement | null {
  const children = [engineInstallBlock(id, info, 'row'), pathNeeded(info) ? pathBox(enginePathOutside(id, info)) : null].filter((part): part is HTMLElement => part !== null);
  if (!children.length) return null;
  const below = node('div', 'eng-below');
  below.append(...children);
  return below;
}

/** Other engine disclosures retain all previous controls for installation path, overrides, restoring autodetection, diagnostics, installation, login and manual update guidance. */
function otherFold(id: EngineId, info: EngineInfo | undefined): HTMLElement | null {
  if (!info) return null;
  const children = [
    engineInstallBlock(id, info, 'row'),
    engineGuideBox(info),
    pathBox(enginePathOutside(id, info)),
    engineInstallBlock(id, info, 'paths'),
    loginBlock(id, info),
  ].filter((part): part is HTMLElement => part !== null);
  if (!children.length) return null;
  const fold = node('div', 'eng-below eng-fold');
  fold.hidden = !expanded.has(`row:${id}`);
  fold.append(...children);
  return fold;
}

/** Read resolved enablement from the snapshot without duplicating defaults in the view. */
const engineOn = (id: EngineId): boolean => isEngineOn(id, app.snapshot?.engineEnabled);
/** Prevent last-engine rejection by keeping the sole enabled engine on. */
const onlyEngineOn = (id: EngineId): boolean => engineOn(id) && ENGINE_IDS.filter(other => engineOn(other)).length === 1;

/** Request an engine toggle. On last-engine rejection show the backend message and restore the snapshot value. */
export async function setEngineEnabled(id: EngineId, enabled: boolean): Promise<void> {
  if (!toolsOpen() || busy || app.backendUnavailable || engineOn(id) === enabled) return;
  busy = true;
  renderAcpEngines();
  try {
    acceptSnapshot(await window.lair.request({ kind: 'set-engine-enabled', engine: id, enabled }));
  } catch (reason) {
    toast(screenCodeOf(reason) === ENGINE_SWITCH_REFUSALS.last ? messageOf(reason) : t('acp.error', { reason: messageOf(reason) }));
  } finally {
    busy = false;
    renderAcpEngines();
    scheduleRender();
  }
}

/** Engine row switch using the same label.toggle as local providers. */
function engineSwitch(id: EngineId): HTMLElement {
  const toggle = node('label', 'toggle');
  const input = node('input');
  input.type = 'checkbox'; input.checked = engineOn(id);
  input.disabled = busy || app.backendUnavailable || !toolsOpen() || onlyEngineOn(id);
  input.setAttribute('aria-label', t('acp.engine.switchAria', { engine: ENGINE_LABELS[id] }));
  input.addEventListener('change', () => {
    const wanted = input.checked;
    input.checked = engineOn(id);
    void setEngineEnabled(id, wanted);
  });
  // Avoid triggering row details or expansion.
  toggle.addEventListener('click', event => event.stopPropagation());
  toggle.title = t('acp.engine.switchNote');
  toggle.append(input, node('span', 'toggle-slider'));
  return toggle;
}

/** Lightweight synchronous context menu check. */
export function engineSwitchState(id: EngineId): { on: boolean; canToggle: boolean } {
  return { on: engineOn(id), canToggle: toolsOpen() && !busy && !app.backendUnavailable && !onlyEngineOn(id) };
}

/** Each engine has a uniform .sp-row, tooltip, failure details and extra content as needed for primary engines or collapsible for others. */
function engineEntry(id: EngineId, info: EngineInfo | undefined): HTMLElement {
  const main = isMain(id);
  // Disabled engines skip version checks, updates and installation. Keep only the name, disabled badge, switch and details.
  const off = !engineOn(id);
  const entry = node('div', 'eng-entry'); entry.id = `row-${id}`; entry.dataset.engine = id;
  const wrap = node('div', 'eng-rowwrap');
  const row = node('div', 'sp-row eng-line');
  row.dataset.engineRow = id;
  row.dataset.engFocus = `row-${id}`;
  // Disabled secondary rows have nothing to expand. Omit role, tabIndex, aria-expanded and arrow.
  const inert = off && !main;
  if (!inert) { row.tabIndex = 0; row.setAttribute('role', 'button'); }
  const fold = main || off ? null : otherFold(id, info);
  if (main) {
    // Restore focus here on return from settings details.
    row.dataset.engManage = id;
    if (!info?.capabilities?.accounts) row.setAttribute('aria-disabled', 'true');
  } else if (!inert) row.setAttribute('aria-expanded', String(expanded.has(`row:${id}`)));
  const tile = node('span', 'sv2-tile'); tile.append(engineMark(id, 22));
  const name = node('div', 'eng-id');
  const head = node('span', 'eng-id-head');
  head.append(node('span', 'eng-name', ENGINE_LABELS[id]));
  if (off) head.append(node('span', 'sv2-status is-neutral', t('acp.engine.off')));
  else head.append(stateBadge(id, info));
  name.append(head);
  const sub = off ? null : main ? mainSub(id) : otherSub(info);
  if (sub) name.append(sub);
  if (id === 'gemini') name.append(node('span', 'eng-sub lair-wrap', t('acp.login.geminiHint')));
  const side = node('div', 'eng-side');
  if (!off) {
    side.append(versionCell(id, info));
    const action = info ? rowAction(id, info) : null;
    if (action) side.append(action);
  }
  side.append(engineSwitch(id));
  // Reserve chevron space even on nonexpandable rows to align switches.
  side.append(icon('caret-right', inert ? 'eng-chev eng-chev-blank' : 'eng-chev'));
  row.append(tile, name, side);
  wrap.append(row);
  const pop = !off && info ? engineUpdatePopover(id, info) : null;
  if (pop) wrap.append(pop);
  entry.append(wrap);
  const failed = !off && info ? failDetails(id, info) : null;
  if (failed) entry.append(failed);
  if (off) return entry;
  if (main) {
    const below = info ? mainBelow(id, info) : null;
    if (below) entry.append(below);
  } else if (fold) entry.append(fold);
  return entry;
}

/** Open account details for primary engines and toggle the disclosure for others. */
function activateRow(id: EngineId): void {
  if (isMain(id)) {
    if (infoOf(id)?.capabilities?.accounts) openEngineDetail(id);
    return;
  }
  if (!engineOn(id)) return;
  setExpanded(id, !expanded.has(`row:${id}`));
}

/** Delegate clicks and keyboard events once per card. Skip nested buttons and chips to avoid duplicate actions. */
function wireCard(card: HTMLElement): void {
  if (cardWired === card) return;
  cardWired = card;
  card.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('button, a, input, select, textarea')) return;
    const row = target.closest<HTMLElement>('[data-engine-row]');
    if (row) activateRow(row.dataset.engineRow as EngineId);
  });
  card.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.matches('[data-engine-row]')) return;
    event.preventDefault();
    activateRow(target.dataset.engineRow as EngineId);
  });
}

/** Automatic update render inputs include enablement, exclusion and the engine entry. */
function autoRowKey(id: EngineId): unknown {
  const auto = app.snapshot?.engineUpdates?.auto;
  if (!auto) return null;
  const item = auto.items[id];
  return [auto.on, auto.engines[id] === false, item ? [item.state, item.at ?? 0, (item.busyCount ?? 0) > 0, item.waitReason ?? '', item.code ?? '', item.note ? [item.note.text, item.note.textI18n ?? null] : null] : null];
}

/** Visible values for deciding whether to rerender an engine. Exclude installation logs and tail text. */
function rowState(id: EngineId): unknown {
  const info = infoOf(id);
  if (!info) return null;
  const install = info.install;
  const source = info.source;
  const latest = info.latest;
  const update = info.update;
  const locate = info.locate;
  return [
    info.state, info.loginConfirmed ?? null, managedDefaultAccount(info, app.snapshot?.newChatDefault.accounts?.[id])?.state ?? '', info.version ?? '', info.versionFull ?? '', info.detail, info.detailI18n ?? null, info.capabilities?.accounts, info.appLogin ?? false, Boolean(info.login), info.loginCommand ?? '',
    source ? [source.kind, source.label, source.labelI18n ?? null, source.path, source.update] : null,
    latest ? [latest.version ?? '', latest.compare ?? '', latest.newer, latest.problem ?? ''] : null,
    update ? [update.code ?? '', update.ok, update.text, update.textI18n ?? null, update.to ?? '', update.command ?? ''] : null,
    install ? [install.jobId, install.phase, install.action ?? '', install.waitingFor ?? 0, install.waitingTerminals ?? 0, engineInstallHasLog(id, install)] : null,
    info.sandbox ? [info.sandbox.state, info.sandbox.cause, info.sandbox.text, remoteWindow() ? [] : info.sandbox.commands ?? []] : null,
    info.binaryPath ? [info.binaryPath.path, info.binaryPath.from] : null,
    locate ? [locate.searched, locate.lines, locate.explicitUnusable ?? false, locate.hideInstall ?? false, locate.reveal ?? false] : null,
    engineInstallStartKey(id), checkBusy.running(`check:${id}`), batchItem(id)?.state ?? '', failedBatchItem(id) ? failedBatchItem(id)?.errorI18n ?? 'failed' : '', accountSummary(id),
    autoRowKey(id),
  ];
}

/** Remote window permission inputs. */
const permissionKey = () => remoteWindow() ? [hostSupports('remote-tools'), hostSupports('engine-update'), hostSupports('engine-path'), inputOpen()] : true;

/** Engine card with four primary engines, divider and three others. Restore focus to the same control across renders during input. */
function renderCard(): void {
  const card = document.getElementById('eng-main');
  if (!card) return;
  wireCard(card);
  const rowIds = rowEngineIds();
  const ids = [...MAIN_ENGINE_IDS, ...rowIds];
  const key = JSON.stringify([ids.map(rowState), Boolean(openBatch()), app.backendUnavailable, busy, permissionKey(), accountsV2(), app.snapshot?.engineEnabled ?? null, engineUpdatePopoverKey(), uiLocale()]);
  if (key === cardKey) {
    // The key excludes tail text, so refresh only progress log text within the unchanged card.
    for (const id of ids) {
      const install = infoOf(id)?.install;
      if (install) refreshEngineLog(card, id, install);
    }
    return;
  }
  cardKey = key;
  card.classList.add('sp-card', 'cv-card');
  card.setAttribute('aria-label', hubText('engines.hub.groupAria'));
  // Close shared menus opened here when replacing the entire card.
  closeContextMenuIn(card);
  const focused = document.activeElement instanceof HTMLElement && card.contains(document.activeElement) ? document.activeElement.dataset.engFocus : undefined;
  // List primary engines followed by enabled ACP engines together. Collapse disabled ACP engines separately by default.
  const entries: HTMLElement[] = MAIN_ENGINE_IDS.map(id => engineEntry(id, infoOf(id)));
  entries.push(...rowIds.filter(engineOn).map(id => engineEntry(id, infoOf(id))));
  const offIds = rowIds.filter(id => !engineOn(id));
  if (offIds.length) {
    const group = node('details', 'sv2-collapse eng-others');
    group.open = othersOpen;
    group.addEventListener('toggle', () => { othersOpen = group.open; });
    group.append(node('summary', '', t('acp.engine.others', { count: offIds.length })));
    group.append(...offIds.map(id => engineEntry(id, infoOf(id))));
    entries.push(group);
  }
  card.replaceChildren(...entries);
  // Clear tooltip state when the engine leaves manual update mode and its chip disappears.
  const popped = ids.find(id => engineUpdatePopoverOpen(id));
  if (popped && !card.querySelector('.eng-pop')) dropEngineUpdatePopover();
  if (focused) card.querySelector<HTMLElement>(`[data-eng-focus="${focused}"]:not(:disabled)`)?.focus();
}

/** Update or cancel all. Apply the response snapshot immediately and unlock after completion. */
async function sendBatch(request: Extract<AppRequest, { kind: 'engine-update-all' | 'engine-update-all-cancel' }>, failText: (reason: string) => string): Promise<void> {
  if (headBusy || app.backendUnavailable || !updateOpen()) return;
  headBusy = true;
  renderHead();
  try {
    acceptSnapshot(await window.lair.request(request));
  } catch (reason) {
    toast(failText(messageOf(reason)));
  } finally {
    headBusy = false;
    renderHead();
    scheduleRender();
  }
}

/** Apply the response snapshot immediately for global {on} or per-engine {engine, enabled} automatic update settings. */
async function sendAutoUpdate(request: Extract<AppRequest, { kind: 'set-engine-auto-update' }>): Promise<void> {
  if (headBusy || app.backendUnavailable || !updateOpen()) return;
  headBusy = true;
  renderHead();
  try {
    acceptSnapshot(await window.lair.request(request));
  } catch (reason) {
    toast(t('acp.error', { reason: messageOf(reason) }));
  } finally {
    headBusy = false;
    renderHead();
    renderCard();
    scheduleRender();
  }
}

/** Lightweight synchronous context menu check for visibility and current inclusion. */
export function engineAutoState(id: EngineId): { show: boolean; included: boolean } {
  const auto = app.snapshot?.engineUpdates?.auto;
  const show = Boolean(auto?.on) && updateOpen();
  const update = infoOf(id)?.source?.update;
  if (update?.by !== 'app') return { show: false, included: auto?.engines[id] !== false };
  return { show, included: auto?.engines[id] !== false };
}

/** Include or exclude one engine from automatic updates. */
export function setEngineAutoUpdate(id: EngineId, enabled: boolean): void {
  void sendAutoUpdate({ kind: 'set-engine-auto-update', engine: id, enabled });
}

/** Count batch results by entry state code without relying on result text. */
function batchSummary(batch: EngineUpdateBatchView): string {
  const count = (state: EngineUpdateBatchView['items'][number]['state']) => batch.items.filter(item => item.state === state).length;
  const parts: string[] = [];
  for (const state of ['updated', 'latest', 'failed', 'cancelled', 'unverified'] as const) {
    const n = count(state);
    if (n > 0) parts.push(hubText(`engines.head.res.${state}`, { n }));
  }
  return parts.join(' · ');
}

/** Right of the Engines heading, show status and buttons with a note underneath. panels/settings.ts handles Check all (#engine-recheck). */
function renderHead(): void {
  const status = document.getElementById('eng-head-status');
  const actions = document.getElementById('eng-head-actions');
  const note = document.getElementById('eng-head-note');
  const recheck = document.getElementById('engine-recheck');
  if (!status || !actions || !note || !recheck) return;
  const view = app.snapshot?.engineUpdates;
  const batch = view?.batch;
  const key = JSON.stringify([
    view ? [view.eligible, view.guide, view.check ?? null, batch ? [batch.id, Boolean(batch.finished), Boolean(batch.cancelling), batch.items.map(item => [item.engine, item.state])] : null] : null,
    view?.auto ? view.auto.on : null,
    uiLocale(), app.backendUnavailable, headBusy, updateOpen()]);
  if (key === headKey) return;
  headKey = key;
  const running = Boolean(batch && !batch.finished);
  recheck.hidden = running;
  status.replaceChildren();
  actions.replaceChildren();
  const action = (label: string, primary: boolean, run: () => void): HTMLButtonElement => {
    const result = node('button', `btn ${primary ? 'btn-primary' : 'btn-ghost'} lair-engine-recheck`, label);
    result.type = 'button';
    result.disabled = headBusy || app.backendUnavailable;
    result.addEventListener('click', run);
    return result;
  };
  const failed = batch?.finished ? batch.items.filter(item => item.state === 'failed').map(item => item.engine) : [];
  if (view) {
    const eligible = view.eligible.length;
    if (batch && running) {
      const done = batch.items.filter(item => item.state !== 'queued' && item.state !== 'running').length;
      if (batch.cancelling) status.append(node('span', 'eng-head-text', hubText('engines.head.cancelling')));
      else {
        status.append(node('span', 'eng-head-text', hubText('engines.head.updating', { done: Math.min(done + 1, batch.items.length), total: batch.items.length })));
        if (updateOpen()) actions.append(action(hubText('engines.head.cancelAll'), false, () => { void sendBatch({ kind: 'engine-update-all-cancel', batchId: batch.id }, reason => t('acp.error', { reason })); }));
      }
    } else if (view.check) {
      status.append(spinner(), node('span', 'eng-head-text', hubText('engines.head.checking', { done: view.check.done, total: view.check.total })));
    } else {
      if (batch?.finished) {
        const summary = batchSummary(batch);
        if (summary) status.append(node('span', 'eng-head-text', summary));
      } else if (eligible > 0) status.append(dot(), node('span', 'eng-head-text', hubText('engines.head.newer', { n: eligible })));
      if (updateOpen()) {
        if (failed.length) actions.append(action(hubText('engines.head.retry'), false, () => { void sendBatch({ kind: 'engine-update-all', engines: failed }, reason => hubText('engines.install.update.fail', { reason })); }));
        // Omit duplicate buttons when retry covers exactly the update-all targets.
        if (eligible > 0 && !(failed.length && view.eligible.every(id => failed.includes(id)))) {
          actions.append(action(hubText('engines.head.updateAll', { n: eligible }), true, () => { void sendBatch({ kind: 'engine-update-all' }, reason => hubText('engines.install.update.fail', { reason })); }));
        }
      }
    }
  }
  if (view?.auto) {
    const auto = view.auto;
    const toggle = node('label', 'eng-auto');
    toggle.title = hubText('engines.auto.headTip');
    const input = node('input');
    input.type = 'checkbox'; input.checked = auto.on;
    input.disabled = headBusy || app.backendUnavailable || !updateOpen();
    input.addEventListener('change', () => {
      const wanted = input.checked;
      input.checked = auto.on;
      void sendAutoUpdate({ kind: 'set-engine-auto-update', on: wanted });
    });
    const control = node('span', 'toggle');
    control.append(input, node('span', 'toggle-slider'));
    toggle.append(control, hubText('engines.auto.label'));
    actions.prepend(toggle);
  }
  const guide = view && view.eligible.length > 0 ? view.guide : [];
  note.hidden = guide.length === 0;
  note.textContent = guide.length ? hubText('engines.head.guideNote', { names: guide.map(id => ENGINE_LABELS[id]).join(', '), n: guide.length }) : '';
}

/** New-chat approval mode for the capabilities line. Null means undecided. */
function shownApproval() {
  return app.snapshot && approvalUnchosen(app.snapshot) ? null : app.snapshot?.newChatDefault.approval;
}

/** Collapsed details show capabilities, permissions, descriptions, installation paths and diagnostics for the primary four, versions and capabilities for the other three. */
function renderMoreLines(): void {
  const host = document.getElementById('eng-more-lines');
  const caps = document.getElementById('acp-engine-caps');
  if (!host || !caps) return;
  host.replaceChildren(...MAIN_ENGINE_IDS.map(id => {
    const info = infoOf(id);
    const block = node('div', 'eng-more-engine');
    const line = node('p', 'sv-more-line');
    line.append(node('span', 'sv-more-name', ENGINE_LABELS[id]), document.createTextNode(' '), node('span', 'sp-desc', capabilityText(id, shownApproval())));
    block.append(line);
    const fallback = panelText(id === 'codex' ? 'settingsPanels.engine.codexDetail' : id === 'claude' ? 'settingsPanels.engine.claudeDetail' : id === 'agy' ? 'settingsPanels.engine.agyDetail' : 'settingsPanels.engine.grokDetail');
    block.append(node('p', 'sp-desc', (info ? engineDisplayDetail(info) : '') || fallback));
    const paths = info ? engineInstallBlock(id, info, 'paths') : null;
    if (paths) block.append(node('p', 'eng-more-title', hubText('engines.hub.pathsTitle')), paths);
    return block;
  }));
  caps.replaceChildren(...rowEngineIds().map(id => {
    const info = app.snapshot?.engines?.[id];
    const cap = node('p', 'sv-more-line');
    cap.append(node('span', 'sv-more-name', ENGINE_LABELS[id]), document.createTextNode(' '),
      node('span', 'sp-desc', [info?.version ? t('acp.version', { version: info.version }) : '', capabilityText(id, shownApproval())].filter(Boolean).join(' · ')));
    if (id === 'gemini') cap.append(document.createTextNode(' '), node('span', 'sp-desc', t('acp.login.geminiHint')));
    return cap;
  }));
}

/** Two independent disclosures below the card for local providers (when OpenCode is installed) and details. */
function renderExtras(): void {
  const approval = app.snapshot?.newChatDefault.approval;
  const rowIds = rowEngineIds();
  const moreNow = JSON.stringify([[...MAIN_ENGINE_IDS, ...rowIds].map(rowState), approval, app.snapshot?.approvalConsented, remoteWindow(), uiLocale()]);
  if (moreNow !== moreKey) { moreKey = moreNow; renderMoreLines(); }
  const host = document.getElementById('eng-providers');
  if (!host) return;
  const opencode = app.snapshot?.engines?.opencode;
  const shown = Boolean(opencode && opencode.state !== 'missing' && opencode.state !== 'checking' && rowIds.includes('opencode'));
  const key = JSON.stringify([shown, app.snapshot?.localProviders, remoteWindow(), permissionKey(), busy, app.backendUnavailable, uiLocale()]);
  if (key === providersKey) return;
  providersKey = key;
  host.hidden = !shown;
  host.replaceChildren(...(shown ? [renderProviders()] : []));
}

/** Convert details to sv2-collapse once. */
function decorateStatic(): void {
  document.getElementById('more-engines')?.classList.add('sv2-collapse');
}

export function renderAcpEngines(): void {
  decorateStatic();
  renderHead();
  renderCard();
  renderExtras();
}

/** Context menu and screen commands open primary account details or expand the other engine's row, bring it into view and focus it. */
export function openEngineEntry(id: EngineId): void {
  if (isMain(id)) { openEngineDetail(id); return; }
  if (!engineOn(id)) return;
  setExpanded(id, true);
  const row = rowElement(id);
  row?.scrollIntoView({ block: 'nearest' });
  row?.focus();
}

/** Recheck only this engine (check-engine). Show progress in its version text. */
export function recheckEngine(id: EngineId): void {
  void request({ kind: 'check-engine', engine: id }, `check:${id}`);
}

/** Update one engine through the existing engine-update path. */
export function updateEngine(id: EngineId): void {
  startEngineUpdate(id);
}

/** Lightweight synchronous context menu enablement check reading only app.snapshot in memory. */
export function engineMenuState(id: EngineId): { canRecheck: boolean; canUpdate: boolean; copyCommand?: string } {
  const info = infoOf(id);
  const update = info?.source?.update;
  const state = {
    canRecheck: !info?.install && toolsOpen(),
    canUpdate: update?.by === 'app' && !info?.install && !openBatch() && updateOpen(),
  };
  const command = update?.by === 'guide' ? ENGINE_COMMANDS[id].update ?? update.command
    : update?.by === 'app' ? update.command
    : info?.state === 'missing' ? manualInstallCommand(id) : undefined;
  return command ? { ...state, copyCommand: command } : state;
}
