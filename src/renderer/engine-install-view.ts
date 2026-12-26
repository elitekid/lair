// Engine settings and onboarding share installation and update buttons and progress cards.
import { type AppRequest, type EngineId, type EngineInfo, type EngineInstallPhase, type EngineInstallView, type EngineLocateView } from '../shared/contracts.js';
import { ENGINE_COMMANDS } from '../shared/engine-command-data.js';
import { createBusyGroup, SLOW_CHECK_DELAY } from './busy.js';
import { hostSupports } from './host-features.js';
import { toast } from './modals.js';
import { acceptSnapshot, refreshAllAndWait, scheduleRender } from './state.js';
import { messageOf, node } from './util.js';
import { icon } from './icon-render.js';
import { inputOpen } from './view-only.js';
import { t } from '../shared/i18n/engines.js';
import { t as acpText } from '../shared/i18n/acp-engines.js';
import { wire, wireKo, wireLocal } from '../shared/i18n/wire.js';
import { t as common } from '../shared/i18n/common.js';

const INSTALL_STEP: Partial<Record<EngineInstallPhase, () => string>> = {
  receiving: () => t('engines.install.step.install.receiving'),
  installing: () => t('engines.install.step.install.installing'),
  checking: () => t('engines.install.step.install.checking'),
};
const UPDATE_STEP: Partial<Record<EngineInstallPhase, () => string>> = {
  receiving: () => t('engines.install.step.update.receiving'),
  installing: () => t('engines.install.step.update.installing'),
  checking: () => t('engines.install.step.update.checking'),
};

/** Show one sentence per phase without raw output or step numbers. Render unknown phases from newer hosts as in progress without throwing. */
function installPhaseLabel(install: EngineInstallView): string {
  const phase = install.phase as string;
  const update = install.action === 'update';
  if (phase === 'waiting') {
    if (update && install.waitingTerminals) return t('engines.install.waitTerminals', { n: install.waitingTerminals });
    if (update) return t('engines.install.waitRequests', { n: install.waitingFor ?? 0 });
    return t('engines.install.step.install.waiting');
  }
  const steps = update ? UPDATE_STEP : INSTALL_STEP;
  const label = Object.prototype.hasOwnProperty.call(steps, phase) ? steps[install.phase] : undefined;
  if (label) return label();
  return update ? t('engines.install.step.update.running') : t('engines.install.step.install.running');
}

/** Decode PowerShell CLIXML character references, handling &amp; last. */
function unescapeClixml(text: string): string {
  return text
    .replace(/_x000D__x000A_/g, '\n').replace(/_x000A_/g, '\n').replace(/_x000D_/g, '')
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

const CLIXML_S = /<S(?:\s[^>]*?)?(?<!\/)>([\s\S]*?)<\/S>/g;

/** Convert one CLIXML block to text. If anything beyond progress objects and <S> strings remains (errors or exit codes), only decode entities to preserve it. */
function clixmlBlock(block: string): string {
  const open = /^<Objs[^>]*>/.exec(block)?.[0] ?? '';
  if (!/\bVersion=/.test(open) || !/\bxmlns="http:\/\/schemas\.microsoft\.com\/powershell\/2004\/04"/.test(open)) return block;
  const inner = block.slice(open.length, block.length - '</Objs>'.length)
    .replace(/<Obj\s[^>]*\bS="progress"[^>]*>[\s\S]*?<\/Obj>/g, '');
  const rest = inner.replace(CLIXML_S, '').replace(/<[^>]*>/g, '');
  if (/\S/.test(rest)) return unescapeClixml(block);
  return Array.from(inner.matchAll(CLIXML_S), m => unescapeClixml(m[1])).join('\n');
}

/** Strip '#< CLIXML' markers and extract <S> text from serialized PowerShell <Objs>. Preserve other text. */
function readableTail(raw: string): string {
  const text = raw
    .replace(/<Objs(?=[\s>])[^>]*>[\s\S]*?<\/Objs>/g, clixmlBlock)
    .replace(/^[ \t]*#< CLIXML[ \t]*\r?\n?/gm, '');
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Localize app notices in the progress tail, preserve raw installer output and append omission notices below. */
function installTail(install: EngineInstallView): string {
  if (install.tailNoteI18n && install.tailBody !== undefined) return `${install.tailBody}\n${wireLocal(install.tailNoteI18n, '…')}`;
  return wireLocal(install.tailI18n, install.tail ?? '');
}

/** Join searched locations with ', ' only if all parts localize, otherwise use the received sentence. */
function searchedText(locate: EngineLocateView): string {
  const parts = locate.searchedI18n?.map(part => wireLocal(part, ''));
  return parts && parts.length && parts.every(Boolean) ? parts.join(', ') : locate.searched;
}

/** Localize diagnostics line by line with the received text as fallback. */
function locateLines(locate: EngineLocateView): string[] {
  return locate.lines.map((line, index) => wireLocal(locate.linesI18n?.[index], line));
}

/** Key progress expansion by engine and job IDs. Discard on job change. */
const logOpen = new Map<string, boolean>();
/** Store scroll and focus per engine:job|slot on events to restore after DOM replacement. */
const logScroll = new Map<string, { top: number; bottom: boolean }>();
const logFocus = new Set<string>();

function pruneLogOpen(id: EngineId, jobId: string | null): void {
  for (const key of Array.from(logOpen.keys())) {
    if (key.startsWith(`${id}:`) && key !== `${id}:${jobId}`) logOpen.delete(key);
  }
  const keep = `${id}:${jobId}|`;
  for (const key of Array.from(logScroll.keys())) {
    if (key.startsWith(`${id}:`) && !key.startsWith(keep)) logScroll.delete(key);
  }
  for (const key of Array.from(logFocus)) {
    if (key.startsWith(`${id}:`) && !key.startsWith(keep)) logFocus.delete(key);
  }
}

/** Preserve user-expanded isolation guidance across renders. */
let sandboxOpen = false;

function logDetails(id: EngineId, jobId: string, tail: string): HTMLDetailsElement | null {
  const text = readableLog(id, tail);
  if (!text) return null;
  const key = `${id}:${jobId}`;
  logShown.set(id, text);
  const details = node('details', 'lair-engine-locate lair-engine-manual lair-engine-log');
  details.dataset.engLog = key;
  details.open = logOpen.get(key) === true;
  const summary = node('summary', '', t('engines.install.log'));
  summary.insertAdjacentHTML('beforeend', icon('caret-right', 12, 'eng-sum-caret'));
  const pre = node('pre', 'lair-engine-log-text', text);
  details.append(summary, pre);
  // After attachment identify the slot by nearest ancestor ID so overview, account details and first run keep separate histories.
  const viewKey = (): string => `${key}|${details.parentElement?.closest('[id]')?.id ?? ''}`;
  details.addEventListener('toggle', () => {
    if ((logOpen.get(key) === true) === details.open) return;
    logOpen.set(key, details.open);
    if (details.open) pre.scrollTop = pre.scrollHeight;
  });
  pre.addEventListener('scroll', () => {
    if (!details.isConnected) return;
    logScroll.set(viewKey(), { top: pre.scrollTop, bottom: pre.scrollHeight - pre.scrollTop - pre.clientHeight < 4 });
  });
  summary.addEventListener('focus', () => {
    if (details.isConnected) logFocus.add(viewKey());
  });
  // Ignore blur from a detached summary during redraw. Focus elsewhere while attached indicates user movement.
  summary.addEventListener('blur', () => {
    setTimeout(() => {
      if (summary.isConnected && document.activeElement !== summary) logFocus.delete(viewKey());
    }, 0);
  });
  // Restore scroll and focus after attachment. Restore focus only from body to avoid stealing it.
  requestAnimationFrame(() => {
    if (!details.isConnected) return;
    const slot = viewKey();
    const view = logScroll.get(slot);
    if (details.open) pre.scrollTop = !view || view.bottom ? pre.scrollHeight : view.top;
    const active = document.activeElement;
    if (logFocus.has(slot) && (!active || active === document.body)) summary.focus();
  });
  return details;
}

/** Cache one cleaned tail per engine to avoid reprocessing identical snapshots. */
const logText = new Map<EngineId, { raw: string; text: string }>();
/** Track displayed progress text per engine to skip DOM lookup when unchanged. */
const logShown = new Map<EngineId, string>();

function readableLog(id: EngineId, raw: string): string {
  const hit = logText.get(id);
  if (hit && hit.raw === raw) return hit.text;
  const text = readableTail(raw);
  logText.set(id, { raw, text });
  return text;
}

/** Whether enough text exists for a progress disclosure. Include only this flag in card keys instead of raw text. */
export function engineInstallHasLog(id: EngineId, install: EngineInstallView): boolean {
  return Boolean(readableLog(id, installTail(install)));
}

/** Patch existing progress text without rebuilding cards. Skip DOM lookup for unchanged text and retain bottom scrolling if already there. */
export function refreshEngineLog(scope: ParentNode, id: EngineId, install: EngineInstallView): void {
  const text = readableLog(id, installTail(install));
  if (!text || logShown.get(id) === text) return;
  const details = scope.querySelector<HTMLElement>(`details[data-eng-log="${id}:${install.jobId}"]`);
  const pre = details?.querySelector<HTMLElement>('pre.lair-engine-log-text');
  if (!details || !pre) return;
  logShown.set(id, text);
  if (pre.textContent === text) return;
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 4;
  const top = pre.scrollTop;
  pre.textContent = text;
  if ((details as HTMLDetailsElement).open) pre.scrollTop = atBottom ? pre.scrollHeight : top;
}
/** Source guidance key when the backend cannot identify the stable or alpha channel. */
const CHANNEL_UNKNOWN_KEY = 'wireEngine.source.official.channelUnknown';
const starting = new Set<EngineId>();
/** Force redraw if clearing starting restores the pre-click installRenderKey. */
const startingGeneration = new Map<EngineId, number>();
/** Progress for version checks, install or update starts and cancellation. Append status once at the engine row end or button parent. */
const installBusy = createBusyGroup({
  delay: SLOW_CHECK_DELAY,
  status: from => from.closest<HTMLElement>('.eng-entry, .lair-engine-install-block') ?? from.parentElement,
});
type InstallRequest = Extract<AppRequest, { kind: 'check-engine' | 'engine-install' | 'engine-update' | 'engine-install-cancel' | 'engine-update-cancel' }>;

/**
 * Apply the response snapshot once per check, install or update start. Follow backend progress notifications without another full query.
 * Release progress, clear starting, advance generation and refresh in order. Skip concurrent requests for the same engine.
 */
async function sendInstallRequest(id: EngineId, role: string, stepText: string, request: InstallRequest, failText: (reason: string) => string): Promise<void> {
  if (starting.has(id)) return;
  starting.add(id);
  try {
    await installBusy.run(`engine:${id}`, role, async step => {
      try {
        await step(stepText, window.lair.request(request).then(snapshot => { acceptSnapshot(snapshot); }));
      } catch (reason) {
        toast(failText(messageOf(reason)));
      }
    }, { manual: true });
  } finally {
    starting.delete(id);
    startingGeneration.set(id, (startingGeneration.get(id) ?? 0) + 1);
    scheduleRender();
  }
}

function remoteWindow(): boolean {
  return window.lair.remote.mode === 'remote';
}

/**
 * Host tools such as engine installation and local providers are always available locally. Remote windows require advertised remote-tools
 * and enabled input. View-only and disconnected windows return false.
 */
export function remoteToolsOpen(): boolean {
  return !remoteWindow() || (hostSupports('remote-tools') && inputOpen());
}

/** Whether the paste target runs Windows. Use the connected host remotely. */
export function targetWindows(): boolean {
  return remoteWindow() ? window.lair.hostPlatform === 'win32' : /Windows/i.test(navigator.userAgent);
}

/** Official command for manual pasting, independent of app-launched installation. */
export function manualInstallCommand(id: EngineId): string {
  return ENGINE_COMMANDS[id].install[targetWindows() ? 'windows' : 'unix'];
}

/** Pending update start request used to lock row buttons. */
export function engineStarting(id: EngineId): boolean {
  return starting.has(id);
}

/** Start one update through engine-update unless another request for this engine is running. */
export function startEngineUpdate(id: EngineId): void {
  void sendInstallRequest(id, 'update', t('engines.install.update.starting'), { kind: 'engine-update', engine: id },
    reason => t('engines.install.update.fail', { reason }));
}

/** Phase label for queued installs and updates. Pending updates list outstanding turn and terminal counts separately below. */
export function engineInstallStep(install: EngineInstallView): { text: string; lines: string[] } {
  if (install.action === 'update' && (install.phase as string) === 'waiting') {
    const lines: string[] = [];
    if (install.waitingFor) lines.push(t('engines.install.waitRequests', { n: install.waitingFor }));
    if (install.waitingTerminals) lines.push(t('engines.install.waitTerminals', { n: install.waitingTerminals }));
    return { text: t('engines.row.waiting'), lines };
  }
  return { text: installPhaseLabel(install), lines: [] };
}

function offered(info: EngineInfo): boolean {
  return info.state === 'missing' && !info.locate?.explicitUnusable && !info.locate?.hideInstall && !info.install;
}

/** Share conditions and requests across onboarding engine rows and installation guidance. */
export function engineInstallButton(id: EngineId, info: EngineInfo, className = 'btn btn-primary'): HTMLButtonElement | null {
  if (!offered(info) || !remoteToolsOpen()) return null;
  const button = node('button', className, starting.has(id) ? t('engines.install.install.starting')
    : remoteWindow() ? t('engines.install.install.remote') : t('engines.install.install.button'));
  button.type = 'button';
  button.disabled = starting.has(id);
  button.addEventListener('click', () => {
    if (starting.has(id)) return;
    button.textContent = t('engines.install.install.starting');
    void sendInstallRequest(id, 'install', t('engines.install.install.starting'), { kind: 'engine-install', engine: id },
      reason => t('engines.install.install.fail', { reason }));
  });
  installBusy.paint(`engine:${id}`, 'install', button);
  return button;
}

/** One command line with a copy button. */
export function engineCommandRow(text: string): HTMLElement {
  const box = node('div', 'lair-setup-cmd');
  box.append(node('code', '', text));
  const copy = node('button', 'btn btn-ghost', common('common.copy'));
  copy.type = 'button';
  copy.addEventListener('click', () => {
    void window.lair.copyText(text).then(() => toast(t('engines.install.copy.done')), reason => toast(t('engines.install.copy.fail', { reason: messageOf(reason) })));
  });
  box.append(copy);
  return box;
}

/** Example version line showing 0.157.1, official installation and latest 0.160.0. Omit if unknown or still checking. */
function versionLine(info: EngineInfo): string | null {
  const version = info.versionFull ?? info.version;
  if (!version || info.state === 'missing') return null;
  const latest = info.latest;
  const parts = [version];
  if (info.source) parts.push(wireLocal(info.source.labelI18n, info.source.label));
  parts.push(latest?.version ? (latest.newer ? t('engines.install.latest.newer', { version: latest.version }) : t('engines.install.latest.current')) : t('engines.install.latest.unknown'));
  return parts.join(' · ');
}

/** Installation details include actual path, latest version source and query issues. */
function sourceLines(info: EngineInfo): string[] {
  const lines: string[] = [];
  if (info.source?.path) lines.push(t('engines.install.source.path', { path: info.source.path }));
  const latest = info.latest;
  if (latest?.version) lines.push(t('engines.install.source.latestFrom', { version: latest.version, from: wireLocal(latest.fromI18n, latest.from) }));
  else if (info.source) lines.push(latest?.from ? t('engines.install.source.latestOrigin', { from: wireLocal(latest.fromI18n, latest.from) }) : t('engines.install.source.latestNone'));
  if (latest?.problem) lines.push(wireLocal(latest.problemI18n, latest.problem));
  return lines;
}

/** Overview and account details share the check-engine version button. Render only in place of an absent update button to avoid duplicates. */
function versionCheckControl(id: EngineId, checking: boolean): HTMLElement[] {
  if (!remoteToolsOpen()) return [];
  const busy = starting.has(id) || checking;
  const button = node('button', 'btn btn-ghost', busy ? t('engines.hub.versionChecking') : t('engines.hub.versionCheck'));
  button.type = 'button';
  button.disabled = busy;
  button.dataset.engFocus = `check-${id}`;
  button.dataset.engRole = 'version';
  button.addEventListener('click', () => {
    button.textContent = t('engines.hub.versionChecking');
    void sendInstallRequest(id, 'check', t('engines.progress.checking'), { kind: 'check-engine', engine: id },
      reason => acpText('acp.error', { reason }));
  });
  installBusy.paint(`engine:${id}`, 'check', button);
  return [button];
}

/**
 * Guidance for manually updated installations (source.update.by is guide). Omit during installation or update and when missing.
 * Use neutral guidance for unknown channels preventing automatic updates. Show commands immediately only for newer versions, otherwise collapse.
 * Mark general guidance outside channel notices with data-eng-guide.
 */
export function engineGuideBox(info: EngineInfo): HTMLElement | null {
  const update = info.source?.update;
  if (!update || update.by !== 'guide' || info.install || info.state === 'missing') return null;
  const box = node('div', 'lair-engine-install');
  if (update.textI18n?.key === CHANNEL_UNKNOWN_KEY) {
    box.append(node('p', 'lair-setup-text lair-engine-channel-note', wireLocal(update.textI18n, update.text)));
    if (update.command) {
      if (info.latest?.newer) box.append(engineCommandRow(update.command));
      else {
        const manual = node('details', 'lair-engine-locate lair-engine-manual');
        const manualSum = node('summary', '', t('engines.install.manualUpdate'));
        manualSum.insertAdjacentHTML('beforeend', icon('caret-right', 12, 'eng-sum-caret'));
        manual.append(manualSum);
        manual.append(engineCommandRow(update.command));
        box.append(manual);
      }
    }
    return box;
  }
  box.dataset.engGuide = '1';
  box.append(node('p', 'lair-setup-text', wireLocal(update.textI18n, update.text)));
  if (update.command) box.append(engineCommandRow(update.command));
  return box;
}

/** Offer app-managed updates or guidance with a copyable command. Remote buttons require advertised support. */
function updateControls(id: EngineId, info: EngineInfo, part: 'full' | 'status' | 'overview' | 'row' | 'progress' | 'paths'): HTMLElement[] {
  const update = info.source?.update;
  if (!update || info.install || info.state === 'missing') return [];
  const checking = info.state === 'checking';
  // Overview rows render their own buttons and guidance. Supply only guidance for hosts lacking update support here.
  if (part === 'row' || part === 'progress') return update.by === 'app' && remoteWindow() && !hostSupports('engine-update') ? [node('p', 'lair-setup-text', t('engines.install.update.remoteHint'))] : [];
  // Replace update with version check for managed installations known to be current. Keep update if latest is unknown.
  if (update.by !== 'guide' && info.latest?.version && !info.latest.newer) return part === 'full' ? [] : versionCheckControl(id, checking);
  if (update.by === 'guide') {
    const box = engineGuideBox(info);
    // Append version check after manual update guidance. Full views already have their own check button.
    if (!box) return [];
    return part === 'full' ? [box] : [box, ...versionCheckControl(id, checking)];
  }
  if (remoteWindow() && !hostSupports('engine-update')) return [node('p', 'lair-setup-text', t('engines.install.update.remoteHint'))];
  if (remoteWindow() && !inputOpen()) return [];
  const busy = starting.has(id);
  const button = node('button', `btn ${info.latest?.newer ? 'btn-primary' : 'btn-ghost'}`,
    busy ? t('engines.install.update.starting') : remoteWindow() ? t('engines.install.update.remote') : t('engines.install.update.button'));
  button.type = 'button';
  button.disabled = busy || checking;
  button.title = update.command;
  button.dataset.engFocus = `update-${id}`;
  button.dataset.engRole = 'version';
  button.dataset.engNewer = info.latest?.newer ? '1' : '';
  button.addEventListener('click', () => {
    if (starting.has(id)) return;
    button.textContent = t('engines.install.update.starting');
    void sendInstallRequest(id, 'update', t('engines.install.update.starting'), { kind: 'engine-update', engine: id },
      reason => t('engines.install.update.fail', { reason }));
  });
  installBusy.paint(`engine:${id}`, 'update', button);
  return [button];
}

/** Overview update and retry via engine-update. Lock during startup and prevent clicks propagating to the row. */
export function engineUpdateButton(id: EngineId, label: string, className: string): HTMLButtonElement {
  const button = node('button', className, starting.has(id) ? t('engines.install.update.starting') : label);
  button.type = 'button';
  button.disabled = starting.has(id);
  button.dataset.engFocus = `update-${id}`;
  button.addEventListener('click', event => {
    event.stopPropagation();
    if (starting.has(id)) return;
    button.textContent = t('engines.install.update.starting');
    startEngineUpdate(id);
  });
  installBusy.paint(`engine:${id}`, 'update', button);
  return button;
}

/** Store manual executable state per engine in this module to preserve input and rejection text across renders. */
interface PathUi { open: boolean; saving: boolean; draft: string; message: string; warning: string; gen: number; detailsOpen?: boolean }
const pathUi = new Map<EngineId, PathUi>();

function pathState(id: EngineId): PathUi {
  let ui = pathUi.get(id);
  if (!ui) {
    ui = { open: false, saving: false, draft: '', message: '', warning: '', gen: 0 };
    pathUi.set(id, ui);
  }
  return ui;
}

/** Remote windows show this row only when the host advertises engine-path. */
function pathSupported(): boolean {
  return !remoteWindow() || hostSupports('engine-path');
}

/** Patch rendered executable groups in place. Opening, saving and rejection messages leave conversation state and render keys unchanged. */
const pathPaint = new WeakMap<HTMLElement, () => void>();

function repaintPath(id: EngineId): void {
  pathState(id).gen += 1;
  document.querySelectorAll<HTMLElement>(`[data-path-wrap="${id}"]`).forEach(wrap => pathPaint.get(wrap)?.());
}

/** Null path clears overrides for automatic discovery. After success or reset reload everything as after check-engine success so binaryPath changes trigger redraw. */
function savePath(id: EngineId, path: string | null): void {
  const ui = pathState(id);
  if (ui.saving) return;
  ui.saving = true;
  ui.message = '';
  ui.warning = '';
  repaintPath(id);
  let changed = false;
  void window.lair.request({ kind: 'engine-path', engine: id, path })
    .then(result => {
      if (result.rejected) {
        ui.message = wireLocal(result.textI18n, result.text);
        ui.open = path !== null;
        return;
      }
      changed = true;
      ui.open = false;
      ui.draft = '';
      ui.warning = result.warning ? wireLocal(result.warning.textI18n, result.warning.text) : '';
    })
    .catch(reason => {
      ui.message = t('engines.path.saveFail', { reason: messageOf(reason) });
      ui.open = path !== null;
    })
    .finally(() => {
      ui.saving = false;
      repaintPath(id);
      if (changed) void refreshAllAndWait();
    });
}

function openPathEditor(id: EngineId): void {
  const ui = pathState(id);
  if (ui.saving) return;
  ui.message = '';
  ui.warning = '';
  if (remoteWindow()) {
    ui.open = true;
    repaintPath(id);
    return;
  }
  // Locally validate and save native picker paths immediately. Cancellation only opens the paste field.
  void window.lair.chooseEngineBinary()
    .then(picked => {
      if (picked) {
        ui.draft = picked;
        savePath(id, picked);
        return;
      }
      ui.open = true;
      repaintPath(id);
    })
    .catch(reason => {
      ui.message = t('engines.path.pickFail', { reason: messageOf(reason) });
      ui.open = true;
      repaintPath(id);
    });
}

/** Executable command examples for IDs differing from command names, matching backend acp/agents.ts. */
const ENGINE_COMMAND: Partial<Record<EngineId, string>> = { kiro: 'kiro-cli', cursor: 'cursor-agent' };

/** data-path-style marks group styling. For sv2 use sv2 styling on rebuilt check buttons too. */
const PATH_STYLE_SV2 = 'sv2';

function pathEditor(id: EngineId, style: string | undefined): HTMLElement {
  const ui = pathState(id);
  const sv2 = style === PATH_STYLE_SV2;
  const box = node('div', 'lair-engine-install');
  box.append(node('p', 'lair-setup-text', t(remoteWindow() ? 'engines.path.input.hintRemote' : 'engines.path.input.hintLocal')));
  const input = node('input', 'lair-input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = ui.draft;
  input.disabled = ui.saving;
  input.placeholder = t(targetWindows() ? 'engines.path.placeholder.win' : 'engines.path.placeholder.unix', { cmd: ENGINE_COMMAND[id] ?? id });
  input.setAttribute('aria-label', t('engines.path.input.label'));
  input.dataset.engFocus = `path-input-${id}`;
  const confirm = node('button', sv2 ? 'btn sv2-btn is-small is-primary' : 'btn btn-primary', ui.saving ? t('engines.path.checking') : t('engines.path.confirm'));
  confirm.type = 'button';
  const sync = (): void => { confirm.disabled = ui.saving || !input.value.trim(); };
  sync();
  const submit = (): void => {
    const value = input.value.trim();
    if (!value || ui.saving) return;
    ui.draft = value;
    savePath(id, value);
  };
  input.addEventListener('input', () => { ui.draft = input.value; sync(); });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit(); }
  });
  confirm.addEventListener('click', submit);
  box.append(input, confirm);
  if (!ui.saving) requestAnimationFrame(() => { if (input.isConnected) input.focus(); });
  return box;
}

/**
 * Executable override, change and reset controls, paste field and rejection or warning text. Controls require install eligibility including remote tool access and enabled input.
 * change offers another file after an existing or failed override. revert also offers automatic discovery.
 * Build buttons once so callers can restyle them. Patch only fields and messages in place.
 */
function pathActions(id: EngineId, info: EngineInfo, change: boolean, revert: boolean): HTMLElement[] {
  const ui = pathState(id);
  const wrap = node('div', 'lair-engine-path');
  wrap.dataset.pathWrap = id;
  const canAct = remoteToolsOpen() && !info.install;
  const buttons: HTMLButtonElement[] = [];
  if (canAct) {
    const row = node('div', 'lair-engine-install');
    const set = node('button', 'btn btn-ghost', change ? t('engines.path.change') : t('engines.path.set'));
    set.type = 'button';
    set.dataset.engFocus = `path-${id}`;
    set.addEventListener('click', () => openPathEditor(id));
    row.append(set);
    buttons.push(set);
    if (revert) {
      const back = node('button', 'btn btn-ghost', t('engines.path.revert'));
      back.type = 'button';
      back.dataset.engFocus = `path-revert-${id}`;
      back.addEventListener('click', () => savePath(id, null));
      row.append(back);
      buttons.push(back);
    }
    wrap.append(row);
  }
  const editorSlot = node('div', 'lair-engine-path-editor');
  const noteSlot = node('div', 'lair-engine-path-note');
  wrap.append(editorSlot, noteSlot);
  const paint = (): void => {
    for (const button of buttons) button.disabled = ui.saving;
    editorSlot.replaceChildren(...(canAct && ui.open ? [pathEditor(id, wrap.dataset.pathStyle)] : []));
    const notes: HTMLElement[] = [];
    if (ui.message) notes.push(node('p', 'lair-setup-text lair-engine-update-note is-fail', ui.message));
    if (ui.warning) notes.push(node('p', 'lair-setup-text lair-engine-update-note', ui.warning));
    noteSlot.replaceChildren(...notes);
  };
  pathPaint.set(wrap, paint);
  paint();
  return [wrap];
}

/** Whether discovery failed without an override. enginePathOutside then shows manual selection alongside searched locations. */
function missingUnset(info: EngineInfo): boolean {
  const from = info.binaryPath?.from;
  return pathSupported() && !info.install && info.state === 'missing' && from !== 'setting' && from !== 'env';
}

/**
 * One externally visible executable section.
 * Manual or failed override shows path, change and reset. Environment settings show path and explanation. Missing without override shows searched locations and manual selection.
 * Show automatic discoveries only in collapsed pathParts details. Callers attach this section separately for overview.
 */
export function enginePathOutside(id: EngineId, info: EngineInfo): HTMLElement[] {
  const bp = info.binaryPath;
  if (!pathSupported()) return [];
  if (bp?.from === 'env') {
    return [node('p', 'lair-setup-text', t('engines.path.line.env', { path: bp.path })), node('p', 'lair-setup-text', t('engines.path.envHint'))];
  }
  if (bp?.from === 'setting') {
    return [node('p', 'lair-setup-text', t('engines.path.line.setting', { path: bp.path })), ...pathActions(id, info, true, true)];
  }
  if (missingUnset(info)) {
    const parts: HTMLElement[] = [];
    if (info.locate?.searched) parts.push(node('p', 'lair-setup-text', searchedText(info.locate)));
    parts.push(...pathActions(id, info, false, false));
    return parts;
  }
  return [];
}

/** Neutral update result keys indicate unknown currency. Decide by result key without parsing backend text. */
const NEUTRAL_UPDATE_KEYS: ReadonlySet<string> = new Set([
  'wireWork.update.result.unchanged',
  'wireWork.update.result.unchangedUnverified',
  'wireWork.update.result.unchangedUnsupported',
]);

/** Localize completion time (args.at) only when rendering update results. Indicate unavailable time for missing or unreadable values. */
export function engineUpdateResult(update: NonNullable<EngineInfo['update']>): HTMLElement {
  const neutral = update.textI18n !== undefined && NEUTRAL_UPDATE_KEYS.has(update.textI18n.key);
  const tone = neutral ? '' : update.ok ? ' is-ok' : ' is-fail';
  const paragraph = node('p', `lair-setup-text lair-engine-update-note${tone}`, wireLocal(update.textI18n, update.text));
  const raw = update.textI18n?.args?.at;
  const when = typeof raw === 'string' && raw ? new Date(raw) : undefined;
  const pastText = when && !Number.isNaN(when.getTime())
    ? wire('wireWork.update.result.past', { at: when.toLocaleString() })
    : wire('wireWork.update.result.pastUnknownTime');
  const past = wireLocal(pastText, wireKo(pastText));
  paragraph.append(node('span', 'lair-engine-update-at', ` ${past}`));
  return paragraph;
}

/**
 * Version and installation line, update result, action buttons, progress card, manual install and searched locations. Omit only duplicate onboarding install buttons.
 * Part 'status' excludes detailed paths and diagnostics for overview and account headers. 'paths' includes only those details. Default includes everything for onboarding and other engines.
 * Account details use 'overview', which omits only the version and installation line from 'status'.
 * Settings 'row' omits version, executable, update result, update button, guidance and phase text already rendered on the row.
 * Keep only isolation guidance, progress history and cancellation, install button and manual command.
 * 'progress' is 'row' without the install button and manual command: the engine row has the button and the advanced section has the command.
 */
export function engineInstallBlock(id: EngineId, info: EngineInfo, part: 'full' | 'status' | 'overview' | 'row' | 'progress' | 'paths' = 'full', installInRow = false): HTMLElement | null {
  if (part === 'paths') return pathsBlock(id, info);
  const parts: HTMLElement[] = [];
  const install = info.install;
  const row = part === 'row' || part === 'progress';
  const line = part === 'overview' || row ? null : versionLine(info);
  if (line) parts.push(node('p', 'lair-setup-text', line));
  // Overview excludes the executable row. Engine overview and top account cards attach enginePathOutside separately.
  if (part !== 'overview' && !row) parts.push(...enginePathOutside(id, info));
  // Show success in subdued green, failure in warning colors and unknown currency neutrally. Render separately from current channel guidance.
  if (!row && info.update?.text) parts.push(engineUpdateResult(info.update));
  // Offer manual commands for permission failures and similar cases with the same copy control as Grok guidance.
  if (!row && info.update?.command) parts.push(engineCommandRow(info.update.command));
  // Linux Codex sandbox guidance. Remote windows receive no command.
  // Blocking leaves full access unaffected. Show one summary line and collapse causes and administrator commands to avoid exposing sudo by default on Ubuntu 24.04.
  if (info.sandbox) {
    const fold = info.sandbox.state === 'blocked';
    if (fold) parts.push(node('p', 'lair-setup-text', t('engines.sandbox.blockedSummary')));
    const detail: HTMLElement[] = [node('p', 'lair-setup-text', wireLocal(info.sandbox.textI18n, info.sandbox.text))];
    if (remoteWindow()) detail.push(node('p', 'lair-setup-text', t('engines.sandbox.remoteHint')));
    else for (const command of info.sandbox.commands ?? []) detail.push(engineCommandRow(command));
    if (fold) {
      const more = node('details', 'lair-engine-locate lair-engine-manual');
      more.open = sandboxOpen;
      more.addEventListener('toggle', () => { sandboxOpen = more.open; });
      const summary = node('summary', '', t('engines.sandbox.howTo'));
      summary.insertAdjacentHTML('beforeend', icon('caret-right', 12, 'eng-sum-caret'));
      more.append(summary, node('p', 'lair-setup-text', t('engines.sandbox.blockedImpact')), ...detail);
      parts.push(more);
    } else parts.push(...detail);
  }
  pruneLogOpen(id, install?.jobId ?? null);
  if (install) {
    const card = node('div', 'lair-engine-install');
    if (!row) card.append(node('p', 'lair-setup-text', installPhaseLabel(install)));
    // Keep raw output only inside initially collapsed details.
    const tail = installTail(install);
    const log = tail ? logDetails(id, install.jobId, tail) : null;
    if (log) card.append(log);
    const update = install.action === 'update';
    // Cancel only while waiting. Interrupting package manager file replacement can corrupt the installation.
    const unsafeStop = update && install.phase !== 'waiting' && ['npm', 'brew', 'winget'].includes(info.source?.kind ?? '');
    if (unsafeStop) card.append(node('p', 'lair-setup-text', t('engines.install.unsafeStop')));
    else if (!remoteWindow() || (update ? hostSupports('engine-update') && inputOpen() : remoteToolsOpen())) {
      const cancel = node('button', 'btn btn-ghost', common('common.cancel'));
      cancel.type = 'button';
      cancel.addEventListener('click', () => {
        const request: InstallRequest = update
          ? { kind: 'engine-update-cancel', engine: id, jobId: install.jobId }
          : { kind: 'engine-install-cancel', engine: id, jobId: install.jobId };
        void installBusy.run(`engine-cancel:${id}`, 'cancel', async step => {
          try {
            await step(common('common.busy.working'), window.lair.request(request).then(snapshot => { acceptSnapshot(snapshot); }));
          } catch (reason) {
            toast(t(update ? 'engines.install.cancelFail.update' : 'engines.install.cancelFail.install', { reason: messageOf(reason) }));
          }
        }, { manual: true }).then(() => scheduleRender());
      });
      installBusy.paint(`engine-cancel:${id}`, 'cancel', cancel);
      card.append(cancel);
    }
    parts.push(card);
  } else if (offered(info) && remoteWindow() && !hostSupports('remote-tools')) {
    parts.push(node('p', 'lair-setup-text', t('engines.install.install.remoteHint')));
  } else if (!installInRow && part !== 'progress') {
    const button = engineInstallButton(id, info);
    if (button) parts.push(button);
  }
  parts.push(...updateControls(id, info, part));
  const manual = part === 'progress' ? null : engineManualInstall(id, info);
  if (manual) parts.push(manual);
  if (part === 'full') parts.push(...pathParts(id, info));
  if (!parts.length) return null;
  const box = node('div', 'lair-engine-install-block');
  for (const item of parts) box.append(item);
  return box;
}

/** Official install command while installing is offered. Pass labelled false under a heading that already names it; the remote instruction always shows. */
export function engineManualInstall(id: EngineId, info: EngineInfo, labelled = true): HTMLElement | null {
  if (!offered(info)) return null;
  const manual = node('div', 'lair-engine-install');
  if (labelled || remoteWindow()) manual.append(node('p', 'lair-setup-text', t(remoteWindow() ? 'engines.install.manualRemote' : 'engines.install.manual')));
  manual.append(engineCommandRow(manualInstallCommand(id)));
  return manual;
}

/** Plain diagnostic lines for the advanced section: searched places, installed path, latest version source and discovery notes. */
export function engineDiagnosticLines(info: EngineInfo): string[] {
  const locate = info.locate;
  const showLocate = Boolean(locate && !info.install && (info.state === 'missing' || locate.explicitUnusable || locate.reveal));
  const searched = showLocate && locate?.searched && !missingUnset(info) ? [searchedText(locate)] : [];
  return [...searched, ...sourceLines(info), ...(showLocate && locate ? locateLines(locate) : [])];
}

/** Description and controls for choosing the executable in the advanced section, or null if nothing can be shown. */
export function enginePathRow(id: EngineId, info: EngineInfo): { desc: string[]; control: HTMLElement[] } | null {
  const bp = info.binaryPath;
  if (!pathSupported()) return null;
  if (bp?.from === 'env') return { desc: [t('engines.path.line.env', { path: bp.path }), t('engines.path.envHint')], control: [] };
  if (bp?.from === 'setting') return { desc: [t('engines.path.line.setting', { path: bp.path })], control: pathActions(id, info, true, true) };
  if (missingUnset(info)) return { desc: info.locate?.searched ? [searchedText(info.locate)] : [], control: pathActions(id, info, false, false) };
  if (bp?.from === 'auto' && !info.install) return { desc: [t('engines.path.line.auto', { path: bp.path })], control: pathActions(id, info, false, false) };
  return null;
}

/** Searched locations on discovery failure and details for installation path, latest version source and diagnostics. */
function pathParts(id: EngineId, info: EngineInfo): HTMLElement[] {
  const parts: HTMLElement[] = [];
  const locate = info.locate;
  const bp = info.binaryPath;
  const supported = pathSupported() && !info.install;
  const showLocate = Boolean(locate && !info.install && (info.state === 'missing' || locate.explicitUnusable || locate.reveal));
  // For missing engines without overrides enginePathOutside shows locations and manual selection externally. Otherwise show only searched locations here.
  if (showLocate && locate?.searched && !missingUnset(info)) parts.push(node('p', 'lair-setup-text', searchedText(locate)));
  const detailLines = [...sourceLines(info), ...(showLocate && locate ? locateLines(locate) : [])];
  const auto = supported && bp?.from === 'auto' ? bp : null;
  if (detailLines.length || auto) {
    const details = node('details', 'lair-engine-locate');
    const ui = pathState(id);
    // Keep automatic diagnostic and path error expansion. Preserve manually opened details separately across redraws since open tracks the path editor.
    details.open = Boolean((showLocate && locate?.reveal) || (auto && (ui.open || ui.message || ui.warning)) || ui.detailsOpen);
    let applied = details.open;
    details.addEventListener('toggle', () => {
      if (details.open === applied) return;
      applied = details.open;
      ui.detailsOpen = details.open;
    });
    const detailsSum = node('summary', '', t('engines.install.details'));
    detailsSum.insertAdjacentHTML('beforeend', icon('caret-right', 12, 'eng-sum-caret'));
    details.append(detailsSum);
    for (const text of detailLines) details.append(node('p', 'lair-setup-text', text));
    if (auto) {
      details.append(node('p', 'lair-setup-text', t('engines.path.line.auto', { path: auto.path })));
      for (const item of pathActions(id, info, false, false)) details.append(item);
    }
    parts.push(details);
  }
  return parts;
}

/** Only paths and diagnostics for collapsed details, or null if absent. */
function pathsBlock(id: EngineId, info: EngineInfo): HTMLElement | null {
  const parts = pathParts(id, info);
  if (!parts.length) return null;
  const box = node('div', 'lair-engine-install-block');
  for (const item of parts) box.append(item);
  return box;
}

function engineInstallStartState(id: EngineId) {
  const ui = pathState(id);
  return {
    starting: starting.has(id), startingGen: startingGeneration.get(id) ?? 0,
    tools: remoteWindow() ? [hostSupports('remote-tools'), inputOpen()] : true,
    pathSupport: pathSupported(),
    pathUi: { open: ui.open, saving: ui.saving, message: ui.message, warning: ui.warning, gen: ui.gen },
  };
}

/** Used to redraw engineInstallBlock-only views such as onboarding after installation starts or is rejected. */
export function engineInstallStartKey(id: EngineId): string {
  return JSON.stringify(engineInstallStartState(id));
}

/** Detect install or update row changes. Overview rows also use this key to skip renders. */
export function installRenderKey(id: EngineId, info: EngineInfo): string {
  const install = info.install;
  const locate = info.locate;
  return JSON.stringify({
    install: install ? { jobId: install.jobId, phase: install.phase, action: install.action ?? '', waitingFor: install.waitingFor ?? 0,
      waitingTerminals: install.waitingTerminals ?? 0, tail: install.tail ?? '' } : null,
    version: [info.version ?? '', info.versionFull ?? ''],
    source: info.source ? { kind: info.source.kind, label: info.source.label, path: info.source.path, update: info.source.update } : null,
    latest: info.latest ? { version: info.latest.version ?? '', from: info.latest.from, problem: info.latest.problem ?? '', newer: info.latest.newer } : null,
    note: info.update ? { ok: info.update.ok, text: info.update.text, textI18n: info.update.textI18n ?? null, command: info.update.command ?? '' } : null,
    updateSupport: remoteWindow() ? hostSupports('engine-update') : true,
    sandbox: info.sandbox ? { state: info.sandbox.state, cause: info.sandbox.cause, text: info.sandbox.text,
      commands: remoteWindow() ? [] : info.sandbox.commands ?? [] } : null,
    binaryPath: info.binaryPath ? { path: info.binaryPath.path, from: info.binaryPath.from } : null,
    state: info.state,
    detail: info.detail,
    offered: offered(info),
    ...engineInstallStartState(id),
    remote: remoteWindow(),
    platform: remoteWindow() ? window.lair.hostPlatform : '',
    locate: locate ? { searched: locate.searched, lines: locate.lines, explicitUnusable: locate.explicitUnusable,
      hideInstall: locate.hideInstall, reveal: locate.reveal } : null,
  });
}

/** Below settings engine rows or atop overview and account details with part supplied. Hide empty rows. */
export function renderEngineInstall(id: EngineId, info: EngineInfo | undefined, host: HTMLElement, part: 'full' | 'status' | 'paths' = 'full'): void {
  const block = info ? engineInstallBlock(id, info, part) : null;
  const key = info ? `${part}|${installRenderKey(id, info)}` : '';
  if (host.dataset.installKey === key) return;
  host.dataset.installKey = key;
  host.hidden = !block;
  host.replaceChildren(...(block ? [block] : []));
}
